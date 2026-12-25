// setup-soldr#826: catalogue bundles too large for the 10 GB Actions budget.
//
// With S3 configured, a bundle over CATALOGUE_ACTIONS_MAX_BYTES lives in the
// bucket as one object per asset, `catalogue/<sha256>.tar.zst` (the catalogue's
// assets are tar.zst), so jobs with overlapping sets store each SDK once. The
// name is the content hash, and restore checks it before the file reaches the
// store, so a wrong object costs a download and nothing else.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";

import { coldPath } from "./cold-path.js";
import { OptionalAttemptBudget } from "./optional-attempt.js";
import { objectName, type S3Client } from "./s3-cache.js";

export const CATALOGUE_ACTIONS_MAX_BYTES = 300 * 1024 * 1024;

export function catalogueBundleBytes(assetsDir: string, digests: readonly string[]): number {
  return digests.reduce((total, digest) => total + fs.statSync(path.join(assetsDir, digest)).size, 0);
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest("hex");
}

/**
 * Put every planned asset in the store from S3. False when one is missing,
 * wrong or unreachable; the caller then falls back to the Actions cache.
 */
export async function restoreCatalogueFromS3(client: S3Client, opts: {
  digests: readonly string[]; assetsDir: string; log: (m: string) => void; budget?: OptionalAttemptBudget;
}): Promise<boolean> {
  // The default budget is for metadata; SDKs are hundreds of MB.
  const budget = opts.budget ?? new OptionalAttemptBudget(10 * 60_000, 5 * 60_000);
  for (const digest of opts.digests) {
    const dest = path.join(opts.assetsDir, digest);
    if (fs.existsSync(dest)) continue;
    // Not a digest name, so the post step never takes a partial for an asset.
    const partial = `${dest}.s3-partial`;
    try {
      fs.mkdirSync(opts.assetsDir, { recursive: true });
      const got = await budget.run((signal) => client.download(objectName("catalogue", digest), partial, signal));
      if (got.kind !== "completed") throw got.error;
      if (!got.value) return false;
      if (await sha256File(partial) !== digest) {
        coldPath("catalogue-cache", `s3 object for ${digest} does not hash to its name; ignored`, { log: opts.log });
        return false;
      }
      fs.renameSync(partial, dest);
    } catch (err) {
      const reason = `s3 restore failed: ${err instanceof Error ? err.message : String(err)}`;
      coldPath("catalogue-cache", reason, { log: opts.log });
      return false;
    } finally {
      fs.rmSync(partial, { force: true });
    }
  }
  return true;
}

/** Upload the assets the bucket does not hold yet; returns how many. */
export async function saveCatalogueToS3(client: S3Client, opts: {
  digests: readonly string[]; assetsDir: string;
}): Promise<number> {
  let uploaded = 0;
  for (const digest of opts.digests) {
    const name = objectName("catalogue", digest);
    if (await client.head(name)) continue;
    await client.put(name, path.join(opts.assetsDir, digest));
    uploaded += 1;
  }
  return uploaded;
}
