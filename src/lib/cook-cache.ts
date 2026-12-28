// Cook cache layer — long-lived deps tarball keyed by Cargo.lock content.
//
// Per CLAUDE.md "Cache-lifetime axis" + the cook simulation findings:
// the base cook cache is long-lived/large and keyed by Cargo.lock content.
// It must NOT include SHA in the key (causes catastrophic eviction churn).
// Content-addressable keying gives parent-to-branch sharing automatically:
// same Cargo.lock = same key, regardless of branch or commit. The delta
// layer is intentionally short-lived and includes commit/build shape so
// normal code-only changes upload a small secondary archive.
//
// Save path: snapshot `target/` immediately after cook completes, before
// the user's `cargo build` adds project artifacts. The legacy path keeps
// the historical tar+zstd-19/long-window archive; the layered path delegates
// protobuf manifest and archive construction to `soldr save`.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { ToolRunner } from "@actions/exec/lib/toolrunner.js";
import * as cache from "@actions/cache";
import { EnvKey, getEnvTrimmed } from "./env.js";
import { forgeNodeCache } from "./forge-node-cache.js";
import { activePersistentRoot, remoteCacheBypassed } from "./persistent-root.js";
import {
  cookStoreGet,
  cookStorePath,
  cookStorePut,
  resolveSharedCookStoreRoot,
  SHARED_COOK_STORE_KEEP,
} from "./cook-local-store.js";
import { compressCache, decompressCache, detectCompressMagic } from "./cache-compress.js";
import { formatLogLine } from "./log-utils.js";
import { isReservationConflict, saveReservedCache } from "./two-phase-actions-cache.js";
import { deleteSupersededFamilyEntries } from "./cache-supersede.js";
import { allowCacheSave } from "./save-policy.js";
import { isDevReleaseTag } from "./release-readiness.js";
import { restoreCache } from "./symlinked-workspace.js";

export interface CookCacheKeyParts {
  runnerOs: string;
  runnerArch: string;
  libc: string;
  rustcRelease: string;
  /** Hash of canonical-form cook flags (--release, --target, --workspace, --profile). */
  flagsHash: string;
  /** Hash of the project's Cargo.lock file (short hex). */
  lockHash: string;
  /** soldr version included so a cook output produced by a buggy soldr
   * doesn't survive across soldr upgrades. */
  soldrVersion: string;
  /** Optional user namespace used to isolate explicit validation generations. */
  keySuffix?: string;
}

export interface CookDeltaCacheKeyParts extends CookCacheKeyParts {
  /** Hash/fingerprint of the target/build shape this delta applies to. */
  buildShapeHash: string;
  /** Current Git commit SHA. Delta layers are intentionally short-lived. */
  githubSha: string;
}

export type CookDeltaCacheRestorePrefixParts = Omit<CookDeltaCacheKeyParts, "githubSha">;

/** Cook gating decision. */
export interface CookGate {
  enabled: boolean;
  reason: string;
}

export interface CookRunOpts {
  soldrBinary: string;
  projectRoot: string;
  flags: string[];
  log: (msg: string) => void;
}

export interface CookRunResult {
  exitCode: number;
  ranSeconds: number;
}

export interface CookRestoreOpts {
  exactKey: string;
  archivePath: string;
  targetDir: string;
  longWindow: number;
  debug: boolean;
  log: (msg: string) => void;
  warn?: (msg: string) => void;
  /** Test seams for exercising corrupted cache payloads without the cache service. */
  restoreCache?: typeof cache.restoreCache;
  decompress?: typeof decompressCache;
}

export interface CookRestoreResult {
  hit: boolean;
  matchedKey: string;
  archiveBytes: number;
}

export interface CookLayerRestoreInfo {
  hit: boolean;
  matchedKey: string;
  archivePath: string;
  archiveBytes: number;
  /** The cook store file a local, shared or peer hit was read from (#771). */
  storeFile?: string;
  retryRemote?: () => Promise<CookLayerRestoreInfo>;
}

export interface CookLayeredRestoreOpts {
  baseKey: string;
  deltaKey: string;
  /** #625: restore-key prefixes for the base layer (soldr-free fallback). */
  baseRestoreKeys?: string[];
  deltaRestoreKeys?: string[];
  baseArchivePath: string;
  deltaArchivePath: string;
  persistentCookPeerRoot?: string;
  log: (msg: string) => void;
  warn?: (msg: string) => void;
  /**
   * #528: when false, only the base layer is restored; the delta layer is
   * never looked up. Defaults to true for library callers; the actions pass
   * their `cook-delta` input (default false).
   */
  deltaEnabled?: boolean;
  /** Test seam for exercising corrupted cache payloads without the cache service. */
  restoreCache?: typeof cache.restoreCache;
}

export interface CookLayeredRestoreResult {
  base: CookLayerRestoreInfo;
  delta: CookLayerRestoreInfo;
}

export interface CookLayerLoadReport {
  cacheFilesRestored: number | null;
  sourceFilesInManifest: number | null;
  mtimesApplied: number | null;
  mtimesSkippedMissing: number | null;
  mtimesSkippedSizeMismatch: number | null;
  mtimesSkippedModified: number | null;
}

export interface CookLayeredLoadResult {
  baseLoaded: boolean;
  deltaLoaded: boolean;
  baseReport: CookLayerLoadReport | null;
  deltaReport: CookLayerLoadReport | null;
}

export interface CookLayeredLoadOpts {
  soldrBinary: string;
  projectRoot: string;
  targetDir: string;
  baseArchivePath: string;
  deltaArchivePath: string;
  baseManifestPath: string;
  restore: CookLayeredRestoreResult;
  log: (msg: string) => void;
  warn?: (msg: string) => void;
  /** Test seam for validating Soldr load reports without spawning a binary. */
  runSoldrJson?: typeof runSoldrJson;
}

export function layeredCookBaseReady(
  restore: CookLayeredRestoreResult,
  loaded: CookLayeredLoadResult,
): boolean {
  return restore.base.hit && loaded.baseLoaded;
}

export function layeredCookDeltaReady(
  restore: CookLayeredRestoreResult,
  loaded: CookLayeredLoadResult,
): boolean {
  return layeredCookBaseReady(restore, loaded) &&
    Boolean(restore.delta.matchedKey) &&
    loaded.deltaLoaded;
}

