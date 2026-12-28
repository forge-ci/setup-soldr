// Wire `soldr load` into the cargo-registry-cache restore path on Windows
// runners where Defender's per-CreateFile scan + NTFS overhead dominate
// the wall clock for serial tar extraction. See zackees/setup-soldr#260
// and zackees/soldr#575.
//
// Strategy:
// - Detect the archive's first tar entry. If it's `SOLDR_MANIFEST.pb`,
//   the archive was produced by `soldr save` and we can use `soldr load`
//   for parallel extraction.
// - Otherwise fall through to the existing tar/zstd path so legacy
//   archives keep working.
//
// The detection avoids fully decompressing the archive — we only read
// the first ~2 KiB of decompressed bytes (one tar block of 512 bytes
// minimum, plus zstd frame slack).

import * as fs from "node:fs/promises";
import * as exec from "@actions/exec";
import { EnvKey, getEnvTrimmed, isFalsyFlag } from "./env.js";

/** Min soldr version with parallel-extract `soldr load`. Released in 0.7.46 alongside zackees/soldr#575. */
export const MIN_SOLDR_VERSION_FOR_LOAD = "0.7.46";

/**
 * Min soldr version safe to use for `soldr save`/`soldr load` round-trip
 * on cargo-registry cache. 0.7.47 includes zackees/soldr#591 (+x bit
 * preservation); 0.7.46 alone would corrupt executable cache files
 * (cargo `build-script-build` failed `execve` with EACCES). (#263)
 */
export const MIN_SOLDR_VERSION_FOR_SAVE_ROUNDTRIP = "0.7.47";

/**
 * Env var that opts cargo-registry-cache into the `soldr save`/`soldr load`
 * round-trip. Default off so the v0.9.20 wire-in stays dormant and the
 * legacy tar+zstd path keeps running until #263's measurement validates
 * the Windows wall-clock improvement.
 */
export const CARGO_REGISTRY_VIA_SOLDR_ENV = EnvKey.SOLDR_CARGO_REGISTRY_VIA_SOLDR;

/** True when [[CARGO_REGISTRY_VIA_SOLDR_ENV]] is set to a truthy value. */
export function cargoRegistryViaSoldrEnvOn(): boolean {
  const raw = getEnvTrimmed(EnvKey.SOLDR_CARGO_REGISTRY_VIA_SOLDR);
  return raw !== "" && !isFalsyFlag(raw);
}

/** Filename of the manifest at the root of every `soldr save` archive. */
const SOLDR_MANIFEST_NAME = "SOLDR_MANIFEST.pb";

/** Parse a `MAJOR.MINOR.PATCH` prefix from a version string. */
function parseSemver(value: string): [number, number, number] | null {
  const m = value.trim().replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]!), Number(m[2]!), Number(m[3]!)];
}

/** Compare two semvers; `true` if `value >= minimum`. */
export function semverGte(value: string, minimum: string): boolean {
  const got = parseSemver(value);
  const want = parseSemver(minimum);
  if (!got || !want) return false;
  for (let i = 0; i < 3; i += 1) {
    if (got[i]! > want[i]!) return true;
    if (got[i]! < want[i]!) return false;
  }
  return true;
}

/**
 * Sniff whether the archive's first tar entry is `SOLDR_MANIFEST.pb`,
 * indicating a `soldr save` archive. Returns `false` on any read or
 * decode error — the caller should fall through to the legacy path.
 *
 * Uses synchronous `tar -tf` + `head -1` via `spawnSync` so the
 * subprocesses are guaranteed to be reaped before this function
 * returns (avoiding test-runner timeout from leaked descriptors).
 */
export async function detectSoldrManifest(archivePath: string): Promise<boolean> {
  const { spawnSync } = await import("node:child_process");
  // We invoke tar with `-tf <archive>` directly — bsdtar (Windows) and
  // GNU tar (Linux/macOS) both auto-detect zstd by magic byte on modern
  // versions. Bounded by `timeout: 5000ms`; if tar takes longer than
  // that on a single header read, we treat the archive as not-soldr.
  let res;
  try {
    res = spawnSync("tar", ["-tf", archivePath], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 1024 * 1024,
    });
  } catch {
    return false;
  }
  if (res.error || res.status !== 0) return false;
  const first = (res.stdout ?? "").split(/\r?\n/, 2)[0]?.trim();
  return first === SOLDR_MANIFEST_NAME;
}

export interface SoldrLoadResult {
  used: boolean;
  durationMs: number;
  restoredFiles: number | null;
  restoredBytes: number | null;
}

export interface SoldrLoadOpts {
  archivePath: string;
  targetDir: string;
  soldrPath: string;
  soldrVersion: string;
  /** Pass `--auto-defender-exclude` on Windows runners. Default false. */
  autoDefenderExclude?: boolean;
  /** Pass `--profile-extract` for tuning. Default false. */
  profileExtract?: boolean;
  debug?: boolean;
  log?: (msg: string) => void;
}

export function parseSoldrLoadReport(stdout: string): {
  restoredFiles: number | null;
  restoredBytes: number | null;
} {
  for (const line of stdout.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean).reverse()) {
    try {
      const payload = JSON.parse(line) as Record<string, unknown>;
      const files = payload["cache_files_restored"];
      const bytes = payload["cache_bytes_restored"] ?? payload["restored_bytes"];
      return {
        restoredFiles: typeof files === "number" && Number.isFinite(files) ? files : null,
        restoredBytes: typeof bytes === "number" && Number.isFinite(bytes) ? bytes : null,
      };
    } catch {
      // Tolerate diagnostic noise around the final JSON payload.
    }
  }
  return { restoredFiles: null, restoredBytes: null };
}

