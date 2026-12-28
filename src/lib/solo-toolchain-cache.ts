// Toolchain "solo" cache — long-lived, small, per-platform cache holding
// only what setup-soldr added to $RUSTUP_HOME/toolchains/ and
// $CARGO_HOME/bin/ on top of the runner image baseline.
//
// Foundation layer per CLAUDE.md "Cache-lifetime axis: build the
// foundation first". Wraps `@actions/cache` with a staging-dir-based
// save (so we tar only the diff inodes, not the whole RUSTUP_HOME) and
// a verify-after-restore step (so a corrupt cache entry is treated as
// a miss rather than booby-trapping the run).
//
// Opt-in for v1 via the `solo-toolchain-cache` input. The save path
// short-circuits when the snapshot diff is empty — which is the
// dominant case on hosted runners that already ship rustup + stable.

import {
  datedChannel,
  parseRustcCommitDate,
  parseRustcVersionVerbose,
  toolchainIdentityMatches,
  toolchainMatchesKey,
  type ChannelIdentityResolver,
  type RustcProbe,
  type RustcVersionInfo,
} from "./solo-poison.js";
import { createHash } from "node:crypto";
import { EnvKey, getEnvTrimmed } from "./env.js";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { restoreHouseActionsCache } from "./house-actions-cache.js";
import { forgeNodeCache } from "./forge-node-cache.js";
import { ToolRunner } from "@actions/exec/lib/toolrunner.js";
import * as github from "@actions/github";
import { restoreCache } from "./symlinked-workspace.js";
import { compressCache, decompressCache, detectCompressMagic } from "./cache-compress.js";
import { allowCacheSave, gatedSaveCache } from "./save-policy.js";
import { diffSnapshots, type Snapshot, type SnapshotDiff, type SnapshotEntry } from "./toolchain-snapshot.js";

/**
 * The two live roots whose deltas this cache layer tracks. The string keys
 * are also the directory names used inside the tarball staging layout.
 */
const ROOT_TAGS = ["rustup-toolchains", "cargo-bin"] as const;
export type RootTag = (typeof ROOT_TAGS)[number];

/**
 * Canonical archive path passed to `@actions/cache.saveCache` and
 * `restoreCache`. **MUST be identical on both sides.**
 *
 * `@actions/cache` derives a cache "version" from a SHA of the paths
 * array; if save and restore pass different paths, the version differs
 * and restore returns MISS even when the key matches an existing
 * entry. Pre-#316 bug: save used `${stagingDir}.tar.zst` and restore
 * used `<stagingDir>/solo-toolchain.tar.zst` — two different paths
 * → permanent MISS on every warm run. This helper guarantees both
 * sides agree.
 */
export function soloCacheArchivePath(runnerTemp: string): string {
  return path.join(runnerTemp, "setup-soldr-solo-cache.tar.zst");
}

export interface RootMap {
  /** Absolute path to $RUSTUP_HOME/toolchains/ on disk. */
  "rustup-toolchains": string;
  /** Absolute path to $CARGO_HOME/bin/ on disk. */
  "cargo-bin": string;
}

export interface SoloCacheKeyParts {
  runnerOs: string;
  runnerArch: string;
  libc: string;
  rustcRelease: string;
  componentsHash: string;
  targetsHash: string;
  /** Not part of the key since schema v4 (#794, #525): rustc bytes do not change with soldr. */
  soldrVersion?: string;
}

export interface SoloCacheKeys {
  exact: string;
  /**
   * Restore-key ladder. Order is most-specific to least; never drops
   * `os`/`arch`/`libc`/`rustcRelease` per CLAUDE.md "Restore-key
   * fallback ladder".
   */
  fallbacks: string[];
}

export interface SoloRestoreResult {
  hit: boolean;
  matchedKey: string;
  restoredBytes: number;
  archivePath: string | null;
  /**
   * False when the post-restore `rustc --version` check fails to find a
   * matching toolchain. Callers should treat this as if the restore
   * never happened (run ensure-rust-toolchain normally).
   */
  verified: boolean;
}

export interface SoloSaveResult {
  status:
    | "saved"
    /** #527: the shared save policy (save-cache input / event) forbade the upload. */
    | "policy-skip"
    | "skipped-empty"
    | "skipped-exact-hit"
    | "skipped-disabled"
    | "race-precheck-skipped"
    /** #2342: the live rustc does not match the release named in the key. */
    | "validation-refused"
    | "failed";
  cacheId?: number;
  archiveBytes?: number;
  inflatedBytes?: number;
  fileCount?: number;
  archivePath?: string;
  error?: string;
  /** #636: identity verified before a successful save. */
  identity?: RustcVersionInfo;
}

export interface SoloCacheEntryRef {
  id: number;
  key: string;
  ref: string;
}

export interface DeleteCorruptSoloCacheResult {
  found: number;
  deleted: number;
  failed: number;
}

