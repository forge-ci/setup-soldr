/**
 * Git-DAG cache snapshot remote integration (`soldr cache snapshot restore|capture --remote <url> --json`).
 *
 * Coordinates with forge-ci/soldr#4708 / #4717 / #4259:
 * - Forge-CI-first auto-discovery: on forge-ci nodes (`FORGE_CACHE_MODE=node` or
 *   `FORGE_NODE_CACHE=1`), automatically discovers `FORGE_SNAPSHOT_REMOTE` (or
 *   `FORGE_SNAPSHOT_DIR` as `file://<dir>`, or `SOLDR_SNAPSHOT_REMOTE`).
 * - Hosted-runner / fork-PR fallback: stays inert unless explicitly configured,
 *   and any remote miss, unreachable mirror, or transient capture error is
 *   non-fatal so builds fall back cleanly to legacy cache tiers.
 * - Warm hit short-circuiting: when pre-build snapshot restore hydrates the
 *   embedded compiler store, legacy build-cache tiers (fleet, S3, Actions) are
 *   skipped to avoid redundant multi-archive roundtrips.
 */
import { OptionalAttemptBudget } from "./optional-attempt.js";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export type SnapshotMode = "auto" | "true" | "false";
export type SnapshotRemoteSource = "input" | "forge-env" | "soldr-env" | "none";
export type SnapshotRestoreStatus = "hit" | "miss" | "skipped" | "error" | "disabled";
export type SnapshotCaptureStatus = "captured" | "skipped" | "error" | "disabled";

/** Prefix placed on `build-cache` matchedKey when a snapshot restore satisfied it. */
export const SNAPSHOT_KEY_PREFIX = "snapshot:";

const DEFAULT_TIMEOUT_MS = 120_000;

export interface SnapshotRemoteConfig {
  remoteUrl: string;
  redactedUrl: string;
  source: SnapshotRemoteSource;
  restoreMode: SnapshotMode;
  captureMode: SnapshotMode;
  restoreEnabled: boolean;
  disabledReason: string;
  token: string;
}

export interface ResolveSnapshotRemoteOptions {
  snapshotRemote: string | undefined;
  snapshotRestore: string | undefined;
  snapshotCapture: string | undefined;
  cacheEnabled: boolean;
  soldrEnabled: boolean;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}

export interface SnapshotExecOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface SnapshotExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SnapshotExecFn = (
  soldrPath: string,
  argv: string[],
  options: SnapshotExecOptions,
) => Promise<SnapshotExecResult>;

export interface SnapshotRestoreOptions {
  soldrPath: string;
  remoteUrl: string;
  workspace: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  budget?: OptionalAttemptBudget;
  setSecret?: (value: string) => void;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  execSoldr?: SnapshotExecFn;
}

export interface SnapshotRestoreResult {
  attempted: boolean;
  hit: boolean;
  status: SnapshotRestoreStatus;
  remoteUrl: string;
  keyId: string;
  matchedKey: string;
  compatKey: string;
  matchKind: string;
  ancestorDistance: number | null;
  zccacheSeed: string;
  filesMaterialized: number;
  filesReflinked: number;
  filesCopied: number;
  elapsedMs: number;
  degraded: boolean;
  reason: string;
}

export interface SnapshotCaptureDecisionOptions {
  mode: SnapshotMode;
  remoteUrl: string;
  cacheEnabled: boolean;
  soldrEnabled: boolean;
  jobSucceeded: boolean;
  env?: NodeJS.ProcessEnv;
  defaultBranch?: string;
  isForkPr?: boolean;
}

export interface SnapshotCaptureDecision {
  capture: boolean;
  mode: SnapshotMode;
  reason: string;
}

export interface SnapshotCaptureOptions {
  soldrPath: string;
  remoteUrl: string;
  workspace: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  setSecret?: (value: string) => void;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  execSoldr?: SnapshotExecFn;
}

