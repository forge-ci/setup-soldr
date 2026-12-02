import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DIRTY_MARKER,
  ForgeNodeCache,
  MARKER,
  MARKER_SCHEMA,
  MARKER_VERSION,
  forgeNodeMount,
  type Marker,
  type RestoreRecord,
} from "../src/lib/forge-node-cache.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(
  enabled = true,
  extraEnv: Record<string, string | undefined> = {},
  clock: () => number = () => 1_700_000_000,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "forge-node-test-"));
  roots.push(root);
  const mount = path.join(root, "soldr");
  fs.mkdirSync(mount);
  const archive = path.join(root, "work", "archive.tar.zst");
  const env: NodeJS.ProcessEnv = {
    FORGE_NODE_CACHE: enabled ? "1" : undefined,
    SOLDR_CACHE_DIR: mount,
    ZCCACHE_CACHE_DIR: mount,
    RUSTUP_HOME: mount,
    CARGO_HOME: mount,
    GITHUB_REPOSITORY: "forge-ci/soldr",
    GITHUB_REPOSITORY_ID: "424242",
    GITHUB_REF: "refs/heads/main",
    GITHUB_RUN_ID: "987654321",
    GITHUB_JOB: "build-and-test",
    RUNNER_NAME: "dyn-forge-ci-1",
    FORGE_RUNNER_HOST: "dell-test-01",
    ...extraEnv,
  };
  const states = new Map<string, string>();
  const logs: string[] = [];
  const node = (overrideEnv?: NodeJS.ProcessEnv, overrideClock?: () => number) =>
    new ForgeNodeCache(
      overrideEnv ?? env,
      {
        get: (key) => states.get(key) ?? "",
        set: (key, value) => void states.set(key, value),
      },
      overrideClock ?? clock,
    );
  return { root, archive, mount, env, states, node, logs };
}

function parseRestoreRecords(logs: string[]): RestoreRecord[] {
  const prefix = "node-cache-restore: ";
  return logs
    .filter((line) => line.startsWith(prefix))
    .map((line) => JSON.parse(line.slice(prefix.length)) as RestoreRecord);
}

test("#728/#733: cold restore publishes v2 marker immediately and survives previous job failure", async () => {
  let now = 1_700_000_100;
  const { archive, mount, node, logs } = fixture(true, {}, () => now);
  const calls: string[][] = [];
  const restore = async (paths: string[]) => {
    calls.push(paths);
    fs.writeFileSync(paths[0]!, "payload");
    return "base-old";
  };
  const main = node();
  const opts = {
    layer: "cook-cache-base",
    paths: [archive],
    key: "base-new",
    restoreKeys: ["base-"],
    restore,
    log: (message: string) => logs.push(message),
  };
  assert.equal(await main.restore(opts), "base-old");
  assert.ok(calls[0]![0]!.startsWith(mount + path.sep));
  assert.equal(fs.readFileSync(archive, "utf8"), "payload");

  // #733: marker is published right when bytes are verified good, not at job end.
  const dir = path.dirname(path.dirname(calls[0]![0]!));
  const markerPath = path.join(dir, MARKER);
  assert.equal(fs.existsSync(markerPath), true);
  const written = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker;
  assert.equal(written.version, MARKER_VERSION);
  assert.equal(written.schema, MARKER_SCHEMA);
  assert.equal(written.layer, "cook-cache-base");
  assert.equal(written.key, "base-new");
  assert.equal(written.matchedKey, "base-old");
  assert.equal(written.matched_key, "base-old");
  assert.equal(written.source, "actions");
  assert.equal(written.files, 1);
  assert.equal(written.bytes, 7);
  assert.equal(written.epoch, 0);
  assert.deepEqual(written.writer, {
    repo_id: 424242,
    ref: "refs/heads/main",
    trust: "trusted",
    run_id: 987654321,
  });
  assert.equal(written.created_at, 1_700_000_100);
  assert.equal(written.last_used_at, 1_700_000_100);

  // Previous job fails (finish(false)) -> marker remains valid on disk.
  node().finish(false);
  assert.equal(fs.existsSync(markerPath), true);

  // Next job on the slot skips the Actions restore and updates last_used_at.
  now = 1_700_000_250;
  assert.equal(await node().restore(opts), "base-old");
  assert.equal(calls.length, 1);
  assert.ok(logs.includes("node cache warm: skipped Actions restore of base-new (7 B)"));
  const updated = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker;
  assert.equal(updated.created_at, 1_700_000_100);
  assert.equal(updated.last_used_at, 1_700_000_250);

  // Key mismatch inside marker causes local-stale and re-downloads.
  fs.writeFileSync(markerPath, JSON.stringify({ ...updated, key: "wrong" }));
  assert.equal(await node().restore(opts), "base-old");
  assert.equal(calls.length, 2);

  const records = parseRestoreRecords(logs);
  assert.equal(records.length, 3);
  assert.equal(records[0]!.decision, "remote-hit");
  assert.equal(records[0]!.downloaded_bytes, 7);
  assert.equal(records[1]!.decision, "local-hit");
  assert.equal(records[1]!.downloaded_bytes, 0);
  assert.equal(records[2]!.decision, "local-stale");
  assert.equal(records[2]!.downloaded_bytes, 7);
});

