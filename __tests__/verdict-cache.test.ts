import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  MANIFEST_PREFIX,
  MAX_MANIFESTS_PER_SCOPE,
  MAX_VERDICT_ENTRIES,
  VERDICT_PREFIX,
  isLazy,
  janitorPlan,
  manifestKey,
  manifestPrefixes,
  manifestScope,
  parseRekey,
  publishManifest,
  publishVerdicts,
  resetSeen,
  restoreVerdicts,
  verdictPaths,
  type VerdictPaths,
} from "../src/lib/verdict-cache.js";
import { parseVerdictsInput } from "../src/lib/verdict-setup.js";

function tmpPaths(): VerdictPaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-"));
  return {
    root,
    records: path.join(root, "records"),
    spool: path.join(root, "spool"),
    seen: path.join(root, "seen.jsonl"),
  };
}

test("rekey output separates keys, unkeyable checks and ungated work", () => {
  const out = [
    '{"tool":"clippy","key":"soldr-verdict-v1-clippy-ws-a"}',
    '{"tool":"clippy","key":"soldr-verdict-v1-clippy-ws-a"}',
    '{"tool":"fmt","key":null,"reason":"dirty"}',
    "soldr: some log line",
  ].join("\n");
  const prediction = parseRekey(out);
  assert.deepEqual(prediction.keys, ["soldr-verdict-v1-clippy-ws-a"]);
  assert.equal(prediction.unkeyable, 1);
  assert.equal(prediction.ungated, false);
  assert.equal(parseRekey('{"tool":null,"ungated":true}').ungated, true);
});

test("lazy only when every predicted check has a verdict and nothing else ran", () => {
  const base = { keys: ["a", "b"], unkeyable: 0, ungated: false };
  assert.equal(isLazy(base, ["a", "b"]), true);
  assert.equal(isLazy(base, ["a"]), false);
  assert.equal(isLazy({ ...base, ungated: true }, ["a", "b"]), false);
  assert.equal(isLazy({ ...base, unkeyable: 1 }, ["a", "b"]), false);
  assert.equal(isLazy({ keys: [], unkeyable: 0, ungated: false }, []), false);
  assert.equal(isLazy(null, ["a"]), false);
});

