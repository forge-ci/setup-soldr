import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnoseCacheMiss, explainCacheMiss, readableCacheRefs } from "../src/lib/cache-miss-diagnostic.js";

const KEY = "setup-soldr-cargoregistry-v1-linux-x64-0a18458955b74065-eb5f914d74901933";
const V_ZSTD = "8eb2fc6ba181" + "0".repeat(52);
const V_GZIP = "1f00d1e2c3b4" + "0".repeat(52);
const QUEUE_REF = "refs/heads/gh-readonly-queue/main/pr-7240-abc";
const base = {
  layer: "cargo-registry-cache",
  key: KEY,
  compressionMethod: "zstd-without-long",
  runRef: QUEUE_REF,
  readableRefs: [QUEUE_REF, "refs/heads/main"],
};

test("setup-soldr#796: a miss on a key stored under another version names both versions", () => {
  const e = explainCacheMiss({
    ...base,
    requestedVersion: V_GZIP,
    compressionMethod: "gzip",
    entries: [{ key: KEY, version: V_ZSTD, ref: "refs/heads/main" }],
  });
  assert.equal(e.kind, "version-mismatch");
  assert.match(e.message, /1f00d1e2c3b4/);
  assert.match(e.message, /8eb2fc6ba181/);
  assert.match(e.message, /gzip/);
  assert.match(e.message, /refs\/heads\/main/);
});

test("setup-soldr#796: a miss on an absent key, an unreadable scope, and an unexplained miss are told apart", () => {
  assert.equal(explainCacheMiss({ ...base, requestedVersion: V_ZSTD, entries: [] }).kind, "absent");
  // Prefix matches for longer keys are not this key.
  assert.equal(
    explainCacheMiss({ ...base, requestedVersion: V_ZSTD, entries: [{ key: `${KEY}-x`, version: V_ZSTD, ref: "refs/heads/main" }] }).kind,
    "absent",
  );
  const scope = explainCacheMiss({
    ...base,
    requestedVersion: V_ZSTD,
    entries: [{ key: KEY, version: V_ZSTD, ref: "refs/pull/12/merge" }],
  });
  assert.equal(scope.kind, "scope");
  assert.match(scope.message, /refs\/pull\/12\/merge/);
  const unexplained = explainCacheMiss({
    ...base,
    requestedVersion: V_ZSTD,
    entries: [{ key: KEY, version: V_ZSTD, ref: "refs/heads/main" }],
  });
  assert.equal(unexplained.kind, "unexplained");
  assert.match(unexplained.message, /readable/);
});

test("setup-soldr#796: readable refs are the run's ref, the PR base and the default branch", () => {
  assert.deepEqual(
    readableCacheRefs({ GITHUB_REF: QUEUE_REF, GITHUB_BASE_REF: "" }, "main"),
    [QUEUE_REF, "refs/heads/main"],
  );
  assert.deepEqual(
    readableCacheRefs({ GITHUB_REF: "refs/pull/9/merge", GITHUB_BASE_REF: "release" }, "main"),
    ["refs/pull/9/merge", "refs/heads/release", "refs/heads/main"],
  );
});

test("setup-soldr#796: diagnoseCacheMiss logs the reason and fails open", async () => {
  const lines: string[] = [];
  const got = await diagnoseCacheMiss({
    layer: "cargo-registry-cache",
    key: KEY,
    paths: ["/github/home/.cargo/registry/index"],
    env: { GITHUB_REF: QUEUE_REF },
    defaultBranch: "main",
    log: (m) => lines.push(m),
    listEntries: async (key) => [{ key, version: V_ZSTD, ref: "refs/heads/main" }],
    cacheVersion: async () => ({ version: V_GZIP, compressionMethod: "gzip" }),
  });
  assert.equal(got?.kind, "version-mismatch");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^cargo-registry-cache: miss on .*: /);

  const errLines: string[] = [];
  const failed = await diagnoseCacheMiss({
    layer: "cargo-registry-cache",
    key: KEY,
    paths: ["/x"],
    env: { GITHUB_REF: QUEUE_REF },
    defaultBranch: "main",
    log: (m) => errLines.push(m),
    listEntries: async () => { throw new Error("HTTP 403 Resource not accessible by integration"); },
    cacheVersion: async () => ({ version: V_ZSTD, compressionMethod: "zstd" }),
  });
  assert.equal(failed, null);
  assert.equal(errLines.length, 1);
  assert.match(errLines[0]!, /could not explain.*403/);
});
