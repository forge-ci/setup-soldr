/**
 * `persistent-root`: keep setup-soldr's state on a self-hosted runner's own
 * storage instead of round-tripping it through the GitHub Actions cache
 * (obs-rust/obs-studio#4954, proposal P4).
 *
 * On a self-hosted runner with a persistent (or RAM-backed) directory, every
 * Actions-cache restore and save is pure overhead: the files the cache would
 * restore are already on the runner. With a persistent root:
 *
 * - `cache-dir` (soldr binary, managed state), soldr's zccache directory,
 *   `RUSTUP_HOME` and `CARGO_HOME` all live under the root;
 * - every GitHub Actions cache restore and save is skipped (setup, solo
 *   toolchain, soldr-mini, cargo-registry, build, target, cook, dylint,
 *   blessed prepare, verdicts), as is the optional S3 tier and the ancestor
 *   lookup, so a warm root makes no cache round trip at all. Two exceptions
 *   read but never write: the cook base layer on a local miss (#675), and a
 *   cold zccache or cargo-registry layer, seeded once from the Actions
 *   cache (#691);
 * - the root is crash safe. A session is opened at the start of a job and
 *   closed only after the post step has stopped the cache daemons and synced
 *   the filesystem. A root whose last session never closed (power loss, a
 *   killed runner) is quarantined and rebuilt cold: a cold start costs a
 *   toolchain download, a truncated rustc costs a false failure.
 *
 * The input is `persistent-root`:
 *
 * - `""` or `auto` (default): use the host's descriptor when one exists, else
 *   behave exactly as before;
 * - `off` / `false` / `none`: never;
 * - a path: use that directory.
 *
 * It applies only on self-hosted runners (`RUNNER_ENVIRONMENT=self-hosted`).
 * An explicit path on a GitHub-hosted runner is ignored with a warning, and
 * `SETUP_SOLDR_PROFILE=hosted` (a repository variable, no commit needed) turns
 * it off everywhere.
 *
 * Host descriptor. The first existing file among
 * `SETUP_SOLDR_PERSISTENT_DESCRIPTOR` or the defaults below. It is either the
 * JSON host-store descriptor (`{"schema": 1, "store": "/abs/path", ...}`) or a
 * plain marker file such as obs-runner's `.persistent-cache`, in which case
 * the store is the marker's directory. The root is the runner's own slot:
 * `<store>/slots/<RUNNER_NAME>/setup-soldr/<os>-<arch>-u<uid>`. One runner
 * runs one job at a time, so a slot has one writer; the uid keeps container
 * jobs (root) and host jobs (the runner user) from sharing files they could
 * not overwrite.
 *
 * A JSON descriptor may also carry `root` (an absolute path). The root is then
 * `<root>/<os>-<arch>-u<uid>`, with no RUNNER_NAME component. Such a
 * descriptor is per runner container (one runner owns it), so elastic pools
 * get the same in-container paths on every runner and host and their
 * compile-cache keys match. The `.clean`, quarantine and session-lock rules
 * are unchanged.
 */
import { EnvKey, envFlag, envFlagOptional, getEnv, getEnvTrimmed, isExtendedFalsyFlag } from "./env.js";
import { scopeRoot } from "./scope-lower.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";

/** Exported by main for every later step (and the post step) of the job. */
export const PERSISTENT_ROOT_ENV = "SETUP_SOLDR_PERSISTENT_ROOT";
/** Overrides the descriptor search list (tests, unusual hosts). */
export const PERSISTENT_DESCRIPTOR_ENV = "SETUP_SOLDR_PERSISTENT_DESCRIPTOR";
/** When truthy (1/true/yes/on), fail loudly instead of falling back to Actions cache. */
export const PERSISTENT_FAIL_CLOSED_ENV = "SETUP_SOLDR_PERSISTENT_FAIL_CLOSED";
/** Optional JSONL file path where persistent-root fallback events are appended. */
export const PERSISTENT_FALLBACK_LOG_ENV = "SETUP_SOLDR_FALLBACK_LOG";

export const DEFAULT_DESCRIPTOR_PATHS: readonly string[] = [
  "/var/cache/soldr-store/descriptor.json",
  "/var/cache/obs-runner/.persistent-cache",
];

/** Marker that exists exactly while the root is consistent (no job in it). */
export const CLEAN_MARKER = ".clean";
/** setup-soldr's own bookkeeping inside the root. */
export const STATE_DIR = ".setup-soldr";
const BOOT_MARKER = "clean-for-boot.json";
const SESSION_FILE = "session.json";
const REAPED_FILE = "session-reaped.json";
const SESSION_LOCK_FILE = ".session.lock";
const LEDGER_FILE = "ledger.json";
/** A session older than this is stale even if another runner owns it (7 h > any job). */
const STALE_SESSION_MS = 7 * 3600 * 1000;
/** Backward wall-clock jump larger than this invalidates TTL-based busy claims. */
const BACKWARD_SKEW_TOLERANCE_MS = 5 * 60_000;
const SESSION_LOCK_TIMEOUT_MS = 30_000;
const LEDGER_HISTORY_LIMIT = 200;

export type PersistentRootSource = "input" | "descriptor";

export interface PersistentRootChoice {
  /** Absolute root, or null when the persistent profile does not apply. */
  root: string | null;
  source: PersistentRootSource | null;
  /** Why it is off, or where it came from. Logged once. */
  reason: string;
  /** Set when the caller asked for it but it cannot apply: surface as a warning. */
  warning?: string;
  /** True when the host descriptor requested fail-closed fallback behavior. */
  failClosed?: boolean;
}

export interface ChoosePersistentRootOptions {
  input: string;
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  arch?: string;
  uid?: number;
  descriptorPaths?: readonly string[];
  readFile?: (p: string) => string | null;
}

function defaultReadFile(p: string): string | null {
  try {
    if (!fs.statSync(p).isFile()) return null;
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

export interface HostDescriptor {
  /** Host store directory. */
  store: string;
  /**
   * Fixed root base from the JSON descriptor's optional `root` field, or null.
   * When set, the persistent root is `<root>/<os>-<arch>-u<uid>` with no
   * RUNNER_NAME component: the descriptor is per runner container, so the
   * paths inside the job (CARGO_HOME, RUSTUP_HOME, the zccache dir) are the
   * same on every runner and host, and compile-cache keys match across them.
   */
  root: string | null;
  /** Optional host policy: fail the step instead of silently falling back to Actions cache. */
  failClosed?: boolean;
}

/** Parse a descriptor file, or null if unusable. */
export function parseDescriptor(descriptorPath: string, content: string): HostDescriptor | null {
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { schema?: unknown; store?: unknown; root?: unknown; failClosed?: unknown };
      if (parsed.schema !== 1) return null;
      if (typeof parsed.store !== "string" || !path.isAbsolute(parsed.store)) return null;
      let root: string | null = null;
      if (parsed.root !== undefined) {
        if (typeof parsed.root !== "string" || !path.isAbsolute(parsed.root)) return null;
        root = path.resolve(parsed.root);
      }
      if (parsed.failClosed !== undefined && typeof parsed.failClosed !== "boolean") return null;
      return {
        store: path.resolve(parsed.store),
        root,
        ...(parsed.failClosed !== undefined ? { failClosed: parsed.failClosed } : {}),
      };
    } catch {
      return null;
    }
  }
  // Plain marker (obs-runner's `.persistent-cache` holds the host name).
  return { store: path.dirname(path.resolve(descriptorPath)), root: null };
}

