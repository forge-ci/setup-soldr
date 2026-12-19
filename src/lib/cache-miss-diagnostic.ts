// setup-soldr#796 (item 3): say why an Actions-cache restore missed.
//
// @actions/cache logs nothing on a miss. A miss on a key that exists is
// either a version mismatch (the entry's version hashes the restore paths,
// the compression method and the cross-OS flag; a runner without zstd falls
// back to gzip and computes a different one), a scope the run cannot read,
// or a service error. This lists the stored entries for the exact key and
// names which one it is. GETs only; any failure is logged and ignored.

export interface StoredCacheEntry {
  key: string;
  version: string;
  ref: string;
}

export interface CacheMissExplanation {
  kind: "absent" | "version-mismatch" | "scope" | "unexplained";
  message: string;
}

export function explainCacheMiss(_opts: {
  layer: string;
  key: string;
  requestedVersion: string;
  compressionMethod: string;
  runRef: string;
  readableRefs: readonly string[];
  entries: readonly StoredCacheEntry[];
}): CacheMissExplanation {
  return { kind: "unexplained", message: "" };
}

export function readableCacheRefs(_env: Readonly<Record<string, string | undefined>>, _defaultBranch: string | null): string[] {
  return [];
}

export async function diagnoseCacheMiss(_opts: {
  layer: string;
  key: string;
  paths: string[];
  env: Readonly<Record<string, string | undefined>>;
  defaultBranch: string | null;
  log: (message: string) => void;
  listEntries: (key: string) => Promise<StoredCacheEntry[]>;
  cacheVersion?: (paths: string[]) => Promise<{ version: string; compressionMethod: string }>;
}): Promise<CacheMissExplanation | null> {
  return null;
}
