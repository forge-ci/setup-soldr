// setup-soldr#796 (item 3): say why an Actions-cache restore missed.
//
// @actions/cache logs nothing on a miss. A miss on a key that exists is
// either a version mismatch (the entry's version hashes the restore paths,
// the compression method and the cross-OS flag; a runner without zstd falls
// back to gzip and computes a different one), a scope the run cannot read,
// or a service error. This lists the stored entries for the exact key and
// names which one it is. GETs only; any failure is logged and ignored.

import { readFileSync } from "node:fs";
import * as github from "@actions/github";
import * as cacheUtils from "@actions/cache/lib/internal/cacheUtils.js";

export interface StoredCacheEntry {
  key: string;
  version: string;
  ref: string;
}

export interface CacheMissExplanation {
  kind: "absent" | "version-mismatch" | "scope" | "unexplained";
  message: string;
}

const short = (version: string): string => version.slice(0, 12);

export function explainCacheMiss(opts: {
  layer: string;
  key: string;
  requestedVersion: string;
  compressionMethod: string;
  runRef: string;
  readableRefs: readonly string[];
  entries: readonly StoredCacheEntry[];
}): CacheMissExplanation {
  const requested = `requested version ${short(opts.requestedVersion)} (compression ${opts.compressionMethod})`;
  // The API matches `key` as a prefix; only the exact key is this entry.
  const exact = opts.entries.filter((entry) => entry.key === opts.key);
  if (exact.length === 0) {
    return { kind: "absent", message: `no entry with this key exists (evicted or never saved); ${requested}` };
  }
  const listed = exact.map((entry) => `${short(entry.version)} on ${entry.ref}`).join(", ");
  const sameVersion = exact.filter((entry) => entry.version === opts.requestedVersion);
  if (sameVersion.length === 0) {
    return {
      kind: "version-mismatch",
      message:
        `version mismatch: ${requested}, stored ${listed}. The version hashes the restore paths, ` +
        "the compression method (gzip when zstd is not on PATH) and the cross-OS flag",
    };
  }
  const readable = new Set(opts.readableRefs);
  if (!sameVersion.some((entry) => readable.has(entry.ref))) {
    return {
      kind: "scope",
      message: `stored only on ${sameVersion.map((entry) => entry.ref).join(", ")}, which ${opts.runRef || "this run"} cannot read; ${requested}`,
    };
  }
  return {
    kind: "unexplained",
    message: `a matching entry (${listed}) is readable from ${opts.runRef || "this run"}, but the restore returned no match: a cache service error or an eviction race`,
  };
}

/** The refs whose caches a run can restore: its own, the PR base, the default branch. */
export function readableCacheRefs(env: Readonly<Record<string, string | undefined>>, defaultBranch: string | null): string[] {
  const refs: string[] = [];
  const add = (ref: string): void => {
    if (ref && !refs.includes(ref)) refs.push(ref);
  };
  add((env["GITHUB_REF"] ?? "").trim());
  const baseRef = (env["GITHUB_BASE_REF"] ?? "").trim();
  if (baseRef) add(`refs/heads/${baseRef}`);
  if (defaultBranch?.trim()) add(`refs/heads/${defaultBranch.trim()}`);
  return refs;
}

export async function diagnoseCacheMiss(opts: {
  layer: string;
  key: string;
  paths: string[];
  env: Readonly<Record<string, string | undefined>>;
  defaultBranch: string | null;
  log: (message: string) => void;
  listEntries: (key: string) => Promise<StoredCacheEntry[]>;
  cacheVersion?: (paths: string[]) => Promise<{ version: string; compressionMethod: string }>;
}): Promise<CacheMissExplanation | null> {
  try {
    const { version, compressionMethod } = await (opts.cacheVersion ?? actionsCacheVersion)(opts.paths);
    const entries = await opts.listEntries(opts.key);
    const explanation = explainCacheMiss({
      layer: opts.layer,
      key: opts.key,
      requestedVersion: version,
      compressionMethod,
      runRef: (opts.env["GITHUB_REF"] ?? "").trim(),
      readableRefs: readableCacheRefs(opts.env, opts.defaultBranch),
      entries,
    });
    opts.log(`${opts.layer}: miss on ${opts.key}: ${explanation.message}`);
    return explanation;
  } catch (err) {
    opts.log(`${opts.layer}: could not explain the miss on ${opts.key}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** The version @actions/cache's restoreCache asks for (no cross-OS archive). */
export async function actionsCacheVersion(paths: string[]): Promise<{ version: string; compressionMethod: string }> {
  const compressionMethod = await cacheUtils.getCompressionMethod();
  return { version: cacheUtils.getCacheVersion(paths, compressionMethod, false), compressionMethod };
}

/** GET /repos/{owner}/{repo}/actions/caches?key=... (needs `actions: read`). */
export function githubCacheLister(
  token: string,
  env: Readonly<Record<string, string | undefined>>,
): (key: string) => Promise<StoredCacheEntry[]> {
  return async (key) => {
    if (!token.trim()) throw new Error("no token to list caches");
    const [owner, repo, extra] = (env["GITHUB_REPOSITORY"] ?? "").split("/");
    if (!owner || !repo || extra) throw new Error("missing GITHUB_REPOSITORY");
    const octokit = github.getOctokit(token, { request: { timeout: 5_000 } });
    const response = await octokit.request("GET /repos/{owner}/{repo}/actions/caches", {
      owner, repo, key, per_page: 100,
    });
    const caches = (response.data as { actions_caches?: Array<{ key?: string; version?: string; ref?: string }> }).actions_caches ?? [];
    return caches.map((entry) => ({ key: entry.key ?? "", version: entry.version ?? "", ref: entry.ref ?? "" }));
  };
}

/** `repository.default_branch` from the event payload, or null. */
export function defaultBranchFromEvent(env: Readonly<Record<string, string | undefined>>): string | null {
  try {
    const payload = JSON.parse(readFileSync(env["GITHUB_EVENT_PATH"] ?? "", "utf8")) as {
      repository?: { default_branch?: unknown };
    };
    const branch = payload.repository?.default_branch;
    return typeof branch === "string" && branch.trim() ? branch.trim() : null;
  } catch {
    return null;
  }
}
