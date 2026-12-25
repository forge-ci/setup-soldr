/**
 * Whether a cargo registry is worth caching.
 *
 * A job that downloads no crate (a rebase, a lint without a build) still has a
 * `registry/` directory. Saving it put an empty entry under the shared key, and
 * Actions cache keys are immutable, so every later job restored nothing.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { deleteCacheEntriesByKeys } from "./cache-eviction.js";

/** Post-step state: the key main restored and found to hold nothing. */
export const UNUSABLE_REGISTRY_STATE = "cargoRegistryCacheUnusableKey";

// Downloaded archives, unpacked sources and git dependencies. The index alone
// is not worth an entry.
const SOURCE_TREES = [["registry", "cache"], ["registry", "src"], ["git", "db"]] as const;

async function hasAnyFile(directory: string): Promise<boolean> {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || await hasAnyFile(path.join(directory, entry.name))) return true;
  }
  return false;
}

export async function cargoRegistryHasContent(cargoHome: string): Promise<boolean> {
  for (const tree of SOURCE_TREES) {
    if (await hasAnyFile(path.join(cargoHome, ...tree))) return true;
  }
  return false;
}

type Deleter = typeof deleteCacheEntriesByKeys;
let deleter: Deleter = deleteCacheEntriesByKeys;

/** Test hook: replace the Actions cache deletion backend. */
export function setRegistryEntryDeleterForTest(replacement: Deleter | null): void {
  deleter = replacement ?? deleteCacheEntriesByKeys;
}

/**
 * Free an immutable key that holds an empty entry, so this run's save can take
 * it. Only for a run that is already allowed to save, and never for pull
 * request code. Never fails the job.
 */
export async function deleteUnusableRegistryEntry(
  key: string,
  env: NodeJS.ProcessEnv,
  log: (message: string) => void,
): Promise<void> {
  if ((env["GITHUB_EVENT_NAME"] ?? "").startsWith("pull_request")) {
    log(`cargo-registry-cache: empty entry key=${key} is left for a trusted run to replace`);
    return;
  }
  const [owner = "", repo = ""] = (env["GITHUB_REPOSITORY"] ?? "").trim().split("/");
  const token = (env["GITHUB_TOKEN"] ?? "").trim() || (env["INPUT_TOKEN"] ?? "").trim();
  const result = await deleter({ owner, repo, token, keys: [key], log });
  if (result.failed > 0) {
    log(
      `cargo-registry-cache: the empty entry key=${key} could not be deleted, so it cannot be replaced; ` +
        `give a trusted run 'permissions: actions: write', or run: gh cache delete '${key}' -R ${owner}/${repo}`,
    );
  }
}