/** Prove an exact cache key exists on one ref; unlike restoreCache, this retains ref identity. */
export async function soloCacheEntryExistsForRef(opts: {
  owner: string;
  repo: string;
  token: string;
  key: string;
  ref: string;
  log: (msg: string) => void;
  listCaches?: () => Promise<SoloCacheEntryRef[]>;
}): Promise<boolean> {
  const { owner, repo, token, key, ref, log } = opts;
  if (!owner || !repo || !token || !key || !ref) return false;
  try {
    let entries: SoloCacheEntryRef[];
    if (opts.listCaches) {
      entries = await opts.listCaches();
    } else {
      const octokit = github.getOctokit(token);
      entries = [];
      let page = 1;
      while (true) {
        const response = await octokit.rest.actions.getActionsCacheList({
          owner, repo, key, ref, per_page: 100, page,
        });
        const items = response.data.actions_caches ?? [];
        for (const item of items) {
          if (item.id != null && item.key != null && item.ref != null) {
            entries.push({ id: item.id, key: item.key, ref: item.ref });
          }
        }
        if (items.length < 100) break;
        page += 1;
      }
    }
    return entries.some((entry) => entry.key === key && entry.ref === ref);
  } catch (err) {
    log(`solo-toolchain-cache: failed to prove replacement key=${key} ref=${ref}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Delete immutable poisoned entries before uploading a verified repair. */
export async function deleteCorruptSoloCacheEntries(opts: {
  owner: string;
  repo: string;
  token: string;
  key: string;
  ref: string;
  log: (msg: string) => void;
  listCaches?: () => Promise<SoloCacheEntryRef[]>;
  deleteCacheById?: (id: number) => Promise<void>;
}): Promise<DeleteCorruptSoloCacheResult> {
  const { owner, repo, token, key, ref, log } = opts;
  if (!owner || !repo || !token || !key || !ref) {
    log("solo-toolchain-cache: cannot delete corrupt entry: repository, token, key, or ref is missing");
    return { found: 0, deleted: 0, failed: 1 };
  }
  const octokit = github.getOctokit(token);
  const listCaches = opts.listCaches ?? (async (): Promise<SoloCacheEntryRef[]> => {
    const entries: SoloCacheEntryRef[] = [];
    let page = 1;
    while (true) {
      const response = await octokit.rest.actions.getActionsCacheList({
        owner,
        repo,
        key,
        ref,
        per_page: 100,
        page,
      });
      const items = response.data.actions_caches ?? [];
      for (const item of items) {
        if (item.id != null && item.key != null && item.ref != null) {
          entries.push({ id: item.id, key: item.key, ref: item.ref });
        }
      }
      if (items.length < 100) break;
      page += 1;
    }
    return entries;
  });
  const deleteCacheById = opts.deleteCacheById ?? (async (id: number): Promise<void> => {
    await octokit.rest.actions.deleteActionsCacheById({ owner, repo, cache_id: id });
  });
  let entries: SoloCacheEntryRef[];
  try {
    entries = (await listCaches()).filter((entry) => entry.key === key && entry.ref === ref);
  } catch (err) {
    log(`solo-toolchain-cache: failed to list corrupt entry key=${key} ref=${ref}: ${err instanceof Error ? err.message : String(err)}`);
    return { found: 0, deleted: 0, failed: 1 };
  }
  let deleted = 0;
  let failed = 0;
  for (const entry of entries) {
    try {
      await deleteCacheById(entry.id);
      deleted += 1;
      log(`solo-toolchain-cache: deleted corrupt entry id=${entry.id} key=${key} ref=${ref}`);
    } catch (err) {
      failed += 1;
      log(`solo-toolchain-cache: failed to delete corrupt entry id=${entry.id} key=${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { found: entries.length, deleted, failed };
}

/**
 * Map this run's host platform to a libc tag. Conservative v1: assume
 * glibc on Linux unless we see a musl signal. macOS/Windows have no
 * libc axis, so they get a fixed-string tag that still keeps the cache
 * key shape stable.
 */
export function detectLibc(): string {
  if (process.platform === "linux") {
    if (fs.existsSync("/lib/ld-musl-x86_64.so.1") || fs.existsSync("/lib/ld-musl-aarch64.so.1")) {
      return "musl";
    }
    return "glibc";
  }
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "msvc";
  return "unknown";
}

/**
 * Hash a list of strings deterministically. Sorts first so caller-side
 * order doesn't perturb the key, lowercases for case-insensitive parity
 * across platforms.
 */
export function hashStringArray(items: string[]): string {
  const sorted = items.map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0).sort();
  if (sorted.length === 0) return "none";
  const h = createHash("sha256");
  for (const s of sorted) {
    h.update(s);
    h.update("\0");
  }
  return h.digest("hex").slice(0, 8);
}

/**
 * #328: bump this whenever the on-disk format of the solo-cache
 * changes incompatibly with prior versions (tar layout, archive
 * basename, file selection rules, snapshot manifest schema, etc.).
 * A bump forces all consumers to MISS their existing caches and
 * save fresh entries with the new structure — no per-repo manual
 * `gh cache delete` required.
 *
 * History:
 *   v1: initial (#305) through v0.9.41.
 *   v2: bumped for #326 — save's tar top-level dir was renamed
 *       from `setup-soldr-solo-stage-save` to `staged`. v1 caches
 *       are unreadable by v2 restorers ("archive was empty").
 */
// v3 (#473) stages repaired `changed` files as well as newly `added` files,
// invalidating the incomplete v2 entries that could contain only six files.
// v4 (#794, #525 item 3) drops the soldr version from the key; a v3 entry
// would otherwise prefix-match a v4 exact key.
const SOLO_CACHE_SCHEMA_VERSION = 4;

export function buildSoloCacheKeys(parts: SoloCacheKeyParts): SoloCacheKeys {
  const release = parts.rustcRelease.trim() || "unresolved";
  const base = `solo-toolchain-v${SOLO_CACHE_SCHEMA_VERSION}-${parts.runnerOs}-${parts.runnerArch}-${parts.libc}-rustc${release}`;
  // #794/#525: no soldr version. The archive holds rustc's bytes, which a
  // soldr release does not change, so every soldr bump used to force a fresh
  // miss and another full copy of an identical toolchain.
  const exact = `${base}-c${parts.componentsHash}-t${parts.targetsHash}`;
  return {
    exact,
    // The v3 ladder's `-t-soldr` / `-c-t-soldr` rungs never prefix-matched a
    // real key (hashes are never empty, `none` at least), so its only live
    // fallback was "any soldr version", which is now the exact key. A wider
    // rung would restore other targets or components, which restore
    // verification rejects and then deletes as poisoned (#473).
    fallbacks: [],
  };
}

function findRootTag(absRoot: string, rootMap: RootMap): RootTag | null {
  for (const tag of ROOT_TAGS) {
    if (rootMap[tag] === absRoot) return tag;
  }
  return null;
}

async function ensureDir(p: string): Promise<void> {
  await fsp.mkdir(p, { recursive: true });
}

/** Serialize the setup-time tree of the managed toolchains root for the post step. */
export function serializeSetupTree(snapshot: Snapshot, toolchainsRoot: string): string {
  const entries = [...snapshot.entries.values()].filter((entry) => entry.root === toolchainsRoot);
  return JSON.stringify({ schema: 1, root: toolchainsRoot, entries });
}

export function parseSetupTree(text: string): { root: string; snapshot: Snapshot } | null {
  try {
    const parsed = JSON.parse(text) as { schema?: number; root?: string; entries?: SnapshotEntry[] };
    if (parsed.schema !== 1 || typeof parsed.root !== "string" || !Array.isArray(parsed.entries)) return null;
    const entries = new Map<string, SnapshotEntry>();
    for (const entry of parsed.entries) entries.set(`${entry.root}#${entry.relpath}`, entry);
    return { root: parsed.root, snapshot: { entries } };
  } catch {
    return null;
  }
}

/**
 * The save-diff manifest is computed when setup finishes, but the post step
 * stages those paths with their contents at job end. A later step that
 * changes the toolchain (soldr's first-use `rustup component add clippy`,
 * a workflow's own `rustup component add`) rewrites rustup's metadata
 * (`lib/rustlib/components`) while its new files are not in the manifest.
 * Saving that combination poisons the entry: rustup then believes clippy is
 * installed but has no cargo-clippy. Fold every late change inside the
 * toolchain directories the manifest already saves into the save set so the
 * archive matches the metadata it carries.
 */
export function reconcileLateToolchainChanges(opts: {
  added: SnapshotEntry[];
  changed: { before: SnapshotEntry; after: SnapshotEntry }[];
  setupTree: Snapshot;
  current: Snapshot;
  toolchainsRoot: string;
}): {
  added: SnapshotEntry[];
  changed: { before: SnapshotEntry; after: SnapshotEntry }[];
  late: { added: number; changed: number; removed: number };
} {
  const { toolchainsRoot } = opts;
  const key = (entry: SnapshotEntry): string => `${entry.root}#${entry.relpath}`;
  const toolchainDir = (entry: SnapshotEntry): string => entry.relpath.split("/", 1)[0] ?? "";
  const saved = new Set(
    [...opts.added, ...opts.changed.map((change) => change.after)]
      .filter((entry) => entry.root === toolchainsRoot)
      .map(toolchainDir)
      .filter(Boolean),
  );
  const inScope = (entry: SnapshotEntry): boolean => entry.root === toolchainsRoot && saved.has(toolchainDir(entry));
  const drift = diffSnapshots(opts.setupTree, opts.current);
  const lateAdded = drift.added.filter(inScope);
  const lateChanged = drift.changed.filter((change) => inScope(change.after));
  const lateRemoved = new Set(drift.removed.filter(inScope).map(key));
  const added = opts.added.filter((entry) => !lateRemoved.has(key(entry)));
  const changed = opts.changed.filter((change) => !lateRemoved.has(key(change.after)));
  const addedIndex = new Map(added.map((entry, index) => [key(entry), index]));
  const changedIndex = new Map(changed.map((change, index) => [key(change.after), index]));
  for (const entry of lateAdded) {
    if (!addedIndex.has(key(entry))) {
      addedIndex.set(key(entry), added.length);
      added.push(entry);
    }
  }
  for (const change of lateChanged) {
    const k = key(change.after);
    const a = addedIndex.get(k);
    const c = changedIndex.get(k);
    if (a !== undefined) added[a] = change.after;
    else if (c !== undefined) changed[c] = { before: changed[c]!.before, after: change.after };
    else changed.push(change);
  }
  return {
    added,
    changed,
    late: { added: lateAdded.length, changed: lateChanged.length, removed: lateRemoved.size },
  };
}

/**
 * Copy newly added and repaired/changed inodes into a flat staging directory
 * structured as `<stagingDir>/<root-tag>/<relpath>`. The staging dir
 * is what `compressCache` later tars + zstds. Returns the count of
 * actually-copied files (directories and symlinks are recreated rather
 * than copied byte-for-byte).
 */
export async function stageDiffForSave(
  diff: SnapshotDiff,
  rootMap: RootMap,
  stagingDir: string,
): Promise<{ stagedFiles: number; stagedSymlinks: number; missingFiles: number }> {
  await fsp.rm(stagingDir, { recursive: true, force: true });
  await ensureDir(stagingDir);
  let stagedFiles = 0;
  let stagedSymlinks = 0;
  let missingFiles = 0;
  const entries = [...diff.added, ...diff.changed.map((change) => change.after)];
  for (const entry of entries) {
    const tag = findRootTag(entry.root, rootMap);
    if (tag === null) continue;
    const src = path.join(entry.root, entry.relpath);
    const dst = path.join(stagingDir, tag, entry.relpath);
    await ensureDir(path.dirname(dst));
    if (entry.kind === "directory") {
      await ensureDir(dst);
      continue;
    }
    if (entry.kind === "symlink") {
      const target = entry.linkTarget ?? "";
      try {
        await fsp.symlink(target, dst);
        stagedSymlinks += 1;
      } catch {
        missingFiles += 1;
      }
      continue;
    }
    try {
      await fsp.copyFile(src, dst);
      stagedFiles += 1;
    } catch {
      missingFiles += 1;
    }
  }
  return { stagedFiles, stagedSymlinks, missingFiles };
}

/**
 * Inverse of stageDiffForSave: copy files from a (just-restored)
 * staging dir back onto the live $RUSTUP_HOME/$CARGO_HOME roots.
 * The setup-managed toolchain root is overwritten because the cache key
 * pins the exact content. `$CARGO_HOME/bin` may be user-owned (#610): an
 * existing entry there is never replaced or followed. Identical entries are
 * accepted; anything else is left untouched and listed in
 * `preservedConflicts`, which disqualifies an exact hit.
 */
export async function applyStagedToLiveRoots(
  stagingDir: string,
  rootMap: RootMap,
  preserveRustup = false,
): Promise<{
  appliedFiles: number;
  appliedSymlinks: number;
  hardlinkSuccesses: number;
  copyFallbacks: number;
  preservedConflicts: string[];
}> {
  let appliedFiles = 0;
  let appliedSymlinks = 0;
  // #338: track hardlink vs copyFile fallback. On macOS the
  // observed solo_restore is 2-3× slower than Linux; if hardlinks
  // are falling back to copies on most files, that explains it.
  const counters = { hardlink: 0, copy: 0 };
  const preservedConflicts: string[] = [];
  for (const tag of ROOT_TAGS) {
    const tagRoot = path.join(stagingDir, tag);
    if (!fs.existsSync(tagRoot)) continue;
    const liveRoot = rootMap[tag];
    await ensureDir(liveRoot);
    const onApply = (kind: "file" | "symlink"): void => {
      if (kind === "file") appliedFiles += 1;
      if (kind === "symlink") appliedSymlinks += 1;
    };
    if (tag === "cargo-bin" || preserveRustup) {
      await walkAndApplyPreserving(tagRoot, liveRoot, onApply, counters, preservedConflicts);
    } else {
      await walkAndApply(tagRoot, tagRoot, liveRoot, onApply, counters);
    }
  }
  return {
    appliedFiles,
    appliedSymlinks,
    hardlinkSuccesses: counters.hardlink,
    copyFallbacks: counters.copy,
    preservedConflicts,
  };
}

/** #610: an exact key is a healthy hit only when every cached cargo-bin entry is in place. */
export function soloExactHitAllowed(opts: { matchedKey: string; exactKey: string; preservedConflicts: string[] }): boolean {
  return opts.matchedKey === opts.exactKey && opts.preservedConflicts.length === 0;
}

const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

async function sameFileContent(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([fsp.lstat(a), fsp.lstat(b)]);
  if (!sb.isFile() || sa.size !== sb.size) return false;
  if (sa.ino !== 0 && sa.dev === sb.dev && sa.ino === sb.ino) return true;
  const [ba, bb] = await Promise.all([fsp.readFile(a), fsp.readFile(b)]);
  return ba.equals(bb);
}

async function walkAndApply(
  base: string,
  dir: string,
  liveBase: string,
  onApply: (kind: "file" | "symlink") => void,
  counters?: { hardlink: number; copy: number },
): Promise<void> {
  const dirents = await fsp.readdir(dir, { withFileTypes: true });
  for (const d of dirents) {
    const abs = path.join(dir, d.name);
    const rel = path.relative(base, abs);
    const liveAbs = path.join(liveBase, rel);
    if (d.isDirectory()) {
      await ensureDir(liveAbs);
      await walkAndApply(base, abs, liveBase, onApply, counters);
    } else if (d.isSymbolicLink()) {
      const target = await fsp.readlink(abs);
      try {
        await fsp.rm(liveAbs, { force: true });
      } catch { /* */ }
      try {
        await fsp.symlink(target, liveAbs);
        onApply("symlink");
      } catch { /* */ }
    } else if (d.isFile()) {
      await ensureDir(path.dirname(liveAbs));
      // #331: prefer hardlink over copyFile. On hosted runners the
      // staging dir and the live RUSTUP_HOME are on the same
      // filesystem; hardlink is constant-time (creates a new
      // directory entry pointing at the same inode) vs ~5s of
      // sequential copy I/O for the ~580 MB toolchain content.
      // Falls back to copyFile on cross-device (EXDEV) or
      // filesystems that don't allow hardlinks (EPERM).
      try {
        await fsp.link(abs, liveAbs);
        if (counters) counters.hardlink += 1;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          await fsp.unlink(liveAbs).catch(() => undefined);
          try {
            await fsp.link(abs, liveAbs);
            if (counters) counters.hardlink += 1;
          } catch {
            await fsp.copyFile(abs, liveAbs);
            if (counters) counters.copy += 1;
          }
        } else {
          await fsp.copyFile(abs, liveAbs);
          if (counters) counters.copy += 1;
        }
      }
      onApply("file");
    }
  }
}

/**
 * #610: create-only apply for a user-owned root. Every write uses an
 * exclusive create (link, COPYFILE_EXCL, symlink, non-recursive mkdir) so a
 * concurrently created entry is detected instead of replaced, and existing
 * directory symlinks/junctions are never descended into.
 */
async function walkAndApplyPreserving(
  dir: string,
  liveDir: string,
  onApply: (kind: "file" | "symlink") => void,
  counters: { hardlink: number; copy: number },
  conflicts: string[],
): Promise<void> {
  const dirents = await fsp.readdir(dir, { withFileTypes: true });
  for (const d of dirents) {
    const abs = path.join(dir, d.name);
    const liveAbs = path.join(liveDir, d.name);
    if (d.isDirectory()) {
      try {
        await fsp.mkdir(liveAbs);
      } catch (err) {
        if (errCode(err) !== "EEXIST") throw err;
        const st = await fsp.lstat(liveAbs);
        if (!st.isDirectory() || st.isSymbolicLink()) {
          conflicts.push(liveAbs);
          continue;
        }
      }
      await walkAndApplyPreserving(abs, liveAbs, onApply, counters, conflicts);
    } else if (d.isSymbolicLink()) {
      const target = await fsp.readlink(abs);
      try {
        await fsp.symlink(target, liveAbs);
        onApply("symlink");
      } catch (err) {
        if (errCode(err) !== "EEXIST") throw err;
        const existing = await fsp.readlink(liveAbs).catch(() => null);
        if (existing !== target) conflicts.push(liveAbs);
      }
    } else if (d.isFile()) {
      let created = false;
      try {
        await fsp.link(abs, liveAbs);
        counters.hardlink += 1;
        created = true;
      } catch (err) {
        if (errCode(err) !== "EEXIST") {
          try {
            await fsp.copyFile(abs, liveAbs, fs.constants.COPYFILE_EXCL);
            counters.copy += 1;
            created = true;
          } catch (copyErr) {
            if (errCode(copyErr) !== "EEXIST") throw copyErr;
          }
        }
      }
      if (created) onApply("file");
      else if (!(await sameFileContent(abs, liveAbs))) conflicts.push(liveAbs);
    }
  }
}

/**
 * Tar+zstd the staging directory and upload via `@actions/cache`.
 * Caller must have already populated `stagingDir` via stageDiffForSave.
 */
export async function saveSoloCache(opts: {
  stagingDir: string;
  key: string;
  level: string;
  debug: boolean;
  log: (msg: string) => void;
  /**
   * Canonical archive path that BOTH save and restore must pass to
   * @actions/cache (otherwise the cache "version" derived from the
   * paths array differs and restore returns MISS — see #316).
   * Defaults to soloCacheArchivePath(dirname(stagingDir)).
   */
  cacheArchivePath?: string;
  /** A validated-bad entry was deleted; do not let a stale listing suppress repair. */
  skipExistingProbe?: boolean;
  /** Test seam for cache upload. */
  saveCache?: (paths: string[], key: string) => Promise<number>;
  /** Test seam for exact-key lookup after a lost save race. */
  lookupExactKey?: (paths: string[], key: string) => Promise<string | undefined>;
  /** Test seam for archive creation. */
  compress?: typeof compressCache;
  /**
   * #2342: `rustc --version --verbose` for the toolchain being archived.
   * When set, a release that differs from the key refuses the save.
   */
  probeRustcVersion?: RustcProbe;
  /** #794: resolves a dated channel key to the commit it must hold. */
  resolveChannel?: ChannelIdentityResolver;
}): Promise<SoloSaveResult> {
  const { stagingDir, key, level, debug, log } = opts;
  if (!allowCacheSave("solo-toolchain-cache", log)) return { status: "policy-skip" };
  let identity: RustcVersionInfo | undefined;
  if (opts.probeRustcVersion) {
    const observed = await toolchainMatchesKey({
      key, probe: opts.probeRustcVersion, log,
      ...(opts.resolveChannel ? { resolveChannel: opts.resolveChannel } : {}),
    });
    if (!observed) {
      return { status: "validation-refused", error: "toolchain release does not match the cache key (#2342)" };
    }
    identity = observed;
  }
  const cacheArchive = opts.cacheArchivePath ?? soloCacheArchivePath(path.dirname(stagingDir));
  if (!fs.existsSync(stagingDir)) {
    return { status: "failed", error: `staging dir missing: ${stagingDir}` };
  }
  let archivePath: string | null = null;
  let archiveBytes: number | undefined;
  let inflatedBytes: number | undefined;
  let fileCount: number | undefined;
  try {
    const compress = await (opts.compress ?? compressCache)({
      cacheDir: stagingDir,
      codec: "zstd",
      level,
      debug,
      log,
      cacheKey: key,
    });
    archivePath = compress.archivePath;
    archiveBytes = compress.archiveBytes;
    if (compress.inflatedBytes !== null) inflatedBytes = compress.inflatedBytes;
    if (compress.fileCount !== null) fileCount = compress.fileCount;
  } catch (err) {
    return { status: "failed", error: err instanceof Error ? err.message : String(err) };
  }
  if (!archivePath) {
    return { status: "failed", error: "compressCache returned null archive (zstd unavailable?)" };
  }
  // #316: rename the compress output to the canonical archive path
  // BEFORE passing to cache.saveCache. @actions/cache hashes the paths
  // array into the cache "version" — save+restore must agree on the
  // path or restore returns MISS even when the key matches.
  if (path.resolve(archivePath) !== path.resolve(cacheArchive)) {
    try {
      await fsp.rm(cacheArchive, { force: true });
      await fsp.rename(archivePath, cacheArchive);
      archivePath = cacheArchive;
    } catch (err) {
      return {
        status: "failed",
        error: `failed to rename archive ${archivePath} -> ${cacheArchive}: ${err instanceof Error ? err.message : String(err)}`,
        archivePath,
      };
    }
  }
  // #313 followup: post-compress, pre-upload probe. When N parallel
  // jobs in a workflow all save the same key, the pre-compress probe
  // (post.ts) can't catch the race — all N see no cache. After
  // compress (~10s at -9), the first job's save may have completed;
  // a probe here catches that and skips the wasted upload. The probe
  // requires a non-empty paths array even in lookupOnly mode, hence
  // the throwaway directory.
  if (!opts.skipExistingProbe) {
    try {
    // #316: use the canonical archive path for the probe too. The
    // probe MUST hash the same paths as save+restore so the
    // @actions/cache cache "version" matches; otherwise the probe
    // sees MISS for entries that the actual restore would also miss
    // for the wrong reason (path-version mismatch, not key absence).
    const existing = await restoreCache([cacheArchive], key, [], { lookupOnly: true });
    if (existing) {
      log(`solo-toolchain-cache: post-compress lookupOnly probe found existing key=${existing} — skipping upload (#313)`);
      return {
        status: "race-precheck-skipped",
        archiveBytes,
        inflatedBytes,
        fileCount,
        archivePath,
      };
    }
    } catch (err) {
      log(
        `solo-toolchain-cache: post-compress lookupOnly probe failed (will attempt save anyway): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  try {
    const id = opts.saveCache
      ? await opts.saveCache([archivePath], key)
      : await gatedSaveCache("solo-toolchain-cache", [archivePath], key, log);
    if (id <= 0) {
      if (opts.lookupExactKey) {
        const lookup = opts.lookupExactKey;
        const existing = await lookup([archivePath], key);
        if (existing === key) {
          log(`solo-toolchain-cache: save lost a repair race, but exact replacement now exists key=${key}`);
          return {
            status: "race-precheck-skipped",
            archiveBytes,
            inflatedBytes,
            fileCount,
            archivePath,
          };
        }
      }
      return {
        status: "failed",
        error: `cache upload returned non-positive id=${id}; replacement was not proven`,
        archivePath,
      };
    }
    log(`solo-toolchain-cache: saved id=${id} key=${key} archive=${archivePath}`);
    return {
      status: "saved",
      cacheId: id,
      ...(identity ? { identity } : {}),
      archiveBytes,
      inflatedBytes,
      fileCount,
      archivePath,
    };
  } catch (err) {
    return {
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
      archivePath,
    };
  }
}

/**
 * Try to restore the solo cache. Hits decompress + apply the staged
 * contents to live roots. Misses leave the runtime untouched and the
 * normal ensure-rust-toolchain path proceeds.
 */
export async function restoreSoloCache(opts: {
  keys: SoloCacheKeys;
  rootMap: RootMap;
  stagingDir: string;
  log: (msg: string) => void;
  /**
   * Canonical archive path — must match the one saveSoloCache used,
   * or @actions/cache returns MISS due to version-from-paths mismatch
   * (see #316). Defaults to soloCacheArchivePath(dirname(stagingDir)).
   */
  cacheArchivePath?: string;
  nodeRustup?: boolean;
}): Promise<SoloRestoreResult> {
  const { keys, rootMap, stagingDir, log } = opts;
  // #316: use the canonical archive path that saveSoloCache also uses.
  // Different paths → different cache version → permanent MISS.
  const archivePath = opts.cacheArchivePath ?? soloCacheArchivePath(path.dirname(stagingDir));
  await ensureDir(path.dirname(archivePath));
  await fsp.rm(archivePath, { force: true });

  let matched: string | undefined;
  try {
    matched = await forgeNodeCache.restore({
      layer: "solo-toolchain-cache", paths: [archivePath], key: keys.exact,
      restoreKeys: opts.nodeRustup ? [] : keys.fallbacks, immutable: true, deferPublish: true, restore: restoreHouseActionsCache, log,
    });
  } catch (err) {
    log(`solo-toolchain-cache: restore failed: ${err instanceof Error ? err.message : String(err)}`);
    return { hit: false, matchedKey: "", restoredBytes: 0, archivePath: null, verified: false };
  }
  if (!matched) {
    log("solo-toolchain-cache: no cache entry matched any key");
    return { hit: false, matchedKey: "", restoredBytes: 0, archivePath: null, verified: false };
  }
  let archiveBytes = 0;
  try {
    archiveBytes = (await fsp.stat(archivePath)).size;
  } catch {
    // archive may not have actually landed; treat as miss
    return { hit: false, matchedKey: matched, restoredBytes: 0, archivePath: null, verified: false };
  }
  const magic = await detectCompressMagic(archivePath);
  const haveEncryptKey = getEnvTrimmed(EnvKey.SETUP_SOLDR_CACHE_ENCRYPT_KEY).length > 0;
  if (magic !== "zstd" && magic !== "gzip" && !haveEncryptKey) {
    log(`solo-toolchain-cache: restored archive has unknown codec, treating as miss`);
    return { hit: false, matchedKey: matched, restoredBytes: archiveBytes, archivePath, verified: false };
  }
  const stagingOut = path.join(stagingDir, "staged");
  try {
    await fsp.rm(stagingOut, { recursive: true, force: true });
    // matched is the actual key the restored entry was stored under, which
    // is what the encryption AAD was bound to on save.
    await decompressCache({ archivePath, targetDir: stagingOut, cacheKey: matched });
  } catch (err) {
    log(`solo-toolchain-cache: decompress failed: ${err instanceof Error ? err.message : String(err)}`);
    return { hit: false, matchedKey: matched, restoredBytes: archiveBytes, archivePath, verified: false };
  }
  // decompressCache extracts to dirname(targetDir)/<basename>/, so the
  // actual staged content lands under stagingOut. Verify by listing.
  const innerDirs = await fsp.readdir(stagingOut).catch(() => [] as string[]);
  let preservedConflicts: string[] = [];
  if (innerDirs.length === 0) {
    log("solo-toolchain-cache: restored archive was empty");
    return { hit: false, matchedKey: matched, restoredBytes: archiveBytes, archivePath, verified: false };
  }
  try {
    const applied = await applyStagedToLiveRoots(stagingOut, rootMap, opts.nodeRustup);
    preservedConflicts = applied.preservedConflicts;
    if (preservedConflicts.length > 0) {
      log(
        `solo-toolchain-cache: preserved ${preservedConflicts.length} pre-existing CARGO_HOME/bin ` +
          `entr${preservedConflicts.length === 1 ? "y" : "ies"} that differ from the cache (${preservedConflicts.join(", ")}); ` +
          "not reporting an exact hit, so the toolchain is provisioned and verified normally. " +
          "Remove or rename these entries to use the cached proxies (#610).",
      );
    }
    log(
      `solo-toolchain-cache: restored matched=${matched} archive=${archiveBytes}B ` +
        `applied files=${applied.appliedFiles} symlinks=${applied.appliedSymlinks} ` +
        `hardlinks=${applied.hardlinkSuccesses} copy-fallbacks=${applied.copyFallbacks} ` +
        `(#338 diagnostic)`,
    );
  } catch (err) {
    log(`solo-toolchain-cache: apply failed: ${err instanceof Error ? err.message : String(err)}`);
    return { hit: false, matchedKey: matched, restoredBytes: archiveBytes, archivePath, verified: false };
  }
  return {
    hit: soloExactHitAllowed({ matchedKey: matched, exactKey: keys.exact, preservedConflicts }),
    matchedKey: matched,
    restoredBytes: archiveBytes,
    archivePath,
    verified: true,
  };
}

/** Validate payloads of every target rustup claims is installed in a restored cache.
 * A cache can carry stale metadata for targets that were not requested by this
 * job; a subsequent rustup target add then incorrectly reports them installed.
 */
export async function verifyRegisteredTargetPayloads(opts: {
  channel: string;
  log: (message: string) => void;
  runRustup: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  readManifest?: (filename: string) => Promise<string>;
  isFile?: (filename: string) => Promise<boolean>;
}): Promise<boolean> {
  const fail = (reason: string): false => {
    opts.log(`solo-toolchain-cache: registered target validation failed: ${reason}`);
    return false;
  };
  try {
    const listed = await opts.runRustup(["target", "list", "--toolchain", opts.channel, "--installed"]);
    if (listed.code !== 0) return fail("cannot list installed targets");
    const targets = listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (targets.length === 0 || targets.some((target) => !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(target))) {
      return fail("invalid installed target list");
    }
    const which = await opts.runRustup(["which", "--toolchain", opts.channel, "rustc"]);
    const executable = which.stdout.trim();
    if (which.code !== 0 || !path.isAbsolute(executable) || !/^rustc(?:\.exe)?$/i.test(path.basename(executable))) {
      return fail("cannot resolve the selected toolchain");
    }
    const sysroot = path.dirname(path.dirname(executable));
    const readManifest = opts.readManifest ?? ((filename: string) => fsp.readFile(filename, "utf8"));
    const isFile = opts.isFile ?? (async (filename: string) => (await fsp.stat(filename)).isFile());
    for (const target of new Set(targets)) {
      const manifest = await readManifest(path.join(sysroot, "lib", "rustlib", `manifest-rust-std-${target}`));
      const entries = manifest.split(/\r?\n/).filter(Boolean);
      const prefix = `lib/rustlib/${target}/`;
      if (!entries.length || !entries.some((entry) => entry.startsWith(`file:${prefix}lib/libcore-`) && entry.endsWith(".rlib"))) {
        return fail(`invalid target manifest for ${target}`);
      }
      for (const entry of entries) {
        if (!entry.startsWith(`file:${prefix}`)) return fail(`invalid target manifest entry for ${target}`);
        const relative = entry.slice("file:".length);
        if (relative.split("/").some((part) => part === ".." || part === "." || !part || part.includes("\\"))) {
          return fail(`unsafe target manifest entry for ${target}`);
        }
        if (!(await isFile(path.join(sysroot, ...relative.split("/"))))) return fail(`missing target payload for ${target}`);
      }
    }
    return true;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Validate the payload of every component rustup has registered in the
 * restored toolchain (`lib/rustlib/components`), not only requested ones.
 * An entry saved after a later step added a component (e.g. soldr's
 * first-use `rustup component add clippy`) can carry the updated
 * `components` list without that component's files or manifest. rustup then
 * reports "component clippy is up to date" and refuses to run cargo-clippy
 * because it "is not applicable to the toolchain"; it cannot even remove it.
 */
export async function verifyRegisteredComponentPayloads(opts: {
  channel: string;
  log: (message: string) => void;
  runRustup: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  readFile?: (filename: string) => Promise<string>;
  exists?: (filename: string, kind: "file" | "dir") => Promise<boolean>;
}): Promise<boolean> {
  const fail = (reason: string): false => {
    opts.log(`solo-toolchain-cache: registered component validation failed: ${reason}`);
    return false;
  };
  try {
    const which = await opts.runRustup(["which", "--toolchain", opts.channel, "rustc"]);
    const executable = which.stdout.trim();
    if (which.code !== 0 || !path.isAbsolute(executable) || !/^rustc(?:\.exe)?$/i.test(path.basename(executable))) {
      return fail("cannot resolve the selected toolchain");
    }
    const sysroot = path.dirname(path.dirname(executable));
    const readFile = opts.readFile ?? ((filename: string) => fsp.readFile(filename, "utf8"));
    const exists = opts.exists ?? (async (filename: string, kind: "file" | "dir") => {
      const stat = await fsp.stat(filename).catch(() => null);
      return stat !== null && (kind === "file" ? stat.isFile() : stat.isDirectory());
    });
    const rustlib = path.join(sysroot, "lib", "rustlib");
    const components = (await readFile(path.join(rustlib, "components"))).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (components.length === 0) return fail("empty component registry");
    for (const component of new Set(components)) {
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(component)) return fail(`invalid component name ${component}`);
      let manifest: string;
      try {
        manifest = await readFile(path.join(rustlib, `manifest-${component}`));
      } catch {
        return fail(`missing manifest for registered component ${component}`);
      }
      const entries = manifest.split(/\r?\n/).filter(Boolean);
      if (entries.length === 0) return fail(`empty manifest for ${component}`);
      for (const entry of entries) {
        const match = /^(file|dir):(.+)$/.exec(entry);
        if (!match) return fail(`invalid manifest entry for ${component}`);
        const relative = match[2]!;
        if (relative.split("/").some((part) => part === ".." || part === "." || !part || part.includes("\\"))) {
          return fail(`unsafe manifest entry for ${component}`);
        }
        const kind = match[1] === "dir" ? "dir" : "file";
        if (!(await exists(path.join(sysroot, ...relative.split("/")), kind))) {
          return fail(`registered component ${component} is missing ${relative}`);
        }
      }
    }
    return true;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Environment for a restored-toolchain probe. `SOLDR_DYLINT_TOOLCHAIN`
 * makes soldr's proxies rewrite every toolchain selection to the Dylint
 * nightly, so a probe of the cached channel would observe the nightly
 * instead and condemn a valid restore (#622). `managedChannel` adds the
 * bootstrap-soldr pins.
 */
export function verifyProbeEnv(
  env: NodeJS.ProcessEnv,
  managedChannel: string | null,
): Record<string, string> {
  const probe: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && key !== "SOLDR_DYLINT_TOOLCHAIN") probe[key] = value;
  }
  if (managedChannel !== null) {
    Object.assign(probe, {
      RUSTUP_TOOLCHAIN: managedChannel,
      SOLDR_NO_GLOBAL_DELEGATION: "1",
      SOLDR_BROKER_AUTOSPAWN: "0",
      SOLDR_AS: "",
    });
  }
  return probe;
}

/**
 * Run `rustc --version` against the toolchain rustup picks by default
 * after a restore, and confirm the release matches the expected
 * `cacheChannel` from ToolchainSpec. Mismatch → caller should treat the
 * restore as a miss.
 *
 * Returns the observed release string (e.g. "1.84.1") and a match flag.
 * `expectedRelease` empty disables the check (returns `match: true`).
 */
export async function verifyRestoredToolchain(opts: {
  expectedRelease: string;
  expectedTargets?: string[];
  expectedComponents?: string[];
  checkRegisteredTargets?: boolean;
  readTargetManifest?: (filename: string) => Promise<string>;
  targetFileExists?: (filename: string) => Promise<boolean>;
  /** Check every component rustup registered, not only requested ones. */
  checkRegisteredComponents?: boolean;
  readComponentFile?: (filename: string) => Promise<string>;
  componentPathExists?: (filename: string, kind: "file" | "dir") => Promise<boolean>;
  channel: string;
  rustupCommand: string;
  bootstrapSoldr?: string;
  allowUnmanagedProbe?: boolean;
  log: (msg: string) => void;
  /** Test seam; production invokes rustup with the supplied arguments. */
  runRustup?: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  /** Test seam for file-based components such as rust-src. */
  pathExists?: (candidate: string) => Promise<boolean>;
  /** #794: resolves a dated channel (`nightly-YYYY-MM-DD`) to its commit. */
  resolveChannel?: ChannelIdentityResolver;
}): Promise<{ match: boolean; observedRelease: string | null; observedCommit?: string | null }> {
  const {
    expectedRelease,
    expectedTargets = [],
    expectedComponents = [],
    channel,
    rustupCommand,
    log,
  } = opts;
  const runRustup = opts.runRustup ?? (async (args: string[]) => {
    let stdout = "";
    let stderr = "";
    const isRustProbe = args[0] === "run" && args[1] === channel;
    if (isRustProbe && !opts.bootstrapSoldr && !opts.allowUnmanagedProbe) {
      throw new Error("verified Soldr bootstrap required for restored toolchain probe");
    }
    const managed = opts.bootstrapSoldr && isRustProbe;
    const tool = managed ? opts.bootstrapSoldr! : rustupCommand;
    let toolArgs = managed ? args.slice(2) : args;
    if (managed && toolArgs[0] === "cargo-miri") toolArgs = ["cargo", "miri", ...toolArgs.slice(1)];
    if (managed) toolArgs = ["--no-cache", ...toolArgs];
    const code = await new ToolRunner(tool, toolArgs, {
      env: verifyProbeEnv(process.env, managed ? channel : null),
      silent: true,
      ignoreReturnCode: true,
      listeners: {
        stdout: (data: Buffer) => { stdout += data.toString("utf8"); },
        stderr: (data: Buffer) => { stderr += data.toString("utf8"); },
      },
    }).exec();
    return { code, stdout, stderr };
  });
  let releaseMatch = true;
  let observedRelease: string | null = null;
  let observedCommit: string | null = null;
  if (expectedRelease.trim()) {
    let version: { code: number; stdout: string; stderr: string };
    try {
      version = await runRustup(["run", channel, "rustc", "--version", "--verbose"]);
    } catch (err) {
      log(`solo-toolchain-cache: rustc --version threw: ${err instanceof Error ? err.message : String(err)}`);
      return { match: false, observedRelease: null };
    }
    if (version.code !== 0) {
      log(`solo-toolchain-cache: rustc --version exited ${version.code}; cannot verify restore`);
      return { match: false, observedRelease: null };
    }
    // #636: --verbose adds the commit hash the restored identity is checked against.
    const parsed = parseRustcVersionVerbose(version.stdout);
    observedRelease = parsed?.release ?? null;
    observedCommit = parsed?.commitHash ?? null;
    if (observedRelease === null) {
      log(`solo-toolchain-cache: rustc --version output not parseable: ${version.stdout.trim()}`);
      return { match: false, observedRelease: null };
    }
    // #794: a dated channel is checked by commit identity, not by string.
    const resolved = datedChannel(expectedRelease) && opts.resolveChannel
      ? await opts.resolveChannel(expectedRelease.trim())
      : null;
    const verdict = toolchainIdentityMatches(
      expectedRelease.trim(),
      { release: observedRelease, commitHash: observedCommit },
      parseRustcCommitDate(version.stdout),
      resolved,
    );
    releaseMatch = verdict.match;
    log(
      `solo-toolchain-cache: verify rustc release expected=${expectedRelease} observed=${observedRelease} basis=${verdict.basis} match=${releaseMatch}`,
    );
  }

  const targets = [...new Set(expectedTargets.map((target) => target.trim()).filter(Boolean))];
  const runTargetProbe = async (target: string) => {
    const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "setup-soldr-target-probe-"));
    const source = path.join(tempDir, "probe.rs");
    const output = path.join(tempDir, "probe.rmeta");
    await fsp.writeFile(source, "pub fn setup_soldr_target_probe() {}\n", "utf8");
    let stderr = "";
    try {
      const probe = await runRustup(["run", channel, "rustc", "--target", target, "--crate-type", "lib", "--emit", "metadata", source, "-o", output]);
      stderr = probe.stderr;
      return { code: probe.code, stderr };
    } finally {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  };
  let targetsMatch = true;
  for (const target of targets) {
    let probe: { code: number; stderr: string };
    try {
      probe = await runTargetProbe(target);
    } catch (err) {
      probe = {
        code: -1,
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
    if (probe.code !== 0) {
      targetsMatch = false;
      log(`solo-toolchain-cache: target std probe failed target=${target} exit=${probe.code}: ${probe.stderr.trim()}`);
    } else {
      log(`solo-toolchain-cache: target std probe passed target=${target}`);
    }
  }
  let componentsMatch = true;
  const components = [...new Set(expectedComponents.map((component) => component.trim()).filter(Boolean))];
  if (components.length > 0) {
    let listed: { code: number; stdout: string; stderr: string };
    try {
      listed = await runRustup(["component", "list", "--toolchain", channel, "--installed"]);
    } catch (err) {
      listed = { code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
    }
    const installed = new Set(
      listed.stdout.split(/\r?\n/).map((line) => line.trim().split(/\s+/, 1)[0]).filter((name): name is string => Boolean(name)),
    );
    const installedName = (component: string): string =>
      component.endsWith("-preview") ? component.slice(0, -"-preview".length) : component;
    const missing = components.filter((component) => {
      const normalized = installedName(component);
      return ![...installed].some((name) => name === normalized || name.startsWith(`${normalized}-`));
    });
    componentsMatch = listed.code === 0 && missing.length === 0;
    if (!componentsMatch) {
      log(`solo-toolchain-cache: component verification failed channel=${channel} missing=${missing.join(",") || "list-command-failed"}`);
    }
    const executableComponents: Record<string, string> = {
      rustfmt: "rustfmt",
      clippy: "clippy-driver",
      miri: "cargo-miri",
      "rust-analyzer": "rust-analyzer",
    };
    for (const component of components) {
      const executable = executableComponents[installedName(component)];
      if (!executable) continue;
      const probe = await runRustup(["run", channel, executable, "--version"]).catch((err) => ({
        code: -1,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      }));
      if (probe.code !== 0) {
        componentsMatch = false;
        log(`solo-toolchain-cache: component payload probe failed component=${component} exit=${probe.code}`);
      }
    }
    if (components.includes("rust-src")) {
      const sysroot = await runRustup(["run", channel, "rustc", "--print", "sysroot"]).catch(() => ({ code: -1, stdout: "", stderr: "" }));
      const sourceManifest = path.join(sysroot.stdout.trim(), "lib", "rustlib", "src", "rust", "library", "Cargo.toml");
      const pathExists = opts.pathExists ?? (async (candidate: string) => fsp.access(candidate).then(() => true, () => false));
      if (sysroot.code !== 0 || !(await pathExists(sourceManifest))) {
        componentsMatch = false;
        log("solo-toolchain-cache: component payload probe failed component=rust-src");
      }
    }
  }
  const registeredTargetsMatch = !opts.checkRegisteredTargets || await verifyRegisteredTargetPayloads({
    channel, log, runRustup, readManifest: opts.readTargetManifest, isFile: opts.targetFileExists,
  });
  const registeredComponentsMatch = !opts.checkRegisteredComponents || await verifyRegisteredComponentPayloads({
    channel, log, runRustup, readFile: opts.readComponentFile, exists: opts.componentPathExists,
  });
  return {
    match: releaseMatch && targetsMatch && componentsMatch && registeredTargetsMatch && registeredComponentsMatch,
    observedRelease,
    observedCommit,
  };
}