export interface SnapshotCaptureResult {
  attempted: boolean;
  captured: boolean;
  status: SnapshotCaptureStatus;
  remoteUrl: string;
  publishedUrl: string;
  keyId: string;
  compatKey: string;
  archiveBytes: number | null;
  baseBytes: number | null;
  zccacheEntries: number | null;
  zccacheOutputs: number | null;
  elapsedMs: number;
  degraded: boolean;
  reason: string;
}

export interface SnapshotLegacyLayerInputs {
  fleetCache: boolean;
  s3Cache: boolean;
  actionsBuildCache: boolean;
}

export interface SnapshotLegacyLayerPlan {
  shortCircuited: boolean;
  runFleetBuildCache: boolean;
  runS3BuildCache: boolean;
  runActionsBuildCache: boolean;
}

export interface SnapshotStatePayload {
  remoteUrl: string;
  captureMode: SnapshotMode;
  restoreStatus: SnapshotRestoreStatus;
  restoreHit: boolean;
  restoreKeyId: string;
}

const defaultLog = (message: string): void => console.log(message);

function isTruthyFlag(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function isFalsyFlag(raw: string | undefined): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  return value === "0" || value === "false" || value === "no" || value === "off";
}

/** True when the runner advertises forge-ci node cache mode. */
export function isForgeNodeEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = (env["FORGE_CACHE_MODE"] ?? "").trim().toLowerCase();
  if (mode === "node") return true;
  if (mode === "hosted" || mode === "off" || mode === "none") return false;
  return env["FORGE_NODE_CACHE"] === "1";
}

function isExplicitHostedEnv(env: NodeJS.ProcessEnv): boolean {
  const mode = (env["FORGE_CACHE_MODE"] ?? "").trim().toLowerCase();
  return mode === "hosted" || mode === "off" || mode === "none";
}

/** Parse `snapshot-restore` / `snapshot-capture` mode (`auto | true | false`). */
export function parseSnapshotMode(
  raw: string | undefined,
  inputName: string,
  defaultMode: SnapshotMode = "auto",
): SnapshotMode {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return defaultMode;
  if (value === "auto") return "auto";
  if (["1", "true", "yes", "on"].includes(value)) return "true";
  if (["0", "false", "no", "off"].includes(value)) return "false";
  throw new Error(`${inputName} must be one of auto, true, false (got '${raw}')`);
}

/** Mask embedded `user:pass@` credentials in HTTP(S) snapshot remote URLs. */
export function redactSnapshotRemoteUrl(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (!trimmed || trimmed.startsWith("file://")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      return `${parsed.protocol}//***@${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return trimmed;
  } catch {
    return trimmed.replace(/\/\/[^/@]+@/, "//***@");
  }
}

function parseFileRemotePath(remoteUrl: string): string | null {
  if (!remoteUrl.startsWith("file://")) return null;
  const rest = remoteUrl.slice("file://".length);
  const trimmed = rest.startsWith("localhost/") ? rest.slice("localhost".length) : rest;
  return trimmed.length > 0 ? trimmed : null;
}

function validateSnapshotRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "empty remote URL";
  if (trimmed.startsWith("file://")) {
    return parseFileRemotePath(trimmed) ? null : `empty file:// remote URL: ${trimmed}`;
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return `snapshot remote URL missing host: ${redactSnapshotRemoteUrl(trimmed)}`;
      return null;
    } catch {
      return `invalid snapshot remote URL: ${redactSnapshotRemoteUrl(trimmed)}`;
    }
  }
  return `unsupported snapshot remote URL scheme (expected http://, https://, or file://): ${redactSnapshotRemoteUrl(trimmed)}`;
}