/** The store directory a descriptor file names, or null if unusable. */
export function storeFromDescriptor(descriptorPath: string, content: string): string | null {
  return parseDescriptor(descriptorPath, content)?.store ?? null;
}

/** Fixed (runner-independent) per-platform, per-uid root under a descriptor's `root`. */
export function fixedRoot(base: string, platform: string, arch: string, uid: number): string {
  return path.join(base, `${platform}-${arch}-u${uid}`);
}

/** Per-runner, per-platform, per-uid slot under a host store. */
export function slotRoot(store: string, runnerName: string, platform: string, arch: string, uid: number): string {
  const safeRunner = runnerName.replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(store, "slots", safeRunner, "setup-soldr", `${platform}-${arch}-u${uid}`);
}

/**
 * Pure decision (no writes): which persistent root applies to this job.
 * Filesystem reads go through `readFile` so tests stay hermetic.
 */
export function choosePersistentRoot(opts: ChoosePersistentRootOptions): PersistentRootChoice {
  const { env } = opts;
  const raw = (opts.input ?? "").trim();
  const lowered = raw.toLowerCase();
  const off = (reason: string, warning?: string): PersistentRootChoice => ({ root: null, source: null, reason, ...(warning ? { warning } : {}) });

  if (isExtendedFalsyFlag(lowered)) return off(`persistent-root=${raw}`);
  if (getEnvTrimmed(EnvKey.SETUP_SOLDR_PROFILE, env).toLowerCase() === "hosted") {
    return off("SETUP_SOLDR_PROFILE=hosted");
  }
  const explicit = raw !== "" && lowered !== "auto";
  const selfHosted = getEnvTrimmed(EnvKey.RUNNER_ENVIRONMENT, env).toLowerCase() === "self-hosted";
  if (!selfHosted) {
    return explicit
      ? off("not a self-hosted runner", `setup-soldr: persistent-root=${raw} ignored: RUNNER_ENVIRONMENT is not self-hosted; using the GitHub Actions cache`)
      : off("not a self-hosted runner");
  }
  if (explicit) {
    const home = env["HOME"] || env["USERPROFILE"] || os.homedir();
    const expanded = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
    if (!path.isAbsolute(expanded)) {
      return off("relative path", `setup-soldr: persistent-root must be an absolute path (got '${raw}'); using the GitHub Actions cache`);
    }
    return { root: path.resolve(expanded), source: "input", reason: "persistent-root input" };
  }

  const read = opts.readFile ?? defaultReadFile;
  const override = (env[PERSISTENT_DESCRIPTOR_ENV] ?? "").trim();
  const candidates = override ? [override] : (opts.descriptorPaths ?? DEFAULT_DESCRIPTOR_PATHS);
  for (const candidate of candidates) {
    const content = read(candidate);
    if (content === null) continue;
    const descriptor = parseDescriptor(candidate, content);
    if (!descriptor) {
      return off(
        `unusable descriptor ${candidate}`,
        `setup-soldr: host descriptor ${candidate} is not schema 1 with an absolute store (and, if set, an absolute root); using the GitHub Actions cache`,
      );
    }
    const uid = opts.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
    const platform = opts.platform ?? process.platform;
    const arch = opts.arch ?? process.arch;
    if (descriptor.root) {
      return {
        root: fixedRoot(descriptor.root, platform, arch, uid),
        source: "descriptor",
        reason: `host descriptor ${candidate} (fixed root)`,
        ...(descriptor.failClosed ? { failClosed: true } : {}),
      };
    }
    const slot = resolveSlotName(env);
    if (!slot) return off(`descriptor ${candidate} but no RUNNER_NAME`);
    return {
      root: slotRoot(descriptor.store, slot, platform, arch, uid),
      source: "descriptor",
      reason: `host descriptor ${candidate}`,
      ...(descriptor.failClosed ? { failClosed: true } : {}),
    };
  }
  return off("no host descriptor");
}

// ---------------------------------------------------------------------------
// Crash safety
// ---------------------------------------------------------------------------

/** Write `content` to `file` so a reader sees the old or the new bytes, never a mix. */
export function writeFileAtomic(file: string, content: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, "w", 0o644);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  fsyncDir(dir);
}

function fsyncDir(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Some filesystems refuse fsync on a directory; the rename is still atomic.
  }
}

function unlinkDurable(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  fsyncDir(path.dirname(file));
}

/** Flush the filesystem holding `dir` (syncfs), so a later marker cannot outrun the data. */
export function syncFilesystem(dir: string): void {
  if (process.platform === "win32") return;
  const result = spawnSync("sync", ["-f", dir], { stdio: "ignore", timeout: 120_000 });
  if (result.status !== 0) spawnSync("sync", [], { stdio: "ignore", timeout: 120_000 });
}

const BOOT_ID_RE = /^[0-9a-f-]{36}$/;

/** Read the Linux kernel boot UUID unconditionally (`""` on non-Linux or unreadable). */
export function readLinuxBootId(): string {
  if (process.platform !== "linux") return "";
  try {
    const id = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return BOOT_ID_RE.test(id) ? id : "";
  } catch {
    return "";
  }
}

/** Boot-scoped checkpoints never trust a cache across a kernel restart. */
function checkpointBootId(): string {
  if (getEnv(EnvKey.SETUP_SOLDR_PERSISTENT_CHECKPOINT) !== "boot") return "";
  return readLinuxBootId();
}

export interface SessionIdentity {
  runner: string;
  runId: string;
  runAttempt: string;
  job: string;
  slot?: string;
  holderId?: string;
  holderLock?: string;
}

/**
 * Resolve the canonical slot name from explicit host/runner environment
 * variables before falling back to `runnerSlot(RUNNER_NAME)`.
 */
export function resolveSlotName(env: Record<string, string | undefined>): string {
  for (const key of ["SETUP_SOLDR_SLOT", "FORGE_SLOT_NAME", "OBS_RUNNER_NAME"]) {
    const val = (env[key] ?? "").trim();
    if (val) return val;
  }
  const runner = (env["RUNNER_NAME"] ?? "").trim();
  return runner ? runnerSlot(runner) : "";
}

export function sessionIdentity(env: Record<string, string | undefined>): SessionIdentity {
  const slot = resolveSlotName(env);
  const holderId = (env["SETUP_SOLDR_HOLDER_ID"] ?? "").trim();
  const holderLock = (env["SETUP_SOLDR_HOLDER_LOCK"] ?? "").trim();
  return {
    runner: (env["RUNNER_NAME"] ?? "").trim(),
    runId: (env["GITHUB_RUN_ID"] ?? "").trim(),
    runAttempt: (env["GITHUB_RUN_ATTEMPT"] ?? "").trim(),
    job: (env["GITHUB_JOB"] ?? "").trim(),
    ...(slot ? { slot } : {}),
    ...(holderId ? { holderId } : {}),
    ...(holderLock ? { holderLock } : {}),
  };
}

