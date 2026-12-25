/**
 * Eviction of restored entries that failed the yank audit (setup-soldr#771).
 *
 * The repair must go to the tier the entry was restored from: an S3 object is
 * invisible to the Actions cache API, which reported `deleted=0/0` for it.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { deleteCacheEntriesByKeys } from "./cache-eviction.js";
import { cookStorePath } from "./cook-local-store.js";
import { objectName, type S3Client } from "./s3-cache.js";

export type RestoreTier = "actions" | "cook-store" | "s3" | "l2" | "fleet" | "snapshot";

export interface RestoredEntry {
  /** Cache layer, e.g. `build-cache`. */
  layer: string;
  /** The restored (matched) key, not the requested one. */
  key: string;
  tier: RestoreTier;
  /** Local files holding a copy of this entry (cook store, L2 seed). */
  files?: string[];
}

export interface EvictionOutcome {
  entry: RestoredEntry;
  evicted: boolean;
  detail: string;
  /** `owner/repo` of the Actions cache, for the manual remedy. */
  repository?: string;
}

export interface EvictionDeps {
  actions: {
    owner: string;
    repo: string;
    token: string;
    listCachesForKey?: Parameters<typeof deleteCacheEntriesByKeys>[0]["listCachesForKey"];
    deleteCacheById?: Parameters<typeof deleteCacheEntriesByKeys>[0]["deleteCacheById"];
  };
  /** Null when S3 is not configured for this step. */
  s3: S3Client | null;
  s3Gate: { save: boolean; reason: string };
  log: (message: string) => void;
}

/** The cook store files a base-layer key may have been written to (#675, #765). */
export function cookStoreFiles(roots: readonly (string | undefined)[], key: string): string[] {
  return [...new Set(roots.filter((root): root is string => Boolean(root)).map((root) => cookStorePath(path.resolve(root), key)))];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Remove the entry's local copies; returns how many existed. Throws on failure. */
function removeFiles(files: readonly string[]): number {
  let removed = 0;
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    fs.rmSync(file);
    removed += 1;
  }
  return removed;
}

async function evictRemote(entry: RestoredEntry, deps: EvictionDeps): Promise<{ evicted: boolean; detail: string }> {
  if (entry.tier === "actions") {
    const result = await deleteCacheEntriesByKeys({ ...deps.actions, keys: [entry.key], log: deps.log });
    const counts = `deleted=${result.deleted}/${result.found}`;
    if (result.failed > 0) {
      return { evicted: false, detail: `${counts}, failures=${result.failed}; this run's token may lack 'actions: write'` };
    }
    if (result.found === 0) return { evicted: false, detail: "no Actions cache entry has this exact key" };
    return { evicted: true, detail: counts };
  }
  if (entry.tier === "s3") {
    if (!deps.s3) return { evicted: false, detail: "S3 is not configured in the post step" };
    const name = objectName("build", entry.key);
    const where = `s3://${deps.s3.bucket}/${name}`;
    if (!deps.s3Gate.save) return { evicted: false, detail: `not allowed to delete ${where}: ${deps.s3Gate.reason}` };
    if (!await deps.s3.head(name)) return { evicted: false, detail: `${where} does not exist` };
    await deps.s3.delete(name);
    return { evicted: true, detail: `deleted ${where}` };
  }
  if (entry.tier === "l2" || entry.tier === "cook-store") return { evicted: false, detail: "no local copy was found" };
  return { evicted: false, detail: `this action cannot delete from the ${entry.tier} tier` };
}

/** Evict exactly the given entries. Never throws: each failure is an outcome. */
export async function evictRestoredEntries(
  entries: readonly RestoredEntry[],
  deps: EvictionDeps,
): Promise<EvictionOutcome[]> {
  const outcomes: EvictionOutcome[] = [];
  for (const entry of entries) {
    let remote: { evicted: boolean; detail: string };
    try {
      remote = await evictRemote(entry, deps);
    } catch (error) {
      remote = { evicted: false, detail: message(error) };
    }
    // A surviving local copy would be restored again, and a local-only tier is
    // evicted by removing it.
    try {
      const removed = removeFiles(entry.files ?? []);
      if (removed > 0 && (entry.tier === "l2" || entry.tier === "cook-store")) {
        remote = { evicted: true, detail: `removed ${entry.files!.join(", ")}` };
      }
    } catch (error) {
      remote = { evicted: false, detail: `${remote.detail}; local copy could not be removed: ${message(error)}` };
    }
    outcomes.push({ entry, ...remote, repository: `${deps.actions.owner}/${deps.actions.repo}` });
  }
  return outcomes;
}

/** The abort message's eviction report and a remedy that works. */
export function describeEviction(outcomes: readonly EvictionOutcome[], crates: readonly string[]): string {
  // #498: the remedy for an entry this run could not delete is a trusted
  // deletion, never a wider token for pull request code.
  const manual = outcomes
    .filter(({ entry, evicted }) => !evicted && entry.tier === "actions")
    .map(({ entry, repository }) => `gh cache delete '${entry.key}' -R ${repository}`);
  const lines = outcomes.map(({ entry, evicted, detail }) =>
    `${evicted ? "evicted" : "NOT evicted"} layer=${entry.layer} tier=${entry.tier} key=${entry.key} (${detail})`);
  const update = `cargo update ${[...new Set(crates)].map((name) => `-p ${name}`).join(" ")}`;
  const stuck = !outcomes.length || outcomes.some((outcome) => !outcome.evicted);
  return (
    `${lines.join("; ") || "no restored cache key was recorded"}. ` +
    `Remedy: move Cargo.lock off the yanked version(s) (${update}) and rerun. ` +
    "The audit reads Cargo.lock, so every restored cache aborts while it pins them. " +
    (stuck
      ? "An entry that was not evicted is restored again by a plain rerun; delete it by the key above, or set cache: false to build without it." +
        (manual.length
          ? ` From a trusted shell: ${manual.join("; ")}. Or let a default-branch run with actions: write evict it; ` +
            "do not grant actions: write to pull request runs."
          : "")
      : "A rerun no longer restores the evicted entries; an older entry matching the same restore keys is audited again.")
  );
}
