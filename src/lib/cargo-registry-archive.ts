import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import * as core from "@actions/core";
import * as io from "@actions/io";
import * as tc from "@actions/tool-cache";

import type {
  CachePayloadCensus,
  CargoRegistryArchiveFormat,
  CargoRegistryArchivePlan,
} from "./types.js";
import { isEncryptedArchive } from "./cache-encrypt.js";
import { archiveSha256, copyWritableTree, extractCacheRoot, withExtractedTree } from "./extract-cache.js";
import { decompressCache } from "./cache-compress.js";
import { withMirror } from "./download-mirror.js";
import { downloadWithHeaders } from "./ensure-soldr.js";
import type { OptionalAttemptBudget } from "./optional-attempt.js";
import { runPipe } from "./run-pipe.js";
import { cacheProfileDefault, isLocalRunner } from "./local-profile.js";
import {
  MIN_SOLDR_VERSION_FOR_SAVE_ROUNDTRIP,
  saveViaSoldr,
  semverGte,
  tryLoadViaSoldr,
} from "./soldr-load-shim.js";

const OPTIONAL_EXTRA_BASENAMES = [".global-cache", "git"] as const;

export function cargoRegistryArchiveFormat(input: {
  encrypted: boolean;
  viaSoldr: boolean;
  sourceRef: boolean;
  runtimeCompatible?: boolean;
}): CargoRegistryArchiveFormat {
  return input.viaSoldr && !input.encrypted && !input.sourceRef && input.runtimeCompatible !== false
    ? "soldr-v2"
    : "legacy-v1";
}

export function planCargoRegistryArchive(input: {
  format: CargoRegistryArchiveFormat;
  cargoHome: string;
  runnerTemp: string;
}): CargoRegistryArchivePlan {
  if (input.format === "legacy-v1") {
    const registryArchivePath = `${path.join(input.cargoHome, "registry")}.tar.zst`;
    return {
      format: input.format,
      registryArchivePath,
      extrasArchivePath: "",
      restorePaths: [registryArchivePath],
    };
  }
  const root = path.join(input.runnerTemp, "setup-soldr-cargo-registry", "v2");
  const registryArchivePath = path.join(root, "registry.soldr.tar.zst");
  const extrasArchivePath = path.join(root, "extras.tar.zst");
  return {
    format: input.format,
    registryArchivePath,
    extrasArchivePath,
    restorePaths: [registryArchivePath, extrasArchivePath],
  };
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

export async function cargoRegistryPayloadPaths(cargoHome: string): Promise<{
  registry: string;
  extras: string[];
}> {
  const registry = path.join(cargoHome, "registry");
  const extras: string[] = [];
  for (const basename of OPTIONAL_EXTRA_BASENAMES) {
    const candidate = path.join(cargoHome, basename);
    if (await exists(candidate)) extras.push(candidate);
  }
  return { registry, extras };
}

const CARGO_REGISTRY_ZSTD_VERSION = "1.5.7";
const CARGO_REGISTRY_ZSTD_WIN64_SHA256 =
  "acb4e8111511749dc7a3ebedca9b04190e37a17afeb73f55d4425dbf0b90fad9";

export function cargoRegistryZstdAsset(arch = process.arch): string {
  if (arch === "ia32") {
    throw new Error("cargo-registry Soldr v2 does not support 32-bit Windows runners");
  }
  return `https://github.com/facebook/zstd/releases/download/v${CARGO_REGISTRY_ZSTD_VERSION}/zstd-v${CARGO_REGISTRY_ZSTD_VERSION}-win64.zip`;
}

async function findNamedFile(root: string, basename: string): Promise<string | null> {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === basename.toLowerCase()) return full;
    if (entry.isDirectory()) {
      const nested = await findNamedFile(full, basename);
      if (nested) return nested;
    }
  }
  return null;
}

export async function resolveCargoRegistryZstd(budget?: OptionalAttemptBudget): Promise<string> {
  const existing = await io.which("zstd", false);
  if (existing) return existing;
  if (process.platform !== "win32") {
    throw new Error("cargo-registry Soldr v2 requires zstd on PATH outside Windows");
  }
  const root = path.join(
    process.env["RUNNER_TEMP"] || os.tmpdir(),
    "setup-soldr-tools",
    `zstd-${CARGO_REGISTRY_ZSTD_VERSION}-${process.arch}`,
  );
  const cached = await findNamedFile(root, "zstd.exe");
  if (cached) return cached;
  await fs.mkdir(root, { recursive: true });
  const zipPath = path.join(root, "zstd.zip");
  await withMirror(cargoRegistryZstdAsset(), process.env, async (url, _mirrored, signal) => {
    await fs.rm(zipPath, { force: true });
    if (signal) await downloadWithHeaders(url, zipPath, {}, {}, signal);
    else await tc.downloadTool(url, zipPath);
    const digest = createHash("sha256").update(await fs.readFile(zipPath)).digest("hex");
    if (digest !== CARGO_REGISTRY_ZSTD_WIN64_SHA256) {
      throw new Error(`downloaded zstd archive failed SHA-256 verification (got ${digest})`);
    }
  }, undefined, budget);
  const extracted = await tc.extractZip(zipPath, path.join(root, "extracted"));
  const downloaded = await findNamedFile(extracted, "zstd.exe");
  if (!downloaded) throw new Error("downloaded zstd archive did not contain zstd.exe");
  return downloaded;
}

