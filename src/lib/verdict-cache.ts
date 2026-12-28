/**
 * Verdict ledger remote tier (setup-soldr#593, #594; soldr#3894).
 *
 * soldr keeps a local verdict store: a passing `soldr cargo clippy` /
 * `fmt --check` / `dylint` / `test --doc` / ... writes a few-hundred-byte
 * record keyed on its exact inputs, and the next identical invocation
 * replays it instead of running. This module carries that store across CI
 * runs with no consumer YAML:
 *
 * - main: restore the previous trusted run's *job manifest* (the job's
 *   gated invocations, `seen.jsonl`), ask soldr to re-derive their keys
 *   against this checkout (`soldr verdict rekey`), and restore exactly
 *   those records. When every predicted check already has a verdict and
 *   the job did nothing else, the job is *lazy*: the toolchain install and
 *   the build-cache layers are skipped because nothing will compile.
 * - post: publish the records soldr spooled this run and the job
 *   manifest, through the shared save policy (trusted refs write, pull
 *   requests only read).
 *
 * Keys are soldr's own (`soldr-verdict-v1-<tool>-<scope>-<digest>`), one
 * Actions-cache entry per verdict. Manifests are
 * `soldr-verdict-manifest-v1-<scope>-<run>-<attempt>`, restored by prefix.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const VERDICT_PREFIX = "soldr-verdict-v1-";
export const MANIFEST_PREFIX = "soldr-verdict-manifest-v1-";
/** soldr's verdict store override env var (soldr#3894). */
export const VERDICT_DIR_ENV = "SOLDR_VERDICT_DIR";
/** Verdicts kept repository-wide by the post-step janitor. */
export const MAX_VERDICT_ENTRIES = 256;
/** Manifests kept per job scope. */
export const MAX_MANIFESTS_PER_SCOPE = 2;

/**
 * Per-job verdict store under `runnerTemp` (setup-soldr#847).
 *
 * On a persistent self-hosted root (or a host-shared `SOLDR_CACHE_DIR` such as
 * `/opt/forge-cache/soldr`), soldr's default `<soldr root>/verdicts` outlives
 * the job and may be shared across concurrent slots on the same host:
 *
 * - An earlier pull-request or merge-queue job leaves records on disk that a
 *   subsequent default-branch job would replay (both leaking untrusted results
 *   and starving Actions-cache publishing because replayed checks are not
 *   spooled).
 * - Concurrent slots sharing one `SOLDR_CACHE_DIR` race on `seen.jsonl` and
 *   `spool/`, letting a sibling job wipe or contaminate a trusted run's
 *   published manifest and verdicts.
 * - A later step that moves `SOLDR_CACHE_DIR` (such as a node-cache domain
 *   selector) would move soldr away from the store setup-soldr populated.
 *
 * Pointing `SOLDR_VERDICT_DIR` at a fresh directory inside `runnerTemp` gives
 * every job an empty store populated only from trusted Actions-cache restores
 * and the job's own checks.
 */
export function jobVerdictDir(runnerTemp: string): string {
  return path.join(runnerTemp, "setup-soldr-verdicts");
}

/**
 * Prepare a fresh per-job verdict directory under `runnerTemp` unless the
 * caller already set `SOLDR_VERDICT_DIR`. Returns `{ dir, isolated: true }`
 * when setup-soldr created and owns the fresh directory, `{ dir, isolated: false }`
 * when preserving an explicit caller override, or `null` when `runnerTemp` is
 * empty.
 */
export function prepareJobVerdictDir(
  runnerTemp: string,
  env: NodeJS.ProcessEnv = process.env,
): { dir: string; isolated: boolean } | null {
  const existing = (env[VERDICT_DIR_ENV] ?? "").trim();
  if (existing) return { dir: existing, isolated: false };
  const base = runnerTemp.trim();
  if (!base) return null;
  const dir = jobVerdictDir(base);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return { dir, isolated: true };
}