test("immutable keys only publish an exact match", async () => {
  const { archive, node } = fixture();
  let calls = 0;
  const opts = {
    layer: "solo-toolchain-cache",
    paths: [archive],
    key: "exact",
    restoreKeys: ["old-"],
    immutable: true,
    restore: async (paths: string[]) => {
      calls++;
      fs.writeFileSync(paths[0]!, "payload");
      return "old-1";
    },
  };
  await node().restore(opts);
  node().finish(true);
  await node().restore(opts);
  assert.equal(calls, 2);
});

test("disabled (hosted) and failed node restores use the original Actions paths", async () => {
  for (const enabled of [false, true]) {
    const { archive, node, logs } = fixture(enabled);
    const calls: string[][] = [];
    const restore = async (paths: string[]) => {
      calls.push(paths);
      if (paths[0] !== archive) throw new Error("node restore failed");
      return "exact";
    };
    assert.equal(
      await node().restore({
        layer: "build-cache",
        paths: [archive],
        key: "exact",
        restore,
        log: (msg) => logs.push(msg),
      }),
      "exact",
    );
    assert.equal(calls.length, enabled ? 2 : 1);
    assert.deepEqual(calls.at(-1), [archive]);
    assert.equal(node().blocksSave("build-cache", false), false);
    // Hosted runners (FORGE_NODE_CACHE unset) behave identically to before with zero extra logs.
    if (!enabled) assert.equal(logs.length, 0);
  }
});

test("cold node layers only save on the default branch and warm layers skip saves", async () => {
  const { archive, node } = fixture();
  const opts = {
    layer: "build-cache",
    paths: [archive],
    key: "exact",
    restore: async (paths: string[]) => {
      fs.writeFileSync(paths[0]!, "payload");
      return "exact";
    },
  };
  const main = node();
  await main.restore(opts);
  assert.equal(main.blocksSave("build-cache", false), true);
  assert.equal(main.blocksSave("build-cache", true), false);
  node().finish(true);
  const next = node();
  await next.restore(opts);
  assert.equal(next.blocksSave("build-cache", true), true);
});

test("a cold node can seed from a hosted archive with its original Actions version", async () => {
  const { archive, node } = fixture();
  const calls: string[][] = [];
  const restore = async (paths: string[]) => {
    calls.push(paths);
    if (paths[0] !== archive) return undefined;
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.writeFileSync(archive, "portable");
    return "exact";
  };
  const opts = { layer: "target-cache", paths: [archive], key: "exact", restore };
  assert.equal(await node().restore(opts), "exact");
  assert.equal(calls.length, 2);
  node().finish(true);
  fs.rmSync(archive);
  assert.equal(await node().restore(opts), "exact");
  assert.equal(calls.length, 2);
  assert.equal(fs.readFileSync(archive, "utf8"), "portable");
});