export async function writeCargoRegistryExtrasArchive(
  cargoHome: string,
  extras: string[],
  archivePath: string,
  // Runner profile: GitHub -3, local runner (ACT) -1.
  level: string = cacheProfileDefault("cargo-registry-extras-zstd-level", isLocalRunner(process.env)),
): Promise<void> {
  await fs.mkdir(path.dirname(archivePath), { recursive: true });
  const manifestRoot = await fs.mkdtemp(path.join(os.tmpdir(), "setup-soldr-cargo-extras-"));
  const manifestPath = path.join(manifestRoot, "manifest.txt");
  try {
    const basenames = extras.map((entry) => path.basename(entry));
    await fs.writeFile(manifestPath, basenames.map((entry) => `${entry}\n`).join(""), "utf8");
    const zstd = await resolveCargoRegistryZstd();
    await runPipe(
      ["tar", ["-cf", "-", "-C", cargoHome, "-T", manifestPath]],
      [zstd, ["-T0", `-${level}`, "-f", "-o", archivePath]],
    );
  } finally {
    await fs.rm(manifestRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function extractCargoRegistryExtrasArchive(
  cargoHome: string,
  archivePath: string,
  budget?: OptionalAttemptBudget,
): Promise<void> {
  const zstd = await resolveCargoRegistryZstd(budget);
  await fs.mkdir(cargoHome, { recursive: true });
  await runPipe(
    [zstd, ["-d", "-T0", "-c", archivePath]],
    ["tar", ["-xf", "-", "-C", cargoHome]],
  );
}

export async function cargoRegistryPayloadCensus(
  cargoHome: string,
  topN: number,
): Promise<CachePayloadCensus> {
  const payload = await cargoRegistryPayloadPaths(cargoHome);
  const roots = [payload.registry, ...payload.extras];
  const topFiles: Array<{ path: string; bytes: number }> = [];
  const topDirectories: Array<{ path: string; bytes: number }> = [];
  const topSubtrees: Array<{ path: string; bytes: number; files: number }> = [];
  let bytes = 0;
  let files = 0;
  let symlinks = 0;
  let directories = 0;

  const walk = async (entry: string, relative: string): Promise<{ bytes: number; files: number }> => {
    let stat;
    try {
      stat = await fs.lstat(entry);
    } catch {
      return { bytes: 0, files: 0 };
    }
    if (stat.isSymbolicLink()) {
      symlinks += 1;
      return { bytes: 0, files: 0 };
    }
    if (stat.isFile()) {
      bytes += stat.size;
      files += 1;
      topFiles.push({ path: relative, bytes: stat.size });
      return { bytes: stat.size, files: 1 };
    }
    if (!stat.isDirectory()) return { bytes: 0, files: 0 };
    directories += 1;
    let directoryBytes = 0;
    let directoryFiles = 0;
    for (const child of await fs.readdir(entry)) {
      const childStats = await walk(path.join(entry, child), path.join(relative, child));
      directoryBytes += childStats.bytes;
      directoryFiles += childStats.files;
    }
    topDirectories.push({ path: relative, bytes: directoryBytes });
    return { bytes: directoryBytes, files: directoryFiles };
  };

  for (const root of roots) {
    const basename = path.basename(root);
    const subtree = await walk(root, basename);
    topSubtrees.push({ path: basename, bytes: subtree.bytes, files: subtree.files });
  }
  const limit = Math.max(0, Math.min(50, Math.floor(topN)));
  topFiles.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  topDirectories.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  topSubtrees.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
  return {
    bytes,
    files,
    symlinks,
    directories,
    inputs: roots.map((entry) => path.basename(entry)),
    topFiles: topFiles.slice(0, limit),
    topDirectories: topDirectories.slice(0, limit),
    topSubtrees: topSubtrees.slice(0, limit),
    skipped: [],
  };
}

async function treeStats(target: string): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const walk = async (entry: string): Promise<void> => {
    let stat;
    try { stat = await fs.lstat(entry); } catch { return; }
    if (stat.isDirectory()) {
      for (const child of await fs.readdir(entry)) await walk(path.join(entry, child));
    } else if (stat.isFile()) {
      bytes += stat.size;
      files += 1;
    }
  };
  await walk(target);
  return { bytes, files };
}

async function payloadStats(cargoHome: string): Promise<{ bytes: number; files: number }> {
  const payload = await cargoRegistryPayloadPaths(cargoHome);
  const roots = [payload.registry, ...payload.extras];
  let bytes = 0;
  let files = 0;
  for (const root of roots) {
    const stats = await treeStats(root);
    bytes += stats.bytes;
    files += stats.files;
  }
  return { bytes, files };
}

export interface CargoRegistryArchiveResult {
  used: boolean;
  codecPath: "legacy-v1" | "soldr-v2" | "unsupported";
  archiveBytes: number;
  restoredBytes: number;
  restoredFiles: number;
  durationMs: number;
}

/** Injectable archive primitives keep payload orchestration independently testable. */
export interface CargoRegistryArchiveOperations {
  saveRegistry: (cacheDir: string, archivePath: string) => Promise<boolean>;
  restoreRegistry: (
    archivePath: string,
    targetDir: string,
  ) => Promise<{ used: boolean; restoredFiles: number | null; restoredBytes: number | null }>;
  saveExtras: (cargoHome: string, extras: string[], archivePath: string) => Promise<void>;
  restoreExtras: (cargoHome: string, archivePath: string) => Promise<void>;
}

export async function saveCargoRegistryArchive(input: {
  plan: CargoRegistryArchivePlan;
  cargoHome: string;
  soldrPath: string;
  soldrVersion: string;
  debug?: boolean;
  log?: (message: string) => void;
  operations?: Partial<CargoRegistryArchiveOperations>;
}): Promise<CargoRegistryArchiveResult> {
  const started = Date.now();
  const payload = await cargoRegistryPayloadPaths(input.cargoHome);
  if (input.plan.format !== "soldr-v2") {
    return { used: false, codecPath: "legacy-v1", archiveBytes: 0, restoredBytes: 0, restoredFiles: 0, durationMs: 0 };
  }
  if (!semverGte(input.soldrVersion, MIN_SOLDR_VERSION_FOR_SAVE_ROUNDTRIP)) {
    return { used: false, codecPath: "unsupported", archiveBytes: 0, restoredBytes: 0, restoredFiles: 0, durationMs: 0 };
  }
  await fs.mkdir(path.dirname(input.plan.registryArchivePath), { recursive: true });
  await Promise.all([
    fs.rm(input.plan.registryArchivePath, { force: true }),
    fs.rm(input.plan.extrasArchivePath, { force: true }),
  ]);
  const registrySaved = input.operations?.saveRegistry
    ? await input.operations.saveRegistry(payload.registry, input.plan.registryArchivePath)
    : (
        await saveViaSoldr({
          cacheDir: payload.registry,
          archivePath: input.plan.registryArchivePath,
          soldrPath: input.soldrPath,
          soldrVersion: input.soldrVersion,
          debug: input.debug,
          log: input.log,
        })
      ).used;
  if (!registrySaved) {
    throw new Error("Soldr v2 cargo-registry save did not produce a registry archive");
  }
  if (input.operations?.saveExtras) {
    await input.operations.saveExtras(
      input.cargoHome,
      payload.extras,
      input.plan.extrasArchivePath,
    );
  } else {
    await writeCargoRegistryExtrasArchive(
      input.cargoHome,
      payload.extras,
      input.plan.extrasArchivePath,
    );
  }
  const registryBytes = (await fs.stat(input.plan.registryArchivePath)).size;
  const extrasBytes = (await fs.stat(input.plan.extrasArchivePath)).size;
  const stats = await payloadStats(input.cargoHome);
  return {
    used: true,
    codecPath: "soldr-v2",
    archiveBytes: registryBytes + extrasBytes,
    restoredBytes: stats.bytes,
    restoredFiles: stats.files,
    durationMs: Date.now() - started,
  };
}

export async function restoreCargoRegistryArchive(input: {
  budget?: OptionalAttemptBudget;
  plan: CargoRegistryArchivePlan;
  cargoHome: string;
  soldrPath: string;
  soldrVersion: string;
  cacheKey: string;
  autoDefenderExclude?: boolean;
  debug?: boolean;
  log?: (message: string) => void;
  operations?: Partial<CargoRegistryArchiveOperations>;
  env?: NodeJS.ProcessEnv;
}): Promise<CargoRegistryArchiveResult> {
  const started = Date.now();
  const root = extractCacheRoot(input.env);
  const registry = path.join(input.cargoHome, "registry");
  const restore = async (
    archive: string,
    format: string,
    destination: string,
    extract: (directory: string) => Promise<{ restoredBytes?: number | null; restoredFiles?: number | null }>,
  ): Promise<{ restoredBytes?: number | null; restoredFiles?: number | null }> => {
    // Encrypted archive contents must stay in the job's own cache.
    if (!root || await isEncryptedArchive(archive)) return extract(destination);
    const sha256 = await archiveSha256(archive);
    let result: Awaited<ReturnType<typeof extract>> = {};
    const payload = path.basename(destination);
    return withExtractedTree({
      root, sha256, extractor: `setup-soldr-registry-${format}/1`, fallback: destination, warn: core.warning,
      extract: async (directory) => {
        result = await extract(directory === destination ? directory : path.join(directory, payload));
      },
      use: (tree, stamp) => {
        if (!stamp) return result;
        // An empty legacy restore is treated as a miss by the caller.
        if (stamp.files) copyWritableTree(path.join(tree, payload), destination);
        return { restoredBytes: stamp.bytes, restoredFiles: stamp.files };
      },
    });
  };
  const { registryArchivePath, extrasArchivePath } = input.plan;
  if (input.plan.format === "legacy-v1") {
    const archiveBytes = (await fs.stat(registryArchivePath)).size;
    const result = await restore(registryArchivePath, "legacy-v1", registry, async (directory) => {
      const unpacked = await decompressCache({
        archivePath: registryArchivePath,
        targetDir: directory,
        cacheKey: input.cacheKey,
        debug: input.debug,
        log: input.log,
      });
      return { restoredBytes: unpacked.inflatedBytes, restoredFiles: unpacked.fileCount };
    });
    return {
      used: true, codecPath: "legacy-v1", archiveBytes,
      restoredBytes: result.restoredBytes ?? 0, restoredFiles: result.restoredFiles ?? 0,
      durationMs: Date.now() - started,
    };
  }
  if (!semverGte(input.soldrVersion, MIN_SOLDR_VERSION_FOR_SAVE_ROUNDTRIP)) {
    return { used: false, codecPath: "unsupported", archiveBytes: 0, restoredBytes: 0, restoredFiles: 0, durationMs: 0 };
  }
  const registryRestore = await restore(registryArchivePath, "soldr-v2", registry, async (targetDir) => {
    const result = input.operations?.restoreRegistry
      ? await input.operations.restoreRegistry(registryArchivePath, targetDir)
      : await tryLoadViaSoldr({
        archivePath: registryArchivePath, targetDir, soldrPath: input.soldrPath,
        soldrVersion: input.soldrVersion, autoDefenderExclude: input.autoDefenderExclude, debug: input.debug, log: input.log,
      });
    if (!result.used) throw new Error("Soldr v2 cargo-registry archive is corrupt or incompatible");
    const files = result.restoredFiles;
    if (typeof files !== "number" || !Number.isInteger(files) || files <= 0) {
      throw new Error("Soldr v2 cargo-registry archive is unusable: restore reported no files");
    }
    return result;
  });
  const restoredFiles = registryRestore.restoredFiles ?? 0;
  if (await exists(extrasArchivePath)) {
    await restore(extrasArchivePath, "extras-v1", input.cargoHome, async (directory) => {
      if (input.operations?.restoreExtras) await input.operations.restoreExtras(directory, extrasArchivePath);
      else await extractCargoRegistryExtrasArchive(directory, extrasArchivePath, input.budget);
      return {};
    });
  }
  const registryBytes = (await fs.stat(input.plan.registryArchivePath)).size;
  const extrasBytes = await exists(input.plan.extrasArchivePath)
    ? (await fs.stat(input.plan.extrasArchivePath)).size
    : 0;
  return {
    used: true,
    codecPath: "soldr-v2",
    archiveBytes: registryBytes + extrasBytes,
    restoredBytes: registryRestore.restoredBytes ?? 0,
    restoredFiles,
    durationMs: Date.now() - started,
  };
}

/**
 * setup-soldr#796: the cargo-registry restore's own time. The download runs in
 * parallel-restore; extraction waits until soldr is installed and verified, so
 * `now - download start` would also count the rustup install in between.
 */
export function cargoRegistryRestoreMs(
  download: { startedMs: number; downloadMs: number },
  extract: { extractStartedMs: number; nowMs: number } | null,
): number {
  return download.downloadMs + (extract ? Math.max(0, extract.nowMs - extract.extractStartedMs) : 0);
}