/**
 * Whether layered cook restoration is already warm enough to skip running
 * `soldr cook` (#752).
 *
 * When the delta layer is active (enabled AND not bypassed by a persistent
 * root), both base and delta must be ready (`deltaReady`). Otherwise
 * `restoreLayeredCookCacheArchives` skips the delta layer and always returns
 * `deltaMiss`, so a warm `baseReady` hit already provides the full cooked
 * dependency closure.
 */
export function layeredCookReady(opts: {
  baseReady: boolean;
  deltaReady: boolean;
  deltaEnabled: boolean;
  persistentRoot?: string | null;
}): boolean {
  const deltaActive = opts.deltaEnabled && !opts.persistentRoot;
  return deltaActive ? opts.deltaReady : opts.baseReady;
}

/**
 * Picks which layered cook archive the post step saves (#528).
 *
 * - cook did not run: nothing new to save.
 * - base missed: save the long-lived base layer.
 * - base hit: save a delta on top only when the delta layer is enabled.
 */
export function selectCookSaveLayer(
  cookRan: boolean,
  baseReady: boolean,
  deltaEnabled: boolean,
): "base" | "delta" | "none" {
  if (!cookRan) return "none";
  if (!baseReady) return "base";
  return deltaEnabled ? "delta" : "none";
}

export interface CookSaveOpts {
  targetDir: string;
  exactKey: string;
  level: string;
  longWindow: number;
  debug: boolean;
  log: (msg: string) => void;
}

export interface CookSaveResult {
  status:
    | "saved"
    /** #675: written to the persistent root's local cook store, not uploaded. */
    | "saved-local"
    | "skipped-race"
    /**
     * Pre-compress probe via `cache.restoreCache({lookupOnly: true})`
     * found an entry already at the exact key — likely a sibling job
     * won the race. We bail out BEFORE compressing so we don't burn
     * 19+ minutes on a soon-to-be-discarded archive. (#268 Fix A)
     */
    | "skipped-race-precheck"
    | "skipped-missing-target"
    | "skipped-missing-manifest"
    | "skipped-empty"
    /** #527: the shared save policy (save-cache input / event) forbade the upload. */
    | "policy-skip"
    | "failed";
  cacheId?: number;
  archiveBytes?: number;
  inflatedBytes?: number;
  fileCount?: number;
  sourceFiles?: number;
  deletedCacheFiles?: number;
  archivePath?: string;
  /**
   * #360: split timing — `compressMs` is the wall-clock spent in
   * compressCache/`soldr save`; `uploadMs` is the wall-clock spent in
   * the `@actions/cache` saveCache API call. Both present on a
   * successful save; only `compressMs` is present on skipped-race
   * (we burned compress wall-clock then lost the reservation race).
   * Neither is present on probe-bailout paths.
   */
  compressMs?: number;
  uploadMs?: number;
  reserveMs?: number;
  error?: string;
}

export interface CookLayeredSaveOpts {
  soldrBinary: string;
  projectRoot: string;
  targetDir: string;
  exactKey: string;
  archivePath: string;
  layer: "base" | "delta";
  zstdLevel: string;
  baseManifestPath?: string;
  /**
   * #513: cook-time inventory ceiling. When set, a save whose reported
   * `cache_files` exceeds this count is refused BEFORE upload preparation —
   * the same pre-upload rejection family as the #511 missing/zero-byte
   * guards. The ceiling is measured immediately after `soldr cook` returns,
   * so anything above it (a later first-party build, a nextest archive)
   * entered the capture window after the dependency closure was final and
   * must not reach an immutable exact key.
   */
  maxFileCount?: number;
  log: (msg: string) => void;
  /** Test seam for producing a Soldr archive without spawning a binary. */
  runSoldrJson?: typeof runSoldrJson;
  /** Test seam for observing whether a produced archive reaches upload preparation. */
  saveReservedCache?: typeof saveReservedCache;
}

const COOK_KEY_PREFIX = "cook";
const COOK_BASE_KEY_PREFIX = "cook-base-v4";
const COOK_DELTA_KEY_PREFIX = "cook-delta-v3";
export const LAYERED_COOK_MIN_SOLDR_VERSION = "0.7.38";
const COOK_MODE = "soldr-cook";
const LEGACY_COOK_MODE = "cargo-chef";

/**
 * Compute the canonical flag fingerprint. Sorts and lowercases so flag
 * order doesn't perturb the key, and so `--release` vs `--RELEASE`
 * collapse. Only flags that affect cook output structure should be
 * here; cosmetic flags must be filtered upstream.
 */
export function hashCookFlags(flags: string[]): string {
  const sorted = flags.map((s) => s.trim()).filter((s) => s.length > 0).sort();
  if (sorted.length === 0) return "none";
  const h = createHash("sha256");
  for (const s of sorted) {
    h.update(s);
    h.update("\0");
  }
  return h.digest("hex").slice(0, 8);
}

export function buildCookCacheKey(parts: CookCacheKeyParts): string {
  const release = parts.rustcRelease.trim() || "unresolved";
  const segments = [
    COOK_KEY_PREFIX,
    parts.runnerOs,
    parts.runnerArch,
    parts.libc,
    `rustc${release}`,
    `f${parts.flagsHash}`,
    `l${parts.lockHash}`,
    `soldr${parts.soldrVersion}`,
  ];
  if (parts.keySuffix?.trim()) segments.push(`x${keyFragment(parts.keySuffix, "none")}`);
  return segments.join("-");
}

function keyFragment(value: string, fallback: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9_.-]+/g, "_");
  return cleaned || fallback;
}

function shortHash(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 12);
}

function cookKeyParts(parts: CookCacheKeyParts): string[] {
  const release = keyFragment(parts.rustcRelease, "unresolved");
  const segments = [
    keyFragment(parts.runnerOs, "unknown-os"),
    keyFragment(parts.runnerArch, "unknown-arch"),
    keyFragment(parts.libc, "unknown-libc"),
    `rustc${release}`,
    `f${keyFragment(parts.flagsHash, "none")}`,
    `l${keyFragment(parts.lockHash, "no-lock")}`,
    `soldr${keyFragment(parts.soldrVersion, "unset")}`,
  ];
  if (parts.keySuffix?.trim()) segments.push(`x${keyFragment(parts.keySuffix, "none")}`);
  return segments;
}