/** Resolve snapshot remote URL and restore/capture modes using forge-ci-first precedence. */
export function resolveSnapshotRemoteConfig(opts: ResolveSnapshotRemoteOptions): SnapshotRemoteConfig {
  const env = opts.env ?? process.env;
  const warn = opts.warn ?? defaultLog;
  const token = (env["SOLDR_SNAPSHOT_REMOTE_TOKEN"] ?? "").trim();

  let restoreMode: SnapshotMode = "auto";
  try {
    restoreMode = parseSnapshotMode(opts.snapshotRestore, "snapshot-restore", "auto");
  } catch (error) {
    warn(`snapshot-remote: ${error instanceof Error ? error.message : String(error)}; defaulting to auto`);
  }

  let captureMode: SnapshotMode = "auto";
  try {
    captureMode = parseSnapshotMode(opts.snapshotCapture, "snapshot-capture", "auto");
  } catch (error) {
    warn(`snapshot-remote: ${error instanceof Error ? error.message : String(error)}; defaulting to auto`);
  }

  const forgeNode = isForgeNodeEnv(env);
  const explicitInput = (opts.snapshotRemote ?? "").trim();
  let candidateUrl = "";
  let source: SnapshotRemoteSource = "none";

  if (explicitInput) {
    candidateUrl = explicitInput;
    source = "input";
  } else if (forgeNode) {
    const forgeUrl = (env["FORGE_SNAPSHOT_REMOTE"] ?? "").trim();
    const forgeDir = (env["FORGE_SNAPSHOT_DIR"] ?? "").trim();
    const soldrUrl = (env["SOLDR_SNAPSHOT_REMOTE"] ?? "").trim();
    if (forgeUrl) {
      candidateUrl = forgeUrl;
      source = "forge-env";
    } else if (forgeDir && path.isAbsolute(forgeDir)) {
      candidateUrl = `file://${forgeDir}`;
      source = "forge-env";
    } else if (soldrUrl) {
      candidateUrl = soldrUrl;
      source = "soldr-env";
    }
  } else if ((restoreMode === "true" || captureMode === "true") && !isExplicitHostedEnv(env)) {
    const forgeUrl = (env["FORGE_SNAPSHOT_REMOTE"] ?? "").trim();
    const soldrUrl = (env["SOLDR_SNAPSHOT_REMOTE"] ?? "").trim();
    if (forgeUrl) {
      candidateUrl = forgeUrl;
      source = "forge-env";
    } else if (soldrUrl) {
      candidateUrl = soldrUrl;
      source = "soldr-env";
    }
  }

  let remoteUrl = "";
  if (candidateUrl) {
    const invalid = validateSnapshotRemoteUrl(candidateUrl);
    if (invalid) {
      warn(`snapshot-remote: ignoring invalid remote URL (${invalid})`);
      source = "none";
    } else {
      remoteUrl = candidateUrl;
    }
  }

  const redactedUrl = redactSnapshotRemoteUrl(remoteUrl);
  let restoreEnabled = false;
  let disabledReason = "";

  if (!opts.cacheEnabled) {
    disabledReason = "cache=false";
  } else if (!opts.soldrEnabled) {
    disabledReason = "enable=false";
  } else if (restoreMode === "false") {
    disabledReason = "snapshot-restore=false";
  } else if (!remoteUrl) {
    disabledReason = isExplicitHostedEnv(env)
      ? "hosted runner fallback (no snapshot remote configured)"
      : "no snapshot remote configured";
  } else if (restoreMode === "true" || source === "input" || forgeNode) {
    restoreEnabled = true;
  } else {
    disabledReason = "hosted runner fallback (snapshot-restore=auto without forge-ci node env)";
  }

  return {
    remoteUrl,
    redactedUrl,
    source,
    restoreMode,
    captureMode,
    restoreEnabled,
    disabledReason,
    token,
  };
}

/** Exact CLI argv for pre-build snapshot restore. */
export function buildSnapshotRestoreArgv(remoteUrl: string): string[] {
  return ["cache", "snapshot", "restore", "--remote", remoteUrl, "--json"];
}

/** Exact CLI argv for post-build snapshot capture. */
export function buildSnapshotCaptureArgv(remoteUrl: string): string[] {
  return ["cache", "snapshot", "capture", "--remote", remoteUrl, "--json"];
}

/** True when a build-cache matchedKey was satisfied by a Git-DAG snapshot restore. */
export function isSnapshotHit(matchedKey: string): boolean {
  return matchedKey.startsWith(SNAPSHOT_KEY_PREFIX);
}

/**
 * Decide which legacy build-cache tiers still need to run after pre-build
 * snapshot restore completes. A snapshot hit already hydrated the embedded
 * compiler store, so legacy multi-archive tiers are short-circuited.
 */
