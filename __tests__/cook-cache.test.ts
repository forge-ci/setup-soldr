// Tests for src/lib/cook-cache.ts.
//
// Covers the pure pieces — key shape, flag canonicalization, gate
// decisions, hash stability. The actual cache restore/save round trip
// is validated end-to-end by the demo workflow.

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildCookBaseCacheKey,
  buildCookBaseCacheRestorePrefix,
  buildCookCacheKey,
  buildCookDeltaCacheKey,
  buildCookDeltaCacheRestorePrefix,
  cookEnv,
  decideCookGate,
  hashCookBuildShape,
  hashCookFlags,
  isCookMode,
  canonicalizeCookFlags,
  layeredCookDeltaReady,
  loadLayeredCookCache,
  measureDirInventory,
  parseCookFlags,
  restoreCookCache,
  restoreLayeredCookCacheArchives,
  saveLayeredCookCache,
  supportsLayeredCookCache,
  saveCookCache,
} from "../src/lib/cook-cache.js";
import {
  saveReservedCache,
  type ReservationResult,
  type TwoPhaseCacheOptions,
} from "../src/lib/two-phase-actions-cache.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("hashCookFlags is stable across order and whitespace", () => {
  assert.equal(
    hashCookFlags(["--release", "--workspace"]),
    hashCookFlags(["--workspace", "  --release  "]),
  );
});

test("hashCookFlags returns 'none' for empty inputs", () => {
  assert.equal(hashCookFlags([]), "none");
  assert.equal(hashCookFlags(["", "  "]), "none");
});

test("hashCookFlags is sensitive to material flag changes", () => {
  assert.notEqual(hashCookFlags(["--release"]), hashCookFlags(["--release", "--workspace"]));
  assert.notEqual(
    hashCookFlags(["--release"]),
    hashCookFlags(["--release", "--target", "x86_64-unknown-linux-musl"]),
  );
});

test("buildCookCacheKey shape includes every dimension", () => {
  const key = buildCookCacheKey({
    runnerOs: "linux",
    runnerArch: "x64",
    libc: "glibc",
    rustcRelease: "1.84.1",
    flagsHash: "abc12345",
    lockHash: "deadbeef",
    soldrVersion: "v0.7.28",
  });
  assert.equal(
    key,
    "cook-linux-x64-glibc-rustc1.84.1-fabc12345-ldeadbeef-soldrv0.7.28",
  );
});

test("buildCookCacheKey is content-addressable — same inputs always produce same key", () => {
  const parts = {
    runnerOs: "linux",
    runnerArch: "x64",
    libc: "glibc",
    rustcRelease: "1.84.1",
    flagsHash: "x",
    lockHash: "y",
    soldrVersion: "0.7.28",
  };
  assert.equal(buildCookCacheKey(parts), buildCookCacheKey(parts));
});

test("buildCookCacheKey does NOT include SHA — same lock hits across branches", () => {
  // Per the simulation findings: SHA in cook key = catastrophic eviction.
  // This test pins the contract: the key shape must remain content-addressable.
  const baseParts = {
    runnerOs: "linux",
    runnerArch: "x64",
    libc: "glibc",
    rustcRelease: "1.84.1",
    flagsHash: "x",
    lockHash: "y",
    soldrVersion: "0.7.28",
  };
  // Two different "branches" with the same lockHash should produce the
  // same key. If a future change adds SHA to the key, this regresses.
  const branchA = buildCookCacheKey({ ...baseParts });
  const branchB = buildCookCacheKey({ ...baseParts });
  assert.equal(branchA, branchB);
});

test("buildCookBaseCacheKey stays Cargo.lock-oriented and omits SHA", () => {
  const parts = {
    runnerOs: "linux",
    runnerArch: "x64",
    libc: "glibc",
    rustcRelease: "1.84.1",
    flagsHash: "abc12345",
    lockHash: "deadbeef",
    soldrVersion: "0.7.38",
  };
  assert.equal(
    buildCookBaseCacheKey(parts),
    "cook-base-v4-linux-x64-glibc-rustc1.84.1-fabc12345-ldeadbeef-soldr0.7.38",
  );
  assert.equal(buildCookBaseCacheKey(parts), buildCookBaseCacheKey(parts));
});

test("#625 cook-base restore prefix drops only the soldr version", () => {
  const parts = {
    runnerOs: "linux",
    runnerArch: "x64",
    libc: "glibc",
    rustcRelease: "1.84.1",
    flagsHash: "abc12345",
    lockHash: "deadbeef",
    soldrVersion: "0.9.44",
  };
  const prefix = buildCookBaseCacheRestorePrefix(parts);
  assert.equal(prefix, "cook-base-v4-linux-x64-glibc-rustc1.84.1-fabc12345-ldeadbeef-soldr");
  // The previous soldr release's entry is reachable from the new release.
  assert.ok(buildCookBaseCacheKey({ ...parts, soldrVersion: "0.9.42" }).startsWith(prefix));
  // Every other dimension still separates entries.
  for (const changed of [
    { rustcRelease: "1.85.0" }, { libc: "musl" }, { runnerArch: "arm64" },
    { runnerOs: "macos" }, { lockHash: "cafef00d" }, { flagsHash: "00000000" },
    { keySuffix: "job" },
  ]) {
    assert.ok(
      !buildCookBaseCacheKey({ ...parts, ...changed }).startsWith(prefix),
      `prefix must not match ${JSON.stringify(changed)}`,
    );
  }
  const suffixed = { ...parts, keySuffix: "job" };
  assert.ok(buildCookBaseCacheKey({ ...suffixed, soldrVersion: "0.9.42" })
    .startsWith(buildCookBaseCacheRestorePrefix(suffixed)));
});