test("#733: deferPublish writes no marker until verification succeeds, and reject clears it", async () => {
  const { archive, node, logs } = fixture();
  const calls: string[][] = [];
  const restore = async (paths: string[]) => {
    calls.push(paths);
    fs.writeFileSync(paths[0]!, "archive-bytes");
    return "mini-exact";
  };
  const opts = {
    layer: "soldr-mini-cache",
    paths: [archive],
    key: "mini-exact",
    immutable: true,
    deferPublish: true,
    restore,
    log: (msg: string) => logs.push(msg),
  };

  // Job 1 restores, then fails post-restore verification (e.g. corrupt binary).
  const job1 = node();
  assert.equal(await job1.restore(opts), "mini-exact");
  const dir = path.dirname(path.dirname(calls[0]![0]!));
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);
  job1.reject("soldr-mini-cache");
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);

  // Job 2 must re-download because job 1 never published a verified marker.
  const job2 = node();
  assert.equal(await job2.restore(opts), "mini-exact");
  assert.equal(calls.length, 2);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);

  // Verification succeeds -> publish() writes marker immediately.
  assert.equal(job2.publish("soldr-mini-cache"), true);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);

  // Job 2 later fails a unit test (finish(false)) -> marker stays valid.
  node().finish(false);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);

  // Job 3 skips Actions restore.
  const job3 = node();
  assert.equal(await job3.restore(opts), "mini-exact");
  assert.equal(calls.length, 2);
  assert.equal(job3.getRestoreRecords()[0]!.decision, "local-hit");
  assert.equal(job3.getRestoreRecords()[0]!.downloaded_bytes, 0);
});

test("#733: interrupted restore leaves no marker; payload without manifest is local-stale", async () => {
  const { archive, node, logs } = fixture();
  let attempt = 0;
  let nodeFile = "";
  const restore = async (paths: string[]) => {
    attempt++;
    if (attempt === 1) {
      nodeFile = paths[0]!;
      fs.writeFileSync(nodeFile, "partial-corrupt-bytes");
      throw new Error("SIGKILL / network abort mid-transfer");
    }
    if (attempt === 2 && paths[0] === archive) {
      // Fallback original path also failed in the interrupted job.
      throw new Error("aborted");
    }
    fs.writeFileSync(paths[0]!, "complete-bytes");
    return "dylint-k1";
  };
  const opts = {
    layer: "dylint-cache",
    paths: [archive],
    key: "dylint-k1",
    immutable: true,
    restore,
    log: (msg: string) => logs.push(msg),
  };

  await assert.rejects(() => node().restore(opts), /aborted/);
  const dir = path.dirname(path.dirname(nodeFile));
  assert.equal(fs.existsSync(nodeFile), true);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), false);

  // Next job observes payload present with missing manifest -> local-stale -> downloads fresh.
  const next = node();
  assert.equal(await next.restore(opts), "dylint-k1");
  assert.equal(next.getRestoreRecords()[0]!.decision, "local-stale");
  assert.equal(next.getRestoreRecords()[0]!.downloaded_bytes, "complete-bytes".length);
  assert.equal(fs.readFileSync(archive, "utf8"), "complete-bytes");
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);
});

test("#733: version 1 marker is treated as a miss once, then upgraded to version 2", async () => {
  const { archive, node, logs } = fixture();
  let calls = 0;
  let nodeFile = "";
  const opts = {
    layer: "setup-cache",
    paths: [archive],
    key: "setup-k1",
    immutable: true,
    restore: async (paths: string[]) => {
      calls++;
      nodeFile = paths[0]!;
      fs.writeFileSync(paths[0]!, "setup-v2-payload");
      return "setup-k1";
    },
    log: (msg: string) => logs.push(msg),
  };

  // Seed directory with a v2 marker, then downgrade the marker on disk to legacy v1.
  await node().restore(opts);
  assert.equal(calls, 1);
  const dir = path.dirname(path.dirname(nodeFile));
  const markerPath = path.join(dir, MARKER);
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ version: 1, key: "setup-k1", matchedKey: "setup-k1", bytes: 16 }),
  );
  assert.equal(node().hasExactMarker("setup-cache", [archive], "setup-k1"), false);

  // First restore after upgrade sees v1 marker -> miss once (local-stale) and upgrades to v2.
  const upgradeRun = node();
  assert.equal(await upgradeRun.restore(opts), "setup-k1");
  assert.equal(calls, 2);
  assert.equal(upgradeRun.getRestoreRecords()[0]!.decision, "local-stale");
  const upgraded = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker;
  assert.equal(upgraded.version, MARKER_VERSION);
  assert.equal(node().hasExactMarker("setup-cache", [archive], "setup-k1"), true);

  // Second restore hits cleanly with zero downloads.
  const warmRun = node();
  assert.equal(await warmRun.restore(opts), "setup-k1");
  assert.equal(calls, 2);
  assert.equal(warmRun.getRestoreRecords()[0]!.decision, "local-hit");
  assert.equal(warmRun.getRestoreRecords()[0]!.downloaded_bytes, 0);
});

