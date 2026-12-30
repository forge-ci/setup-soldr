import * as fs from "node:fs";
import * as path from "node:path";
import * as exec from "@actions/exec";
import { shortJsonHash, sanitizeFragment } from "./cache-keys.js";

export interface BlessedPrepareCachePlan {
  enabled: boolean;
  schemaVersion: 3;
  target: string;
  key: string;
  /**
   * Stable, host/target/repository-scoped prefixes. These deliberately omit
   * the Soldr release so immutable toolchain payloads survive frequent Soldr
   * releases. `soldr prepare --restore --save` validates/fills version gaps
   * before promoting a fallback to the current exact key.
   */
  restoreKeys: string[];
  archivePath: string;
  archivePaths: string[];
}

export interface BlessedPrepareCacheUse {
  effectiveExactHit: boolean;
  fallbackHit: boolean;
  restore: boolean;
  save: boolean;
}

export interface BlessedPrepareRestoreValidation {
  hit: boolean;
  matchedKey: string;
  archiveBytes: number;
  archivesUsable: boolean;
}

const TRIPLE = /^[a-z0-9]+(?:_[a-z0-9]+)*-[a-z0-9]+(?:-[a-z0-9]+)+$/;

export function parseSingleCrossTarget(raw: string): string | null {
  const values = [...new Set(raw.split(/[\s,]+/).map((v) => v.trim().toLowerCase()).filter(Boolean))].sort();
  if (values.length === 0) return null;
  if (values.length > 1) {
    throw new Error(
      `cross-targets accepts one target per job because soldr prepare exports one target environment; use a matrix for: ${values.join(", ")}`,
    );
  }
  const target = values[0]!;
  if (target === "all" || !TRIPLE.test(target) || target.split("-").length < 3) {
    throw new Error(
      `cross-targets requires one canonical Rust target triple (for example x86_64-pc-windows-msvc); aliases such as '${target}' are not accepted`,
    );
  }
  return target;
}

/**
 * Dylint's `dylint-targets` input, unlike `cross-targets`, legitimately wants
 * a matrix: one Dylint job type-checks the workspace against several target
 * triples in a single pass (ci.yml#9). Validate and normalize the whole set;
 * caller folds it into the Dylint cache identity so each declared target set
 * gets its own cache generation.
 */
export function parseDylintTargets(raw: string): string[] {
  const values = [...new Set(raw.split(/[\s,]+/).map((v) => v.trim().toLowerCase()).filter(Boolean))].sort();
  for (const target of values) {
    if (target === "all" || !TRIPLE.test(target) || target.split("-").length < 3) {
      throw new Error(
        `dylint-targets requires canonical Rust target triples (for example x86_64-pc-windows-msvc); aliases such as '${target}' are not accepted`,
      );
    }
  }
  return values;
}

export function prepareTargetsFor(crossTarget: string | null): string[] {
  return crossTarget === "universal2-apple-darwin"
    ? ["x86_64-apple-darwin", "aarch64-apple-darwin"]
    : crossTarget ? [crossTarget] : [];
}

export function mergeToolchainTargets(existing: string[], crossTarget: string | null): string[] {
  const expanded = prepareTargetsFor(crossTarget);
  return [...new Set([...existing, ...expanded].map((v) => v.trim().toLowerCase()).filter(Boolean))].sort();
}

export function blessedPrepareCacheKey(input: {
  runnerOs: string;
  runnerArch: string;
  target: string;
  soldrRepo: string;
  soldrVersion: string;
  keySuffix?: string;
}): string {
  const base = blessedPrepareCacheBase(input);
  const soldrHash = shortJsonHash({ soldr_version: input.soldrVersion.trim() });
  // #513: honor `cache-key-suffix` like the other cache families so a
  // run-scoped namespace can be found and deleted by its owner.
  const suffix = input.keySuffix?.trim() ?? "";
  return suffix ? `${base}-s${soldrHash}-x${sanitizeFragment(suffix)}` : `${base}-s${soldrHash}`;
}

function blessedPrepareCacheBase(input: {
  runnerOs: string;
  runnerArch: string;
  target: string;
  soldrRepo: string;
}): string {
  const repoHash = shortJsonHash({ repo: input.soldrRepo.trim() });
  return `setup-soldr-prepare-v3-${sanitizeFragment(input.runnerOs)}-${sanitizeFragment(input.runnerArch)}-${sanitizeFragment(input.target)}-r${repoHash}`;
}

export function planBlessedPrepareCache(input: {
  enabled: boolean;
  cacheEnabled: boolean;
  ref: string;
  runnerTemp: string;
  runnerOs: string;
  runnerArch: string;
  target: string | null;
  soldrRepo: string;
  soldrVersion: string;
  keySuffix?: string;
}): BlessedPrepareCachePlan {
  const target = input.target ?? "";
  const enabled = input.enabled && input.cacheEnabled && !input.ref.trim() && Boolean(target);
  // Keep the established archive path even though the key schema is v3:
  // @actions/cache includes the path list in its internal cache version.
  const archiveRoot = target
    ? path.join(input.runnerTemp, "setup-soldr-prepare", "v2", sanitizeFragment(target))
    : "";
  const archivePaths = target === "universal2-apple-darwin"
    ? prepareTargetsFor(target).map((realTarget) => path.join(archiveRoot, `${sanitizeFragment(realTarget)}.tar.zst`))
    : target ? [path.join(archiveRoot, "prepared.tar.zst")] : [];
  // A suffixed (namespaced) key never falls back to another namespace's
  // entry: the namespace is the isolation boundary (#513).
  const restoreKeys = enabled && !input.keySuffix?.trim()
    ? [`${blessedPrepareCacheBase({ ...input, target })}-`]
    : [];
  return {
    enabled,
    schemaVersion: 3,
    target,
    key: enabled ? blessedPrepareCacheKey({ ...input, target }) : "",
    restoreKeys,
    archivePath: archivePaths[0] ?? "",
    archivePaths,
  };
}