// setup-soldr#625: the base layer puts the soldr version LAST (v3), after
// the optional suffix, so `buildCookBaseCacheRestorePrefix` can drop only
// that segment. A new soldr release then restores the previous release's
// third-party deps and `soldr cook` rebuilds only what changed; os, arch,
// libc, rustc release, flags, lockfile and suffix all stay in the prefix.
function cookBaseKeyParts(parts: CookCacheKeyParts): string[] {
  const segments = cookKeyParts(parts);
  const soldr = segments.splice(6, 1);
  return [...segments, ...soldr];
}

export function buildCookBaseCacheKey(parts: CookCacheKeyParts): string {
  return [COOK_BASE_KEY_PREFIX, ...cookBaseKeyParts(parts)].join("-");
}

export function buildCookBaseCacheRestorePrefix(parts: CookCacheKeyParts): string {
  const segments = cookBaseKeyParts(parts);
  segments[segments.length - 1] = "soldr";
  return [COOK_BASE_KEY_PREFIX, ...segments].join("-");
}

export function hashCookBuildShape(value: string): string {
  return shortHash(value, "no-shape");
}

export function buildCookDeltaCacheKey(parts: CookDeltaCacheKeyParts): string {
  const sha = keyFragment(parts.githubSha || "nosha", "nosha").slice(0, 16);
  const shape = keyFragment(parts.buildShapeHash, "no-shape");
  return [
    COOK_DELTA_KEY_PREFIX,
    ...cookKeyParts(parts),
    `s${shape}`,
    `g${sha}`,
  ].join("-");
}

export function buildCookDeltaCacheRestorePrefix(parts: CookDeltaCacheRestorePrefixParts): string {
  const shape = keyFragment(parts.buildShapeHash, "no-shape");
  return [
    COOK_DELTA_KEY_PREFIX,
    ...cookKeyParts(parts),
    `s${shape}`,
  ].join("-") + "-";
}

function parseVersion(value: string): { major: number; minor: number; patch: number } | null {
  const cleaned = value.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[.+-].*)?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1] ?? NaN),
    minor: Number(match[2] ?? NaN),
    patch: Number(match[3] ?? NaN),
  };
}

export function supportsLayeredCookCache(soldrVersion: string): boolean {
  const cleaned = soldrVersion.trim();
  if (isDevReleaseTag(cleaned)) return true;
  const parsed = parseVersion(cleaned);
  if (!parsed) return false;
  const min = parseVersion(LAYERED_COOK_MIN_SOLDR_VERSION)!;
  if (parsed.major !== min.major) return parsed.major > min.major;
  if (parsed.minor !== min.minor) return parsed.minor > min.minor;
  return parsed.patch >= min.patch;
}

export function isCookMode(mode: string): boolean {
  const normalized = mode.trim().toLowerCase();
  return normalized === COOK_MODE || normalized === LEGACY_COOK_MODE;
}

/**
 * Decide whether to run cook based on the runtime environment. Returns a
 * reason string for diagnostic logging in both branches.
 */
export function decideCookGate(opts: {
  prebuildDeps: string;
  cacheUmbrella: boolean;
  lockfilePath: string;
  plannedLockfileAvailable?: boolean;
}): CookGate {
  const mode = opts.prebuildDeps.trim().toLowerCase();
  if (mode === "" || mode === "none" || mode === "off" || mode === "false") {
    return { enabled: false, reason: `prebuild-deps=${opts.prebuildDeps || "(empty)"} - cook disabled` };
  }
  if (!isCookMode(mode)) {
    return {
      enabled: false,
      reason:
        `prebuild-deps=${opts.prebuildDeps} - unknown strategy, ` +
        `only "${COOK_MODE}" supported ("${LEGACY_COOK_MODE}" remains an alias)`,
    };
  }
  if (!opts.cacheUmbrella) {
    return { enabled: false, reason: "cache: false - cook produces no value without caching" };
  }
  if (opts.plannedLockfileAvailable === false || !opts.lockfilePath) {
    return { enabled: false, reason: "no Cargo.lock found during planning - cook needs a lockfile to derive recipe" };
  }
  if (!fs.existsSync(opts.lockfilePath)) {
    return { enabled: false, reason: `Cargo.lock path ${opts.lockfilePath} does not exist` };
  }
  return { enabled: true, reason: `${COOK_MODE} enabled` };
}

/**
 * Environment for setup-soldr's `soldr cook`: skip the shared cook-index
 * pack (soldr#3499, setup-soldr#584). On a hosted runner that index starts
 * empty and is discarded with the VM, so the 100-240 s pack is never reused;
 * the durable cook cache is the `soldr save` archive of the target dir. An
 * explicit `SOLDR_COOK_INDEX` from the workflow wins, and soldr releases that
 * predate the variable ignore it.
 */
export function cookEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) out[name] = value;
  }
  out["SOLDR_COOK_INDEX"] ??= "0";
  return out;
}

/**
 * Run `soldr cook` in the project directory. The soldr-cook mode emits
 * the recipe and runs the dependency compile. We tolerate failure: cook
 * is an optimization, not a correctness primitive, so any non-zero exit
 * is logged and the action proceeds. The user's normal `cargo build`
 * step will work fine without a cooked target.
 */
export async function runCook(opts: CookRunOpts): Promise<CookRunResult> {
  const { soldrBinary, projectRoot, flags, log } = opts;
  log(`cook: running '${soldrBinary} cook ${flags.join(" ")}' in ${projectRoot}`);
  const t0 = Date.now();
  let exitCode = 0;
  try {
    // #359: prepend MM:SS timestamps to each line of cook output (cargo's
    // Compiling/Downloading lines) so forensic analysis of slow cook
    // phases can pinpoint the bottleneck crate from the log alone.
    // ANSI color escape sequences in cargo's output pass through
    // unchanged — we only modify the line prefix, not the line body.
    // Color forcing (CARGO_TERM_COLOR/FORCE_COLOR/CLICOLOR_FORCE) is
    // already injected by resolve-setup.ts when timestamps are enabled.
    exitCode = await new ToolRunner(soldrBinary, ["cook", ...flags], {
      cwd: projectRoot,
      env: cookEnv(process.env),
      ignoreReturnCode: true,
      silent: true,
      listeners: {
        stdline: (line: string): void => {
          process.stdout.write(`${formatLogLine(process.env, line)}\n`);
        },
        errline: (line: string): void => {
          process.stderr.write(`${formatLogLine(process.env, line)}\n`);
        },
      },
    }).exec();
  } catch (err) {
    log(`cook: exec threw: ${err instanceof Error ? err.message : String(err)}`);
    exitCode = 1;
  }
  const ranSeconds = (Date.now() - t0) / 1000;
  if (exitCode !== 0) {
    log(`cook: failed with exit ${exitCode} after ${ranSeconds.toFixed(1)}s; continuing without cooked deps`);
  } else {
    log(`cook: completed in ${ranSeconds.toFixed(1)}s`);
  }
  return { exitCode, ranSeconds };
}

