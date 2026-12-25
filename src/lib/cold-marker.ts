// setup-soldr#799: "missed on 2+ consecutive runs". A job's ledger does not
// outlive the job, so a run that should have saved an entry it could not
// restore leaves a marker of a few bytes in the Actions cache. A later run that
// misses again and finds the marker knows this is not the first run of a new
// key. Only miss paths pay the extra API call.

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { restoreCache } from "@actions/cache";
import { remoteCacheBypassed } from "./persistent-root.js";
import { gatedSaveCache } from "./save-policy.js";

export interface MarkerIO {
  env?: NodeJS.ProcessEnv;
  restore?: (paths: string[], key: string, restoreKeys: string[]) => Promise<string | undefined>;
  save?: (paths: string[], key: string) => Promise<number>;
  log?: (message: string) => void;
}

function marker(scope: string, env: NodeJS.ProcessEnv): { file: string; prefix: string; run: string; key: string } | null {
  const temp = (env["RUNNER_TEMP"] ?? "").trim();
  const runId = (env["GITHUB_RUN_ID"] ?? "").trim();
  if (!temp || !runId) return null;
  const prefix = `setup-soldr-coldmiss-v1-${createHash("sha256").update(scope).digest("hex").slice(0, 16)}-`;
  const run = `${prefix}r${runId}-`;
  return { file: path.join(temp, "setup-soldr-coldmiss"), prefix, run, key: `${run}a${env["GITHUB_RUN_ATTEMPT"] ?? "1"}` };
}

/** True when an earlier run left a miss marker for `scope`. Never throws. */
export async function missedOnPreviousRun(scope: string, io: MarkerIO = {}): Promise<boolean> {
  const m = marker(scope, io.env ?? process.env);
  if (!m || remoteCacheBypassed("cold-path-marker", io.log ?? (() => {}))) return false;
  try {
    const restore = io.restore ??
      ((paths: string[], key: string, restoreKeys: string[]) => restoreCache(paths, key, restoreKeys, { lookupOnly: true }));
    const found = await restore([m.file], m.key, [m.prefix]);
    // A sibling matrix leg of this run is not an earlier run.
    return Boolean(found && !found.startsWith(m.run));
  } catch {
    return false;
  }
}

/** Leave the marker for `scope`; the save policy applies. Never throws. */
export async function recordMiss(scope: string, io: MarkerIO = {}): Promise<void> {
  const m = marker(scope, io.env ?? process.env);
  if (!m) return;
  const log = io.log ?? ((message: string) => console.log(message));
  try {
    fs.writeFileSync(m.file, "miss\n");
    if (io.save) await io.save([m.file], m.key);
    else await gatedSaveCache("cold-path-marker", [m.file], m.key, log);
  } catch (err) {
    log(`cold-path-marker: not saved: ${err instanceof Error ? err.message : String(err)}`);
  }
}
