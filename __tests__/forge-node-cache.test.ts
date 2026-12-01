import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ForgeNodeCache, forgeNodeMount } from "../src/lib/forge-node-cache.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(enabled = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "forge-node-test-"));
  roots.push(root);
  const mount = path.join(root, "soldr");
  fs.mkdirSync(mount);
  const archive = path.join(root, "work", "archive.tar.zst");
  const env = { FORGE_NODE_CACHE: enabled ? "1" : undefined, SOLDR_CACHE_DIR: mount, ZCCACHE_CACHE_DIR: mount, RUSTUP_HOME: mount };
  const states = new Map<string, string>();
  const logs: string[] = [];
  const node = () => new ForgeNodeCache(env, {
    get: (key) => states.get(key) ?? "",
    set: (key, value) => void states.set(key, value),
  });
  return { archive, mount, node, logs };
}

test("cold restore uses the mounted layer and post publishes the matched key", async () => {
  const { archive, mount, node, logs } = fixture();
  const calls: string[][] = [];
  const restore = async (paths: string[]) => {
    calls.push(paths);
    fs.writeFileSync(paths[0]!, "payload");
    return "base-old";
  };
  const main = node();
  const opts = { layer: "cook-cache-base", paths: [archive], key: "base-new", restoreKeys: ["base-"], restore, log: (message: string) => logs.push(message) };
  assert.equal(await main.restore(opts), "base-old");
  assert.ok(calls[0]![0]!.startsWith(mount + path.sep));
  assert.equal(fs.readFileSync(archive, "utf8"), "payload");
  const marker = path.join(path.dirname(path.dirname(calls[0]![0]!)), ".forge-node-cache-warm");
  assert.equal(fs.existsSync(marker), false);
  node().finish(false);
  assert.equal(fs.existsSync(marker), false);
  node().finish(true);
  assert.equal(JSON.parse(fs.readFileSync(marker, "utf8")).matchedKey, "base-old");
  assert.equal(await node().restore(opts), "base-old");
  assert.equal(calls.length, 1);
  assert.ok(logs.includes("node cache warm: skipped Actions restore of base-new (7 B)"));
  const contents = JSON.parse(fs.readFileSync(marker, "utf8"));
  fs.writeFileSync(marker, JSON.stringify({ ...contents, key: "wrong" }));
  assert.equal(await node().restore(opts), "base-old");
  assert.equal(calls.length, 2);
});

test("immutable keys only publish an exact match", async () => {
  const { archive, node } = fixture();
  let calls = 0;
  const opts = {
    layer: "solo-toolchain-cache", paths: [archive], key: "exact", restoreKeys: ["old-"], immutable: true,
    restore: async (paths: string[]) => { calls++; fs.writeFileSync(paths[0]!, "payload"); return "old-1"; },
  };
  await node().restore(opts);
  node().finish(true);
  await node().restore(opts);
  assert.equal(calls, 2);
});

test("disabled and failed node restores use the original Actions paths", async () => {
  for (const enabled of [false, true]) {
    const { archive, node } = fixture(enabled);
    const calls: string[][] = [];
    const restore = async (paths: string[]) => {
      calls.push(paths);
      if (paths[0] !== archive) throw new Error("node restore failed");
      return "exact";
    };
    assert.equal(await node().restore({ layer: "build-cache", paths: [archive], key: "exact", restore }), "exact");
    assert.equal(calls.length, enabled ? 2 : 1);
    assert.deepEqual(calls.at(-1), [archive]);
    assert.equal(node().blocksSave("build-cache", false), false);
  }
});

test("cold node layers only save on the default branch and warm layers skip saves", async () => {
  const { archive, node } = fixture();
  const opts = {
    layer: "build-cache", paths: [archive], key: "exact",
    restore: async (paths: string[]) => { fs.writeFileSync(paths[0]!, "payload"); return "exact"; },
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