/**
 * Attempt to restore a cooked target directory from the actions cache.
 * Single exact key — no fallback ladder; cook is content-addressable so
 * a fallback would either be redundant or wrong.
 */
export async function restoreCookCache(opts: CookRestoreOpts): Promise<CookRestoreResult> {
  const { exactKey, archivePath, targetDir, longWindow, log } = opts;
  const warn = opts.warn ?? log;
  const restore = opts.restoreCache ?? restoreCache;
  if (remoteCacheBypassed("cook-cache", log)) return { hit: false, matchedKey: "", archiveBytes: 0 };
  await fsp.mkdir(path.dirname(archivePath), { recursive: true });
  await fsp.rm(archivePath, { force: true });
  let matched: string | undefined;
  try {
    matched = await forgeNodeCache.restore({ layer: "cook-cache", paths: [archivePath], key: exactKey, deferPublish: true, restore, log });
  } catch (err) {
    log(`cook-cache: restore failed: ${err instanceof Error ? err.message : String(err)}`);
    forgeNodeCache.reject("cook-cache");
    return { hit: false, matchedKey: "", archiveBytes: 0 };
  }
  if (!matched) {
    log(`cook-cache: no entry for key ${exactKey}`);
    return { hit: false, matchedKey: "", archiveBytes: 0 };
  }
  let archiveBytes = 0;
  try {
    archiveBytes = (await fsp.stat(archivePath)).size;
  } catch {
    warn(`cook-cache: matched key ${matched} produced an unusable payload: archive=0B (missing); treating as miss`);
    forgeNodeCache.reject("cook-cache");
    return { hit: false, matchedKey: "", archiveBytes: 0 };
  }
  if (archiveBytes === 0) {
    warn(`cook-cache: matched key ${matched} produced an unusable payload: archive=0B; treating as miss`);
    forgeNodeCache.reject("cook-cache");
    return { hit: false, matchedKey: "", archiveBytes: 0 };
  }
  // SOLDRENC-framed (encrypted) archives appear as magic="unknown" here;
  // delegate the detection to decompressCache when a cache-encrypt-key is set.
  const magic = await detectCompressMagic(archivePath);
  const haveEncryptKey = getEnvTrimmed(EnvKey.SETUP_SOLDR_CACHE_ENCRYPT_KEY).length > 0;
  if (magic !== "zstd" && magic !== "gzip" && !haveEncryptKey) {
    warn(
      `cook-cache: matched key ${matched} produced an unusable payload: ` +
      `archive=${archiveBytes}B codec=unknown; treating as miss`,
    );
    forgeNodeCache.reject("cook-cache");
    return { hit: false, matchedKey: matched, archiveBytes };
  }
  await fsp.mkdir(targetDir, { recursive: true });
  try {
    const decompressed = await (opts.decompress ?? decompressCache)({
      archivePath,
      targetDir,
      longWindow,
      log,
      debug: opts.debug,
      cacheKey: exactKey,
    });
    if (decompressed.fileCount === 0) {
      warn(
        `cook-cache: matched key ${matched} produced an unusable payload: ` +
        `archive=${archiveBytes}B extracted_files=${decompressed.fileCount} ` +
        `extracted_bytes=${decompressed.inflatedBytes}; treating as miss`,
      );
      forgeNodeCache.reject("cook-cache");
      return { hit: false, matchedKey: "", archiveBytes };
    }
  } catch (err) {
    warn(
      `cook-cache: matched key ${matched} produced an unusable payload: ` +
      `archive=${archiveBytes}B decompress failed: ${err instanceof Error ? err.message : String(err)}; treating as miss`,
    );
    forgeNodeCache.reject("cook-cache");
    return { hit: false, matchedKey: matched, archiveBytes };
  }
  forgeNodeCache.publish("cook-cache", log);
  log(`cook-cache: restored matched=${matched} archive=${archiveBytes}B target=${targetDir}`);
  return { hit: true, matchedKey: matched, archiveBytes };
}

async function archiveSize(archivePath: string): Promise<number> {
  try {
    return (await fsp.stat(archivePath)).size;
  } catch {
    return 0;
  }
}

async function restoreOneLayer(
  label: string,
  key: string,
  archivePath: string,
  restoreKeys: string[] | undefined,
  log: (msg: string) => void,
  warn: (msg: string) => void,
  restore: typeof cache.restoreCache,
): Promise<CookLayerRestoreInfo> {
  await fsp.mkdir(path.dirname(archivePath), { recursive: true });
  await fsp.rm(archivePath, { force: true });
  let matched: string | undefined;
  try {
    matched = await forgeNodeCache.restore({ layer: label, paths: [archivePath], key, restoreKeys: restoreKeys ?? [], deferPublish: true, restore, log });
  } catch (err) {
    log(`${label}: restore failed: ${err instanceof Error ? err.message : String(err)}`);
    return { hit: false, matchedKey: "", archivePath, archiveBytes: 0 };
  }
  if (!matched) {
    log(`${label}: no entry for key ${key}`);
    return { hit: false, matchedKey: "", archivePath, archiveBytes: 0 };
  }
  const bytes = await archiveSize(archivePath);
  if (bytes === 0) {
    forgeNodeCache.reject(label);
    warn(`${label}: matched key ${matched} produced an unusable payload: archive=0B; treating as miss`);
    return { hit: false, matchedKey: "", archivePath, archiveBytes: 0 };
  }
  const hit = matched === key;
  log(`${label}: restored matched=${matched} exact=${hit} archive=${bytes}B`);
  return { hit, matchedKey: matched, archivePath, archiveBytes: bytes };
}

