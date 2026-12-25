// setup-soldr#799: every silent cold path emits a workflow annotation.
import { strict as assert } from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeEach, test } from "node:test";

import {
  coldPath, coldPathRows, quietSaveSkip, QuietSkip, redactColdPathText, resetColdPathsForTest, writeColdPathSummary,
} from "../src/lib/cold-path.js";
import { recordMiss, missedOnPreviousRun } from "../src/lib/cold-marker.js";
import { reportExactHits, reportMiniSkip, reportTierSkips } from "../src/lib/cold-path-rows.js";
import { stateRootRestore } from "../src/lib/stats-collector.js";
import { restoreCatalogueFromS3 } from "../src/lib/catalogue-s3.js";
import { restoreFleetCache } from "../src/lib/fleet-cache-phase.js";
import { buildCacheTierSkips } from "../src/lib/build-cache-tiers.js";
import { parseVerifyCompileCacheMode, verifyCompileCacheActivity } from "../src/lib/compile-cache-stats.js";
import { isEligibleForMiniCache } from "../src/lib/soldr-mini-cache.js";
import { saveSoloCache } from "../src/lib/solo-toolchain-cache.js";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cold-path-"));

/** Workflow commands (`::warning …`, `::notice …`) written while `fn` runs. */
async function annotations(fn: () => unknown): Promise<string[]> {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = String(chunk);
    if (/^::(warning|notice)/.test(text)) {
      lines.push(text.trim());
      return true;
    }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = write;
  }
  return lines;
}

const quietLog = (): void => {};

beforeEach(() => {
  process.env["RUNNER_TEMP"] = temp;
  delete process.env["GITHUB_STEP_SUMMARY"];
  resetColdPathsForTest();
});

test("an unclassified reason is a warning titled by layer, once per layer per job", async () => {
  const out = await annotations(() => {
    coldPath("demo", "first reason", { log: quietLog });
    coldPath("demo", "second reason", { log: quietLog });
  });
  assert.equal(out.length, 1);
  assert.match(out[0]!, /^::warning title=setup-soldr cold path%3A demo::demo: first reason$/);
  assert.deepEqual(coldPathRows().map((row) => row.layer), ["demo"]);
});

test("a legitimate skip stays a plain log line", async () => {
  const logged: string[] = [];
  const out = await annotations(() => {
    for (const quiet of Object.values(QuietSkip)) coldPath(quiet, "why", { quiet, log: (m) => logged.push(m) });
  });
  assert.deepEqual(out, []);
  assert.equal(logged.length, Object.values(QuietSkip).length);
  assert.deepEqual(coldPathRows(), []);
});

test("annotations and summary rows carry no credentials or signed URLs", () => {
  const text = redactColdPathText(
    "GET https://user:pw@host/a?X-Amz-Signature=abc123 ghs_0123456789abcdef Bearer abcdefgh12345678 s3cr3t-value",
    { FLEET_CACHE_TOKEN: "s3cr3t-value" },
  );
  assert.ok(!/abc123|ghs_0123|abcdefgh1234|s3cr3t|user:pw/.test(text), text);
});

test("the job summary gets one Cold paths table, and each row only once", async () => {
  const summary = path.join(temp, "summary.md");
  fs.writeFileSync(summary, "");
  process.env["GITHUB_STEP_SUMMARY"] = summary;
  await annotations(() => coldPath("demo", "<reason>", { log: quietLog }));
  await writeColdPathSummary(quietLog);
  await writeColdPathSummary(quietLog);
  const body = fs.readFileSync(summary, "utf8");
  assert.equal(body.split("Cold paths").length, 2, body);
  assert.ok(body.includes("demo") && body.includes("&lt;reason&gt;"), body);
});

test("row: soldr-mini-cache skip warns for a local override, not for enable:false or ref", async () => {
  const eligibility = (o: Partial<Parameters<typeof isEligibleForMiniCache>[0]>) =>
    isEligibleForMiniCache({ hasRef: false, enable: true, resolvedVersion: "0.9.0", ...o });
  const quiet = await annotations(() => {
    reportMiniSkip(eligibility({ enable: false }), quietLog);
    reportMiniSkip(eligibility({ hasRef: true }), quietLog);
  });
  assert.deepEqual(quiet, []);
  const loud = await annotations(() => reportMiniSkip(eligibility({ override: { sha256: "a", localPath: "/x" } }), quietLog));
  assert.equal(loud.length, 1);
  assert.match(loud[0]!, /::warning .*soldr-mini-cache/);
});

// #796 item 1: nothing ever saved setup-cache, so its lookup is retired.
test("#796 cache-hit reports the state-root layers that can be saved", () => {
  const op = (label: string, hit: boolean, matchedKey = hit ? "k" : "") =>
    ({ label, operation: "restore", hit, matchedKey });
  assert.deepEqual(stateRootRestore([]), { hit: false, status: "miss" });
  assert.deepEqual(stateRootRestore([op("soldr-mini-cache", true), op("solo-toolchain-cache", true),
    op("build-cache", false)]), { hit: true, status: "exact-hit" });
  assert.deepEqual(stateRootRestore([op("soldr-mini-cache", true), op("catalogue-cache", false)]),
    { hit: false, status: "restore-key-hit" });
  assert.deepEqual(stateRootRestore([op("solo-toolchain-cache", false, "older")]),
    { hit: false, status: "restore-key-hit" });
  assert.deepEqual(stateRootRestore([op("solo-toolchain-cache", false), op("build-cache", true)]),
    { hit: false, status: "miss" });
});