export interface VerdictPaths {
  root: string;
  records: string;
  spool: string;
  seen: string;
}

/** Runs soldr and returns its exit code and stdout. */
export type SoldrRunner = (args: string[], cwd: string) => Promise<{ code: number; stdout: string }>;
/** `@actions/cache.restoreCache` shape: matched key or undefined. */
export type RestoreFn = (paths: string[], key: string, restoreKeys?: string[]) => Promise<string | undefined>;
/** Policy-gated save: entry id, or -1 when not saved. */
export type SaveFn = (paths: string[], key: string) => Promise<number>;

/** `soldr verdict paths --json`; null when this soldr predates the ledger. */
export async function verdictPaths(run: SoldrRunner, cwd: string): Promise<VerdictPaths | null> {
  try {
    const { code, stdout } = await run(["verdict", "paths", "--json"], cwd);
    if (code !== 0) return null;
    const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "") as Partial<VerdictPaths>;
    if (!parsed.root || !parsed.records || !parsed.spool || !parsed.seen) return null;
    return parsed as VerdictPaths;
  } catch {
    return null;
  }
}

/**
 * Inputs left out of the scope: they decide whether a run writes, name the
 * scope, or tune where and how caches are stored. Repositories set the tuning
 * ones per runner kind, which kept hosted and self-hosted runs of one job from
 * sharing verdicts (#847). List only inputs that cannot change what a job
 * checks; every other input, including one added later, stays in the scope.
 */
const SCOPE_FREE_INPUTS = new Set(
  [
    "save-cache",
    "save-cache-remote",
    "verdicts",
    "verdict-scope",
    "build-cache-mode",
    "build-cache-save-min-compiles",
    "cache-dir",
    "cache-eviction-policy",
    "cache-payload-max-bytes",
    "cache-payload-oversize-action",
    "cache-payload-top-n",
    "cache-payload-warn-bytes",
    "persistent-cook-peer-root",
    "persistent-root",
    "s3-cache-limit",
    "solo-toolchain-cache-level",
    "target-cache-compress",
    "target-cache-compress-level",
    "target-cache-save-min-compiles",
    "zstd-level",
  ].map((name) => `INPUT_${name.toUpperCase()}`),
);

/**
 * One job's identity across runs: the workflow file (not its ref), the job
 * id, the runner platform and every action input outside
 * `SCOPE_FREE_INPUTS` (a matrix leg normally differs in at least one input,
 * such as the target).
 *
 * The scope only selects which earlier job's list of checks to look at. It is
 * never proof of a pass: soldr derives each check's key again from this
 * checkout, toolchain and command. The run that publishes and the runs that
 * only read must share a scope. `verdict-scope` replaces the workflow file, so
 * the callers of one reusable workflow (push.yaml on main, ci.yml on PRs)
 * share it too (#604).
 */
export function manifestScope(env: NodeJS.ProcessEnv): string {
  const scope = env["INPUT_VERDICT-SCOPE"] ?? "";
  const workflow = scope
    ? `verdict-scope:${scope}`
    : (env["GITHUB_WORKFLOW_REF"] ?? env["GITHUB_WORKFLOW"] ?? "").replace(/@.*$/, "");
  const inputs = Object.keys(env)
    // Tokens change every run; hashing them would give every run a new scope.
    .filter((name) => name.startsWith("INPUT_") && !/TOKEN|SECRET|PASSWORD/.test(name))
    .filter((name) => !SCOPE_FREE_INPUTS.has(name))
    .sort()
    .map((name) => `${name}=${env[name] ?? ""}`);
  const material = [workflow, env["GITHUB_JOB"] ?? "", env["RUNNER_OS"] ?? "", env["RUNNER_ARCH"] ?? "", ...inputs]
    .join("\n");
  return crypto.createHash("sha256").update(material).digest("hex").slice(0, 16);
}

/**
 * Restore prefixes, best first: a manifest from the same kind of runner
 * recorded the environment this job has, so it predicts this job's keys best;
 * any other manifest of the scope still beats none (#847).
 */