test("#733: mutable non-self-validating target-cache stays dirty until job succeeds", async () => {
  const { archive, node } = fixture();
  let calls = 0;
  let nodeFile = "";
  const opts = {
    layer: "target-cache",
    paths: [archive],
    key: "target-k1",
    restore: async (paths: string[]) => {
      calls++;
      nodeFile = paths[0]!;
      fs.writeFileSync(paths[0]!, "target-bytes");
      return "target-k1";
    },
  };

  // Job 1 restores target-cache -> marker is written in .dirty state while job runs.
  const job1 = node();
  assert.equal(await job1.restore(opts), "target-k1");
  assert.equal(calls, 1);
  const dir = path.dirname(path.dirname(nodeFile));
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), true);

  // Job 1 fails -> .dirty remains; Job 2 refuses dirty target-cache (local-dirty) and re-downloads.
  node().finish(false);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), true);
  const job2 = node();
  assert.equal(await job2.restore(opts), "target-k1");
  assert.equal(calls, 2);
  assert.equal(job2.getRestoreRecords()[0]!.decision, "local-dirty");
  assert.equal(job2.getRestoreRecords()[0]!.downloaded_bytes, "target-bytes".length);

  // Job 2 succeeds -> finish(true) seals .dirty -> clean marker.
  node().finish(true);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), false);

  // Job 3 gets local-hit and transitions clean -> .dirty for its own execution.
  const job3 = node();
  assert.equal(await job3.restore(opts), "target-k1");
  assert.equal(calls, 2);
  assert.equal(job3.getRestoreRecords()[0]!.decision, "local-hit");
  assert.equal(job3.getRestoreRecords()[0]!.downloaded_bytes, 0);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), true);
});

test("#733: mutable self-validating build-cache reuses dirty entry locally after failed job", async () => {
  const { archive, node } = fixture();
  let calls = 0;
  let nodeFile = "";
  const opts = {
    layer: "build-cache",
    paths: [archive],
    key: "build-k1",
    deferPublish: true,
    restore: async (paths: string[]) => {
      calls++;
      nodeFile = paths[0]!;
      fs.writeFileSync(paths[0]!, "zccache-archive");
      return "build-k1";
    },
  };

  // Job 1 restores, verifies, and publishes (into .dirty because build-cache is mutable).
  const job1 = node();
  assert.equal(await job1.restore(opts), "build-k1");
  const dir = path.dirname(path.dirname(nodeFile));
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), false);
  assert.equal(job1.publish("build-cache"), true);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), true);

  // Job 1 fails -> .dirty stays on disk.
  node().finish(false);

  // Job 2 sees .dirty + selfValidating=true -> reuses locally with 0 downloaded bytes!
  const job2 = node();
  assert.equal(await job2.restore(opts), "build-k1");
  assert.equal(calls, 1);
  assert.equal(job2.getRestoreRecords()[0]!.decision, "local-dirty");
  assert.equal(job2.getRestoreRecords()[0]!.downloaded_bytes, 0);

  // Job 2 succeeds -> finish(true) seals clean marker.
  node().finish(true);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), false);

  // Job 3 sees clean local-hit.
  const job3 = node();
  assert.equal(await job3.restore(opts), "build-k1");
  assert.equal(calls, 1);
  assert.equal(job3.getRestoreRecords()[0]!.decision, "local-hit");
});

test("#733: explicit markDirty and markClean round-trip for producing stage", async () => {
  const { archive, node } = fixture();
  let nodeFile = "";
  const opts = {
    layer: "dylint-output-cache",
    paths: [archive],
    key: "dylint-out-1",
    restore: async (paths: string[]) => {
      nodeFile = paths[0]!;
      fs.writeFileSync(paths[0]!, "lint-out");
      return "dylint-out-1";
    },
  };
  const job = node();
  await job.restore(opts);
  const dir = path.dirname(path.dirname(nodeFile));
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);
  assert.equal(job.markDirty("dylint-output-cache"), true);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), false);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), true);
  assert.equal(job.markClean("dylint-output-cache"), true);
  assert.equal(fs.existsSync(path.join(dir, MARKER)), true);
  assert.equal(fs.existsSync(path.join(dir, DIRTY_MARKER)), false);
});