/**
 * #675: on a persistent root the cook base layer is read through the root's
 * local store first, then an explicitly configured peer, then the Actions
 * cache. An exact remote hit is written back to the local store. The delta layer
 * is per-commit and not worth a round trip here (the delta of the commit
 * before rarely matches this checkout on a busy runner), so it stays off.
 */
async function restorePersistentBase(
  root: string,
  opts: CookLayeredRestoreOpts,
  warn: (msg: string) => void,
  restore: typeof cache.restoreCache,
): Promise<CookLayerRestoreInfo> {
  const label = "cook-cache-base";
  async function restoreRemote(): Promise<CookLayerRestoreInfo> {
    opts.log(`${label}: reading the remote cache key=${opts.baseKey} (#675)`);
    const remote = await restoreOneLayer(
      label, opts.baseKey, opts.baseArchivePath, opts.baseRestoreKeys ?? [], opts.log, warn, restore,
    );
    if (remote.hit) {
      try {
        await cookStorePut(root, opts.baseKey, opts.baseArchivePath);
        opts.log(`${label}: wrote remote hit back to ${cookStorePath(root, opts.baseKey)}`);
      } catch (err) {
        warn(`${label}: local store write-back failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      const sharedRoot = resolveSharedCookStoreRoot();
      if (sharedRoot && path.resolve(sharedRoot) !== path.resolve(root)) {
        try {
          await cookStorePut(sharedRoot, opts.baseKey, opts.baseArchivePath, SHARED_COOK_STORE_KEEP);
          opts.log(`${label}: published remote hit to shared store ${cookStorePath(sharedRoot, opts.baseKey)} (#765)`);
        } catch (err) {
          warn(`${label}: shared store write-back skipped: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    return remote;
  }
  await fsp.rm(opts.baseArchivePath, { force: true });
  try {
    const bytes = await cookStoreGet(root, opts.baseKey, opts.baseArchivePath);
    if (bytes > 0) {
      opts.log(`${label}: local store hit key=${opts.baseKey} archive=${bytes}B (#675)`);
      return {
        hit: true, matchedKey: opts.baseKey, archivePath: opts.baseArchivePath, archiveBytes: bytes,
        storeFile: cookStorePath(root, opts.baseKey),
      };
    }
  } catch (err) {
    warn(`${label}: local store read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const sharedRoot = resolveSharedCookStoreRoot();
  if (sharedRoot && path.resolve(sharedRoot) !== path.resolve(root)) {
    try {
      const bytes = await cookStoreGet(sharedRoot, opts.baseKey, opts.baseArchivePath, false);
      if (bytes > 0) {
        opts.log(`${label}: shared store hit key=${opts.baseKey} archive=${bytes}B (#765)`);
        return {
          hit: true, matchedKey: opts.baseKey, archivePath: opts.baseArchivePath,
          archiveBytes: bytes, retryRemote: restoreRemote, storeFile: cookStorePath(sharedRoot, opts.baseKey),
        };
      }
    } catch (err) {
      warn(`${label}: shared store read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const peer = opts.persistentCookPeerRoot;
  if (peer && path.isAbsolute(peer) && path.resolve(peer) !== path.resolve(root)) {
    try {
      const bytes = await cookStoreGet(peer, opts.baseKey, opts.baseArchivePath, false);
      if (bytes > 0) {
        opts.log(`${label}: peer store hit key=${opts.baseKey} archive=${bytes}B`);
        return {
          hit: true, matchedKey: opts.baseKey, archivePath: opts.baseArchivePath,
          archiveBytes: bytes, retryRemote: restoreRemote, storeFile: cookStorePath(peer, opts.baseKey),
        };
      }
    } catch (err) {
      warn(`${label}: peer store read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return restoreRemote();
}

export async function restoreLayeredCookCacheArchives(
  opts: CookLayeredRestoreOpts,
): Promise<CookLayeredRestoreResult> {
  const restore = opts.restoreCache ?? restoreCache;
  const warn = opts.warn ?? opts.log;
  // #295: parallel-restore base + delta instead of the previous serial
  // `await base; if (base.matchedKey) await delta` shape. The delta
  // key is independently computed (includes everything the base key
  // does + source/git fingerprint) so the two restores have no data
  // dependency. Serializing them spent ~11s wall clock per warm run
  // for zero correctness benefit — the delta restore on a base-MISS
  // was always going to be skipped on the cook side anyway (cook
  // never reads a delta archive when base wasn't restored). Cost when
  // base misses: one extra HEAD round-trip, paid in parallel anyway
  // and bounded by the larger restore. Saves up to ~11s in the
  // typical warm-cache case (zackees/setup-soldr#295 measurement on
  // Integration v0.9.30 rerun).
  const deltaMiss: CookLayerRestoreInfo = {
    hit: false,
    matchedKey: "",
    archivePath: opts.deltaArchivePath,
    archiveBytes: 0,
  };
  const persistentRoot = activePersistentRoot();
  if (persistentRoot) {
    return { base: await restorePersistentBase(persistentRoot, opts, warn, restore), delta: deltaMiss };
  }
  if (opts.deltaEnabled === false) {
    opts.log("cook-cache-delta: disabled (cook-delta=false); restoring base layer only");
    const base = await restoreOneLayer(
      "cook-cache-base", opts.baseKey, opts.baseArchivePath, opts.baseRestoreKeys ?? [], opts.log, warn, restore,
    );
    return { base, delta: deltaMiss };
  }
  const [base, delta] = await Promise.all([
    restoreOneLayer(
      "cook-cache-base", opts.baseKey, opts.baseArchivePath, opts.baseRestoreKeys ?? [], opts.log, warn, restore,
    ),
    restoreOneLayer(
      "cook-cache-delta",
      opts.deltaKey,
      opts.deltaArchivePath,
      opts.deltaRestoreKeys ?? [],
      opts.log,
      warn,
      restore,
    ),
  ]);
  // Preserve the pre-#295 contract: when base missed, the delta is
  // semantically invalid even if it happened to restore (no base to
  // overlay onto). Discard the delta archive in that case so callers
  // can rely on `base.matchedKey === "" ⇒ delta.hit === false`.
  // #625: a base restored through the soldr-free fallback was written by a
  // different soldr release; a delta keyed on this release cannot belong to it.
  if (!base.matchedKey || !base.hit) {
    return {
      base,
      delta: { hit: false, matchedKey: "", archivePath: opts.deltaArchivePath, archiveBytes: 0 },
    };
  }
  return { base, delta };
}

interface SoldrJsonRun {
  code: number;
  stdout: string;
  stderr: string;
  payload: Record<string, unknown> | null;
}

async function runSoldrJson(
  soldrBinary: string,
  args: string[],
  cwd: string,
  log: (msg: string) => void,
): Promise<SoldrJsonRun> {
  let stdout = "";
  let stderr = "";
  log(`cook-cache: running '${soldrBinary} ${args.join(" ")}' in ${cwd}`);
  let code = 1;
  try {
    code = await new ToolRunner(soldrBinary, args, {
      cwd,
      ignoreReturnCode: true,
      silent: true,
      listeners: {
        stdout: (data: Buffer) => {
          stdout += data.toString("utf8");
        },
        stderr: (data: Buffer) => {
          stderr += data.toString("utf8");
        },
      },
    }).exec();
  } catch (err) {
    stderr += err instanceof Error ? err.message : String(err);
  }
  let payload: Record<string, unknown> | null = null;
  const lastLine = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .at(-1);
  if (lastLine) {
    try {
      const parsed = JSON.parse(lastLine) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // Best-effort diagnostics only; non-JSON output is still surfaced below.
    }
  }
  if (stdout.trim()) log(`cook-cache: stdout: ${stdout.trim()}`);
  if (stderr.trim()) log(`cook-cache: stderr: ${stderr.trim()}`);
  return { code, stdout, stderr, payload };
}

function numField(payload: Record<string, unknown> | null, name: string): number | null {
  const value = payload?.[name];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function loadReport(payload: Record<string, unknown> | null): CookLayerLoadReport {
  return {
    cacheFilesRestored: numField(payload, "cache_files_restored"),
    sourceFilesInManifest: numField(payload, "source_files_in_manifest"),
    mtimesApplied: numField(payload, "mtimes_applied"),
    mtimesSkippedMissing: numField(payload, "mtimes_skipped_missing"),
    mtimesSkippedSizeMismatch: numField(payload, "mtimes_skipped_size_mismatch"),
    mtimesSkippedModified: numField(payload, "mtimes_skipped_modified"),
  };
}

async function loadOneLayer(opts: {
  label: string;
  soldrBinary: string;
  projectRoot: string;
  targetDir: string;
  archivePath: string;
  manifestOut?: string;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  run: typeof runSoldrJson;
}): Promise<{ loaded: boolean; report: CookLayerLoadReport | null }> {
  const args = [
    "load",
    "--archive",
    opts.archivePath,
    "--cache-dir",
    opts.targetDir,
    "--workspace",
    opts.projectRoot,
    "--json",
  ];
  if (opts.manifestOut) {
    args.push("--manifest-out", opts.manifestOut);
  }
  const result = await opts.run(opts.soldrBinary, args, opts.projectRoot, opts.log);
  if (result.code !== 0) {
    opts.warn(`${opts.label}: matched archive is unusable: soldr load failed with exit ${result.code}; treating as miss`);
    return { loaded: false, report: null };
  }
  const report = loadReport(result.payload);
  if (report.cacheFilesRestored === null || report.cacheFilesRestored <= 0) {
    opts.warn(
      `${opts.label}: matched archive is unusable: soldr load reported ` +
      `cache_files_restored=${report.cacheFilesRestored ?? "missing"}; treating as miss`,
    );
    return { loaded: false, report };
  }
  opts.log(
    `${opts.label}: loaded cache_files=${report.cacheFilesRestored ?? "?"} ` +
      `mtimes_applied=${report.mtimesApplied ?? "?"}`,
  );
  return { loaded: true, report };
}

export async function loadLayeredCookCache(
  opts: CookLayeredLoadOpts,
): Promise<CookLayeredLoadResult> {
  const warn = opts.warn ?? opts.log;
  const run = opts.runSoldrJson ?? runSoldrJson;
  if (!opts.restore.base.matchedKey) {
    return { baseLoaded: false, deltaLoaded: false, baseReport: null, deltaReport: null };
  }
  const baseOptions = {
    label: "cook-cache-base",
    soldrBinary: opts.soldrBinary,
    projectRoot: opts.projectRoot,
    targetDir: opts.targetDir,
    archivePath: opts.baseArchivePath,
    manifestOut: opts.baseManifestPath,
    log: opts.log,
    warn,
    run,
  };
  let base = await loadOneLayer(baseOptions);
  const retryRemote = opts.restore.base.retryRemote;
  if (!base.loaded && retryRemote) {
    opts.log("cook-cache-base: peer archive rejected; trying the remote cache");
    opts.restore.base = await retryRemote();
    if (opts.restore.base.matchedKey) base = await loadOneLayer(baseOptions);
  }
  if (!base.loaded) {
    forgeNodeCache.reject("cook-cache-base");
    return {
      baseLoaded: false,
      deltaLoaded: false,
      baseReport: base.report,
      deltaReport: null,
    };
  }
  forgeNodeCache.publish("cook-cache-base", opts.log);
  if (!opts.restore.delta.matchedKey) {
    return {
      baseLoaded: true,
      deltaLoaded: false,
      baseReport: base.report,
      deltaReport: null,
    };
  }
  const delta = await loadOneLayer({
    label: "cook-cache-delta",
    soldrBinary: opts.soldrBinary,
    projectRoot: opts.projectRoot,
    targetDir: opts.targetDir,
    archivePath: opts.deltaArchivePath,
    log: opts.log,
    warn,
    run,
  });
  if (!delta.loaded) {
    forgeNodeCache.reject("cook-cache-delta");
  } else {
    forgeNodeCache.publish("cook-cache-delta", opts.log);
  }
  return {
    baseLoaded: true,
    deltaLoaded: delta.loaded,
    baseReport: base.report,
    deltaReport: delta.report,
  };
}

/**
 * Tar+zstd the post-cook target directory and upload via actions cache.
 * Caller passes the same `longWindow` as the restore side so the archive
 * is readable on subsequent runs.
 */
export async function saveCookCache(opts: CookSaveOpts): Promise<CookSaveResult> {
  const { targetDir, exactKey, level, longWindow, debug, log } = opts;
  if (!allowCacheSave("cook-cache", log)) return { status: "policy-skip" };
  if (!fs.existsSync(targetDir)) return { status: "skipped-missing-target" };
  try {
    if ((await fsp.readdir(targetDir)).length === 0) return { status: "skipped-empty" };
  } catch {
    return { status: "skipped-missing-target" };
  }
  const archivePath = `${targetDir}.tar.zst`;
  const reserveStart = Date.now();
  const result = await saveReservedCache({
    paths: [archivePath],
    key: exactKey,
    layer: "cook-cache",
    log,
    produce: async () => {
      const compressStart = Date.now();
      const compressed = await compressCache({
        cacheDir: targetDir,
        codec: "zstd",
        level,
        longWindow,
        debug,
        log,
        cacheKey: exactKey,
      });
      if (!compressed.archivePath) throw new Error("compressCache returned null archive (zstd unavailable?)");
      return {
        archivePath: compressed.archivePath,
        archiveBytes: compressed.archiveBytes,
        inflatedBytes: compressed.inflatedBytes ?? undefined,
        fileCount: compressed.fileCount ?? undefined,
        compressMs: Date.now() - compressStart,
      };
    },
  });
  const reserveMs = Date.now() - reserveStart;
  if (isReservationConflict(result)) return { status: "skipped-race-precheck", reserveMs };
  if (result.status === "failed" || result.status === "reservation-failed") {
    return { status: "failed", error: result.error, reserveMs };
  }
  const archive = result.archive!;
  await sweepSupersededGeneration(exactKey, log);
  return {
    status: "saved",
    cacheId: result.cacheId,
    archiveBytes: archive.archiveBytes,
    inflatedBytes: archive.inflatedBytes,
    fileCount: archive.fileCount,
    archivePath: archive.archivePath,
    compressMs: archive.compressMs,
    reserveMs,
  };
}

/**
 * Delete the previous generation of this family once the new one is safely
 * saved. Best effort: failing to delete must never fail a build.
 */
async function sweepSupersededGeneration(exactKey: string, log: (msg: string) => void): Promise<void> {
  try {
    await deleteSupersededFamilyEntries({ keepKey: exactKey, log });
  } catch (error) {
    log(
      `cache-supersede: skipped after save: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function saveReport(payload: Record<string, unknown> | null): {
  sourceFiles: number | null;
  cacheFiles: number | null;
  deletedCacheFiles: number | null;
  archiveBytes: number | null;
} {
  return {
    sourceFiles: numField(payload, "source_files"),
    cacheFiles: numField(payload, "cache_files"),
    deletedCacheFiles: numField(payload, "deleted_cache_files"),
    archiveBytes: numField(payload, "archive_bytes"),
  };
}

/**
 * #513: count files and bytes under a directory. Measured immediately after
 * `soldr cook` returns, this is the cook-time inventory — the ceiling any
 * save of the dependency closure may upload (see `maxFileCount`). Entries
 * that vanish mid-walk are skipped; a missing root yields an empty
 * inventory rather than throwing, so inventory failure never fails the
 * action itself.
 */
export async function measureDirInventory(
  dir: string,
): Promise<{ fileCount: number; bytes: number }> {
  let fileCount = 0;
  let bytes = 0;
  const walk = async (current: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const entryPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(entryPath);
          return;
        }
        try {
          // stat() follows symlinks so a link to a file counts once with
          // its target's size; broken links throw and are skipped.
          const stat = await fsp.stat(entryPath);
          if (stat.isFile()) {
            fileCount += 1;
            bytes += stat.size;
          }
        } catch {
          /* racing deletion — not part of the inventory */
        }
      }),
    );
  };
  await walk(dir);
  return { fileCount, bytes };
}

export async function saveLayeredCookCache(opts: CookLayeredSaveOpts): Promise<CookSaveResult> {
  const { soldrBinary, projectRoot, targetDir, exactKey, archivePath, layer, zstdLevel, log } = opts;
  const persistentRoot = activePersistentRoot();
  // #675: a persistent root keeps its base layer in the local cook store; the
  // per-commit delta layer is not kept (see restorePersistentBase).
  if (persistentRoot && layer === "delta") {
    allowCacheSave(`cook-cache-${layer}`, log);
    return { status: "policy-skip" };
  }
  if (!persistentRoot && !allowCacheSave(`cook-cache-${layer}`, log)) return { status: "policy-skip" };
  if (!fs.existsSync(targetDir)) return { status: "skipped-missing-target" };
  try {
    if ((await fsp.readdir(targetDir)).length === 0) return { status: "skipped-empty" };
  } catch {
    return { status: "skipped-missing-target" };
  }
  if (layer === "delta" && (!opts.baseManifestPath || !fs.existsSync(opts.baseManifestPath))) {
    return { status: "skipped-missing-manifest" };
  }
  await fsp.mkdir(path.dirname(archivePath), { recursive: true });
  await fsp.rm(archivePath, { force: true });
  const args = ["save", "--cache-dir", targetDir, "--workspace", projectRoot, "--out", archivePath, "--zstd-level", zstdLevel, "--json"];
  if (layer === "delta") args.push("--delta-from-manifest", opts.baseManifestPath as string);
  const run = opts.runSoldrJson ?? runSoldrJson;
  const produce = async () => {
      const compressStart = Date.now();
      const soldrSave = await run(soldrBinary, args, projectRoot, log);
      if (soldrSave.code !== 0) throw new Error(`soldr save ${layer} exited ${soldrSave.code}`);
      const report = saveReport(soldrSave.payload);
      // #513: the cook-time inventory is the upload ceiling. A deferred save
      // that outgrew it captured post-cook mutation (first-party build
      // output) — refusing here keeps that out of the immutable exact key.
      if (
        opts.maxFileCount !== undefined &&
        report.cacheFiles !== null &&
        report.cacheFiles > opts.maxFileCount
      ) {
        throw new Error(
          `cook-cache-${layer}: refusing to upload ${report.cacheFiles} files — exceeds the ` +
            `cook-time inventory ceiling of ${opts.maxFileCount} (#513); post-cook mutation ` +
            `entered the capture window for key=${exactKey}`,
        );
      }
      // A successful Soldr exit and a non-empty Actions-cache wrapper do not
      // prove that the inner archive is usable. Validate the serialized file
      // itself before upload so an immutable exact key cannot be poisoned.
      let archiveBytes: number;
      try {
        archiveBytes = (await fsp.stat(archivePath)).size;
      } catch {
        throw new Error(
          `cook-cache-${layer}: refusing to upload archive that does not exist for ` +
            `key=${exactKey} path=${archivePath}; immutable cache entries cannot be repaired in place`,
        );
      }
      if (archiveBytes === 0) {
        throw new Error(
          `cook-cache-${layer}: refusing to upload archive with zero bytes for ` +
            `key=${exactKey} path=${archivePath}; immutable cache entries cannot be repaired in place`,
        );
      }
      return {
        archivePath,
        archiveBytes,
        fileCount: report.cacheFiles ?? undefined,
        sourceFiles: report.sourceFiles ?? undefined,
        deletedCacheFiles: report.deletedCacheFiles ?? undefined,
        compressMs: Date.now() - compressStart,
      };
  };
  if (persistentRoot) {
    try {
      const archive = await produce();
      await cookStorePut(persistentRoot, exactKey, archivePath);
      log(
        `cook-cache-${layer}: saved to local store ${cookStorePath(persistentRoot, exactKey)} ` +
          `archive=${archive.archiveBytes}B files=${archive.fileCount ?? "?"} (#675)`,
      );
      const sharedRoot = resolveSharedCookStoreRoot();
      if (layer === "base" && sharedRoot && path.resolve(sharedRoot) !== path.resolve(persistentRoot)) {
        try {
          await cookStorePut(sharedRoot, exactKey, archivePath, SHARED_COOK_STORE_KEEP);
          log(
            `cook-cache-${layer}: published to shared store ${cookStorePath(sharedRoot, exactKey)} ` +
              `archive=${archive.archiveBytes}B (#765)`,
          );
        } catch (err) {
          log(
            `cook-cache-${layer}: shared store publish skipped: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return {
        status: "saved-local",
        archiveBytes: archive.archiveBytes,
        fileCount: archive.fileCount,
        sourceFiles: archive.sourceFiles,
        deletedCacheFiles: archive.deletedCacheFiles,
        archivePath,
        compressMs: archive.compressMs,
      };
    } catch (err) {
      return { status: "failed", archivePath, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const reserveStart = Date.now();
  const saveReserved = opts.saveReservedCache ?? saveReservedCache;
  const result = await saveReserved({
    paths: [archivePath],
    key: exactKey,
    layer: `cook-cache-${layer}`,
    log,
    produce,
  });
  const reserveMs = Date.now() - reserveStart;
  if (isReservationConflict(result)) return { status: "skipped-race-precheck", archivePath, reserveMs };
  if (result.status === "failed" || result.status === "reservation-failed") {
    return { status: "failed", archivePath, error: result.error, reserveMs };
  }
  const archive = result.archive!;
  return {
    status: "saved",
    cacheId: result.cacheId,
    archiveBytes: archive.archiveBytes,
    fileCount: archive.fileCount,
    sourceFiles: archive.sourceFiles,
    deletedCacheFiles: archive.deletedCacheFiles,
    archivePath,
    compressMs: archive.compressMs,
    reserveMs,
  };
}

/** Tokenize a free-form flags string into a flags array. Whitespace-split. */
export function parseCookFlags(raw: string): string[] {
  return raw
    .trim()
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * From a flags array, extract only the tokens that materially affect cook
 * output structure for hashing. Excludes verbosity / colour flags.
 *
 * Conservative: keep anything that isn't on a known-cosmetic list. This
 * over-keys (extra misses on cosmetic-only changes) rather than under-keys
 * (serving stale cooked artifacts under a key that doesn't reflect them).
 */
export function canonicalizeCookFlags(flags: string[]): string[] {
  const COSMETIC = new Set([
    "--verbose", "-v", "-vv", "--quiet", "-q",
    "--color=auto", "--color=always", "--color=never",
    "--no-default-features", // affects output; KEEP — moved out below
  ]);
  COSMETIC.delete("--no-default-features"); // safety net for the comment above
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i] as string;
    if (COSMETIC.has(f)) continue;
    if (f === "--color" || f === "--message-format") {
      i += 1; // skip the value
      continue;
    }
    out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------------------
// #675: cook recipes. One `soldr cook` per unit set a job compiles: the
// primary `prebuild-deps-flags` recipe plus one per line of
// `prebuild-deps-recipes` (clippy/check units, `-p` feature sets, each cross
// triple). They cook into the same target/ and are captured as ONE closure
// under ONE key, so a restore is still a single `soldr load`.
// ---------------------------------------------------------------------------

/** One recipe per non-blank, non-`#` line, cosmetic flags removed. */
export function parseCookRecipes(raw: string): string[][] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => canonicalizeCookFlags(parseCookFlags(line)))
    .filter((flags) => flags.length > 0);
}

/**
 * The flags component of the cook key. Without extra recipes it is exactly
 * `hashCookFlags(primary)`, so existing keys stay valid; with extras it is a
 * 12-hex digest over every recipe in order (order decides which units the
 * later cooks reuse, so it is part of the identity).
 */
export function hashCookRecipes(primary: string[], extra: string[][]): string {
  if (extra.length === 0) return hashCookFlags(primary);
  const h = createHash("sha256");
  for (const recipe of [primary, ...extra]) {
    h.update(hashCookFlags(recipe));
    h.update("\n");
  }
  return h.digest("hex").slice(0, 12);
}

/** Cook every recipe in order; stop at the first failure (a partial closure must not be saved). */
export async function runCookRecipes(opts: {
  soldrBinary: string;
  projectRoot: string;
  recipes: string[][];
  log: (msg: string) => void;
  run?: (opts: CookRunOpts) => Promise<CookRunResult>;
}): Promise<CookRunResult> {
  const run = opts.run ?? runCook;
  let ranSeconds = 0;
  for (const [index, flags] of opts.recipes.entries()) {
    if (opts.recipes.length > 1) opts.log(`cook: recipe ${index + 1}/${opts.recipes.length}: ${flags.join(" ")}`);
    const res = await run({ soldrBinary: opts.soldrBinary, projectRoot: opts.projectRoot, flags, log: opts.log });
    ranSeconds += res.ranSeconds;
    if (res.exitCode !== 0) {
      if (opts.recipes.length > 1) opts.log(`cook: recipe ${index + 1} failed; the closure is incomplete and will not be saved`);
      return { exitCode: res.exitCode, ranSeconds };
    }
  }
  return { exitCode: 0, ranSeconds };
}