export function manifestPrefixes(scope: string, env: NodeJS.ProcessEnv): [string, string] {
  const kind = (env["RUNNER_ENVIRONMENT"] ?? "").replace(/[^a-z]/gi, "").toLowerCase() || "unknown";
  return [`${MANIFEST_PREFIX}${scope}-${kind}-`, `${MANIFEST_PREFIX}${scope}-`];
}

export function manifestKey(scope: string, env: NodeJS.ProcessEnv): string {
  const run = `${env["GITHUB_RUN_ID"] || "0"}-${env["GITHUB_RUN_ATTEMPT"] || "1"}`;
  return `${manifestPrefixes(scope, env)[0]}${run}`;
}

/** Where a restored manifest is kept for soldr to read. */
export function manifestStagingFile(runnerTemp: string): string {
  return path.join(runnerTemp, "soldr-verdict-manifest", "seen.jsonl");
}

/** Relative to the workspace; exists only while entries move in or out. */
const TRANSFER_DIR = ".setup-soldr-verdict-transfer";
const MANIFEST_NAME = "seen.jsonl";

/**
 * The path string a cache entry is saved and restored under (#847). The
 * Actions cache hashes this string into the entry's version, so it must be the
 * same on every runner: an absolute path names the runner's temp directory or
 * soldr root, and no runner with another one can find the entry.
 */
function transferPath(name: string): string {
  return `${TRANSFER_DIR}/${name}`;
}

/**
 * Run `fn` with an empty transfer directory under the current directory, which
 * the runner sets to the workspace, and remove it afterwards: soldr counts
 * untracked files in the checkout. `@actions/cache` finds relative paths from
 * the current directory but archives them relative to GITHUB_WORKSPACE; the two
 * differ when the workspace is a symlink (#826), so they are aligned meanwhile.
 */
