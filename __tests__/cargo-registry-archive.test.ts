import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ForgeNodeCache } from "../src/lib/forge-node-cache.js";

import {
  cargoRegistryArchiveFormat,
  cargoRegistryZstdAsset,
  cargoRegistryPayloadCensus,
  cargoRegistryPayloadPaths,
  extractCargoRegistryExtrasArchive,
  planCargoRegistryArchive,
  restoreCargoRegistryArchive,
  saveCargoRegistryArchive,
  writeCargoRegistryExtrasArchive,
  type CargoRegistryArchiveOperations,
} from "../src/lib/cargo-registry-archive.js";

test("cargo-registry v2 plans two deterministic runner-temp archives", () => {
  const cargoHome = path.join("runner", "cargo-home");
  const plan = planCargoRegistryArchive({
    format: "soldr-v2",
    cargoHome,
    runnerTemp: path.join("runner", "temp"),
  });
  assert.equal(
    plan.registryArchivePath,
    path.join(
      "runner",
      "temp",
      "setup-soldr-cargo-registry",
      "v2",
      "registry.soldr.tar.zst",
    ),
  );
  assert.equal(
    plan.extrasArchivePath,
    path.join("runner", "temp", "setup-soldr-cargo-registry", "v2", "extras.tar.zst"),
  );
  assert.deepEqual(plan.restorePaths, [plan.registryArchivePath, plan.extrasArchivePath]);
  assert.ok(!plan.restorePaths.some((entry) => entry === cargoHome));
});

test("format selection preserves encryption, rollback, source-ref, and old-runtime fallbacks", () => {
  assert.equal(
    cargoRegistryArchiveFormat({ encrypted: false, viaSoldr: true, sourceRef: false }),
    "soldr-v2",
  );
  assert.equal(
    cargoRegistryArchiveFormat({ encrypted: true, viaSoldr: true, sourceRef: false }),
    "legacy-v1",
  );
  assert.equal(
    cargoRegistryArchiveFormat({ encrypted: false, viaSoldr: false, sourceRef: false }),
    "legacy-v1",
  );
  assert.equal(
    cargoRegistryArchiveFormat({ encrypted: false, viaSoldr: true, sourceRef: true }),
    "legacy-v1",
  );
  assert.equal(
    cargoRegistryArchiveFormat({
      encrypted: false,
      viaSoldr: true,
      sourceRef: false,
      runtimeCompatible: false,
    }),
    "legacy-v1",
  );
});

test("Windows zstd bootstrap is pinned to the verified upstream win64 release", () => {
  assert.equal(
    cargoRegistryZstdAsset("x64"),
    "https://github.com/facebook/zstd/releases/download/v1.5.7/zstd-v1.5.7-win64.zip",
  );
  assert.throws(() => cargoRegistryZstdAsset("ia32"), /does not support 32-bit/);
});

