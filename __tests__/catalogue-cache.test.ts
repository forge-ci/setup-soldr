import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  catalogueCacheKeys, catalogueCachePaths, catalogueGeneration, catalogueSaveDecision,
  resolveSharedToolsDir, storeFingerprint,
} from "../src/lib/catalogue-cache.js";

const parts = { runnerOs: "linux", runnerArch: "x64", libc: "gnu", soldrVersion: "0.9.69", generation: "source-c84b2d6ed993-p5" };

test("setup-soldr#796: the catalogue key names soldr version, generation and the target set; restore-keys drop them in order", () => {
  const k = catalogueCacheKeys({ ...parts, targets: ["x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc"] });
  assert.match(k.key, /^setup-soldr-catalogue-v1-linux-x64-gnu-t[0-9a-f]{16}-soldr0\.9\.69-gsource-c84b2d6ed993-p5$/);
  assert.equal(k.restoreKeys.length, 2);
  assert.ok(k.key.startsWith(k.restoreKeys[0]!));
  assert.ok(k.restoreKeys[0]!.endsWith("-soldr0.9.69-"));
  assert.ok(k.restoreKeys[0]!.startsWith(k.restoreKeys[1]!));
  assert.match(k.restoreKeys[1]!, /-t[0-9a-f]{16}-$/);
  // Order and duplicates do not change the target hash; a different set does.
  const same = catalogueCacheKeys({ ...parts, targets: ["x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc"] });
  assert.equal(same.key, k.key);
  const other = catalogueCacheKeys({ ...parts, targets: ["x86_64-unknown-linux-gnu"] });
  assert.notEqual(other.restoreKeys[1], k.restoreKeys[1]);
  // An unknown generation still yields a key (soldr verifies every object).
  assert.match(catalogueCacheKeys({ ...parts, generation: null, targets: ["a"] }).key, /-gunknown$/);
  // Unsafe characters in the generation are sanitised.
  assert.doesNotMatch(catalogueCacheKeys({ ...parts, generation: "a b,c", targets: ["a"] }).key, /[ ,]/);
});

test("setup-soldr#796: the generation is read from catalogue.v2.json", () => {
  assert.equal(catalogueGeneration(JSON.stringify({ schema_version: 2, generation: "g-7", entries: [] })), "g-7");
  assert.equal(catalogueGeneration("not json"), null);
  assert.equal(catalogueGeneration(JSON.stringify({ entries: [] })), null);
});

test("setup-soldr#796: the shared tools dir is exported under the soldr root unless the job set it", () => {
  const root = "/r/soldr";
  assert.deepEqual(resolveSharedToolsDir({}, root), { dir: path.join(root, "shared-tools"), exportValue: path.join(root, "shared-tools") });
  assert.deepEqual(resolveSharedToolsDir({ SOLDR_SHARED_TOOLS_DIR: "/x" }, root), { dir: "/x", exportValue: null });
  // off/0 collapses soldr's shared root into SOLDR_CACHE_DIR; only the catalogue store is cached then.
  assert.deepEqual(resolveSharedToolsDir({ SOLDR_SHARED_TOOLS_DIR: "off" }, root), { dir: null, exportValue: null });
  assert.deepEqual(resolveSharedToolsDir({ SOLDR_SHARED_TOOLS_DIR: "0" }, root), { dir: null, exportValue: null });
  assert.deepEqual(catalogueCachePaths(root, "/x"), [
    path.join(root, "cache", "catalogue-v2", "assets"),
    path.join(root, "cache", "catalogue-v2", "parts"),
    "/x",
  ]);
  assert.equal(catalogueCachePaths(root, null).length, 2);
});

test("setup-soldr#796: save only when soldr added objects since the restore", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalogue-cache-"));
  try {
    const assets = path.join(dir, "assets");
    assert.equal(storeFingerprint([assets]), "", "a missing store has no fingerprint");
    fs.mkdirSync(assets);
    assert.equal(storeFingerprint([assets]), "", "an empty store has no fingerprint");
    fs.writeFileSync(path.join(assets, "a".repeat(64)), "x");
    const one = storeFingerprint([assets]);
    assert.notEqual(one, "");
    assert.equal(storeFingerprint([assets]), one, "stable");
    fs.mkdirSync(path.join(assets, "sub"));
    fs.writeFileSync(path.join(assets, "sub", "b"), "yy");
    const two = storeFingerprint([assets]);
    assert.notEqual(two, one);

    assert.equal(catalogueSaveDecision({ exactHit: true, restoredFingerprint: one, currentFingerprint: two }).save, false);
    assert.equal(catalogueSaveDecision({ exactHit: false, restoredFingerprint: "", currentFingerprint: "" }).save, false);
    assert.equal(catalogueSaveDecision({ exactHit: false, restoredFingerprint: two, currentFingerprint: two }).save, false);
    const save = catalogueSaveDecision({ exactHit: false, restoredFingerprint: one, currentFingerprint: two });
    assert.equal(save.save, true);
    assert.equal(catalogueSaveDecision({ exactHit: false, restoredFingerprint: "", currentFingerprint: two }).save, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