test("#733: epoch bump and file-count/byte mismatch invalidate local entries as local-stale", async () => {
  const { root, mount, node } = fixture();
  const dirPayload = path.join(root, "work", "dylint-tree");
  let calls = 0;
  let nodeDir = "";
  const opts = {
    layer: "dylint-cache",
    paths: [dirPayload],
    key: "dylint-exact",
    immutable: true,
    restore: async (paths: string[]) => {
      calls++;
      nodeDir = paths[0]!;
      fs.mkdirSync(nodeDir, { recursive: true });
      fs.writeFileSync(path.join(nodeDir, "a.so"), "aaaa");
      fs.writeFileSync(path.join(nodeDir, "b.so"), "bbbbbb");
      return "dylint-exact";
    },
  };

  await node().restore(opts);
  assert.equal(calls, 1);
  const markerPath = path.join(path.dirname(path.dirname(nodeDir)), MARKER);
  const initial = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker;
  assert.equal(initial.files, 2);
  assert.equal(initial.bytes, 10);
  assert.equal(initial.epoch, 0);

  // Tamper/prune one file -> file-count mismatch -> local-stale.
  fs.rmSync(path.join(nodeDir, "b.so"));
  const afterPrune = node();
  assert.equal(await afterPrune.restore(opts), "dylint-exact");
  assert.equal(calls, 2);
  assert.equal(afterPrune.getRestoreRecords()[0]!.decision, "local-stale");

  // Bump EPOCH on mount -> misses once with local-stale, then re-publishes with epoch=1.
  fs.writeFileSync(path.join(mount, "EPOCH"), "1\n");
  const afterEpoch = node();
  assert.equal(await afterEpoch.restore(opts), "dylint-exact");
  assert.equal(calls, 3);
  assert.equal(afterEpoch.getRestoreRecords()[0]!.decision, "local-stale");
  const bumped = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker;
  assert.equal(bumped.epoch, 1);

  // Subsequent restore at epoch 1 is a clean local-hit.
  const warm = node();
  assert.equal(await warm.restore(opts), "dylint-exact");
  assert.equal(calls, 3);
  assert.equal(warm.getRestoreRecords()[0]!.decision, "local-hit");
});

test("#733: trust boundary — trusted refuses internal, internal reads trusted, fork is disabled", async () => {
  const { archive, env, node } = fixture();
  let calls = 0;
  let nodeFile = "";
  const makeOpts = () => ({
    layer: "dylint-cache",
    paths: [archive],
    key: "dylint-trust-k1",
    immutable: true,
    restore: async (paths: string[]) => {
      calls++;
      if (paths[0] !== archive) nodeFile = paths[0]!;
      fs.mkdirSync(path.dirname(paths[0]!), { recursive: true });
      fs.writeFileSync(paths[0]!, "trusted-bytes");
      return "dylint-trust-k1";
    },
  });

  // 1. Internal PR writes a marker (writer.trust = "internal").
  const prRun = node({ ...env, FORGE_NODE_CACHE_TRUST: "internal" });
  await prRun.restore(makeOpts());
  assert.equal(calls, 1);
  const markerPath = path.join(path.dirname(path.dirname(nodeFile)), MARKER);
  assert.equal((JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker).writer.trust, "internal");

  // 2. Trusted job refuses internal marker (local-stale) and re-populates as trusted.
  const trustedRun = node({ ...env, FORGE_NODE_CACHE_TRUST: "trusted" });
  await trustedRun.restore(makeOpts());
  assert.equal(calls, 2);
  assert.equal(trustedRun.getRestoreRecords()[0]!.decision, "local-stale");
  assert.equal((JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker).writer.trust, "trusted");

  // 3. Internal PR can read trusted marker (local-hit) without downgrading writer.trust.
  const prWarmRun = node({ ...env, FORGE_NODE_CACHE_TRUST: "internal" });
  await prWarmRun.restore(makeOpts());
  assert.equal(calls, 2);
  assert.equal(prWarmRun.getRestoreRecords()[0]!.decision, "local-hit");
  assert.equal(prWarmRun.getRestoreRecords()[0]!.trust, "internal");
  assert.equal((JSON.parse(fs.readFileSync(markerPath, "utf8")) as Marker).writer.trust, "trusted");

  // 4. Fork PR is disabled and goes directly to original Actions paths.
  const forkRun = node({ ...env, FORGE_NODE_CACHE_TRUST: "fork" });
  await forkRun.restore(makeOpts());
  assert.equal(calls, 3);
  assert.equal(forkRun.getRestoreRecords()[0]!.decision, "disabled");
  assert.equal(forkRun.getRestoreRecords()[0]!.trust, "fork");
});