export interface SessionRecord extends SessionIdentity {
  schema: 1;
  pid: number;
  openedAt: string;
  bootId?: string;
  workerPid?: number;
  workerStartTicks?: string;
  pidNs?: string;
  reaped?: boolean;
}

export interface ReapedTombstone {
  schema?: number;
  openedAt?: string;
  pid?: number;
  reapedAt?: string;
  reason?: string;
}

/**
 * True when the host explicitly tombstoned `previous` (either inline via
 * `previous.reaped === true` or via a matching `.setup-soldr/session-reaped.json`).
 */
export function readReapedTombstone(stateDir: string, previous: SessionRecord): boolean {
  if (previous.reaped === true) return true;
  const tombstone = readJson<ReapedTombstone>(path.join(stateDir, REAPED_FILE));
  if (!tombstone) return false;
  if (tombstone.schema !== undefined && tombstone.schema !== 1) return false;
  return tombstone.openedAt === previous.openedAt && tombstone.pid === previous.pid;
}

export type HolderLockState = "held" | "free" | "missing" | "unavailable";

/**
 * Non-blocking kernel `flock` probe for a container-lifetime holder lock file.
 * Checks existence first so `flock` never creates a missing lockfile.
 */
export function probeHolderLock(lockPath: string): HolderLockState {
  if (!lockPath) return "missing";
  try {
    fs.statSync(lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    return "unavailable";
  }
  if (process.platform === "win32") return "unavailable";
  const res = spawnSync("flock", ["-n", lockPath, "true"], { stdio: "ignore", timeout: 5_000 });
  if (res.error) return "unavailable";
  return res.status === 0 ? "free" : "held";
}

export interface ProcStat {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  startTicks: string;
}

/** Parse a Linux `/proc/<pid>/stat` line, handling spaces and parens inside `comm`. */
export function parseProcStat(content: string): ProcStat | null {
  const open = content.indexOf("(");
  const close = content.lastIndexOf(")");
  if (open < 1 || close <= open) return null;
  const pid = Number.parseInt(content.slice(0, open).trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const comm = content.slice(open + 1, close);
  const rest = content.slice(close + 1).trim().split(/\s+/);
  if (rest.length < 20) return null;
  const state = rest[0]!;
  const ppid = Number.parseInt(rest[1]!, 10);
  const startTicks = rest[19]!;
  if (!Number.isInteger(ppid) || ppid < 0 || !/^\d+$/.test(startTicks)) return null;
  return { pid, comm, state, ppid, startTicks };
}

function defaultReadProcStat(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
}

/** Read the current Linux PID namespace identifier (`""` on non-Linux). */
export function readPidNamespace(): string {
  if (process.platform !== "linux") return "";
  try {
    return fs.readlinkSync("/proc/self/ns/pid").trim();
  } catch {
    return "";
  }
}

export interface AncestorWorker {
  pid: number;
  startTicks: string;
  pidNs: string;
  comm?: string;
}

/**
 * Walk Linux `/proc/<pid>/stat` ancestors to locate the owning GitHub Actions
 * `Runner.Worker` (preferred) or `Runner.Listener` process for bare-metal
 * liveness checks when no kernel holder lock is provided.
 */
export function findAncestorWorker(
  startPid: number = process.pid,
  readStat: (pid: number) => string | null = defaultReadProcStat,
  readNs: () => string = readPidNamespace,
): AncestorWorker | null {
  if (readStat === defaultReadProcStat && process.platform !== "linux") return null;
  const pidNs = readNs();
  if (!pidNs) return null;
  const visited = new Set<number>();
  let current = startPid;
  let listenerFallback: AncestorWorker | null = null;
  for (let depth = 0; depth < 64 && current > 1 && !visited.has(current); depth += 1) {
    visited.add(current);
    const raw = readStat(current);
    if (!raw) break;
    const stat = parseProcStat(raw);
    if (!stat) break;
    if (stat.comm === "Runner.Worker") {
      return { pid: stat.pid, startTicks: stat.startTicks, pidNs, comm: stat.comm };
    }
    if (stat.comm === "Runner.Listener" && !listenerFallback) {
      listenerFallback = { pid: stat.pid, startTicks: stat.startTicks, pidNs, comm: stat.comm };
    }
    if (stat.ppid <= 1 || stat.ppid === current) break;
    current = stat.ppid;
  }
  return listenerFallback;
}

/**
 * Verify whether a recorded Linux ancestor worker is still alive with the exact
 * same start ticks in the same PID namespace (protects against PID reuse and zombies).
 */
export function isWorkerAlive(
  pid: number,
  startTicks: string,
  pidNs: string,
  opts: {
    readStat?: (pid: number) => string | null;
    readNs?: () => string;
  } = {},
): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || !startTicks || !pidNs) return false;
  const readStat = opts.readStat ?? defaultReadProcStat;
  const readNs = opts.readNs ?? readPidNamespace;
  if (readStat === defaultReadProcStat && process.platform !== "linux") return false;
  if (readNs() !== pidNs) return false;
  const raw = readStat(pid);
  if (!raw) return false;
  const stat = parseProcStat(raw);
  if (!stat) return false;
  if (stat.state === "Z" || stat.state === "X") return false;
  return stat.startTicks === startTicks;
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

let cachedFlockAvailable: boolean | null = null;

function isFlockAvailable(): boolean {
  if (process.platform === "win32") return false;
  if (cachedFlockAvailable !== null) return cachedFlockAvailable;
  const res = spawnSync("flock", ["-h"], { stdio: "ignore", timeout: 2_000 });
  cachedFlockAvailable = !res.error || (res.error as NodeJS.ErrnoException).code !== "ENOENT";
  return cachedFlockAvailable;
}

function readSmallFile(file: string): string {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function isPidDeadInNamespace(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function isStaleExclLock(lockPath: string, staleMs: number, currentBootId: string, currentPidNs: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return false;
  }
  if (Date.now() - stat.mtimeMs > staleMs) return true;
  const parsed = readJson<{ pid?: number; bootId?: string; pidNs?: string }>(lockPath);
  if (!parsed) return false;
  if (parsed.bootId && currentBootId && parsed.bootId !== currentBootId) return true;
  if (
    typeof parsed.pid === "number" &&
    parsed.pid > 0 &&
    (!parsed.bootId || !currentBootId || parsed.bootId === currentBootId) &&
    (!parsed.pidNs || !currentPidNs || parsed.pidNs === currentPidNs) &&
    isPidDeadInNamespace(parsed.pid)
  ) {
    return true;
  }
  return false;
}

function withExclFileLock<T>(lockPath: string, timeoutMs: number, fn: () => T): T {
  const deadline = Date.now() + timeoutMs;
  const staleMs = Math.max(timeoutMs, 30_000);
  const currentBootId = readLinuxBootId();
  const currentPidNs = readPidNamespace();
  let acquired = false;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o644);
      try {
        const payload = JSON.stringify({
          pid: process.pid,
          acquiredAt: new Date().toISOString(),
          ...(currentBootId ? { bootId: currentBootId } : {}),
          ...(currentPidNs ? { pidNs: currentPidNs } : {}),
        });
        fs.writeSync(fd, `${payload}\n`);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (isStaleExclLock(lockPath, staleMs, currentBootId, currentPidNs)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another contender won the unlink race.
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`timed out waiting for session lock ${lockPath}`, { cause: err });
      }
      sleepSyncMs(25);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Best-effort release.
      }
    }
  }
}