export function buildPrepareArgs(input: { target: string; githubEnv?: string; archivePath?: string; restore?: boolean; save?: boolean }): string[] {
  const args = ["prepare", "--target", input.target];
  if (input.githubEnv?.trim()) args.push("--github-env", input.githubEnv.trim());
  if (input.restore && input.archivePath) args.push("--restore", input.archivePath);
  if (input.save && input.archivePath) args.push("--save", input.archivePath);
  return args;
}

export function decideBlessedPrepareCacheUse(input: {
  enabled: boolean;
  exactHit: boolean;
  matchedKey: string;
  archivesExist: boolean;
}): BlessedPrepareCacheUse {
  const effectiveExactHit = input.enabled && input.exactHit && input.archivesExist;
  const fallbackHit = input.enabled
    && !input.exactHit
    && Boolean(input.matchedKey)
    && input.archivesExist;
  return {
    effectiveExactHit,
    fallbackHit,
    restore: effectiveExactHit || fallbackHit,
    save: input.enabled && !effectiveExactHit,
  };
}

/** A matched prepared cache is usable only when every expected archive is non-empty. */
export function validateBlessedPrepareRestore(input: {
  hit: boolean;
  matchedKey: string;
  archivePaths: string[];
  exists?: (file: string) => boolean;
  statSize?: (file: string) => number;
  warn?: (message: string) => void;
}): BlessedPrepareRestoreValidation {
  const exists = input.exists ?? fs.existsSync;
  const statSize = input.statSize ?? ((file: string) => fs.statSync(file).size);
  let archiveBytes = 0;
  let archivesUsable = input.archivePaths.length > 0;
  for (const archivePath of input.archivePaths) {
    try {
      if (!exists(archivePath)) {
        archivesUsable = false;
        continue;
      }
      const bytes = statSize(archivePath);
      archiveBytes += Math.max(0, bytes);
      if (bytes <= 0) archivesUsable = false;
    } catch {
      archivesUsable = false;
    }
  }
  if (input.matchedKey && !archivesUsable) {
    input.warn?.(
      `blessed-prepare-cache: matched key=${input.matchedKey} archive=${archiveBytes}B ` +
      "but one or more prepared archives are missing or empty; treating as miss",
    );
    return { hit: false, matchedKey: "", archiveBytes, archivesUsable: false };
  }
  return { hit: input.hit, matchedKey: input.matchedKey, archiveBytes, archivesUsable };
}

export const MIN_CROSS_SOLDR_VERSION = "0.8.43";

function parseRuntimeVersion(version: string): number[] | undefined {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version.trim());
  if (!match) return undefined;
  const numbers = match.slice(1).map(Number);
  return numbers.every(Number.isSafeInteger) ? numbers : undefined;
}

export function assertMinimumSoldrVersion(version: string, minimum = MIN_CROSS_SOLDR_VERSION): void {
  const actual = parseRuntimeVersion(version);
  const required = parseRuntimeVersion(minimum);
  if (actual && required) {
    for (const index of [0, 1, 2]) {
      if (actual[index] !== required[index]) {
        if (actual[index]! > required[index]!) return;
        throw new Error(`cross-targets requires soldr ${minimum} or newer; installed ${version}`);
      }
    }
    return;
  }
  throw new Error(`cross-targets requires soldr ${minimum} or newer; invalid runtime version`);
}

/** soldr's own report that every toolchain it used came from outside its
 * writable roots (for example xwin served from the read-only
 * `soldr-lower` layer), so `--save` deliberately wrote no archive (#5157). */
const NOTHING_TO_SAVE_MARKER = "soldr prepare: nothing to save";

export interface BlessedPrepareOutcome {
  /** False when soldr reported nothing to save; the post step then skips
   * the cache save because the archive does not exist. */
  archiveSaved: boolean;
}

export async function executeBlessedPrepare(input: {
  soldrPath: string;
  target: string;
  githubEnv?: string;
  archivePath?: string;
  restore?: boolean;
  save?: boolean;
  execCommand?: (command: string, args: string[]) => Promise<{ exitCode: number; output: string }>;
  exists?: (file: string) => boolean;
  statSize?: (file: string) => number;
}): Promise<BlessedPrepareOutcome> {
  const run = input.execCommand ?? (async (command: string, args: string[]) => {
    const result = await exec.getExecOutput(command, args);
    return { exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}` };
  });
  const { output } = await run(input.soldrPath, buildPrepareArgs(input));
  if (!input.save || !input.archivePath) return { archiveSaved: false };
  const exists = input.exists ?? fs.existsSync;
  const size = input.statSize ?? ((file) => fs.statSync(file).size);
  const archiveExists = exists(input.archivePath);
  if (archiveExists && size(input.archivePath) > 0) return { archiveSaved: true };
  // Fail closed: only soldr's explicit report excuses a missing archive.
  // A zero-byte file, or a silent miss, is still a broken prepare.
  if (!archiveExists && output.includes(NOTHING_TO_SAVE_MARKER)) {
    return { archiveSaved: false };
  }
  throw new Error(`soldr prepare completed without a non-empty archive at ${input.archivePath}`);
}