test("#733: soldr scenarios — run-46329054483 and exact layer key differs", async () => {
  const { root, env, node } = fixture();
  const dylintPath = path.join(root, "work", "dylint-trees");
  const driverPath = path.join(root, "work", "dylint-driver");
  const dylintKey = "dylint-foundation-v2-x86_64-unknown-linux-gnu-59aeef4a";
  const driverKey = "dylint-driver-v1-x86_64-unknown-linux-gnu-nightly-6.2.0";

  let dylintDownloads = 0;
  let dylintNodeDir = "";
  const dylintRestore = async (paths: string[]) => {
    dylintDownloads++;
    dylintNodeDir = paths[0]!;
    fs.mkdirSync(dylintNodeDir, { recursive: true });
    fs.writeFileSync(path.join(dylintNodeDir, "lib.so"), "x".repeat(1024));
    return dylintKey;
  };

  // Run 1 restores dylint-trees successfully, then the job FAILS (finish(false)).
  const run1 = node(env);
  assert.equal(
    await run1.restore({ layer: "dylint-cache", paths: [dylintPath], key: dylintKey, immutable: true, restore: dylintRestore }),
    dylintKey,
  );
  run1.finish(false);

  // Run 2 (run-46329054483 counterfactual): dylint-cache is local-hit with 0 downloaded bytes;
  // driver layer misses both local and remote -> cold with 0 downloaded bytes.
  const run2 = node(env);
  assert.equal(
    await run2.restore({ layer: "dylint-cache", paths: [dylintPath], key: dylintKey, immutable: true, restore: dylintRestore }),
    dylintKey,
  );
  assert.equal(dylintDownloads, 1);
  assert.equal(
    await run2.restore({
      layer: "dylint-output-cache",
      paths: [driverPath],
      key: driverKey,
      immutable: true,
      restore: async () => undefined,
    }),
    undefined,
  );
  const run2Records = run2.getRestoreRecords();
  assert.equal(run2Records[0]!.decision, "local-hit");
  assert.equal(run2Records[0]!.downloaded_bytes, 0);
  assert.equal(run2Records[1]!.decision, "cold");
  assert.equal(run2Records[1]!.downloaded_bytes, 0);

  // Scenario "exact layer, key differs": new dylint key on same path sees sibling identity -> local-stale,
  // downloads fresh, and prunes the superseded sibling generation directory.
  const oldIdentityDir = path.dirname(path.dirname(dylintNodeDir));
  assert.equal(fs.existsSync(oldIdentityDir), true);
  const newKey = "dylint-foundation-v2-x86_64-unknown-linux-gnu-newkey99";
  const run3 = node(env);
  assert.equal(
    await run3.restore({
      layer: "dylint-cache",
      paths: [dylintPath],
      key: newKey,
      immutable: true,
      restore: async (paths) => {
        dylintDownloads++;
        fs.mkdirSync(paths[0]!, { recursive: true });
        fs.writeFileSync(path.join(paths[0]!, "lib.so"), "y".repeat(2048));
        return newKey;
      },
    }),
    newKey,
  );
  assert.equal(dylintDownloads, 2);
  assert.equal(run3.getRestoreRecords()[0]!.decision, "local-stale");
  assert.equal(run3.getRestoreRecords()[0]!.downloaded_bytes, 2048);
  assert.equal(fs.existsSync(oldIdentityDir), false);
});

