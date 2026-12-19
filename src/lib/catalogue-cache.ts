// setup-soldr#796 item 1 / #819: a cache layer for the soldr-toolchain
// catalogue.
//
// soldr keeps what it fetches from the catalogue (the Forge codegen plugin,
// LLVM, xwin, the Apple SDK, helper tools) three times over:
//   - `$SOLDR_CACHE_DIR/cache/catalogue-v2/parts/<sha256>`, the downloaded
//     parts of a multipart asset;
//   - `$SOLDR_CACHE_DIR/cache/catalogue-v2/assets/<sha256>`, the assembled,
//     verified asset. `materialize_catalogue_entry` (catalogue_transport.rs)
//     looks here first, re-hashes the object and deletes a bad one;
//   - `$SOLDR_SHARED_TOOLS_DIR` (soldr#4744), the extracted `bin/`/`sdk/`
//     trees, which soldr re-extracts from a verified asset.
// The layer caches only `assets/` (#819): the exact catalogue bytes, keyed by
// sha256, which is the archive store soldr#4854 makes the single pipeline.
//
// Keys (#819). One key per target set let the cross-SDK lint job's 3.8 GiB
// entry serve every Linux job, so the layer is now two entries:
//   - a bundle of `assets/<sha256>` files, keyed on the set of digests a job
//     fetched (jobs that fetch the same set share it);
//   - a tiny per-job plan naming that set, keyed on the job, soldr version
//     and catalogue generation, so the next run of the job knows which
//     bundle to restore before soldr has run. Exact-digest keys from a soldr
//     download plan (forge-ci/soldr#5187) can replace the plan later.
// Both carry the execution context (host or job container), whose paths, and
// so Actions cache versions, differ.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const SHARED_TOOLS_ENV = "SOLDR_SHARED_TOOLS_DIR";
const BUNDLE_PREFIX = "setup-soldr-catalogue-v2";
const PLAN_PREFIX = "setup-soldr-catalogue-plan-v1";
const DIGEST = /^[0-9a-f]{64}$/;

export type CatalogueContext = "host" | "container";

export interface CatalogueKeyParts {
  runnerOs: string;
  runnerArch: string;
  libc: string;
  context: CatalogueContext;
  soldrVersion: string;
  generation: string | null;
  /** Raw job identity (see catalogueJobIdentity); hashed into the plan key. */
  job: string;
}

function sanitize(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9._+-]+/g, "_") || "unknown";
}