test("job scope ignores the ref and tokens but not inputs", () => {
  const env = {
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/heads/main",
    GITHUB_JOB: "clippy",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    "INPUT_TARGET": "x86_64-unknown-linux-gnu",
    "INPUT_SOLDR-TOKEN": "t1",
  };
  const scope = manifestScope(env);
  assert.equal(manifestScope({ ...env, GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/pull/9/merge" }), scope);
  assert.equal(manifestScope({ ...env, "INPUT_SOLDR-TOKEN": "t2" }), scope);
  assert.notEqual(manifestScope({ ...env, "INPUT_TARGET": "aarch64-apple-darwin" }), scope);
  assert.notEqual(manifestScope({ ...env, GITHUB_JOB: "dylint" }), scope);
  const run = { GITHUB_RUN_ID: "12", GITHUB_RUN_ATTEMPT: "1", RUNNER_ENVIRONMENT: "self-hosted" };
  assert.equal(manifestKey(scope, run), `${MANIFEST_PREFIX}${scope}-selfhosted-12-1`);
  assert.deepEqual(manifestPrefixes(scope, run), [`${MANIFEST_PREFIX}${scope}-selfhosted-`, `${MANIFEST_PREFIX}${scope}-`]);
});

test("job scope ignores the save policy: the run that publishes and the runs that read share it", () => {
  const env = {
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/heads/main",
    GITHUB_JOB: "clippy",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    "INPUT_SAVE-CACHE-REMOTE": "true",
    "INPUT_SAVE-CACHE": "true",
    INPUT_VERDICTS: "auto",
  };
  const reader = { ...env, "INPUT_SAVE-CACHE-REMOTE": "false", "INPUT_SAVE-CACHE": "false", INPUT_VERDICTS: "restore" };
  assert.equal(manifestScope(reader), manifestScope(env));
});

test("verdict-scope gives a reusable workflow's callers one scope (#604)", () => {
  const env = {
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/push.yaml@refs/heads/main",
    GITHUB_JOB: "fast-gate",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    "INPUT_VERDICT-SCOPE": "build-project",
  };
  const pr = { ...env, GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/pull/9/merge" };
  assert.equal(manifestScope(pr), manifestScope(env));
  // Without it the caller still separates scopes, as before.
  const bare = { ...env, "INPUT_VERDICT-SCOPE": "" };
  assert.notEqual(manifestScope({ ...bare, GITHUB_WORKFLOW_REF: pr.GITHUB_WORKFLOW_REF }), manifestScope(bare));
  // A different verdict-scope is a different job.
  assert.notEqual(manifestScope({ ...env, "INPUT_VERDICT-SCOPE": "other" }), manifestScope(env));
});

test("restore keeps only exact verdict hits", async () => {
  const paths = tmpPaths();
  const restore = async ([file]: string[], key: string): Promise<string | undefined> => {
    if (key === "k1" || key === "k2") fs.writeFileSync(file!, key);
    // k4 reports a hit but delivers no file.
    return key === "k2" ? "other" : key === "k3" ? undefined : key;
  };
  assert.deepEqual(await restoreVerdicts(["k1", "k2", "k3", "k4"], paths, restore), ["k1"]);
  assert.deepEqual(fs.readdirSync(paths.records), ["k1.json"]);
});

test("publish saves each spooled verdict and the manifest", async () => {
  const paths = tmpPaths();
  fs.mkdirSync(paths.records, { recursive: true });
  fs.mkdirSync(paths.spool, { recursive: true });
  const key = `${VERDICT_PREFIX}clippy-ws-abc`;
  fs.writeFileSync(path.join(paths.records, `${key}.json`), "{}");
  fs.writeFileSync(path.join(paths.spool, `${key}.json`), "{}");
  fs.writeFileSync(path.join(paths.spool, "stray.json"), "{}");
  const saved: string[] = [];
  const contents: string[] = [];
  const save = async ([file]: string[], k: string): Promise<number> => {
    saved.push(k);
    contents.push(fs.readFileSync(file!, "utf8"));
    return 1;
  };
  assert.equal(await publishVerdicts(paths, save, () => undefined), 1);
  assert.deepEqual(saved, [key]);

  assert.equal(await publishManifest(paths, "m", save), false, "no seen log yet");
  fs.writeFileSync(paths.seen, '{"tool":"clippy"}\n');
  assert.equal(await publishManifest(paths, "m", save), true);
  assert.deepEqual(contents, ["{}", '{"tool":"clippy"}\n']);
  resetSeen(paths);
  assert.equal(fs.existsSync(paths.seen), false);
  assert.equal(fs.existsSync(paths.spool), false);
});

test("janitor keeps the newest verdicts and manifests per scope", () => {
  const at = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
  const entries = [];
  for (let i = 0; i < MAX_VERDICT_ENTRIES + 3; i += 1) {
    entries.push({ id: i, key: `${VERDICT_PREFIX}clippy-ws-${i}`, last_accessed_at: at(i) });
  }
  for (let i = 0; i < MAX_MANIFESTS_PER_SCOPE + 2; i += 1) {
    entries.push({ id: 10_000 + i, key: `${MANIFEST_PREFIX}aaaa-${i}-1`, last_accessed_at: at(i) });
  }
  entries.push({ id: 20_000, key: `${MANIFEST_PREFIX}bbbb-1-1`, last_accessed_at: at(0) });
  // Same scope, another runner kind: not superseded by the manifests above.
  entries.push({ id: 20_001, key: `${MANIFEST_PREFIX}aaaa-selfhosted-1-1`, last_accessed_at: at(0) });
  const doomed = janitorPlan(entries).map((e) => e.id).sort((a, b) => a - b);
  assert.deepEqual(doomed, [0, 1, 2, 10_000, 10_001]);
});

test("old soldr without the ledger yields no paths", async () => {
  assert.equal(await verdictPaths(async () => ({ code: 2, stdout: "" }), "."), null);
  const json = '{"root":"/r","records":"/r/records","spool":"/r/spool","seen":"/r/seen.jsonl"}';
  assert.deepEqual(await verdictPaths(async () => ({ code: 0, stdout: `noise\n${json}\n` }), "."), JSON.parse(json));
});

test("verdicts input parses", () => {
  assert.equal(parseVerdictsInput(""), "auto");
  assert.equal(parseVerdictsInput("off"), "off");
  assert.equal(parseVerdictsInput("restore"), "restore");
});

test("#600 verdictAfterInstall records paths in the main step, where getState is empty", async () => {
  const { verdictAfterInstall } = await import("../src/lib/verdict-setup.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-main-"));
  const p = tmpPaths();
  const soldr = path.join(dir, "soldr");
  fs.writeFileSync(soldr, `#!/bin/sh\necho '${JSON.stringify(p)}'\n`, { mode: 0o755 });
  const stateFile = path.join(dir, "state");
  fs.writeFileSync(stateFile, "");
  const saved = { GITHUB_STATE: process.env["GITHUB_STATE"], STATE_verdictMode: process.env["STATE_verdictMode"] };
  process.env["GITHUB_STATE"] = stateFile;
  // Actions only exposes saved state to the post step: in main it reads "".
  delete process.env["STATE_verdictMode"];
  try {
    await verdictAfterInstall({ lazy: false, paths: null, mode: "auto" }, { soldrPath: soldr, workspace: dir });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.match(fs.readFileSync(stateFile, "utf8"), /verdictPaths/);
});

// obs-rust/obs-studio#7335: a job whose checks soldr replayed from saved
// verdicts compiles nothing; seen.jsonl is the record that says so.
test("#7335 summarizeSeen counts verdict hits, misses and compiling ungated runs", async () => {
  const { summarizeSeen } = (await import("../src/lib/verdict-cache.js")) as unknown as {
    summarizeSeen: (text: string) => { hits: number; misses: number; ungated: number };
  };
  const line = (o: Record<string, unknown>): string => JSON.stringify({ cwd: ".", key: "", env: {}, ...o });
  const hit = line({ tool: "clippy", args: ["clippy", "--workspace", "--", "-D", "warnings"], key: "k1", hit: true });
  const miss = line({ tool: "fmt", args: ["fmt", "--check"], key: "k2", hit: false });
  const build = line({ tool: "", args: ["build", "--locked"], hit: false });
  const metadata = line({ tool: "", args: ["+nightly", "--color", "never", "metadata", "--format-version", "1"], hit: false });
  assert.deepEqual(summarizeSeen(`${hit}\n${hit}\n`), { hits: 2, misses: 0, ungated: 0 });
  assert.deepEqual(summarizeSeen(`${hit}\n${miss}\n`), { hits: 1, misses: 1, ungated: 0 });
  assert.deepEqual(summarizeSeen(`${hit}\n${build}\n`), { hits: 1, misses: 0, ungated: 1 });
  // An ungated run that cannot compile (metadata, tree, ...) is not work to verify.
  assert.deepEqual(summarizeSeen(`${hit}\n${metadata}\n`), { hits: 1, misses: 0, ungated: 0 });
  // Garbage and blank lines are ignored, never counted as hits.
  assert.deepEqual(summarizeSeen("\nnot json\n{\"tool\":\"clippy\"}\n"), { hits: 0, misses: 0, ungated: 0 });
});

test("#7335 readSeenSummary is null when this job logged nothing", async () => {
  const { readSeenSummary } = (await import("../src/lib/verdict-cache.js")) as unknown as {
    readSeenSummary: (seen: string) => { hits: number; misses: number; ungated: number } | null;
  };
  const p = tmpPaths();
  assert.equal(readSeenSummary(p.seen), null);
  fs.writeFileSync(p.seen, `${JSON.stringify({ tool: "clippy", args: ["clippy"], cwd: ".", key: "k", hit: true })}\n`);
  assert.deepEqual(readSeenSummary(p.seen), { hits: 1, misses: 0, ungated: 0 });
});