const heldSessionLocks = new Set<string>();
let sessionLockNonce = 0;

/**
 * Serialize session open/close mutations on `<root>/.setup-soldr/.session.lock`.
 * Uses kernel `flock -w 30` on Linux/POSIX when available (holding the lock on a
 * stdin-bound helper child that releases automatically on parent exit/SIGKILL),
 * and falls back cleanly to atomic `O_CREAT | O_EXCL` on platforms without `flock`.
 */
export function withSessionLock<T>(
  stateDir: string,
  fn: () => T,
  opts: { timeoutMs?: number; forceExcl?: boolean } = {},
): T {
  fs.mkdirSync(stateDir, { recursive: true });
  const lockPath = path.join(stateDir, SESSION_LOCK_FILE);
  const resolved = path.resolve(lockPath);
  if (heldSessionLocks.has(resolved)) return fn();
  const timeoutMs = opts.timeoutMs ?? SESSION_LOCK_TIMEOUT_MS;
  heldSessionLocks.add(resolved);
  try {
    if (opts.forceExcl || !isFlockAvailable()) {
      return withExclFileLock(lockPath, timeoutMs, fn);
    }
    sessionLockNonce += 1;
    const readyPath = path.join(stateDir, `.session.lock.ready.${process.pid}.${sessionLockNonce}`);
    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const script =
      'flock -w "$1" "$2" sh -c \'printf ok > "$1"; read _ || true; exit 0\' -- "$3" || printf fail > "$3"';
    const child = spawn("sh", ["-c", script, "--", String(timeoutSec), lockPath, readyPath], {
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
    });
    child.on("error", () => undefined);
    child.stdin?.on("error", () => undefined);
    const deadline = Date.now() + timeoutMs + 2_000;
    let status = "";
    try {
      while (Date.now() < deadline) {
        status = readSmallFile(readyPath);
        if (status === "ok" || status === "fail") break;
        sleepSyncMs(2);
      }
      if (status !== "ok") {
        throw new Error(`failed to acquire session lock ${lockPath} within ${timeoutSec}s`);
      }
      return fn();
    } finally {
      // Kill the helper's entire process group synchronously so the kernel
      // releases the flock before we return (Node's stdin.end() only queues
      // libuv teardown for the next event-loop tick).
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process already exited.
          }
        }
      }
      try {
        child.stdin?.destroy();
      } catch {
        // Ignore pipe teardown errors.
      }
      child.unref();
      try {
        fs.rmSync(readyPath, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  } finally {
    heldSessionLocks.delete(resolved);
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export type OpenOutcome =
  /** Root was empty or brand new. */
  | "fresh"
  /** Root was closed cleanly by the previous job: reuse everything. */
  | "clean"
  /** A second setup-soldr step in the same job: the session is already ours. */
  | "reentrant"
  /** The previous session never closed: its content was quarantined and removed. */
  | "recovered"
  /** Another live runner holds the root: do not touch it, fall back to hosted. */
  | "busy";

export interface OpenResult {
  outcome: OpenOutcome;
  detail: string;
  /** Entries moved aside and deleted on recovery. */
  quarantined: string[];
  /** Entries that could not be moved because they are host mount points (EBUSY/EXDEV), kept in place. */
  kept?: string[];
}

function rootEntries(root: string): string[] {
  try {
    return fs.readdirSync(root).filter((name) => name !== STATE_DIR && name !== CLEAN_MARKER);
  } catch {
    return [];
  }
}

function sameJob(a: SessionIdentity, b: SessionIdentity): boolean {
  return Boolean(a.runId) && a.runner === b.runner && a.runId === b.runId && a.runAttempt === b.runAttempt && a.job === b.job;
}

/**
 * Normalize ephemeral JIT runner names (`<slot>-jit-<hex>`) to their owning
 * runner slot (`<slot>`). A JIT slot runs strictly one container at a time, so
 * a new JIT runner on the same slot cannot race with an earlier JIT container
 * from that slot; its unclosed session must be recovered immediately instead of
 * wedging the slot as "busy" for STALE_SESSION_MS (setup-soldr#758).
 */
export function runnerSlot(runner: string): string {
  return runner.replace(/-jit-[0-9a-f]+$/i, "");
}

const QUARANTINE_REMOVE_BUDGET_MS = 10_000;

/** Parse mount points from Linux `/proc/self/mountinfo` (empty on non-Linux). */
export function parseMountInfo(content: string): string[] {
  const mounts: string[] = [];
  for (const line of content.split("\n")) {
    if (!line) continue;
    const fields = line.split(" ");
    if (fields.length < 5) continue;
    const unescaped = fields[4]!.replace(/\\([0-7]{3})/g, (_, oct: string) =>
      String.fromCharCode(Number.parseInt(oct, 8)),
    );
    mounts.push(path.resolve(unescaped));
  }
  return mounts;
}

function defaultMountPoints(): readonly string[] {
  if (process.platform !== "linux") return [];
  try {
    return parseMountInfo(fs.readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    return [];
  }
}

function realOrResolved(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isStrictDescendant(parent: string, child: string): boolean {
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.startsWith(prefix);
}

function hasNestedMount(dir: string, mounts: readonly string[]): boolean {
  return mounts.some((m) => isStrictDescendant(dir, m));
}

/**
 * True when `entry` holds nothing of its own: it is a host mount point, or a
 * real directory on the way to one with nothing else in it. A host binds shared
 * caches into an empty root, which creates those directories before the job.
 */
function isMountScaffolding(entry: string, mounts: readonly string[]): boolean {
  if (mounts.includes(entry)) return true;
  if (!hasNestedMount(entry, mounts)) return false;
  try {
    if (!fs.lstatSync(entry).isDirectory()) return false;
    return fs.readdirSync(entry).every((child) => isMountScaffolding(path.join(entry, child), mounts));
  } catch {
    return false;
  }
}

type QuarantineOutcome =
  | { kind: "moved" | "left-in-place" }
  | { kind: "retained-trash"; code: "EACCES" | "EPERM" };

function quarantineEntry(
  rootResolved: string,
  relPath: string,
  quarantineDir: string,
  mounts: readonly string[],
  rename: (from: string, to: string) => void,
  kept: string[],
): QuarantineOutcome {
  const src = path.join(rootResolved, relPath);
  if (mounts.includes(src)) {
    kept.push(relPath);
    return { kind: "left-in-place" };
  }
  if (hasNestedMount(src, mounts)) {
    let movedAny = false;
    let children: string[];
    try {
      children = fs.readdirSync(src);
    } catch {
      return { kind: "left-in-place" };
    }
    for (const child of children) {
      const childRel = path.join(relPath, child);
      if (quarantineEntry(rootResolved, childRel, quarantineDir, mounts, rename, kept).kind === "moved") {
        movedAny = true;
      }
    }
    return { kind: movedAny ? "moved" : "left-in-place" };
  }
  const dst = path.join(quarantineDir, relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    rename(src, dst);
    return { kind: "moved" };
  } catch (err) {
    // A host-managed mount point (gh-runner overlays the toolchain CAS on
    // <root>/rustup) cannot be renamed. Its content belongs to the host,
    // which verifies it, so keep it rather than abort the recovery and
    // leave the stale session wedging every later job.
    const code = (err as NodeJS.ErrnoException).code;
    // Linux requires write access to a directory when changing its parent.
    // A foreign-owned .trash contains only discarded data and can stay put.
    if (relPath === ".trash" && (code === "EACCES" || code === "EPERM")) {
      return { kind: "retained-trash", code };
    }
    if (code !== "EBUSY" && code !== "EXDEV") throw err;
    kept.push(relPath);
    return { kind: "left-in-place" };
  }
}

function removePathBounded(target: string, remainingMs: number): boolean {
  if (remainingMs <= 0) return false;
  if (process.platform === "win32") {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
  const args = process.platform === "linux" ? ["-rf", "--one-file-system", target] : ["-rf", target];
  const res = spawnSync("rm", args, { stdio: "ignore", timeout: remainingMs });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT") return false;
    if (code === "ENOENT") {
      try {
        fs.rmSync(target, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
  return res.status === 0;
}

/**
 * Remove a quarantined tree without crossing a nested mount point (including
 * leftover quarantines created before mount-aware recovery) and without
 * blocking job startup past `deadlineMs` (setup-soldr#755).
 */
function removeQuarantineTree(
  dir: string,
  mounts: readonly string[],
  now: () => number,
  deadlineMs: number,
  removePath: (target: string, remainingMs: number) => boolean = removePathBounded,
): boolean {
  const resolved = realOrResolved(dir);
  if (mounts.includes(resolved)) return false;
  if (deadlineMs - now() <= 0) return false;
  if (hasNestedMount(resolved, mounts)) {
    let entries: string[];
    try {
      entries = fs.readdirSync(resolved);
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (deadlineMs - now() <= 0) return false;
      removeQuarantineTree(path.join(resolved, entry), mounts, now, deadlineMs, removePath);
    }
    return false;
  }
  return removePath(resolved, deadlineMs - now());
}

export interface OpenPersistentSessionOptions {
  now?: () => number;
  /** Boot-scoped checkpoint ID (corresponds to SETUP_SOLDR_PERSISTENT_CHECKPOINT=boot). */
  bootId?: () => string;
  /** Unconditional Linux kernel boot UUID for cross-boot session invalidation. */
  linuxBootId?: () => string;
  rename?: (from: string, to: string) => void;
  mountPoints?: () => readonly string[];
  removeBudgetMs?: number;
  removePath?: (target: string, remainingMs: number) => boolean;
  probeHolderLock?: (lockPath: string) => HolderLockState;
  findWorker?: () => AncestorWorker | null;
  pidNs?: () => string;
  isWorkerAlive?: (pid: number, startTicks: string, pidNs: string) => boolean;
  readReapedTombstone?: (stateDir: string, previous: SessionRecord) => boolean;
}

/**
 * Open a session on `root`. Removes the clean marker (durably) before any
 * content is touched, so a crash from here on leaves the root marked unclean.
 */
export function openPersistentSession(
  root: string,
  identity: SessionIdentity,
  opts: OpenPersistentSessionOptions = {},
): OpenResult {
  const now = opts.now ?? Date.now;
  const rename = opts.rename ?? fs.renameSync;
  const removeBudgetMs = opts.removeBudgetMs ?? QUARANTINE_REMOVE_BUDGET_MS;
  const removePath = opts.removePath ?? removePathBounded;
  fs.mkdirSync(root, { recursive: true });
  fs.accessSync(root, fs.constants.W_OK);
  const stateDir = path.join(root, STATE_DIR);
  return withSessionLock(stateDir, () => {
    const resolvedRoot = realOrResolved(root);
    const mounts = (opts.mountPoints ?? defaultMountPoints)().map((m) => path.resolve(m));
    const rootMounts = mounts.filter((m) => isStrictDescendant(resolvedRoot, m));
    const sessionPath = path.join(stateDir, SESSION_FILE);
    const cleanPath = path.join(root, CLEAN_MARKER);
    const bootMarkerPath = path.join(stateDir, BOOT_MARKER);
    const reapedPath = path.join(stateDir, REAPED_FILE);
    const previous = readJson<SessionRecord>(sessionPath);
    const checkpointId = (opts.bootId ?? checkpointBootId)();
    const currentBootId = opts.linuxBootId ? opts.linuxBootId() : opts.bootId ? opts.bootId() : readLinuxBootId();
    const currentWorker = (opts.findWorker ?? findAncestorWorker)();
    const currentPidNs = opts.pidNs ? opts.pidNs() : (currentWorker?.pidNs ?? readPidNamespace());
    const checkHolderLock = opts.probeHolderLock ?? probeHolderLock;
    const checkWorkerAlive = opts.isWorkerAlive ?? isWorkerAlive;
    const checkReaped = opts.readReapedTombstone ?? readReapedTombstone;
    const bootMarker = readJson<{ schema: number; bootId: string; openedAt: string; pid: number }>(bootMarkerPath);
    const sessionClosed = Boolean(
      previous &&
        bootMarker?.schema === 1 &&
        bootMarker.openedAt === previous.openedAt &&
        bootMarker.pid === previous.pid,
    );
    const wasClean =
      fs.existsSync(cleanPath) || (checkpointId !== "" && sessionClosed && bootMarker!.bootId === checkpointId);
    const entries = rootEntries(root);

    let outcome: OpenOutcome;
    let detail: string;
    const quarantined: string[] = [];
    const kept: string[] = [];
    const removeDeadlineMs = now() + removeBudgetMs;
    let deferredCleanup = false;

    if (wasClean) {
      outcome = entries.length === 0 ? "fresh" : "clean";
      detail = previous ? `last closed by ${previous.runner || "?"} run ${previous.runId || "?"}` : "clean marker present";
    } else if (entries.length === 0) {
      outcome = "fresh";
      detail = "empty root";
    } else if (!previous && entries.every((name) => isMountScaffolding(path.join(resolvedRoot, name), rootMounts))) {
      outcome = "fresh";
      detail = "only host mount points";
    } else if (sessionClosed) {
      outcome = "recovered";
      detail = "previous boot checkpoint is ineligible";
    } else if (!previous) {
      outcome = "recovered";
      detail = "content without a clean marker";
    } else {
      // Liveness-first decision order when the previous session never closed:
      // 1. Same job -> reentrant.
      if (sameJob(previous, identity)) {
        return { outcome: "reentrant", detail: "session already open in this job", quarantined };
      }

      let decidedDetail: string | null = null;

      // 2. Host-reaped tombstone -> recovered (0 ms).
      if (checkReaped(stateDir, previous)) {
        decidedDetail = `session of ${previous.runner || "?"} run ${previous.runId || "?"} (opened ${previous.openedAt}) reaped by host`;
      }

      // 3. Host reboot (unconditional Linux boot_id mismatch) -> recovered (0 ms).
      if (decidedDetail === null && previous.bootId && currentBootId && previous.bootId !== currentBootId) {
        decidedDetail = `session of ${previous.runner || "?"} run ${previous.runId || "?"} was from a previous boot (${previous.bootId})`;
      }

      // 4. Kernel flock holder-lock / holder-id proof (runs before slot-name matching!).
      let holderLockDecided = false;
      if (decidedDetail === null) {
        if (previous.holderId && identity.holderId && previous.holderId === identity.holderId) {
          holderLockDecided = true;
          decidedDetail = `session of ${previous.runner || "?"} run ${previous.runId || "?"} (same holder ${previous.holderId}) never closed`;
        } else if (previous.holderLock) {
          const lockState = checkHolderLock(previous.holderLock);
          if (lockState === "held") {
            return {
              outcome: "busy",
              detail: `open session held by live holder lock ${previous.holderLock} (${previous.runner || "?"} run ${previous.runId || "?"})`,
              quarantined,
            };
          }
          if (lockState === "free" || lockState === "missing") {
            holderLockDecided = true;
            if (lockState === "free") {
              try {
                fs.unlinkSync(previous.holderLock);
              } catch {
                // Best-effort cleanup of dead lockfile.
              }
            }
            decidedDetail = `session of ${previous.runner || "?"} run ${previous.runId || "?"} (holder lock ${lockState}) never closed`;
          }
        }
      }

      // 5. Ancestor worker PID liveness (Linux fallback when no holder lock decided).
      if (decidedDetail === null && !holderLockDecided) {
        const sameWorker =
          currentWorker !== null &&
          previous.workerPid === currentWorker.pid &&
          previous.workerStartTicks === currentWorker.startTicks;
        if (
          !sameWorker &&
          previous.workerPid !== undefined &&
          previous.workerStartTicks &&
          previous.pidNs &&
          currentPidNs &&
          previous.pidNs === currentPidNs &&
          previous.bootId &&
          currentBootId &&
          previous.bootId === currentBootId
        ) {
          if (checkWorkerAlive(previous.workerPid, previous.workerStartTicks, previous.pidNs)) {
            return {
              outcome: "busy",
              detail: `open session held by live worker pid ${previous.workerPid} (${previous.runner || "?"} run ${previous.runId || "?"})`,
              quarantined,
            };
          }
          decidedDetail = `session of ${previous.runner || "?"} run ${previous.runId || "?"} (worker pid ${previous.workerPid} exited) never closed`;
        }
      }

      // 6. Canonical slot match fallback.
      const prevSlot = (previous.slot ?? "").trim() || runnerSlot(previous.runner);
      const currSlot = (identity.slot ?? "").trim() || runnerSlot(identity.runner);
      if (decidedDetail === null && prevSlot && currSlot && prevSlot === currSlot) {
        decidedDetail = `session of ${previous.runner || "?"} run ${previous.runId || "?"} (opened ${previous.openedAt}) never closed`;
      }

      // 7. Wall-clock TTL fallback clamped for backward clock skew.
      if (decidedDetail === null) {
        const openedMs = Date.parse(previous.openedAt);
        const age = now() - openedMs;
        if (
          Boolean(prevSlot || previous.runner) &&
          Boolean(currSlot || identity.runner) &&
          age >= -BACKWARD_SKEW_TOLERANCE_MS &&
          age < STALE_SESSION_MS
        ) {
          return {
            outcome: "busy",
            detail: `open session held by runner ${previous.runner} run ${previous.runId}`,
            quarantined,
          };
        }
        decidedDetail = `session of ${previous.runner || "?"} run ${previous.runId || "?"} (opened ${previous.openedAt}) never closed`;
      }

      outcome = "recovered";
      detail = decidedDetail;
    }

    if (outcome === "recovered") {
      const quarantine = path.join(stateDir, `quarantine-${now()}-${process.pid}`);
      fs.mkdirSync(quarantine, { recursive: true });
      for (const name of entries) {
        const entry = quarantineEntry(resolvedRoot, name, quarantine, rootMounts, rename, kept);
        if (entry.kind === "moved") quarantined.push(name);
        if (entry.kind === "retained-trash") {
          detail += `; retained discardable .trash after quarantine rename failed with ${entry.code}`;
        }
      }
      fsyncDir(root);
      if (!removeQuarantineTree(quarantine, rootMounts, now, removeDeadlineMs, removePath)) {
        deferredCleanup = true;
      }
      if (kept.length > 0) detail += `; kept host mount point(s) ${kept.join(", ")}`;
    }

    // Remove leftovers of quarantines that a crash interrupted, respecting
    // nested mount points and the shared wall-clock budget (setup-soldr#755).
    try {
      for (const name of fs.readdirSync(stateDir)) {
        if (!name.startsWith("quarantine-")) continue;
        if (!removeQuarantineTree(path.join(stateDir, name), rootMounts, now, removeDeadlineMs, removePath)) {
          deferredCleanup = true;
        }
      }
    } catch {
      // stateDir may not exist yet.
    }
    if (deferredCleanup) detail += "; deferred remaining quarantine cleanup";

    const effectiveSlot = (identity.slot ?? "").trim() || runnerSlot(identity.runner);
    const record: SessionRecord = {
      schema: 1,
      runner: identity.runner,
      runId: identity.runId,
      runAttempt: identity.runAttempt,
      job: identity.job,
      ...(effectiveSlot ? { slot: effectiveSlot } : {}),
      ...(identity.holderId ? { holderId: identity.holderId } : {}),
      ...(identity.holderLock ? { holderLock: identity.holderLock } : {}),
      pid: process.pid,
      openedAt: new Date(now()).toISOString(),
      ...(currentBootId ? { bootId: currentBootId } : {}),
      ...(currentWorker ? { workerPid: currentWorker.pid, workerStartTicks: currentWorker.startTicks } : {}),
      ...(currentPidNs ? { pidNs: currentPidNs } : {}),
    };
    unlinkDurable(cleanPath);
    unlinkDurable(bootMarkerPath);
    unlinkDurable(reapedPath);
    writeFileAtomic(sessionPath, `${JSON.stringify(record)}\n`);
    return kept.length > 0 ? { outcome, detail, quarantined, kept } : { outcome, detail, quarantined };
  });
}

/**
 * Close the session after all writers have stopped and setup has completed.
 * A boot-scoped checkpoint deliberately becomes invalid after a reboot.
 */
export function closePersistentSession(
  root: string,
  opts: { sync?: (dir: string) => void; now?: () => number; bootId?: () => string } = {},
): void {
  const stateDir = path.join(root, STATE_DIR);
  withSessionLock(stateDir, () => {
    const bootId = (opts.bootId ?? checkpointBootId)();
    const marker = { schema: 1, closedAt: new Date((opts.now ?? Date.now)()).toISOString() };
    if (bootId) {
      const session = readJson<SessionRecord>(path.join(stateDir, SESSION_FILE));
      if (!session) throw new Error("persistent session record is missing");
      const checkpoint = { ...marker, bootId, openedAt: session.openedAt, pid: session.pid };
      writeFileAtomic(path.join(stateDir, BOOT_MARKER), `${JSON.stringify(checkpoint)}\n`);
      return;
    }
    (opts.sync ?? syncFilesystem)(root);
    writeFileAtomic(path.join(root, CLEAN_MARKER), `${JSON.stringify(marker)}\n`);
  });
}

// ---------------------------------------------------------------------------
// Gates read by every cache layer
// ---------------------------------------------------------------------------

/** The active persistent root for this job, or "" (read from the exported env). */
export function activePersistentRoot(env: Record<string, string | undefined> = process.env): string {
  return (env[PERSISTENT_ROOT_ENV] ?? "").trim();
}

const loggedBypass = new Set<string>();

/**
 * THE restore gate. True when `layer` must not touch the GitHub Actions
 * cache (or S3) because its files persist on this runner. Logs one line per
 * layer.
 */
export function remoteCacheBypassed(
  layer: string,
  log: (msg: string) => void = console.log,
  env: Record<string, string | undefined> = process.env,
  opts: { seedFromActions?: boolean } = {},
): boolean {
  const root = activePersistentRoot(env);
  if (!root) return false;
  if (opts.seedFromActions) {
    // #691: the layer is cold on this root (new, evicted or quarantined), so
    // read it once from the Actions cache, the way the cook base layer does
    // (#675). Read-only: allowCacheSave still refuses every save on a root.
    if (!loggedBypass.has(`seed:${layer}`)) {
      loggedBypass.add(`seed:${layer}`);
      log(`${layer}: persistent-root ${root} is cold; seeding read-only from the GitHub Actions cache (#691)`);
    }
    return false;
  }
  if (!loggedBypass.has(layer)) {
    loggedBypass.add(layer);
    log(`${layer}: GitHub Actions cache skipped: persistent-root ${root}`);
  }
  return true;
}

/**
 * #691: a persistent layer is cold when its directory is missing or empty:
 * a new root, an evicted one, or one whose content was quarantined because
 * its last session never closed (no `.clean`). A cold layer may be seeded
 * read-only from the Actions cache; a warm one never leaves the runner.
 */
export function persistentLayerCold(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return true;
  }
}

/** Entries of a zccache dir that are bookkeeping, not compiled artifacts. */
const ZCCACHE_TOP_BOOKKEEPING = new Set(["logs", "history"]);
const ZCCACHE_FILE_BOOKKEEPING = new Set(["image-source", ".writer.lock", ".last-active"]);

/**
 * #691 / gh-runner#75: the zccache layer of a root is cold when it holds no
 * artifact, not merely when its directory is empty. A store the soldr
 * broker swept after its daemon exited leaves `logs/`, `history/` and
 * `daemon-state/<route>/image-source` behind; read as "non-empty", that
 * root was warm forever and never seeded, while every compile missed.
 * Stops at the first artifact, so a warm store costs one short walk.
 */
export function zccacheStoreCold(dir: string): boolean {
  const walk = (current: string, top: boolean): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (top && ZCCACHE_TOP_BOOKKEEPING.has(entry.name)) continue;
      if (entry.isDirectory()) {
        if (walk(path.join(current, entry.name), false)) return true;
      } else if (!ZCCACHE_FILE_BOOKKEEPING.has(entry.name)) {
        return true;
      }
    }
    return false;
  };
  return !walk(dir, true);
}

/**
 * gh-runner#75: opt-in for seeding a cold root's zccache store from a hosted
 * run's entry. A zccache hit needs the same daemon route and the same
 * absolute workspace and CARGO_HOME paths as the run that wrote the store;
 * only a host that runs jobs at hosted-identical paths should set it.
 */
export const ZCCACHE_SEED_ENV = "SETUP_SOLDR_ZCCACHE_SEED";

export function zccacheSeedEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return envFlag(EnvKey.SETUP_SOLDR_ZCCACHE_SEED, false, env);
}

/** RUNNER_TEMP of a GitHub-hosted runner of this OS. */
export function hostedRunnerTemp(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "D:\\a\\_temp";
  if (platform === "darwin") return "/Users/runner/work/_temp";
  return "/home/runner/work/_temp";
}

export interface HostedSeedPaths {
  /** The path a GitHub-hosted run saved: it keys the cache entry's version. */
  versionPath: string;
  /** Where that entry's archive extracts on this runner. */
  landingPath: string;
}

/**
 * #691 / gh-runner#75: `@actions/cache` hashes the literal `paths` into the
 * entry version, so a cold root asking for its own archive path
 * (`<root>/setup-soldr-soldr/cache/zccache.tar.zst`) never matched the
 * entry a hosted run saved as `<RUNNER_TEMP>/setup-soldr-soldr/...`, even
 * with the exact key ("no match"). A root lays out its state under the root
 * as a hosted run does under RUNNER_TEMP, so the hosted path is the same
 * relative path under the hosted RUNNER_TEMP. The archive's members are
 * relative to the hosted GITHUB_WORKSPACE (`<work>/<repo>/<repo>`) and
 * extract relative to this runner's workspace. Null when `archivePath` is
 * not under the root or the repository is unknown.
 */
export function hostedSeedPaths(opts: {
  archivePath: string;
  persistentRoot: string;
  workspace: string;
  repository: string;
  platform?: NodeJS.Platform;
}): HostedSeedPaths | null {
  const rel = path.relative(opts.persistentRoot, opts.archivePath);
  const repo = opts.repository.split("/").pop() ?? "";
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !repo || !opts.workspace) return null;
  const platform = opts.platform ?? process.platform;
  const p = platform === "win32" ? path.win32 : path.posix;
  const temp = hostedRunnerTemp(platform);
  const versionPath = p.join(temp, ...rel.split(path.sep));
  const hostedWorkspace = p.join(p.dirname(temp), repo, repo);
  const member = p.relative(hostedWorkspace, versionPath);
  return { versionPath, landingPath: path.resolve(opts.workspace, ...member.split(p.sep)) };
}

/** Move a seeded archive into place; the two may sit on different mounts. */
export function moveSeededArchive(from: string, to: string): void {
  if (path.resolve(from) === path.resolve(to)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    fs.copyFileSync(from, to);
    fs.rmSync(from, { force: true });
  }
}

/** Test hook. */
export function resetPersistentRootLogForTest(): void {
  loggedBypass.clear();
}

/** Where each piece of state lives under a persistent root. */
export interface PersistentLayout {
  cacheDir: string;
  rustupHome: string;
  cargoHome: string;
}

export function persistentLayout(root: string): PersistentLayout {
  return {
    cacheDir: path.join(root, "setup-soldr"),
    rustupHome: path.join(root, "rustup"),
    cargoHome: path.join(root, "cargo"),
  };
}

// ---------------------------------------------------------------------------
// Ledger history: lets a hit report the time its last miss cost
// ---------------------------------------------------------------------------

export interface LedgerHistoryEntry {
  at: string;
  runId: string;
  layers: Array<{ layer: string; status: string; durationMs: number | null }>;
}

export function readLedgerHistory(root: string): LedgerHistoryEntry[] {
  const parsed = readJson<{ entries?: LedgerHistoryEntry[] }>(path.join(root, STATE_DIR, LEDGER_FILE));
  return Array.isArray(parsed?.entries) ? parsed!.entries : [];
}

export function appendLedgerHistory(root: string, entry: LedgerHistoryEntry): void {
  const entries = [...readLedgerHistory(root), entry].slice(-LEDGER_HISTORY_LIMIT);
  writeFileAtomic(path.join(root, STATE_DIR, LEDGER_FILE), `${JSON.stringify({ schema: 1, entries })}\n`);
}

/** Duration of the most recent miss of `layer`, the cost a hit avoided. */
export function lastMissDurationMs(history: readonly LedgerHistoryEntry[], layer: string): number | null {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const hit = history[i]!.layers.find((l) => l.layer === layer && l.status === "miss" && typeof l.durationMs === "number");
    if (hit) return hit.durationMs;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Job entry point used by main
// ---------------------------------------------------------------------------

export interface FallbackEvent {
  schema: 1;
  at: string;
  outcome: "busy" | "unusable";
  root: string;
  detail: string;
  runner: string;
  slot: string;
  runId: string;
  job: string;
}

/**
 * Emit structured fallback telemetry and append a JSONL event to
 * `SETUP_SOLDR_FALLBACK_LOG` (when set and writable) so host monitoring can
 * count and alarm on every persistent-root fallback (setup-soldr#762).
 */
export function recordFallbackEvent(
  event: Omit<FallbackEvent, "schema" | "at"> & { at?: string },
  env: Record<string, string | undefined>,
  log: (msg: string) => void,
): FallbackEvent {
  const full: FallbackEvent = {
    schema: 1,
    at: event.at ?? new Date().toISOString(),
    outcome: event.outcome,
    root: event.root,
    detail: event.detail,
    runner: event.runner,
    slot: event.slot,
    runId: event.runId,
    job: event.job,
  };
  log(
    `setup-soldr: persistent-root-fallback outcome=${full.outcome} root=${full.root} runner=${full.runner || "-"} slot=${full.slot || "-"} detail=${full.detail}`,
  );
  const logPath = (env[PERSISTENT_FALLBACK_LOG_ENV] ?? "").trim();
  if (logPath) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(logPath, `${JSON.stringify(full)}\n`, "utf8");
    } catch {
      // Telemetry write must never mask the fallback or crash on an unwritable path.
    }
  }
  return full;
}

function isPersistentFailClosed(env: Record<string, string | undefined>, choice: PersistentRootChoice): boolean {
  const parsed = envFlagOptional(EnvKey.SETUP_SOLDR_PERSISTENT_FAIL_CLOSED, env);
  if (parsed !== undefined) return parsed;
  if (isExtendedFalsyFlag(getEnv(EnvKey.SETUP_SOLDR_PERSISTENT_FAIL_CLOSED, env))) return false;
  return choice.failClosed === true;
}

export interface PreparedPersistentRoot {
  root: string | null;
  choice: PersistentRootChoice;
  session: OpenResult | null;
}

/**
 * Resolve the input and open the session. By default, failures degrade to the
 * hosted profile with structured telemetry and a warning; when fail-closed mode
 * is enabled (`SETUP_SOLDR_PERSISTENT_FAIL_CLOSED` or `descriptor.failClosed`),
 * `busy` and `unusable` throw loudly instead of silently degrading.
 */
export function preparePersistentRoot(opts: {
  input: string;
  env: Record<string, string | undefined>;
  dryRun: boolean;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  choose?: (o: ChoosePersistentRootOptions) => PersistentRootChoice;
  /** forge-ci/setup-soldr#713: a set scope gets its own `scopes/<id>/` root. */
  scope?: string;
}): PreparedPersistentRoot {
  const chosen = (opts.choose ?? choosePersistentRoot)({ input: opts.input, env: opts.env });
  const choice = chosen.root && opts.scope ? { ...chosen, root: scopeRoot(chosen.root, opts.scope), reason: `${chosen.reason}, scope ${opts.scope}` } : chosen;
  if (!choice.root) {
    if (choice.warning) opts.warn(choice.warning);
    else if ((opts.input ?? "").trim()) opts.log(`persistent-root: off (${choice.reason})`);
    return { root: null, choice, session: null };
  }
  if (opts.dryRun) return { root: choice.root, choice, session: null };
  const id = sessionIdentity(opts.env);
  const failClosed = isPersistentFailClosed(opts.env, choice);
  let session: OpenResult;
  try {
    session = openPersistentSession(choice.root, id);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    recordFallbackEvent(
      {
        outcome: "unusable",
        root: choice.root,
        detail,
        runner: id.runner,
        slot: id.slot ?? "",
        runId: id.runId,
        job: id.job,
      },
      opts.env,
      opts.log,
    );
    if (failClosed) {
      throw new Error(
        `setup-soldr: persistent-root ${choice.root} unusable (${detail}); fail-closed mode is enabled (${PERSISTENT_FAIL_CLOSED_ENV} or descriptor.failClosed), refusing fallback to GitHub Actions cache`,
        { cause: err },
      );
    }
    opts.warn(`setup-soldr: persistent-root ${choice.root} unusable (${detail}); using the GitHub Actions cache`);
    return { root: null, choice, session: null };
  }
  if (session.outcome === "busy") {
    recordFallbackEvent(
      {
        outcome: "busy",
        root: choice.root,
        detail: session.detail,
        runner: id.runner,
        slot: id.slot ?? "",
        runId: id.runId,
        job: id.job,
      },
      opts.env,
      opts.log,
    );
    if (failClosed) {
      throw new Error(
        `setup-soldr: persistent-root ${choice.root} is busy (${session.detail}); fail-closed mode is enabled (${PERSISTENT_FAIL_CLOSED_ENV} or descriptor.failClosed), refusing fallback to GitHub Actions cache`,
      );
    }
    opts.warn(`setup-soldr: persistent-root ${choice.root} is in use (${session.detail}); using the GitHub Actions cache for this job`);
    return { root: null, choice, session };
  }
  if (session.outcome === "recovered") {
    opts.warn(`setup-soldr: persistent-root ${choice.root}: ${session.detail}; removed ${session.quarantined.join(", ")} and starting cold`);
  }
  opts.log(`persistent-root: ${choice.root} from ${choice.reason}; session ${session.outcome} (${session.detail})`);
  return { root: choice.root, choice, session };
}