export function planPostSnapshotLegacyLayers(
  snapshotHit: boolean,
  layers: SnapshotLegacyLayerInputs,
): SnapshotLegacyLayerPlan {
  if (snapshotHit) {
    return {
      shortCircuited: true,
      runFleetBuildCache: false,
      runS3BuildCache: false,
      runActionsBuildCache: false,
    };
  }
  return {
    shortCircuited: false,
    runFleetBuildCache: layers.fleetCache,
    runS3BuildCache: layers.s3Cache,
    runActionsBuildCache: layers.actionsBuildCache,
  };
}

function defaultExecSoldr(
  soldrPath: string,
  argv: string[],
  options: SnapshotExecOptions,
): Promise<SnapshotExecResult> {
  return new Promise((resolve) => {
    execFile(
      soldrPath,
      argv,
      {
        cwd: options.cwd,
        env: options.env,
        ...(options.signal
          ? { signal: options.signal, killSignal: "SIGKILL" as const }
          : { timeout: options.timeoutMs }),
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          return;
        }
        const errObj = error as NodeJS.ErrnoException & { code?: number | string };
        const exitCode = typeof errObj.code === "number" ? errObj.code : 1;
        const stderrText = String(stderr ?? "").trim() || error.message;
        resolve({ exitCode, stdout: String(stdout ?? ""), stderr: stderrText });
      },
    );
  });
}

function parseJsonObject(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to scan trailing lines when soldr logs precede JSON.
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function childEnvWithToken(env: NodeJS.ProcessEnv, setSecret?: (value: string) => void): NodeJS.ProcessEnv {
  const token = (env["SOLDR_SNAPSHOT_REMOTE_TOKEN"] ?? "").trim();
  if (token) {
    setSecret?.(token);
  }
  return token ? { ...env, SOLDR_SNAPSHOT_REMOTE_TOKEN: token } : { ...env };
}

/**
 * Invoke `soldr cache snapshot restore --remote <url> --json`.
 * Never throws: misses, unreachable remotes, or older soldr binaries return a
 * structured non-fatal result so legacy cache tiers can run as fallback.
 */
export async function runSnapshotRemoteRestore(
  opts: SnapshotRestoreOptions,
): Promise<SnapshotRestoreResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? defaultLog;
  const warn = opts.warn ?? log;
  const execSoldr = opts.execSoldr ?? defaultExecSoldr;
  const redactedUrl = redactSnapshotRemoteUrl(opts.remoteUrl);
  const startedMs = Date.now();

  const makeFailure = (reason: string, elapsedMs: number): SnapshotRestoreResult => ({
    attempted: true,
    hit: false,
    status: "error",
    remoteUrl: redactedUrl,
    keyId: "",
    matchedKey: "",
    compatKey: "",
    matchKind: "",
    ancestorDistance: null,
    zccacheSeed: "",
    filesMaterialized: 0,
    filesReflinked: 0,
    filesCopied: 0,
    elapsedMs,
    degraded: true,
    reason,
  });

  const argv = buildSnapshotRestoreArgv(opts.remoteUrl);
  const childEnv = childEnvWithToken(env, opts.setSecret);

  const budget = opts.budget ?? new OptionalAttemptBudget();
  const attempt = await budget.run((signal, timeoutMs) => execSoldr(opts.soldrPath, argv, {
    cwd: opts.workspace, env: childEnv, timeoutMs, signal,
  }), opts.timeoutMs);
  const elapsedMs = Date.now() - startedMs;
  if (attempt.kind !== "completed") {
    const message = attempt.error instanceof Error ? attempt.error.message : String(attempt.error);
    warn(`snapshot-remote: restore failed (${message}); continuing with legacy cache fallback`);
    return makeFailure(message, elapsedMs);
  }
  const execResult = attempt.value;
  if (execResult.exitCode !== 0) {
    const detail = execResult.stderr.trim() || execResult.stdout.trim() || `exit ${execResult.exitCode}`;
    const reason = `soldr cache snapshot restore exited ${execResult.exitCode}: ${detail}`;
    warn(`snapshot-remote: restore error (${reason}); continuing with legacy cache fallback`);
    return makeFailure(reason, elapsedMs);
  }

  const payload = parseJsonObject(execResult.stdout);
  if (!payload) {
    const reason = "soldr cache snapshot restore returned unreadable JSON";
    warn(`snapshot-remote: ${reason}; continuing with legacy cache fallback`);
    return makeFailure(reason, elapsedMs);
  }

  const keyId = asString(payload["key_id"]);
  const compatKey = asString(payload["compat_key"]);
  const matchKind = asString(payload["match_kind"]);
  const ancestorDistance = asNullableNumber(payload["ancestor_distance"]);
  const zccacheSeed = asString(payload["zccache_seed"]);
  const filesMaterialized = asNumber(payload["files_materialized"]);
  const filesReflinked = asNumber(payload["files_reflinked"]);
  const filesCopied = asNumber(payload["files_copied"]);
  const reportedElapsedMs = asNumber(payload["elapsed_ms"], elapsedMs);

  const hit = keyId.length > 0 && zccacheSeed !== "miss";
  if (!hit) {
    log(`snapshot-remote: miss from ${redactedUrl} (compat=${compatKey || "unknown"}, elapsed=${reportedElapsedMs}ms)`);
    return {
      attempted: true,
      hit: false,
      status: "miss",
      remoteUrl: redactedUrl,
      keyId: "",
      matchedKey: "",
      compatKey,
      matchKind,
      ancestorDistance,
      zccacheSeed: zccacheSeed || "miss",
      filesMaterialized,
      filesReflinked,
      filesCopied,
      elapsedMs: reportedElapsedMs,
      degraded: false,
      reason: "no compatible remote snapshot",
    };
  }

  const matchedKey = `${SNAPSHOT_KEY_PREFIX}${keyId}`;
  log(
    `snapshot-remote: hit key=${keyId} match=${matchKind || "remote"} ` +
      `distance=${ancestorDistance ?? 0} files=${filesMaterialized} ` +
      `reflinked=${filesReflinked} copied=${filesCopied} elapsed=${reportedElapsedMs}ms`,
  );
  return {
    attempted: true,
    hit: true,
    status: "hit",
    remoteUrl: redactedUrl,
    keyId,
    matchedKey,
    compatKey,
    matchKind,
    ancestorDistance,
    zccacheSeed,
    filesMaterialized,
    filesReflinked,
    filesCopied,
    elapsedMs: reportedElapsedMs,
    degraded: false,
    reason: `restored ${keyId}`,
  };
}