test("companion archive round trips without requiring a standalone zstd executable", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cargo-registry-extras-"));
  const cargoHome = path.join(root, "cargo-home");
  const archive = path.join(root, "extras.tar.zst");
  try {
    await fs.mkdir(path.join(cargoHome, "git", "db"), { recursive: true });
    await fs.writeFile(path.join(cargoHome, ".global-cache"), "gc state");
    await fs.writeFile(path.join(cargoHome, "git", "db", "HEAD"), "git state");
    const extras = [path.join(cargoHome, ".global-cache"), path.join(cargoHome, "git")];
    await writeCargoRegistryExtrasArchive(cargoHome, extras, archive);
    await fs.rm(path.join(cargoHome, ".global-cache"), { force: true });
    await fs.rm(path.join(cargoHome, "git"), { recursive: true, force: true });
    await extractCargoRegistryExtrasArchive(cargoHome, archive);
    assert.equal(await fs.readFile(path.join(cargoHome, ".global-cache"), "utf8"), "gc state");
    assert.equal(await fs.readFile(path.join(cargoHome, "git", "db", "HEAD"), "utf8"), "git state");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("v2 round trip owns registry and Cargo extras but never unrelated CARGO_HOME files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cargo-registry-archive-"));
  const cargoHome = path.join(root, "cargo-home");
  const snapshot = path.join(root, "snapshot");
  const runnerTemp = path.join(root, "runner-temp");
  const plan = planCargoRegistryArchive({ format: "soldr-v2", cargoHome, runnerTemp });
  const copiedExtras: string[] = [];
  const operations: CargoRegistryArchiveOperations = {
    async saveRegistry(cacheDir, archivePath) {
      await fs.cp(cacheDir, path.join(snapshot, "registry"), { recursive: true });
      await fs.writeFile(archivePath, "registry archive marker");
      return true;
    },
    async restoreRegistry(_archivePath, targetDir) {
      await fs.cp(path.join(snapshot, "registry"), targetDir, { recursive: true });
      return { used: true, restoredFiles: 1, restoredBytes: 16 };
    },
    async saveExtras(_cargoHome, extras, archivePath) {
      for (const extra of extras) {
        const basename = path.basename(extra);
        copiedExtras.push(basename);
        await fs.cp(extra, path.join(snapshot, basename), { recursive: true });
      }
      await fs.writeFile(archivePath, "extras archive marker");
    },
    async restoreExtras(targetCargoHome) {
      for (const basename of copiedExtras) {
        await fs.cp(path.join(snapshot, basename), path.join(targetCargoHome, basename), {
          recursive: true,
        });
      }
    },
  };

  try {
    await fs.mkdir(path.join(cargoHome, "registry"), { recursive: true });
    await fs.mkdir(path.join(cargoHome, "git", "db"), { recursive: true });
    await fs.writeFile(path.join(cargoHome, "registry", "crate.cache"), "registry payload");
    await fs.writeFile(path.join(cargoHome, ".global-cache"), "cargo gc state");
    await fs.writeFile(path.join(cargoHome, "git", "db", "HEAD"), "git payload");
    await fs.writeFile(path.join(cargoHome, "credentials.toml"), "secret must stay local");
    await fs.mkdir(path.dirname(plan.registryArchivePath), { recursive: true });

    const payload = await cargoRegistryPayloadPaths(cargoHome);
    assert.deepEqual(payload.extras.map((entry) => path.basename(entry)), [".global-cache", "git"]);
    const census = await cargoRegistryPayloadCensus(cargoHome, 10);
    assert.ok(census.inputs.includes("registry"));
    assert.ok(census.inputs.includes(".global-cache"));
    assert.ok(census.inputs.includes("git"));
    assert.ok(!JSON.stringify(census).includes("credentials.toml"));
    await saveCargoRegistryArchive({
      plan,
      cargoHome,
      soldrPath: "fake-soldr",
      soldrVersion: "0.7.47",
      operations,
    });
    assert.deepEqual(copiedExtras, [".global-cache", "git"]);
    assert.equal(await fs.readFile(path.join(cargoHome, "credentials.toml"), "utf8"), "secret must stay local");

    await fs.rm(path.join(cargoHome, "registry"), { recursive: true, force: true });
    await fs.rm(path.join(cargoHome, ".global-cache"), { force: true });
    await fs.rm(path.join(cargoHome, "git"), { recursive: true, force: true });
    const restored = await restoreCargoRegistryArchive({
      plan,
      cargoHome,
      soldrPath: "fake-soldr",
      soldrVersion: "0.7.47",
      cacheKey: "v2-test-key",
      operations,
    });
    assert.equal(restored.restoredFiles, 1);

    assert.equal(await fs.readFile(path.join(cargoHome, "registry", "crate.cache"), "utf8"), "registry payload");
    assert.equal(await fs.readFile(path.join(cargoHome, ".global-cache"), "utf8"), "cargo gc state");
    assert.equal(await fs.readFile(path.join(cargoHome, "git", "db", "HEAD"), "utf8"), "git payload");
    assert.equal(await fs.readFile(path.join(cargoHome, "credentials.toml"), "utf8"), "secret must stay local");

    // A valid restore that overwrites an identical pre-existing file must
    // retain the extractor's positive report instead of using a net tree delta.
    const overwritten = await restoreCargoRegistryArchive({
      plan,
      cargoHome,
      soldrPath: "fake-soldr",
      soldrVersion: "0.7.47",
      cacheKey: "v2-test-key",
      operations,
    });
    assert.equal(overwritten.restoredFiles, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("missing optional extras are valid and corrupt v2 registry restores fail visibly", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cargo-registry-archive-"));
  const cargoHome = path.join(root, "cargo-home");
  const plan = planCargoRegistryArchive({
    format: "soldr-v2",
    cargoHome,
    runnerTemp: path.join(root, "runner-temp"),
  });
  try {
    await fs.mkdir(path.join(cargoHome, "registry"), { recursive: true });
    await fs.mkdir(path.dirname(plan.registryArchivePath), { recursive: true });
    await fs.writeFile(plan.registryArchivePath, "corrupt registry archive");
    await fs.writeFile(plan.extrasArchivePath, "empty extras archive");
    await assert.rejects(
      () =>
        restoreCargoRegistryArchive({
          plan,
          cargoHome,
          soldrPath: "fake-soldr",
          soldrVersion: "0.7.47",
          cacheKey: "exact-hit-key",
          operations: {
            restoreRegistry: async () => ({ used: false, restoredFiles: null, restoredBytes: null }),
            restoreExtras: async () => undefined,
          },
        }),
      /corrupt or incompatible/,
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("#475 v2 restore rejects missing or zero authoritative file reports before extras", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cargo-registry-report-"));
  const cargoHome = path.join(root, "cargo-home");
  const plan = planCargoRegistryArchive({
    format: "soldr-v2",
    cargoHome,
    runnerTemp: path.join(root, "runner-temp"),
  });
  try {
    await fs.mkdir(path.dirname(plan.registryArchivePath), { recursive: true });
    await fs.writeFile(plan.registryArchivePath, "registry archive");
    await fs.writeFile(plan.extrasArchivePath, "extras archive");

    for (const restoredFiles of [null, 0]) {
      let extrasRestored = false;
      await assert.rejects(
        () =>
          restoreCargoRegistryArchive({
            plan,
            cargoHome,
            soldrPath: "fake-soldr",
            soldrVersion: "0.7.47",
            cacheKey: "exact-hit-key",
            operations: {
              restoreRegistry: async () => ({ used: true, restoredFiles, restoredBytes: 0 }),
              restoreExtras: async () => {
                extrasRestored = true;
              },
            },
          }),
        /restore reported no files/,
      );
      assert.equal(extrasRestored, false);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Forge registry seed reuses the extracted tree and restores writable copies", { skip: process.platform !== "linux" }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "registry-tree-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = {
    SOLDR_EXTRACT_CACHE_DIR: path.join(root, "trees"),
    FORGE_NODE_CACHE: "1",
    CARGO_HOME: path.join(root, "node-cargo"),
  };
  await fs.mkdir(env.CARGO_HOME);
  const plan = planCargoRegistryArchive({
    format: "soldr-v2", cargoHome: root, runnerTemp: root,
  });
  let requests = 0;
  let extracts = 0;
  const fetchSeed = async () => {
    const state = new Map<string, string>();
    const cache = new ForgeNodeCache(env, {
      get: (key) => state.get(key) ?? "",
      set: (key, value) => { state.set(key, value); },
    });
    assert.equal(await cache.restore({
      layer: "cargo-registry-cache", paths: plan.restorePaths, key: "registry",
      restore: async (paths) => {
        requests++;
        const file = paths[0]!;
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "registry archive");
        return "registry";
      },
    }), "registry");
    cache.finish(true);
  };
  const restore = (cargoHome: string, cacheEnv: NodeJS.ProcessEnv = env) => restoreCargoRegistryArchive({
    plan, cargoHome, soldrPath: "soldr", soldrVersion: "99.0.0", cacheKey: "registry",
    env: cacheEnv,
    operations: {
      restoreRegistry: async (_archive, destination) => {
        extracts++;
        await fs.mkdir(destination, { recursive: true });
        await fs.writeFile(path.join(destination, "crate"), "fixture");
        return { used: true, restoredFiles: 1, restoredBytes: 7 };
      },
    },
  });
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  await fetchSeed();
  await restore(first);
  await fs.writeFile(path.join(first, "registry", "crate"), "job edit");
  await fs.rm(plan.registryArchivePath);
  await fetchSeed();
  assert.equal((await restore(second)).restoredFiles, 1);
  assert.equal(requests, 1);
  assert.equal(await fs.readFile(path.join(second, "registry", "crate"), "utf8"), "fixture");
  assert.equal(extracts, 1);
  await restore(path.join(root, "hosted"), { SOLDR_EXTRACT_CACHE_DIR: "off" });
  assert.equal(extracts, 2);
});

// setup-soldr#796 item 3: the reported restore time ran from the start of the
// download to the end of extraction, so it included whatever ran between them
// (the parallel rustup install: obs-studio job 155542375425 logged 13.4s for a
// lookup that took 0.2s). Only the download and the extraction count.
test("#796: cargo-registry restore time counts the download and the extraction, not the wait between", async () => {
  const { cargoRegistryRestoreMs } = await import("../src/lib/cargo-registry-archive.js");
  assert.equal(
    cargoRegistryRestoreMs({ startedMs: 1_000, downloadMs: 200 }, { extractStartedMs: 14_000, nowMs: 14_050 }),
    250,
  );
  // A miss has no extraction phase of its own.
  assert.equal(cargoRegistryRestoreMs({ startedMs: 1_000, downloadMs: 200 }, null), 200);
});