test("row: configured fleet and S3 tiers that are skipped warn, a disabled cache does not", async () => {
  const plan = (o: Partial<Parameters<typeof buildCacheTierSkips>[0]>) => buildCacheTierSkips({
    storeEligible: false, actions: false, fleetConfigured: true, s3Configured: true, fleetToolchain: "tc",
    persistentRoot: "", seedLayer: false, ...o,
  });
  assert.deepEqual(await annotations(() => reportTierSkips(plan({ cacheDisabled: true }), quietLog)), []);
  assert.deepEqual(await annotations(() => reportTierSkips(
    plan({ storeEligible: true, fleetConfigured: false, persistentRoot: "/root" }), quietLog)), []);
  const out = await annotations(() => reportTierSkips(plan({}), quietLog));
  assert.equal(out.length, 2);
  assert.match(out.join("\n"), /fleet-cache[\s\S]*s3-cache/);
});

test("row: an unreachable fleet service warns, not a plain miss", async () => {
  const out = await annotations(() => restoreFleetCache({
    config: { url: "https://fleet.invalid", token: "t" } as never, repository: "o/r", identity: "i",
    cacheDir: path.join(temp, "fleet"), log: quietLog,
    fetchImpl: (async () => new Response("", { status: 503 })) as never,
  }));
  assert.equal(out.length, 1);
  assert.match(out[0]!, /::warning .*fleet-cache/);
});

test("row: a failing S3 catalogue restore warns", async () => {
  const out = await annotations(() => restoreCatalogueFromS3(
    { download: async () => { throw new Error("HTTP 500"); } } as never,
    { digests: ["d".repeat(64)], assetsDir: path.join(temp, "assets"), log: quietLog },
  ));
  assert.equal(out.length, 1);
  assert.match(out[0]!, /catalogue-cache/);
});

test("row: 0/N exact-hit warns only when a previous writer run also missed", async () => {
  const op = (label: string, hit: boolean) => ({ label, operation: "restore" as const, hit, key: `k-${label}` });
  const ops = [op("build-cache", false), op("cargo-registry", false)];
  assert.deepEqual(await annotations(() => reportExactHits(ops, false, quietLog)), []);
  assert.deepEqual(await annotations(() => reportExactHits([op("build-cache", true)], true, quietLog)), []);
  const out = await annotations(() => reportExactHits(ops, true, quietLog));
  assert.equal(out.length, 1);
  assert.match(out[0]!, /0\/2 exact-hit/);
});

test("miss markers: the first run is quiet, a later run sees the earlier one", async () => {
  const saved: string[] = [];
  const restore = async (_p: string[], _k: string, prefixes?: string[]) =>
    saved.find((key) => key.startsWith(prefixes![0]!));
  const env = { RUNNER_TEMP: temp, GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" };
  assert.equal(await missedOnPreviousRun("solo:k", { env, restore }), false);
  await recordMiss("solo:k", { env, save: async (_p, key) => { saved.push(key); return 1; }, log: quietLog });
  assert.equal(await missedOnPreviousRun("solo:k", { env, restore }), false, "a sibling leg of the same run");
  assert.equal(await missedOnPreviousRun("solo:k", { env: { ...env, GITHUB_RUN_ID: "2" }, restore }), true);
  assert.equal(await missedOnPreviousRun("solo:other", { env: { ...env, GITHUB_RUN_ID: "2" }, restore }), false);
});

test("save skips: policy reasons are quiet, an unknown reason is not", () => {
  assert.equal(quietSaveSkip("save-cache=false"), QuietSkip.SavePolicy);
  assert.equal(quietSaveSkip("pull_request event (save-cache=auto)"), QuietSkip.SavePolicy);
  assert.equal(quietSaveSkip("invalid save-cache-remote"), undefined);
});

test("verify-compile-cache defaults to warn and warn never fails", () => {
  const action = fs.readFileSync("action.yml", "utf8");
  const block = action.slice(action.indexOf("\n  verify-compile-cache:"));
  assert.match(block.slice(0, block.indexOf("\n  ", block.indexOf("default:"))), /default: "warn"/);
  assert.equal(parseVerifyCompileCacheMode(""), "warn");
  const result = verifyCompileCacheActivity({
    mode: "warn", enabled: true, buildCacheEnabled: true, reportStatus: "ok", hits: 0, misses: 0, env: {},
  });
  assert.equal(result.fail, false);
  assert.equal(result.status, "invalid-measurement");
});

test("row: a refused solo-toolchain save warns with the key and the observed release", async () => {
  const staging = path.join(temp, "staging");
  fs.mkdirSync(staging, { recursive: true });
  const out = await annotations(() => saveSoloCache({
    stagingDir: staging, key: "solo-toolchain-v3-linux-x64-glibc-rustc1.95.0-cnone-tnone-soldrv0.9.21",
    level: "3", debug: false, log: quietLog,
    probeRustcVersion: async () => ({ code: 0, stdout: "rustc 1.90.0\nrelease: 1.90.0\ncommit-hash: abc\n", stderr: "" }),
  }));
  assert.equal(out.length, 1);
  assert.match(out[0]!, /solo-toolchain-cache.*rustc1\.95\.0.*observed=1\.90\.0/);
});