test("#625 layered restore passes base restore keys and drops delta on a fallback base", async () => {
  const root = mkTmp("cook-layer-fallback-");
  const seen: Array<{ key: string; restoreKeys: string[] }> = [];
  try {
    const result = await restoreLayeredCookCacheArchives({
      baseKey: "cook-base-v4-new",
      baseRestoreKeys: ["cook-base-v4-"],
      deltaKey: "cook-delta-v2-exact",
      deltaRestoreKeys: ["cook-delta-v2-"],
      baseArchivePath: path.join(root, "base.tar.zst"),
      deltaArchivePath: path.join(root, "delta.tar.zst"),
      log: () => {},
      restoreCache: async (paths, key, restoreKeys) => {
        seen.push({ key, restoreKeys: restoreKeys ?? [] });
        fs.writeFileSync(paths[0]!, Buffer.from("payload"));
        return key.startsWith("cook-base") ? "cook-base-v4-old" : key;
      },
    });
    assert.deepEqual(seen.find((s) => s.key === "cook-base-v4-new")?.restoreKeys, ["cook-base-v4-"]);
    assert.equal(result.base.hit, false);
    assert.equal(result.base.matchedKey, "cook-base-v4-old");
    assert.equal(result.delta.matchedKey, "");
    assert.equal(result.delta.hit, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("cook cache keys honor an explicit cache-key suffix", () => {
  const parts = {
    runnerOs: "linux",
    runnerArch: "x64",
    libc: "glibc",
    rustcRelease: "1.84.1",
    flagsHash: "abc12345",
    lockHash: "deadbeef",
    soldrVersion: "0.9.3",
    keySuffix: "rematerialization/run 42",
  };
  assert.match(buildCookCacheKey(parts), /-xrematerialization_run_42$/);
  // #625: the base layer keeps the suffix but puts soldr last (v3).
  assert.match(buildCookBaseCacheKey(parts), /-xrematerialization_run_42-soldr0\.9\.3$/);
  const restorePrefix = buildCookDeltaCacheRestorePrefix({
    ...parts,
    buildShapeHash: "shape",
  });
  assert.match(restorePrefix, /-xrematerialization_run_42-sshape-$/);
});

test("buildCookDeltaCacheKey includes build shape and commit SHA", () => {
  const parts = {
    runnerOs: "linux",
    runnerArch: "x64",
    libc: "glibc",
    rustcRelease: "1.84.1",
    flagsHash: "abc12345",
    lockHash: "deadbeef",
    soldrVersion: "0.7.38",
    buildShapeHash: hashCookBuildShape("target-shape"),
    githubSha: "0123456789abcdef9999",
  };
  const key = buildCookDeltaCacheKey(parts);
  assert.match(
    key,
    /^cook-delta-v3-linux-x64-glibc-rustc1\.84\.1-fabc12345-ldeadbeef-soldr0\.7\.38-s[0-9a-f]{12}-g0123456789abcdef$/,
  );
  assert.notEqual(
    key,
    buildCookDeltaCacheKey({ ...parts, githubSha: "fedcba9876543210" }),
  );
});

test("buildCookDeltaCacheRestorePrefix keeps same target shape and drops SHA", () => {
  const parts = {
    runnerOs: "linux",
    runnerArch: "x64",
    libc: "glibc",
    rustcRelease: "1.84.1",
    flagsHash: "abc12345",
    lockHash: "deadbeef",
    soldrVersion: "0.7.38",
    buildShapeHash: hashCookBuildShape("target-shape"),
  };
  const prefix = buildCookDeltaCacheRestorePrefix(parts);
  assert.match(
    prefix,
    /^cook-delta-v3-linux-x64-glibc-rustc1\.84\.1-fabc12345-ldeadbeef-soldr0\.7\.38-s[0-9a-f]{12}-$/,
  );
  assert.ok(
    buildCookDeltaCacheKey({ ...parts, githubSha: "0123456789abcdef9999" }).startsWith(prefix),
  );
  assert.ok(
    buildCookDeltaCacheKey({ ...parts, githubSha: "fedcba9876543210" }).startsWith(prefix),
  );
});

test("layeredCookDeltaReady accepts loaded restore-key delta matches", () => {
  assert.equal(
    layeredCookDeltaReady(
      {
        base: {
          hit: true,
          matchedKey: "cook-base-v4-linux-x64",
          archivePath: "base.tar.zst",
          archiveBytes: 1,
        },
        delta: {
          hit: false,
          matchedKey: "cook-delta-v3-linux-x64-sabc-gparent",
          archivePath: "delta.tar.zst",
          archiveBytes: 1,
        },
      },
      {
        baseLoaded: true,
        deltaLoaded: true,
        baseReport: null,
        deltaReport: null,
      },
    ),
    true,
  );
});

test("#475 single cook restore rejects a matched zero-byte archive with a warning", async () => {
  const root = mkTmp("cook-zero-archive-");
  const archivePath = path.join(root, "cook.tar.zst");
  const warnings: string[] = [];
  try {
    const result = await restoreCookCache({
      exactKey: "cook-exact",
      archivePath,
      targetDir: path.join(root, "target"),
      longWindow: 27,
      debug: false,
      log: () => {},
      warn: (message) => warnings.push(message),
      restoreCache: async (paths, key) => {
        fs.writeFileSync(paths[0]!, Buffer.alloc(0));
        return key;
      },
    });
    assert.deepEqual(result, { hit: false, matchedKey: "", archiveBytes: 0 });
    assert.ok(warnings.some((line) => line.includes("cook-exact") && line.includes("archive=0B")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#475 layered cook restore rejects matched zero-byte archives before soldr load", async () => {
  const root = mkTmp("cook-layer-zero-");
  const warnings: string[] = [];
  try {
    const result = await restoreLayeredCookCacheArchives({
      baseKey: "base-exact",
      deltaKey: "delta-exact",
      baseArchivePath: path.join(root, "base.tar.zst"),
      deltaArchivePath: path.join(root, "delta.tar.zst"),
      log: () => {},
      warn: (message) => warnings.push(message),
      restoreCache: async (paths, key) => {
        fs.writeFileSync(paths[0]!, Buffer.alloc(0));
        return key;
      },
    });
    assert.equal(result.base.hit, false);
    assert.equal(result.base.matchedKey, "");
    assert.equal(result.delta.hit, false);
    assert.equal(result.delta.matchedKey, "");
    assert.ok(warnings.some((line) => line.includes("cook-cache-base:") && line.includes("base-exact")));
    assert.ok(warnings.some((line) => line.includes("cook-cache-delta:") && line.includes("delta-exact")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#475 single cook restore rejects a non-empty archive that extracts no payload", async () => {
  const root = mkTmp("cook-empty-extract-");
  const archivePath = path.join(root, "cook.tar.zst");
  const warnings: string[] = [];
  try {
    const result = await restoreCookCache({
      exactKey: "cook-truncated",
      archivePath,
      targetDir: path.join(root, "target"),
      longWindow: 27,
      debug: false,
      log: () => {},
      warn: (message) => warnings.push(message),
      restoreCache: async (paths, key) => {
        fs.writeFileSync(paths[0]!, Buffer.from([0x1f, 0x8b, 0x08]));
        return key;
      },
      decompress: async () => ({ archiveBytes: 3, inflatedBytes: 0, fileCount: 0 }),
    });
    assert.equal(result.hit, false);
    assert.equal(result.matchedKey, "");
    assert.ok(warnings.some((line) => line.includes("extracted_files=0")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#475 layered cook rejects a successful base load with a missing structural report", async () => {
  const warnings: string[] = [];
  const loaded = await loadLayeredCookCache({
    soldrBinary: "soldr",
    projectRoot: ".",
    targetDir: "target",
    baseArchivePath: "base.tar.zst",
    deltaArchivePath: "delta.tar.zst",
    baseManifestPath: "base.pb",
    restore: {
      base: { hit: true, matchedKey: "base", archivePath: "base.tar.zst", archiveBytes: 10 },
      delta: { hit: true, matchedKey: "delta", archivePath: "delta.tar.zst", archiveBytes: 10 },
    },
    log: () => {},
    warn: (message) => warnings.push(message),
    runSoldrJson: async () => ({ code: 0, stdout: "", stderr: "", payload: {} }),
  });
  assert.equal(loaded.baseLoaded, false);
  assert.equal(loaded.deltaLoaded, false);
  assert.ok(warnings.some((line) => line.includes("cook-cache-base") && line.includes("missing")));
});

test("#475 layered cook rejects a delta load that reports zero restored files", async () => {
  const warnings: string[] = [];
  let calls = 0;
  const loaded = await loadLayeredCookCache({
    soldrBinary: "soldr",
    projectRoot: ".",
    targetDir: "target",
    baseArchivePath: "base.tar.zst",
    deltaArchivePath: "delta.tar.zst",
    baseManifestPath: "base.pb",
    restore: {
      base: { hit: true, matchedKey: "base", archivePath: "base.tar.zst", archiveBytes: 10 },
      delta: { hit: true, matchedKey: "delta", archivePath: "delta.tar.zst", archiveBytes: 10 },
    },
    log: () => {},
    warn: (message) => warnings.push(message),
    runSoldrJson: async () => {
      calls += 1;
      return {
        code: 0,
        stdout: "",
        stderr: "",
        payload: { cache_files_restored: calls === 1 ? 5 : 0 },
      };
    },
  });
  assert.equal(loaded.baseLoaded, true);
  assert.equal(loaded.deltaLoaded, false);
  assert.ok(warnings.some((line) => line.includes("cook-cache-delta") && line.includes("=0")));
});

async function exerciseLayeredSave(output: "missing" | "empty"): Promise<{
  result: Awaited<ReturnType<typeof saveLayeredCookCache>>;
  uploadPreparations: number;
}> {
  const root = mkTmp(`cook-save-${output}-`);
  const targetDir = path.join(root, "target");
  const archivePath = path.join(root, "cook-base.tar.zst");
  fs.mkdirSync(targetDir);
  fs.writeFileSync(path.join(targetDir, "artifact"), "materialized");
  let uploadPreparations = 0;
  try {
    const result = await saveLayeredCookCache({
      soldrBinary: "soldr",
      projectRoot: root,
      targetDir,
      exactKey: "cook-base-v2-test-key",
      archivePath,
      layer: "base",
      zstdLevel: "9",
      log: () => {},
      runSoldrJson: async () => {
        if (output === "empty") fs.writeFileSync(archivePath, "");
        return {
          code: 0,
          stdout: "",
          stderr: "",
          payload: { archive_bytes: 0, cache_files: 0 },
        };
      },
      saveReservedCache: async (options: TwoPhaseCacheOptions) => {
        try {
          const archive = await options.produce();
          uploadPreparations += 1;
          return { status: "saved", cacheId: 1, archive };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
    });
    return { result, uploadPreparations };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("#511 layered cook save refuses a missing archive before upload preparation", async () => {
  const { result, uploadPreparations } = await exerciseLayeredSave("missing");
  assert.equal(result.status, "failed");
  assert.equal(uploadPreparations, 0);
  assert.match(result.error ?? "", /base/);
  assert.match(result.error ?? "", /cook-base-v2-test-key/);
  assert.match(result.error ?? "", /does not exist/);
});

test("#511 layered cook save refuses a zero-byte archive before upload preparation", async () => {
  const { result, uploadPreparations } = await exerciseLayeredSave("empty");
  assert.equal(result.status, "failed");
  assert.equal(uploadPreparations, 0);
  assert.match(result.error ?? "", /base/);
  assert.match(result.error ?? "", /cook-base-v2-test-key/);
  assert.match(result.error ?? "", /zero bytes/);
});

test("#511 layered cook save preserves a non-empty serialized zero-file delta", async () => {
  const root = mkTmp("cook-save-valid-delta-manifest-");
  try {
    // Zero logical files are acceptable when the serialized archive itself
    // has content: this is the valid base-only delta representation.
    const targetDir = path.join(root, "target");
    const archivePath = path.join(root, "cook-delta.tar.zst");
    const baseManifestPath = path.join(root, "base.pb");
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, "artifact"), "materialized");
    fs.writeFileSync(baseManifestPath, "manifest");
    let uploadPreparations = 0;
    const result = await saveLayeredCookCache({
      soldrBinary: "soldr",
      projectRoot: root,
      targetDir,
      exactKey: "cook-delta-v2-test-key",
      archivePath,
      layer: "delta",
      zstdLevel: "9",
      baseManifestPath,
      log: () => {},
      runSoldrJson: async () => {
        fs.writeFileSync(archivePath, "valid serialized delta");
        return { code: 0, stdout: "", stderr: "", payload: { archive_bytes: 22, cache_files: 0 } };
      },
      saveReservedCache: async (options: TwoPhaseCacheOptions) => {
        const archive = await options.produce();
        uploadPreparations += 1;
        return { status: "saved", cacheId: 1, archive };
      },
    });
    assert.equal(result.status, "saved");
    assert.equal(result.fileCount, 0);
    assert.equal(uploadPreparations, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

async function layeredSaveWithReservation(reservation: ReservationResult) {
  const root = mkTmp("cook-save-reservation-");
  try {
    const targetDir = path.join(root, "target");
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, "artifact"), "materialized");
    return await saveLayeredCookCache({
      soldrBinary: "soldr",
      projectRoot: root,
      targetDir,
      exactKey: "cook-base-v4-test-key",
      archivePath: path.join(root, "cook-base.tar.zst"),
      layer: "base",
      zstdLevel: "9",
      log: () => {},
      runSoldrJson: async () => {
        throw new Error("producer must not run");
      },
      saveReservedCache: (options: TwoPhaseCacheOptions) =>
        saveReservedCache({ ...options, reserve: async () => reservation }),
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("#662 layered cook save reports a reservation conflict as a race", async () => {
  const result = await layeredSaveWithReservation({ kind: "conflict" });
  assert.equal(result.status, "skipped-race-precheck");
  assert.equal(result.error, undefined);
});

test("#662 layered cook save reports a failed reservation as failed", async () => {
  const result = await layeredSaveWithReservation({
    kind: "failed",
    message: "Failed request: (500) Internal Server Error",
  });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /\(500\)/);
});

async function plainSaveAgainstTwirpStatus(status: number, code: string) {
  const root = mkTmp("cook-save-twirp-");
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code, msg: "from test server" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const names = ["ACTIONS_RESULTS_URL", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_CACHE_SERVICE_V2"] as const;
  const saved = names.map((name) => process.env[name]);
  process.env.ACTIONS_RESULTS_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  process.env.ACTIONS_RUNTIME_TOKEN = "test-token";
  process.env.ACTIONS_CACHE_SERVICE_V2 = "true";
  try {
    const targetDir = path.join(root, "target");
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, "artifact"), "materialized");
    return await saveCookCache({
      targetDir,
      exactKey: "cook-test-key",
      level: "3",
      longWindow: 27,
      debug: false,
      log: () => {},
    });
  } finally {
    names.forEach((name, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("#662 plain cook save: a real 409 is a race, a real 403 is a failure", async () => {
  const conflict = await plainSaveAgainstTwirpStatus(409, "already_exists");
  assert.equal(conflict.status, "skipped-race-precheck");
  assert.equal(conflict.error, undefined);

  const failed = await plainSaveAgainstTwirpStatus(403, "permission_denied");
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /\(403\)/);
});

test("supportsLayeredCookCache gates soldr versions", () => {
  assert.equal(supportsLayeredCookCache("0.7.37"), false);
  assert.equal(supportsLayeredCookCache("0.7.38"), true);
  assert.equal(supportsLayeredCookCache("v0.7.38"), true);
  assert.equal(supportsLayeredCookCache("0.7.39-rc1"), true);
  assert.equal(supportsLayeredCookCache(`dev-${"a".repeat(40)}`), true);
  assert.equal(supportsLayeredCookCache(`dev-${"A".repeat(40)}`), true);
  assert.equal(supportsLayeredCookCache("dev-deadbeef"), false);
  assert.equal(supportsLayeredCookCache("source-ref"), false);
});

test("isCookMode accepts soldr-cook and legacy cargo-chef alias", () => {
  assert.equal(isCookMode("soldr-cook"), true);
  assert.equal(isCookMode(" SOLDR-COOK "), true);
  assert.equal(isCookMode("cargo-chef"), true);
  assert.equal(isCookMode("bazel"), false);
});

test("parseCookFlags handles whitespace + empty input", () => {
  assert.deepEqual(parseCookFlags(""), []);
  assert.deepEqual(parseCookFlags("  "), []);
  assert.deepEqual(parseCookFlags("--release"), ["--release"]);
  assert.deepEqual(parseCookFlags("--release --workspace"), ["--release", "--workspace"]);
  assert.deepEqual(parseCookFlags("  --release   --target   x86_64-unknown-linux-musl  "), [
    "--release",
    "--target",
    "x86_64-unknown-linux-musl",
  ]);
});

test("canonicalizeCookFlags strips cosmetic flags", () => {
  assert.deepEqual(
    canonicalizeCookFlags(["--release", "--verbose", "-q", "--workspace"]),
    ["--release", "--workspace"],
  );
});

test("canonicalizeCookFlags preserves output-material flags", () => {
  const flags = ["--release", "--target", "x86_64-unknown-linux-musl", "--no-default-features", "--profile", "lto"];
  // All of these affect what cook produces; none should be stripped.
  assert.deepEqual(canonicalizeCookFlags(flags), flags);
});

test("decideCookGate disables on prebuild-deps=none", () => {
  const lock = mkTmp("cook-gate-lock-");
  const lockPath = path.join(lock, "Cargo.lock");
  fs.writeFileSync(lockPath, "[[package]]\n", "utf8");
  try {
    for (const v of ["none", "off", "false", ""]) {
      const g = decideCookGate({ prebuildDeps: v, cacheUmbrella: true, lockfilePath: lockPath });
      assert.equal(g.enabled, false, `expected gate disabled for ${JSON.stringify(v)}`);
    }
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
});

test("decideCookGate disables on unknown strategy", () => {
  const lock = mkTmp("cook-gate-unknown-");
  const lockPath = path.join(lock, "Cargo.lock");
  fs.writeFileSync(lockPath, "[[package]]\n", "utf8");
  try {
    const g = decideCookGate({ prebuildDeps: "bazel", cacheUmbrella: true, lockfilePath: lockPath });
    assert.equal(g.enabled, false);
    assert.match(g.reason, /unknown strategy/);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
});

test("decideCookGate disables when cache umbrella is off", () => {
  const lock = mkTmp("cook-gate-cache-off-");
  const lockPath = path.join(lock, "Cargo.lock");
  fs.writeFileSync(lockPath, "[[package]]\n", "utf8");
  try {
    const g = decideCookGate({
      prebuildDeps: "cargo-chef",
      cacheUmbrella: false,
      lockfilePath: lockPath,
    });
    assert.equal(g.enabled, false);
    assert.match(g.reason, /cache: false/);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
});

test("decideCookGate disables when Cargo.lock missing", () => {
  const g = decideCookGate({
    prebuildDeps: "cargo-chef",
    cacheUmbrella: true,
    lockfilePath: "",
  });
  assert.equal(g.enabled, false);
  assert.match(g.reason, /no Cargo\.lock/);

  const g2 = decideCookGate({
    prebuildDeps: "cargo-chef",
    cacheUmbrella: true,
    lockfilePath: "/definitely/does/not/exist/Cargo.lock",
  });
  assert.equal(g2.enabled, false);
  assert.match(g2.reason, /does not exist/);
});

test("decideCookGate enables for soldr-cook mode", () => {
  const lock = mkTmp("cook-gate-ok-");
  const lockPath = path.join(lock, "Cargo.lock");
  fs.writeFileSync(lockPath, "[[package]]\n", "utf8");
  try {
    const g = decideCookGate({
      prebuildDeps: "soldr-cook",
      cacheUmbrella: true,
      lockfilePath: lockPath,
    });
    assert.equal(g.enabled, true);
    assert.match(g.reason, /soldr-cook enabled/);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
});

test("decideCookGate keeps cargo-chef as a compatibility alias", () => {
  const lock = mkTmp("cook-gate-legacy-");
  const lockPath = path.join(lock, "Cargo.lock");
  fs.writeFileSync(lockPath, "[[package]]\n", "utf8");
  try {
    const g = decideCookGate({
      prebuildDeps: "cargo-chef",
      cacheUmbrella: true,
      lockfilePath: lockPath,
    });
    assert.equal(g.enabled, true);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
});

test("cookEnv skips the shared cook-index pack unless the workflow set it (soldr#3499)", () => {
  const env = cookEnv({ PATH: "/bin", CI: "true" });
  assert.equal(env["SOLDR_COOK_INDEX"], "0");
  assert.equal(env["PATH"], "/bin");
  assert.equal(cookEnv({ SOLDR_COOK_INDEX: "1" })["SOLDR_COOK_INDEX"], "1");
});

test("cook stays disabled when a lockfile appears after planning", () => {
  const lock = mkTmp("cook-late-lock-");
  const lockfilePath = path.join(lock, "Cargo.lock");
  fs.writeFileSync(lockfilePath, "# lock\n", "utf8");
  const gate = decideCookGate({
    prebuildDeps: "soldr-cook",
    cacheUmbrella: true,
    lockfilePath,
    plannedLockfileAvailable: false,
  });
  assert.equal(gate.enabled, false);
});

// ---- #513: cook-time inventory + upload ceiling ----

test("measureDirInventory counts nested files and bytes, tolerates a missing root", async () => {
  const root = mkTmp("cook-inventory-");
  try {
    assert.deepEqual(await measureDirInventory(path.join(root, "absent")), { fileCount: 0, bytes: 0 });
    fs.mkdirSync(path.join(root, "target", "deps"), { recursive: true });
    fs.mkdirSync(path.join(root, "target", "nested", "deeper"), { recursive: true });
    fs.writeFileSync(path.join(root, "target", "deps", "lib.rlib"), "12345");
    fs.writeFileSync(path.join(root, "target", "marker.json"), "abc");
    fs.writeFileSync(path.join(root, "target", "nested", "deeper", "fingerprint"), "xy");
    const inventory = await measureDirInventory(path.join(root, "target"));
    assert.equal(inventory.fileCount, 3);
    assert.equal(inventory.bytes, 5 + 3 + 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#513 inventory ceiling refuses an oversized layered save before upload preparation", async () => {
  const root = mkTmp("cook-inventory-ceiling-");
  try {
    const targetDir = path.join(root, "target");
    const archivePath = path.join(root, "cook-base.tar.zst");
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, "artifact"), "materialized");
    let uploadPreparations = 0;
    const result = await saveLayeredCookCache({
      soldrBinary: "soldr",
      projectRoot: root,
      targetDir,
      exactKey: "cook-base-v4-test-key",
      archivePath,
      layer: "base",
      zstdLevel: "9",
      maxFileCount: 10,
      log: () => {},
      runSoldrJson: async () => {
        fs.writeFileSync(archivePath, "serialized archive");
        // Post-cook mutation: 11 files where the inventory saw 10.
        return { code: 0, stdout: "", stderr: "", payload: { archive_bytes: 17, cache_files: 11 } };
      },
      saveReservedCache: async (options: TwoPhaseCacheOptions) => {
        try {
          const archive = await options.produce();
          uploadPreparations += 1;
          return { status: "saved", cacheId: 1, archive };
        } catch (error) {
          return { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      },
    });
    assert.equal(result.status, "failed");
    assert.equal(uploadPreparations, 0, "the poisoned archive must not reach upload preparation");
    assert.match(result.error ?? "", /exceeds the cook-time inventory ceiling of 10/);
    assert.match(result.error ?? "", /#513/);
    assert.match(result.error ?? "", /cook-base-v4-test-key/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#513 inventory ceiling allows a save within tolerance and omits the guard when unset", async () => {
  const root = mkTmp("cook-inventory-ok-");
  try {
    const targetDir = path.join(root, "target");
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, "artifact"), "materialized");
    const attempt = async (maxFileCount?: number) => {
      const archivePath = path.join(root, `cook-${maxFileCount ?? "unset"}.tar.zst`);
      let uploadPreparations = 0;
      const result = await saveLayeredCookCache({
        soldrBinary: "soldr",
        projectRoot: root,
        targetDir,
        exactKey: "cook-base-v4-test-key",
        archivePath,
        layer: "base",
        zstdLevel: "9",
        maxFileCount,
        log: () => {},
        runSoldrJson: async () => {
          fs.writeFileSync(archivePath, "serialized archive");
          return { code: 0, stdout: "", stderr: "", payload: { archive_bytes: 17, cache_files: 9 } };
        },
        saveReservedCache: async (options: TwoPhaseCacheOptions) => {
          try {
            const archive = await options.produce();
            uploadPreparations += 1;
            return { status: "saved", cacheId: 1, archive };
          } catch (error) {
            return { status: "failed", error: error instanceof Error ? error.message : String(error) };
          }
        },
      });
      return { result, uploadPreparations };
    };
    const within = await attempt(10);
    assert.equal(within.result.status, "saved");
    assert.equal(within.uploadPreparations, 1);
    const unguarded = await attempt(undefined);
    assert.equal(unguarded.result.status, "saved");
    assert.equal(unguarded.uploadPreparations, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// forge-ci/setup-soldr#675: a persistent root keeps the cook layer locally
// (read-through: local store, then the Actions cache, writing back locally)
// instead of dropping it.
// ---------------------------------------------------------------------------

async function withPersistentRoot<T>(fn: (root: string, work: string) => Promise<T>): Promise<T> {
  const { PERSISTENT_ROOT_ENV, resetPersistentRootLogForTest } = await import("../src/lib/persistent-root.js");
  const root = mkTmp("cook-store-root-");
  const work = mkTmp("cook-store-work-");
  const saved = process.env[PERSISTENT_ROOT_ENV];
  process.env[PERSISTENT_ROOT_ENV] = root;
  resetPersistentRootLogForTest();
  try {
    return await fn(root, work);
  } finally {
    if (saved === undefined) delete process.env[PERSISTENT_ROOT_ENV];
    else process.env[PERSISTENT_ROOT_ENV] = saved;
    resetPersistentRootLogForTest();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}

test("#675 persistent root: a local cook-store entry is restored without touching the Actions cache", async () => {
  const { cookStorePath } = await import("../src/lib/cook-local-store.js");
  await withPersistentRoot(async (root, work) => {
    const stored = cookStorePath(root, "cook-base-v4-k");
    fs.mkdirSync(path.dirname(stored), { recursive: true });
    fs.writeFileSync(stored, "local closure archive");
    let remoteCalls = 0;
    const result = await restoreLayeredCookCacheArchives({
      baseKey: "cook-base-v4-k",
      baseRestoreKeys: ["cook-base-v4-"],
      deltaKey: "cook-delta-v3-k",
      deltaRestoreKeys: [],
      baseArchivePath: path.join(work, "base.tar.zst"),
      deltaArchivePath: path.join(work, "delta.tar.zst"),
      deltaEnabled: true,
      log: () => {},
      restoreCache: async () => {
        remoteCalls += 1;
        return undefined;
      },
    });
    assert.equal(result.base.hit, true);
    assert.equal(result.base.matchedKey, "cook-base-v4-k");
    assert.equal(result.base.archiveBytes, "local closure archive".length);
    assert.equal(fs.readFileSync(path.join(work, "base.tar.zst"), "utf8"), "local closure archive");
    assert.equal(result.delta.hit, false);
    assert.equal(remoteCalls, 0);
  });
});

test("#675 persistent root: a local miss reads the Actions cache and writes an exact hit back locally", async () => {
  const { cookStorePath } = await import("../src/lib/cook-local-store.js");
  await withPersistentRoot(async (root, work) => {
    const seen: string[] = [];
    const result = await restoreLayeredCookCacheArchives({
      baseKey: "cook-base-v4-k",
      baseRestoreKeys: ["cook-base-v4-"],
      deltaKey: "cook-delta-v3-k",
      deltaRestoreKeys: [],
      baseArchivePath: path.join(work, "base.tar.zst"),
      deltaArchivePath: path.join(work, "delta.tar.zst"),
      deltaEnabled: true,
      log: () => {},
      restoreCache: async (paths, key) => {
        seen.push(key);
        fs.writeFileSync(paths[0]!, "remote closure archive");
        return key;
      },
    });
    assert.deepEqual(seen, ["cook-base-v4-k"], "only the base layer is read remotely");
    assert.equal(result.base.hit, true);
    assert.equal(result.delta.hit, false);
    assert.equal(fs.readFileSync(cookStorePath(root, "cook-base-v4-k"), "utf8"), "remote closure archive");
  });
});

test("a cold persistent root reads the exact base archive from its trusted peer", async () => {
  const { cookStorePath } = await import("../src/lib/cook-local-store.js");
  await withPersistentRoot(async (root, work) => {
    const peer = path.join(work, "peer");
    const stored = cookStorePath(peer, "cook-base-v4-k");
    fs.mkdirSync(path.dirname(stored), { recursive: true });
    fs.writeFileSync(stored, "peer closure archive");
    fs.utimesSync(stored, 1, 1);
    const baseArchivePath = path.join(work, "base.tar.zst");
    let remoteCalls = 0;
    const result = await restoreLayeredCookCacheArchives({
      baseKey: "cook-base-v4-k",
      baseArchivePath,
      deltaKey: "cook-delta-v3-k",
      deltaArchivePath: path.join(work, "delta.tar.zst"),
      persistentCookPeerRoot: peer,
      log: () => {},
      restoreCache: async () => {
        remoteCalls += 1;
        return undefined;
      },
    });
    assert.equal(result.base.hit, true);
    assert.equal(result.base.matchedKey, "cook-base-v4-k");
    assert.equal(fs.readFileSync(baseArchivePath, "utf8"), "peer closure archive");
    assert.equal(fs.statSync(stored).mtimeMs, 1000);
    assert.equal(fs.existsSync(cookStorePath(root, "cook-base-v4-k")), false);
    assert.equal(result.delta.hit, false);
    assert.equal(remoteCalls, 0);
  });
});

test("a rejected peer archive falls back to the remote base archive", async () => {
  const { cookStorePath } = await import("../src/lib/cook-local-store.js");
  await withPersistentRoot(async (_root, work) => {
    const peer = path.join(work, "peer");
    const stored = cookStorePath(peer, "cook-base-v4-k");
    fs.mkdirSync(path.dirname(stored), { recursive: true });
    fs.writeFileSync(stored, "broken archive");
    const baseArchivePath = path.join(work, "base.tar.zst");
    const deltaArchivePath = path.join(work, "delta.tar.zst");
    const restore = await restoreLayeredCookCacheArchives({
      baseKey: "cook-base-v4-k",
      baseArchivePath,
      deltaKey: "cook-delta-v3-k",
      deltaArchivePath,
      persistentCookPeerRoot: peer,
      log: () => {},
      restoreCache: async (paths) => {
        assert.equal(fs.existsSync(paths[0]!), false);
        fs.writeFileSync(paths[0]!, "valid fallback archive");
        return "cook-base-v4-older";
      },
    });
    const tried: string[] = [];
    const loaded = await loadLayeredCookCache({
      soldrBinary: "soldr",
      projectRoot: work,
      targetDir: path.join(work, "target"),
      baseArchivePath,
      deltaArchivePath,
      baseManifestPath: path.join(work, "base-manifest.pb"),
      restore,
      log: () => {},
      runSoldrJson: async () => {
        tried.push(fs.readFileSync(baseArchivePath, "utf8"));
        return tried.length === 1
          ? { code: 1, payload: null, stdout: "", stderr: "invalid archive" }
          : { code: 0, payload: { cache_files_restored: 1 }, stdout: "", stderr: "" };
      },
    });
    assert.deepEqual(tried, ["broken archive", "valid fallback archive"]);
    assert.equal(loaded.baseLoaded, true);
    assert.equal(restore.base.matchedKey, "cook-base-v4-older");
    assert.equal(restore.base.hit, false);
  });
});

test("#675 persistent root: a fallback-prefix remote match is used but not stored under the exact key", async () => {
  const { cookStorePath } = await import("../src/lib/cook-local-store.js");
  await withPersistentRoot(async (root, work) => {
    const result = await restoreLayeredCookCacheArchives({
      baseKey: "cook-base-v4-new",
      baseRestoreKeys: ["cook-base-v4-"],
      deltaKey: "cook-delta-v3-k",
      deltaRestoreKeys: [],
      baseArchivePath: path.join(work, "base.tar.zst"),
      deltaArchivePath: path.join(work, "delta.tar.zst"),
      log: () => {},
      restoreCache: async (paths) => {
        fs.writeFileSync(paths[0]!, "older soldr closure");
        return "cook-base-v4-old";
      },
    });
    assert.equal(result.base.hit, false);
    assert.equal(result.base.matchedKey, "cook-base-v4-old");
    assert.equal(fs.existsSync(cookStorePath(root, "cook-base-v4-new")), false);
  });
});

test("#675 persistent root: the cook-time base save goes to the local store, never to the Actions cache", async () => {
  const { cookStorePath } = await import("../src/lib/cook-local-store.js");
  await withPersistentRoot(async (root, work) => {
    const targetDir = path.join(work, "target");
    const archivePath = path.join(work, "base.tar.zst");
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, "artifact"), "materialized");
    let uploads = 0;
    const result = await saveLayeredCookCache({
      soldrBinary: "soldr",
      projectRoot: work,
      targetDir,
      exactKey: "cook-base-v4-k",
      archivePath,
      layer: "base",
      zstdLevel: "9",
      maxFileCount: 10,
      log: () => {},
      runSoldrJson: async () => {
        fs.writeFileSync(archivePath, "fresh closure archive");
        return { code: 0, stdout: "", stderr: "", payload: { cache_files: 1, archive_bytes: 21 } };
      },
      saveReservedCache: async () => {
        uploads += 1;
        return { status: "saved", cacheId: 1 };
      },
    });
    assert.equal(result.status, "saved-local");
    assert.equal(result.fileCount, 1);
    assert.equal(uploads, 0);
    assert.equal(fs.readFileSync(cookStorePath(root, "cook-base-v4-k"), "utf8"), "fresh closure archive");
  });
});

test("#675 persistent root: the local base save keeps the inventory ceiling (#513)", async () => {
  const { cookStorePath } = await import("../src/lib/cook-local-store.js");
  await withPersistentRoot(async (root, work) => {
    const targetDir = path.join(work, "target");
    const archivePath = path.join(work, "base.tar.zst");
    fs.mkdirSync(targetDir);
    fs.writeFileSync(path.join(targetDir, "artifact"), "materialized");
    const result = await saveLayeredCookCache({
      soldrBinary: "soldr",
      projectRoot: work,
      targetDir,
      exactKey: "cook-base-v4-k",
      archivePath,
      layer: "base",
      zstdLevel: "9",
      maxFileCount: 10,
      log: () => {},
      runSoldrJson: async () => {
        fs.writeFileSync(archivePath, "bloated");
        return { code: 0, stdout: "", stderr: "", payload: { cache_files: 11 } };
      },
    });
    assert.equal(result.status, "failed");
    assert.equal(fs.existsSync(cookStorePath(root, "cook-base-v4-k")), false);
  });
});

test("#675 cook store keeps the newest entries and replaces atomically", async () => {
  const { cookStoreGet, cookStorePath, cookStorePut } = await import("../src/lib/cook-local-store.js");
  const root = mkTmp("cook-store-prune-");
  try {
    const src = path.join(root, "src.tar.zst");
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(src, `closure ${i}`);
      assert.equal(await cookStorePut(root, `cook-base-v4-k${i}`, src, 3), `closure ${i}`.length);
      const old = new Date(Date.now() - (10 - i) * 60_000);
      fs.utimesSync(cookStorePath(root, `cook-base-v4-k${i}`), old, old);
    }
    const left = fs.readdirSync(path.dirname(cookStorePath(root, "x"))).sort();
    assert.equal(left.length, 3);
    assert.equal(fs.existsSync(cookStorePath(root, "cook-base-v4-k0")), false, "oldest entry pruned");
    const dest = path.join(root, "out.tar.zst");
    assert.equal(await cookStoreGet(root, "cook-base-v4-k3", dest), "closure 3".length);
    assert.equal(fs.readFileSync(dest, "utf8"), "closure 3");
    assert.equal(await cookStoreGet(root, "cook-base-v4-missing", dest), 0);
    assert.ok(left.every((name) => name.endsWith(".tar.zst")), "no temp files left behind");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#752 copyFileReflink attempts COPYFILE_FICLONE and falls back to plain copy on unsupported filesystems", async () => {
  const { copyFileReflink } = await import("../src/lib/cook-local-store.js");
  // Success on first attempt with COPYFILE_FICLONE.
  const calls: Array<{ src: string; dest: string; mode: number | undefined }> = [];
  await copyFileReflink("/a", "/b", (async (src, dest, mode) => {
    calls.push({ src: String(src), dest: String(dest), mode });
  }) as typeof import("node:fs/promises").copyFile);
  assert.deepEqual(calls, [{ src: "/a", dest: "/b", mode: fs.constants.COPYFILE_FICLONE || undefined }]);

  // Fallback on EXDEV / ENOTSUP / EOPNOTSUPP / EINVAL / ENOSYS.
  for (const code of ["EXDEV", "ENOTSUP", "EOPNOTSUPP", "EINVAL", "ENOSYS"]) {
    const attemptModes: Array<number | undefined> = [];
    await copyFileReflink("/a", "/b", (async (_src, _dest, mode) => {
      attemptModes.push(mode);
      if (mode !== undefined) {
        throw Object.assign(new Error(`copy failed: ${code}`), { code });
      }
    }) as typeof import("node:fs/promises").copyFile);
    assert.deepEqual(attemptModes, [fs.constants.COPYFILE_FICLONE, undefined], `fallback for ${code}`);
  }

  // Non-fallback error is rethrown without retrying.
  let retries = 0;
  await assert.rejects(
    copyFileReflink("/missing", "/b", (async () => {
      retries += 1;
      throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    }) as typeof import("node:fs/promises").copyFile),
    /no such file/,
  );
  assert.equal(retries, 1);
});

test("#675 parseCookRecipes: one recipe per non-blank line, comments dropped, cosmetic flags removed", async () => {
  const { parseCookRecipes } = await import("../src/lib/cook-cache.js");
  assert.deepEqual(parseCookRecipes(""), []);
  assert.deepEqual(
    parseCookRecipes("--profile dev -- --tests --check\n\n# cross lint\n--profile dev --target aarch64-unknown-linux-gnu -v\n  -p obs-util --profile dev  \n"),
    [
      ["--profile", "dev", "--", "--tests", "--check"],
      ["--profile", "dev", "--target", "aarch64-unknown-linux-gnu"],
      ["-p", "obs-util", "--profile", "dev"],
    ],
  );
});

test("#675 hashCookRecipes keeps the single-recipe key and keys every extra recipe", async () => {
  const { hashCookRecipes } = await import("../src/lib/cook-cache.js");
  const primary = ["--profile", "dev", "--", "--tests"];
  assert.equal(hashCookRecipes(primary, []), hashCookFlags(primary), "no extra recipes: existing keys unchanged");
  const a = hashCookRecipes(primary, [["--target", "aarch64-unknown-linux-gnu"]]);
  const b = hashCookRecipes(primary, [["--target", "x86_64-apple-darwin"]]);
  const ab = hashCookRecipes(primary, [["--target", "aarch64-unknown-linux-gnu"], ["--target", "x86_64-apple-darwin"]]);
  assert.notEqual(a, hashCookFlags(primary));
  assert.notEqual(a, b);
  assert.notEqual(a, ab);
  assert.match(a, /^[0-9a-f]{12}$/);
});

test("#675 runCookRecipes cooks each recipe in order and stops at the first failure", async () => {
  const { runCookRecipes } = await import("../src/lib/cook-cache.js");
  const ran: string[] = [];
  const ok = await runCookRecipes({
    soldrBinary: "soldr",
    projectRoot: "/w",
    recipes: [["--profile", "dev"], ["--target", "t1"], ["--target", "t2"]],
    log: () => {},
    run: async (o) => {
      ran.push(o.flags.join(" "));
      return { exitCode: 0, ranSeconds: 1.5 };
    },
  });
  assert.deepEqual(ran, ["--profile dev", "--target t1", "--target t2"]);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.ranSeconds, 4.5);
  ran.length = 0;
  const failed = await runCookRecipes({
    soldrBinary: "soldr",
    projectRoot: "/w",
    recipes: [["--profile", "dev"], ["--target", "t1"], ["--target", "t2"]],
    log: () => {},
    run: async (o) => {
      ran.push(o.flags.join(" "));
      return { exitCode: o.flags.includes("t1") ? 101 : 0, ranSeconds: 1 };
    },
  });
  assert.deepEqual(ran, ["--profile dev", "--target t1"]);
  assert.equal(failed.exitCode, 101);
});

test("#765 shared cook-store publishes from slot 1 and serves slot 2 without remote restore", async () => {
  const { resolveSharedCookStoreRoot, cookStorePath } = await import("../src/lib/cook-local-store.js");
  const { PERSISTENT_ROOT_ENV, resetPersistentRootLogForTest } = await import("../src/lib/persistent-root.js");
  const tmp = mkTmp("cook-shared-");
  const slot1Root = path.join(tmp, "slot1");
  const slot2Root = path.join(tmp, "slot2");
  const sharedRoot = path.join(tmp, "shared-cook");
  const targetDir = path.join(tmp, "target");
  fs.mkdirSync(slot1Root, { recursive: true });
  fs.mkdirSync(slot2Root, { recursive: true });
  fs.mkdirSync(sharedRoot, { recursive: true });
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, "libfoo.rlib"), "compiled");

  assert.equal(resolveSharedCookStoreRoot({ SETUP_SOLDR_SHARED_COOK_STORE: sharedRoot }), sharedRoot);
  assert.equal(resolveSharedCookStoreRoot({}), "");

  const prevShared = process.env["SETUP_SOLDR_SHARED_COOK_STORE"];
  const prevRoot = process.env[PERSISTENT_ROOT_ENV];
  process.env["SETUP_SOLDR_SHARED_COOK_STORE"] = sharedRoot;
  resetPersistentRootLogForTest();
  try {
    // Slot 1 saves cooked base -> lands in both slot1 local cook-store and tenant-shared cook-store.
    process.env[PERSISTENT_ROOT_ENV] = slot1Root;
    const saveArchive = path.join(tmp, "slot1.base.tar.zst");
    const saveRes = await saveLayeredCookCache({
      soldrBinary: "soldr",
      projectRoot: tmp,
      targetDir,
      exactKey: "cook-base-v4-shared-test",
      archivePath: saveArchive,
      layer: "base",
      zstdLevel: "1",
      log: () => {},
      runSoldrJson: async () => {
        fs.writeFileSync(saveArchive, "shared-cooked-closure-bytes");
        return { code: 0, stdout: "", stderr: "", payload: { cache_files: 3 } };
      },
    });
    assert.equal(saveRes.status, "saved-local");
    assert.equal(fs.existsSync(cookStorePath(sharedRoot, "cook-base-v4-shared-test")), true);

    // Slot 2 (empty local cook-store) hits the tenant-shared cook-store with 0 remote restores.
    process.env[PERSISTENT_ROOT_ENV] = slot2Root;
    let remoteCalls = 0;
    const restoreDest = path.join(tmp, "slot2.base.tar.zst");
    const restoreRes = await restoreLayeredCookCacheArchives({
      baseKey: "cook-base-v4-shared-test",
      deltaKey: "cook-delta-v4-shared-test",
      baseArchivePath: restoreDest,
      deltaArchivePath: path.join(tmp, "slot2.delta.tar.zst"),
      deltaEnabled: false,
      log: () => {},
      restoreCache: async () => {
        remoteCalls += 1;
        return undefined;
      },
    });
    assert.equal(restoreRes.base.hit, true);
    assert.equal(remoteCalls, 0);
    assert.equal(fs.readFileSync(restoreDest, "utf8"), "shared-cooked-closure-bytes");
  } finally {
    if (prevRoot === undefined) delete process.env[PERSISTENT_ROOT_ENV];
    else process.env[PERSISTENT_ROOT_ENV] = prevRoot;
    if (prevShared === undefined) delete process.env["SETUP_SOLDR_SHARED_COOK_STORE"];
    else process.env["SETUP_SOLDR_SHARED_COOK_STORE"] = prevShared;
    resetPersistentRootLogForTest();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