/**
 * Attempt to invoke `soldr load` for parallel extraction. Returns
 * `{ used: false }` when the binary isn't available, the version is
 * too old, or the archive isn't in soldr format. Throws only on a
 * genuine extraction failure (so the caller can decide to fall back).
 */
export async function tryLoadViaSoldr(opts: SoldrLoadOpts): Promise<SoldrLoadResult> {
  const t0 = Date.now();
  const noOp: SoldrLoadResult = { used: false, durationMs: 0, restoredFiles: null, restoredBytes: null };
  const log = opts.log ?? ((): void => undefined);
  if (!opts.soldrPath) {
    if (opts.debug) log(`[debug] soldr-load-shim: no soldr binary path supplied`);
    return noOp;
  }
  if (!semverGte(opts.soldrVersion, MIN_SOLDR_VERSION_FOR_LOAD)) {
    if (opts.debug) {
      log(
        `[debug] soldr-load-shim: soldr ${opts.soldrVersion} < ${MIN_SOLDR_VERSION_FOR_LOAD}; falling back to tar+zstd`,
      );
    }
    return noOp;
  }
  try {
    const st = await fs.stat(opts.archivePath);
    if (!st.isFile()) return noOp;
  } catch {
    return noOp;
  }
  const isSoldrFormat = await detectSoldrManifest(opts.archivePath);
  if (!isSoldrFormat) {
    if (opts.debug) {
      log(
        `[debug] soldr-load-shim: ${opts.archivePath} is not a soldr-format archive (no SOLDR_MANIFEST.pb); falling back to tar+zstd`,
      );
    }
    return noOp;
  }
  const args: string[] = ["load", "--archive", opts.archivePath, "--cache-dir", opts.targetDir, "--json"];
  if (opts.autoDefenderExclude && process.platform === "win32") {
    args.push("--auto-defender-exclude");
  }
  if (opts.profileExtract) {
    args.push("--profile-extract");
  }
  if (opts.debug) log(`[debug] soldr-load-shim: invoking ${opts.soldrPath} ${args.join(" ")}`);
  let stdout = "";
  const code = await exec.exec(opts.soldrPath, args, {
    silent: true,
    ignoreReturnCode: true,
    listeners: {
      stdout: (data: Buffer) => {
        stdout += data.toString("utf8");
      },
    },
  });
  if (code !== 0) throw new Error(`soldr load exited with code ${code}`);
  const { restoredFiles, restoredBytes } = parseSoldrLoadReport(stdout);
  return { used: true, durationMs: Date.now() - t0, restoredFiles, restoredBytes };
}

export interface SoldrSaveResult {
  used: boolean;
  archivePath: string | null;
  archiveBytes: number;
  durationMs: number;
}

export interface SoldrSaveOpts {
  cacheDir: string;
  archivePath: string;
  soldrPath: string;
  soldrVersion: string;
  debug?: boolean;
  log?: (msg: string) => void;
}

/**
 * Bundle a cache directory via `soldr save` after the caller has selected a
 * Soldr-format plan. This deliberately does not re-read the rollout env var:
 * the persisted plan is authoritative across the main/post process boundary.
 */
export async function saveViaSoldr(opts: SoldrSaveOpts): Promise<SoldrSaveResult> {
  const t0 = Date.now();
  const noOp: SoldrSaveResult = { used: false, archivePath: null, archiveBytes: 0, durationMs: 0 };
  const log = opts.log ?? ((): void => undefined);
  if (!opts.soldrPath) {
    if (opts.debug) log(`[debug] soldr-save-shim: no soldr binary path supplied`);
    return noOp;
  }
  if (!semverGte(opts.soldrVersion, MIN_SOLDR_VERSION_FOR_SAVE_ROUNDTRIP)) {
    if (opts.debug) {
      log(
        `[debug] soldr-save-shim: soldr ${opts.soldrVersion} < ${MIN_SOLDR_VERSION_FOR_SAVE_ROUNDTRIP}; falling back to legacy save`,
      );
    }
    return noOp;
  }
  try {
    const st = await fs.stat(opts.cacheDir);
    if (!st.isDirectory()) return noOp;
  } catch {
    return noOp;
  }
  const args: string[] = [
    "save",
    "--cache-dir",
    opts.cacheDir,
    "--out",
    opts.archivePath,
  ];
  if (opts.debug) log(`[debug] soldr-save-shim: invoking ${opts.soldrPath} ${args.join(" ")}`);
  try {
    await exec.exec(opts.soldrPath, args);
  } catch (err) {
    if (opts.debug) {
      log(
        `[debug] soldr-save-shim: invocation threw: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return noOp;
  }
  let archiveBytes = 0;
  try {
    archiveBytes = (await fs.stat(opts.archivePath)).size;
  } catch {
    // Soldr save claimed success but archive vanished — fall back.
    return noOp;
  }
  return { used: true, archivePath: opts.archivePath, archiveBytes, durationMs: Date.now() - t0 };
}

/**
 * Compatibility wrapper for callers that have not resolved an archive plan.
 * The rollout env gate is checked once here; planned v2 callers use
 * [[saveViaSoldr]] directly so post-job environment drift cannot change format.
 */
export async function trySaveViaSoldr(opts: SoldrSaveOpts): Promise<SoldrSaveResult> {
  if (!cargoRegistryViaSoldrEnvOn()) {
    if (opts.debug) {
      (opts.log ?? ((): void => undefined))(
        `[debug] soldr-save-shim: ${CARGO_REGISTRY_VIA_SOLDR_ENV} not set; deferring to legacy tar+zstd save`,
      );
    }
    return { used: false, archivePath: null, archiveBytes: 0, durationMs: 0 };
  }
  return saveViaSoldr(opts);
}