function hash16(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function digestSet(digests: readonly string[]): string[] {
  return [...new Set(digests.map((d) => d.trim().toLowerCase()).filter((d) => DIGEST.test(d)))].sort();
}

function layout(o: CatalogueKeyParts): string {
  return `${sanitize(o.runnerOs)}-${sanitize(o.runnerArch)}-${sanitize(o.libc)}-${o.context}`;
}

/**
 * `container` inside a job container (`/.dockerenv`, or the runner's
 * `/__w` workspace mount), else `host`.
 */
export function catalogueExecutionContext(o: { soldrRoot: string; dockerenv: boolean }): CatalogueContext {
  if (o.dockerenv) return "container";
  return o.soldrRoot.replace(/\\/g, "/").startsWith("/__w/") ? "container" : "host";
}

/** Workflow path (without its ref), job id and declared targets. */
export function catalogueJobIdentity(
  env: Readonly<Record<string, string | undefined>>,
  targets: readonly string[],
): string {
  const workflow = (env["GITHUB_WORKFLOW_REF"] ?? env["GITHUB_WORKFLOW"] ?? "").split("@")[0]!.trim();
  const job = (env["GITHUB_JOB"] ?? "").trim();
  const sorted = [...new Set(targets.map((t) => t.trim()).filter(Boolean))].sort();
  return `${workflow}#${job}#${sorted.join(",")}`;
}

/** The bundle key: layout plus the hash of the digest set. */
export function catalogueBundleKey(o: CatalogueKeyParts, digests: readonly string[]): string {
  return `${BUNDLE_PREFIX}-${layout(o)}-s${hash16(digestSet(digests).join("\n"))}`;
}

/**
 * The plan key for a digest set, or (`digests` null) only the lookup:
 * restore-keys for this job's newest plan of this soldr and generation, then
 * of any.
 */
export function cataloguePlanKeys(
  o: CatalogueKeyParts,
  digests: readonly string[] | null,
): { key: string; restoreKeys: string[] } {
  const job = `${PLAN_PREFIX}-${layout(o)}-j${hash16(o.job)}-`;
  const generation = `${job}soldr${sanitize(o.soldrVersion)}-g${sanitize(o.generation ?? "")}-`;
  const key = digests === null ? `${generation}s` : `${generation}s${hash16(digestSet(digests).join("\n"))}`;
  return { key, restoreKeys: [generation, job] };
}

export function catalogueAssetsDir(soldrRoot: string): string {
  return path.join(soldrRoot, "cache", "catalogue-v2", "assets");
}

/** One path per digest, sorted: the same set always yields the same list. */
export function catalogueBundlePaths(soldrRoot: string, digests: readonly string[]): string[] {
  const dir = catalogueAssetsDir(soldrRoot);
  return digestSet(digests).map((d) => path.join(dir, d));
}

/** Sorted digests of the complete objects in the asset store. */
export function catalogueStoreDigests(assetsDir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(assetsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((e) => e.isFile() && DIGEST.test(e.name)).map((e) => e.name).sort();
}

/** The store's digests that the current catalogue still lists (all when unknown). */
export function catalogueSaveSet(present: readonly string[], valid: ReadonlySet<string> | null): string[] {
  return digestSet(present).filter((d) => valid === null || valid.has(d));
}

/** `generation` from a catalogue.v2.json body, or null. */
export function catalogueGeneration(body: string): string | null {
  try {
    const generation = (JSON.parse(body) as { generation?: unknown }).generation;
    return typeof generation === "string" && generation.trim() ? generation.trim() : null;
  } catch {
    return null;
  }
}

/** Asset digests (not parts) listed by a catalogue.v2.json body. */
export function catalogueEntryDigests(body: string): string[] {
  try {
    const entries = (JSON.parse(body) as { entries?: unknown }).entries;
    if (!Array.isArray(entries)) return [];
    return digestSet(entries.map((e) => (e && typeof (e as { sha256?: unknown }).sha256 === "string" ? (e as { sha256: string }).sha256 : "")));
  } catch {
    return [];
  }
}

export function serializeCataloguePlan(digests: readonly string[]): string {
  return `${JSON.stringify({ schema: 1, digests: digestSet(digests) })}\n`;
}

/** The digests a plan file names; anything that is not a sha256 is dropped. */
export function parseCataloguePlan(body: string): string[] {
  try {
    const digests = (JSON.parse(body) as { digests?: unknown }).digests;
    return Array.isArray(digests) ? digestSet(digests.filter((d): d is string => typeof d === "string")) : [];
  } catch {
    return [];
  }
}

/**
 * The shared tools dir to export (null when the job already chose one).
 * `off`/`0` collapses soldr's shared root into SOLDR_CACHE_DIR. The dir is
 * not cached (#819); it keeps soldr's shared trees off `~/.soldr`.
 */
export function resolveSharedToolsDir(
  env: Readonly<Record<string, string | undefined>>,
  soldrRoot: string,
): { dir: string | null; exportValue: string | null } {
  const raw = (env[SHARED_TOOLS_ENV] ?? "").trim();
  if (raw === "off" || raw === "0") return { dir: null, exportValue: null };
  if (raw) return { dir: raw, exportValue: null };
  const dir = path.join(soldrRoot, "shared-tools");
  return { dir, exportValue: dir };
}

/** The job's plan file: one fixed path, so its Actions version is stable. */
export function cataloguePlanFile(soldrRoot: string): string {
  return path.join(soldrRoot, "cache", "catalogue-plan", "plan.json");
}

/** Where main leaves the catalogue's asset digests for post. */
export function catalogueValidDigestsFile(soldrRoot: string): string {
  return path.join(soldrRoot, "cache", "catalogue-plan", "catalogue-digests.json");
}