async function withTransferDir<T>(fn: () => Promise<T>): Promise<T> {
  const base = process.cwd();
  const dir = path.join(base, TRANSFER_DIR);
  const workspace = process.env["GITHUB_WORKSPACE"];
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  process.env["GITHUB_WORKSPACE"] = base;
  try {
    return await fn();
  } finally {
    if (workspace === undefined) delete process.env["GITHUB_WORKSPACE"];
    else process.env["GITHUB_WORKSPACE"] = workspace;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Save `file` under the portable `name`. Call inside `withTransferDir`. */
async function saveAs(file: string, name: string, key: string, save: SaveFn): Promise<number> {
  fs.copyFileSync(file, transferPath(name));
  return save([transferPath(name)], key);
}

/** Restore the newest usable manifest of `scope` to `file`; returns its key. */
export async function restoreManifest(
  scope: string,
  file: string,
  env: NodeJS.ProcessEnv,
  restore: RestoreFn,
): Promise<string | undefined> {
  const prefixes = manifestPrefixes(scope, env);
  return withTransferDir(async () => {
    const matched = await restore([transferPath(MANIFEST_NAME)], prefixes[0], prefixes);
    if (!matched || !fs.existsSync(transferPath(MANIFEST_NAME))) return undefined;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(transferPath(MANIFEST_NAME), file);
    return matched;
  });
}

/** What a previous run's manifest predicts for this checkout. */
export interface Prediction {
  /** Keys of the gated checks, re-derived for this checkout. */
  keys: string[];
  /** Gated checks soldr could not key here (they will run). */
  unkeyable: number;
  /** The job also ran work the ledger does not gate (builds, cooks). */
  ungated: boolean;
}

interface RekeyRow {
  key?: string | null;
  ungated?: boolean;
}

/** Parse `soldr verdict rekey --json` output. */
export function parseRekey(stdout: string): Prediction {
  const prediction: Prediction = { keys: [], unkeyable: 0, ungated: false };
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let row: RekeyRow;
    try {
      row = JSON.parse(line) as RekeyRow;
    } catch {
      continue;
    }
    if (row.ungated) prediction.ungated = true;
    else if (row.key) prediction.keys.push(row.key);
    else prediction.unkeyable += 1;
  }
  prediction.keys = [...new Set(prediction.keys)];
  return prediction;
}

/** Re-derive a manifest's keys against `workspace`. */
export async function predict(run: SoldrRunner, manifestFile: string, workspace: string): Promise<Prediction | null> {
  try {
    const { code, stdout } = await run(["verdict", "rekey", "--json", manifestFile], workspace);
    return code === 0 ? parseRekey(stdout) : null;
  } catch {
    return null;
  }
}

export function recordPath(paths: VerdictPaths, key: string): string {
  return path.join(paths.records, `${key}.json`);
}

/** Restore each predicted verdict; returns the keys that were found. */
export async function restoreVerdicts(keys: string[], paths: VerdictPaths, restore: RestoreFn): Promise<string[]> {
  fs.mkdirSync(paths.records, { recursive: true });
  const found = await withTransferDir(() =>
    Promise.all(
      keys.map(async (key) => {
        const staged = transferPath(`${key}.json`);
        try {
          if ((await restore([staged], key)) !== key) return null;
          fs.copyFileSync(staged, recordPath(paths, key));
          return key;
        } catch {
          return null;
        }
      }),
    ),
  );
  return found.filter((key): key is string => key !== null);
}

/**
 * Lazy when the previous run of this job did nothing but gated checks,
 * every one of them keys here, and every key already has a verdict.
 */
export function isLazy(prediction: Prediction | null, restored: string[]): boolean {
  if (!prediction || prediction.ungated || prediction.unkeyable > 0 || prediction.keys.length === 0) return false;
  const have = new Set(restored);
  return prediction.keys.every((key) => have.has(key));
}

/** Verdict keys soldr spooled this run. */
export function spooledKeys(paths: VerdictPaths): string[] {
  try {
    return fs
      .readdirSync(paths.spool)
      .filter((name) => name.endsWith(".json") && name.startsWith(VERDICT_PREFIX))
      .map((name) => name.slice(0, -".json".length));
  } catch {
    return [];
  }
}

/** Publish spooled verdicts; returns how many were saved. */
export async function publishVerdicts(paths: VerdictPaths, save: SaveFn, log: (msg: string) => void): Promise<number> {
  return withTransferDir(async () => {
    let saved = 0;
    for (const key of spooledKeys(paths)) {
      const record = recordPath(paths, key);
      if (!fs.existsSync(record)) continue;
      try {
        if ((await saveAs(record, `${key}.json`, key, save)) !== -1) saved += 1;
      } catch (err) {
        // An entry that already exists is the common, harmless case.
        log(`verdict: ${key} not saved: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return saved;
  });
}

/** Publish this job's `seen.jsonl` as its manifest. */
export async function publishManifest(paths: VerdictPaths, key: string, save: SaveFn): Promise<boolean> {
  if (!fs.existsSync(paths.seen) || fs.statSync(paths.seen).size === 0) return false;
  return withTransferDir(async () => (await saveAs(paths.seen, MANIFEST_NAME, key, save)) !== -1);
}

/**
 * What this job's `seen.jsonl` says about its gated checks
 * (obs-rust/obs-studio#7335). soldr appends one line per top-level
 * `soldr cargo` run: `tool` names the verdict adapter and `hit` says the
 * check was replayed from a saved passing verdict (it never started, so
 * nothing compiled); an empty `tool` is a run the ledger did not gate.
 */
export interface SeenSummary {
  /** Gated checks replayed from a stored verdict. */
  hits: number;
  /** Gated checks that ran (no verdict for their inputs). */
  misses: number;
  /** Ungated runs that can compile (builds, tests, cooks, ...). */
  ungated: number;
}

/** cargo subcommands that never invoke rustc, so an ungated one is not work to verify. */
const NON_COMPILING_SUBCOMMANDS = new Set([
  "metadata",
  "tree",
  "locate-project",
  "pkgid",
  "read-manifest",
  "verify-project",
  "version",
  "help",
  "search",
  "fetch",
  "generate-lockfile",
  "update",
  "clean",
  "fmt",
]);

/** cargo global flags that take a separate value (soldr-core `cargo_global_arg_takes_value`). */
const GLOBAL_FLAGS_WITH_VALUE = new Set([
  "-C",
  "-Z",
  "-j",
  "--color",
  "--config",
  "--jobs",
  "--manifest-path",
  "--message-format",
  "--target-dir",
]);

/** First cargo subcommand in a front-door argv, mirroring soldr-core's `first_cargo_subcommand`. */
export function cargoSubcommand(args: readonly string[]): string | null {
  let skipNext = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg.startsWith("+") && arg.length > 1) continue;
    if (GLOBAL_FLAGS_WITH_VALUE.has(arg)) {
      skipNext = true;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return null;
}

/** Tally a `seen.jsonl` body. Unparseable lines are ignored, never counted as hits. */
export function summarizeSeen(text: string): SeenSummary {
  const summary: SeenSummary = { hits: 0, misses: 0, ungated: 0 };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    let row: { tool?: unknown; args?: unknown; hit?: unknown };
    try {
      row = JSON.parse(line) as typeof row;
    } catch {
      continue;
    }
    if (typeof row.tool !== "string" || typeof row.hit !== "boolean" || !Array.isArray(row.args)) continue;
    if (row.tool !== "") {
      if (row.hit) summary.hits += 1;
      else summary.misses += 1;
      continue;
    }
    const sub = cargoSubcommand(row.args.filter((a): a is string => typeof a === "string"));
    if (sub === null || !NON_COMPILING_SUBCOMMANDS.has(sub)) summary.ungated += 1;
  }
  return summary;
}

/** Read this job's `seen.jsonl`; null when it is missing or empty. */
export function readSeenSummary(seenPath: string): SeenSummary | null {
  let text: string;
  try {
    text = fs.readFileSync(seenPath, "utf8");
  } catch {
    return null;
  }
  return text.trim() ? summarizeSeen(text) : null;
}

/** Start this job's invocation log empty so its manifest is this job only. */
export function resetSeen(paths: VerdictPaths): void {
  try {
    fs.rmSync(paths.seen, { force: true });
    fs.rmSync(paths.spool, { recursive: true, force: true });
  } catch {
    // Best effort: a stale line only makes the next prediction wider.
  }
}

export interface CacheEntry {
  id: number;
  key: string;
  last_accessed_at?: string;
  created_at?: string;
}

/**
 * Janitor plan: entries to delete so verdicts stay a tiny, fresh family.
 * Keeps the newest `MAX_VERDICT_ENTRIES` verdicts and the newest
 * `MAX_MANIFESTS_PER_SCOPE` manifests of each scope and runner kind; a
 * superseded manifest has no reader.
 */
export function janitorPlan(entries: CacheEntry[]): CacheEntry[] {
  const newest = (a: CacheEntry, b: CacheEntry): number =>
    Date.parse(b.last_accessed_at ?? b.created_at ?? "") - Date.parse(a.last_accessed_at ?? a.created_at ?? "");
  const verdicts = entries.filter((e) => e.key.startsWith(VERDICT_PREFIX)).sort(newest);
  const doomed = verdicts.slice(MAX_VERDICT_ENTRIES);
  const byScope = new Map<string, CacheEntry[]>();
  for (const entry of entries.filter((e) => e.key.startsWith(MANIFEST_PREFIX))) {
    const scope = entry.key.replace(/-\d+-\d+$/, "");
    byScope.set(scope, [...(byScope.get(scope) ?? []), entry]);
  }
  for (const group of byScope.values()) doomed.push(...group.sort(newest).slice(MAX_MANIFESTS_PER_SCOPE));
  return doomed;
}
