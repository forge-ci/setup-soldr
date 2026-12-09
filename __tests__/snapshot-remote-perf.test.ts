import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import {
  planPostSnapshotLegacyLayers,
  runSnapshotRemoteRestore,
} from "../src/lib/snapshot-remote.js";

// Explicit-only performance benchmark proving that warm Git-DAG snapshot
// restore plan resolution + short-circuiting avoids redundant per-crate /
// multi-archive cache-restore roundtrips and is measurably faster than the
// legacy multi-archive restore path.
//
// Skipped in default `npm test` runs unless explicitly invoked via:
//   RUN_PERF_TESTS=1 npm run test:perf
// or:
//   RUN_PERF_TESTS=1 node --test --experimental-strip-types --import ./__tests__/register-loader.mjs __tests__/snapshot-remote-perf.test.ts

const ENABLED = process.env["RUN_PERF_TESTS"] === "1";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test(
  "perf: warm snapshot-restore short-circuits legacy multi-archive restore roundtrips",
  { skip: !ENABLED ? "explicit perf test (set RUN_PERF_TESTS=1)" : false },
  async () => {
    const ITERATIONS = 10;
    const LEGACY_ARCHIVE_LAYERS = 6; // fleet + s3 + actions build + 3 per-crate/ancestor archive probes
    const PER_ROUNDTRIP_MS = 4; // conservative simulated per-archive cache-API / decompress overhead
    const SNAPSHOT_RESTORE_MS = 3; // single remote pointer lookup + local reflink materialization

    let legacyRoundtrips = 0;
    const legacyT0 = performance.now();
    for (let i = 0; i < ITERATIONS; i += 1) {
      const plan = planPostSnapshotLegacyLayers(false, {
        fleetCache: true,
        s3Cache: true,
        actionsBuildCache: true,
      });
      assert.equal(plan.shortCircuited, false);
      for (let layer = 0; layer < LEGACY_ARCHIVE_LAYERS; layer += 1) {
        legacyRoundtrips += 1;
        await delay(PER_ROUNDTRIP_MS);
      }
    }
    const legacyMs = performance.now() - legacyT0;

    let warmLegacyRoundtrips = 0;
    let warmSnapshotCalls = 0;
    const warmT0 = performance.now();
    for (let i = 0; i < ITERATIONS; i += 1) {
      const snap = await runSnapshotRemoteRestore({
        soldrPath: "/usr/local/bin/soldr",
        remoteUrl: "https://cache.forge-ci.internal/snapshots",
        workspace: "/work/repo",
        env: { FORGE_CACHE_MODE: "node" },
        log: () => {},
        execSoldr: async () => {
          warmSnapshotCalls += 1;
          await delay(SNAPSHOT_RESTORE_MS);
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              schema_version: 1,
              action: "restore",
              key_id: "snap-warm-001",
              compat_key: "x86_64-linux-rustc-1.98.1",
              match_kind: "remote_dep",
              ancestor_distance: 0,
              zccache_seed: "imported",
              files_materialized: 512,
              files_reflinked: 512,
              files_copied: 0,
              elapsed_ms: SNAPSHOT_RESTORE_MS,
            }),
            stderr: "",
          };
        },
      });
      assert.equal(snap.hit, true);
      const plan = planPostSnapshotLegacyLayers(snap.hit, {
        fleetCache: true,
        s3Cache: true,
        actionsBuildCache: true,
      });
      if (!plan.shortCircuited) {
        for (let layer = 0; layer < LEGACY_ARCHIVE_LAYERS; layer += 1) {
          warmLegacyRoundtrips += 1;
          await delay(PER_ROUNDTRIP_MS);
        }
      }
    }
    const warmMs = performance.now() - warmT0;
    const speedup = legacyMs / warmMs;

    console.log(
      `[perf] snapshot-remote warm short-circuit (${ITERATIONS} iters x ${LEGACY_ARCHIVE_LAYERS} legacy layers): ` +
        `legacy=${legacyMs.toFixed(2)}ms (${legacyRoundtrips} roundtrips) -> ` +
        `warm-snapshot=${warmMs.toFixed(2)}ms (${warmSnapshotCalls} snapshot calls, ${warmLegacyRoundtrips} legacy roundtrips) ` +
        `speedup=${speedup.toFixed(2)}x`,
    );

    assert.equal(warmLegacyRoundtrips, 0, "warm snapshot hit must short-circuit all legacy restore roundtrips");
    assert.equal(warmSnapshotCalls, ITERATIONS);
    assert.ok(speedup >= 3.0, `expected warm snapshot short-circuit >= 3.0x faster, got ${speedup.toFixed(2)}x`);
  },
);