test("#733: FORGE_NODE_CACHE_RESTORE_LOG writes gh-runner-compatible JSONL and refuses symlinks", async () => {
  const { root, archive, env, node } = fixture();
  const restoreLog = path.join(root, ".node-cache-restore.jsonl");
  const runEnv = { ...env, FORGE_NODE_CACHE_RESTORE_LOG: restoreLog };
  const opts = {
    layer: "setup-cache",
    paths: [archive],
    key: "setup-log-k1",
    immutable: true,
    restore: async (paths: string[]) => {
      fs.writeFileSync(paths[0]!, "setup-bytes");
      return "setup-log-k1";
    },
  };

  await node(runEnv).restore(opts);
  await node(runEnv).restore(opts);

  const lines = fs
    .readFileSync(restoreLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!["layer"], "setup-cache");
  assert.equal(lines[0]!["decision"], "remote-hit");
  assert.equal(lines[0]!["hit"], false);
  assert.equal(lines[0]!["bytes_downloaded"], 11);
  assert.equal(lines[0]!["downloaded_bytes"], 11);
  assert.equal(lines[0]!["dirty_entries"], 0);
  assert.equal(lines[0]!["host"], "dell-test-01");
  assert.equal(lines[0]!["slot"], "dyn-forge-ci-1");
  assert.equal(lines[0]!["trust"], "trusted");

  assert.equal(lines[1]!["decision"], "local-hit");
  assert.equal(lines[1]!["hit"], true);
  assert.equal(lines[1]!["bytes_downloaded"], 0);
  assert.equal(lines[1]!["downloaded_bytes"], 0);
  assert.equal(typeof lines[1]!["restore_seconds"], "number");

  // Symlink at FORGE_NODE_CACHE_RESTORE_LOG must never be followed.
  const secret = path.join(root, "secret.txt");
  fs.writeFileSync(secret, "untouched");
  const symlinkLog = path.join(root, "symlink.jsonl");
  fs.symlinkSync(secret, symlinkLog);
  await node({ ...env, FORGE_NODE_CACHE_RESTORE_LOG: symlinkLog }).restore(opts);
  assert.equal(fs.readFileSync(secret, "utf8"), "untouched");
});

test("#743: forgeNodeMount resolves FORGE_NODE_CACHE_ROOT subdirs only when FORGE_NODE_CACHE=1 and writable", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "forge-node-mount-")));
  roots.push(root);
  const cargo = path.join(root, "cargo");
  const soldr = path.join(root, "soldr");
  const customRustup = path.join(root, "public-rustup-home");
  fs.mkdirSync(cargo);
  fs.mkdirSync(soldr);
  fs.mkdirSync(customRustup);

  // Disabled when FORGE_NODE_CACHE is not "1", even if FORGE_NODE_CACHE_ROOT is set.
  assert.equal(forgeNodeMount("CARGO_HOME", { FORGE_NODE_CACHE_ROOT: root }), undefined);

  // Resolves existing writable subdirs under FORGE_NODE_CACHE_ROOT when env var is unset.
  assert.equal(forgeNodeMount("CARGO_HOME", { FORGE_NODE_CACHE: "1", FORGE_NODE_CACHE_ROOT: root }), cargo);
  assert.equal(forgeNodeMount("SOLDR_CACHE_DIR", { FORGE_NODE_CACHE: "1", FORGE_NODE_CACHE_ROOT: root }), soldr);
  // Missing subdir returns undefined without creating it.
  assert.equal(forgeNodeMount("RUSTUP_HOME", { FORGE_NODE_CACHE: "1", FORGE_NODE_CACHE_ROOT: root }), undefined);
  assert.equal(fs.existsSync(path.join(root, "rustup")), false);

  // Explicit env var wins over FORGE_NODE_CACHE_ROOT when writable, and refuses fallback if unwritable/missing.
  assert.equal(
    forgeNodeMount("RUSTUP_HOME", { FORGE_NODE_CACHE: "1", FORGE_NODE_CACHE_ROOT: root, RUSTUP_HOME: customRustup }),
    customRustup,
  );
  assert.equal(
    forgeNodeMount("CARGO_HOME", { FORGE_NODE_CACHE: "1", FORGE_NODE_CACHE_ROOT: root, CARGO_HOME: path.join(root, "missing") }),
    undefined,
  );
});