interface EventMetadata {
  defaultBranch?: string;
  isForkPr: boolean;
}

function readEventMetadata(eventPath: string | undefined): EventMetadata {
  if (!eventPath) return { isForkPr: false };
  try {
    const raw = JSON.parse(fs.readFileSync(eventPath, "utf8")) as {
      repository?: { default_branch?: unknown; full_name?: unknown };
      pull_request?: {
        head?: { repo?: { fork?: unknown; full_name?: unknown } };
        base?: { repo?: { full_name?: unknown } };
      };
    };
    const defaultBranch = typeof raw.repository?.default_branch === "string" && raw.repository.default_branch
      ? raw.repository.default_branch
      : undefined;
    const pr = raw.pull_request;
    const headFull = typeof pr?.head?.repo?.full_name === "string" ? pr.head.repo.full_name : "";
    const baseFull = typeof pr?.base?.repo?.full_name === "string"
      ? pr.base.repo.full_name
      : (typeof raw.repository?.full_name === "string" ? raw.repository.full_name : "");
    const isForkPr = pr?.head?.repo?.fork === true || Boolean(headFull && baseFull && headFull !== baseFull);
    return { defaultBranch, isForkPr };
  } catch {
    return { isForkPr: false };
  }
}

function isWritableFileRemote(remoteUrl: string): boolean {
  const dir = parseFileRemotePath(remoteUrl);
  if (!dir) return true;
  let probe = dir;
  while (probe && probe !== path.dirname(probe)) {
    if (fs.existsSync(probe)) {
      try {
        fs.accessSync(probe, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    probe = path.dirname(probe);
  }
  return false;
}

function isMainOrCanaryRef(ref: string, refName: string, defaultBranch: string | undefined): boolean {
  const branch = ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : (!ref && refName ? refName : "");
  if (!branch) return false;
  if (branch === "main") return true;
  if (defaultBranch && branch === defaultBranch) return true;
  return branch === "canary" || branch.startsWith("canary/") || branch.startsWith("canary-");
}

/**
 * Pure gating decision for post-build `soldr cache snapshot capture --remote <url> --json`.
 * In `auto` mode, captures only on `main`/default/canary branches when the build
 * succeeded and the runner has write access — never failing fork or hosted PRs.
 */
export function decideSnapshotCapture(opts: SnapshotCaptureDecisionOptions): SnapshotCaptureDecision {
  const env = opts.env ?? process.env;
  if (!opts.cacheEnabled || !opts.soldrEnabled) {
    return { capture: false, mode: opts.mode, reason: "cache or soldr disabled" };
  }
  if (!opts.remoteUrl.trim()) {
    return { capture: false, mode: opts.mode, reason: "no snapshot remote configured" };
  }
  if (opts.mode === "false") {
    return { capture: false, mode: opts.mode, reason: "snapshot-capture=false" };
  }
  if (!opts.jobSucceeded) {
    return { capture: false, mode: opts.mode, reason: "job did not succeed" };
  }
  if (
    isTruthyFlag(env["FORGE_SNAPSHOT_READONLY"]) ||
    isTruthyFlag(env["SOLDR_SNAPSHOT_READONLY"]) ||
    isFalsyFlag(env["FORGE_CACHE_WRITE"])
  ) {
    return { capture: false, mode: opts.mode, reason: "runner is read-only for snapshot remote" };
  }
  if (opts.remoteUrl.startsWith("file://") && !isWritableFileRemote(opts.remoteUrl)) {
    return { capture: false, mode: opts.mode, reason: "file:// snapshot remote is read-only" };
  }

  if (opts.mode === "true") {
    return { capture: true, mode: opts.mode, reason: "snapshot-capture=true" };
  }

  // `auto` mode: respect explicit save-cache / save-cache-remote opt-outs.
  if (isFalsyFlag(env["INPUT_SAVE-CACHE"]) || isFalsyFlag(env["INPUT_SAVE_CACHE"])) {
    return { capture: false, mode: opts.mode, reason: "save-cache=false (snapshot-capture=auto)" };
  }
  if (isFalsyFlag(env["INPUT_SAVE-CACHE-REMOTE"]) || isFalsyFlag(env["INPUT_SAVE_CACHE_REMOTE"])) {
    return { capture: false, mode: opts.mode, reason: "save-cache-remote=false (snapshot-capture=auto)" };
  }

  const eventName = (env["GITHUB_EVENT_NAME"] ?? "").trim();
  const meta = readEventMetadata(env["GITHUB_EVENT_PATH"]);
  const isForkPr = opts.isForkPr ?? meta.isForkPr;
  if (isForkPr) {
    return { capture: false, mode: opts.mode, reason: "fork pull request (snapshot-capture=auto)" };
  }
  if (eventName === "pull_request" || eventName === "pull_request_target") {
    return { capture: false, mode: opts.mode, reason: `${eventName} event (snapshot-capture=auto)` };
  }

  const ref = (env["GITHUB_REF"] ?? "").trim();
  const refName = (env["GITHUB_REF_NAME"] ?? "").trim();
  const defaultBranch = opts.defaultBranch ?? meta.defaultBranch;
  if (!isMainOrCanaryRef(ref, refName, defaultBranch)) {
    return {
      capture: false,
      mode: opts.mode,
      reason: `ref ${ref || refName || "(unknown)"} is not main/default/canary (snapshot-capture=auto)`,
    };
  }

  if (!opts.remoteUrl.startsWith("file://")) {
    const hasWriteAccess = isForgeNodeEnv(env) || Boolean((env["SOLDR_SNAPSHOT_REMOTE_TOKEN"] ?? "").trim());
    if (!hasWriteAccess) {
      return {
        capture: false,
        mode: opts.mode,
        reason: "no write access (neither forge-ci node nor SOLDR_SNAPSHOT_REMOTE_TOKEN set)",
      };
    }
  }

  return {
    capture: true,
    mode: opts.mode,
    reason: `eligible ref ${ref || refName} (${eventName || "push"}, snapshot-capture=auto)`,
  };
}

/**
 * Invoke `soldr cache snapshot capture --remote <url> --json`.
 * Never throws: transient errors, read-only HTTP 401/403, or older soldr
 * binaries degrade to a warning and leave the job green.
 */
export async function runSnapshotRemoteCapture(
  opts: SnapshotCaptureOptions,
): Promise<SnapshotCaptureResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? defaultLog;
  const warn = opts.warn ?? log;
  const execSoldr = opts.execSoldr ?? defaultExecSoldr;
  const redactedUrl = redactSnapshotRemoteUrl(opts.remoteUrl);
  const startedMs = Date.now();

  const makeFailure = (reason: string, elapsedMs: number): SnapshotCaptureResult => ({
    attempted: true,
    captured: false,
    status: "error",
    remoteUrl: redactedUrl,
    publishedUrl: "",
    keyId: "",
    compatKey: "",
    archiveBytes: null,
    baseBytes: null,
    zccacheEntries: null,
    zccacheOutputs: null,
    elapsedMs,
    degraded: true,
    reason,
  });

  const argv = buildSnapshotCaptureArgv(opts.remoteUrl);
  const childEnv = childEnvWithToken(env, opts.setSecret);

  let execResult: SnapshotExecResult;
  try {
    execResult = await execSoldr(opts.soldrPath, argv, {
      cwd: opts.workspace,
      env: childEnv,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const elapsedMs = Date.now() - startedMs;
    warn(`snapshot-remote: capture failed (${message}); ignoring (non-fatal)`);
    return makeFailure(message, elapsedMs);
  }

  const elapsedMs = Date.now() - startedMs;
  if (execResult.exitCode !== 0) {
    const detail = execResult.stderr.trim() || execResult.stdout.trim() || `exit ${execResult.exitCode}`;
    const reason = `soldr cache snapshot capture exited ${execResult.exitCode}: ${detail}`;
    warn(`snapshot-remote: capture error (${reason}); ignoring (non-fatal)`);
    return makeFailure(reason, elapsedMs);
  }

  const payload = parseJsonObject(execResult.stdout);
  if (!payload) {
    const reason = "soldr cache snapshot capture returned unreadable JSON";
    warn(`snapshot-remote: ${reason}; ignoring (non-fatal)`);
    return makeFailure(reason, elapsedMs);
  }

  const keyId = asString(payload["key_id"]);
  const compatKey = asString(payload["compat_key"]);
  const publishedUrl = redactSnapshotRemoteUrl(asString(payload["remote_url"]));
  const archiveBytes = asNullableNumber(payload["archive_bytes"]);
  const baseBytes = asNullableNumber(payload["base_bytes"]);
  const zccacheEntries = asNullableNumber(payload["zccache_entries"]);
  const zccacheOutputs = asNullableNumber(payload["zccache_outputs"]);
  const reportedElapsedMs = asNumber(payload["elapsed_ms"], elapsedMs);

  log(
    `snapshot-remote: captured key=${keyId || "unknown"} archive_bytes=${archiveBytes ?? 0} ` +
      `entries=${zccacheEntries ?? 0} outputs=${zccacheOutputs ?? 0} elapsed=${reportedElapsedMs}ms`,
  );
  return {
    attempted: true,
    captured: true,
    status: "captured",
    remoteUrl: redactedUrl,
    publishedUrl,
    keyId,
    compatKey,
    archiveBytes,
    baseBytes,
    zccacheEntries,
    zccacheOutputs,
    elapsedMs: reportedElapsedMs,
    degraded: false,
    reason: keyId ? `captured ${keyId}` : "captured",
  };
}
