// forge-ci/setup-soldr#720: reuse soldr's extracted-tree cache (layout v1,
// contract: forge-ci/soldr#4322 issue comment 7246973527). setup-soldr reads
// and publishes trees under <root>/v1/<key>/{stamp.json,tree/}.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  cachedExtract,
  extractCacheReadOnlyPath,
  extractCacheRoot,
  lookupTree,
  readOnlyPathsWithTrees,
  treeKey,
} from "../src/lib/extract-cache.js";
import { bootstrapAssetFor, ensureBootstrap } from "../src/lib/bootstrap-soldr.js";

const SHA = "a".repeat(64);
const EXTRACTOR = "setup-soldr-tar-zst/1";

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-trees-"));
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function writeFiles(dest: string): Promise<void> {
  fs.mkdirSync(path.join(dest, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dest, "bin", "tool"), "binary bytes");
  fs.writeFileSync(path.join(dest, "README"), "readme");
}

test("cache root: explicit dir, off/0 disable, default under the soldr root", () => {
  assert.equal(extractCacheRoot({ SOLDR_EXTRACT_CACHE_DIR: "/srv/trees" }), "/srv/trees");
  assert.equal(extractCacheRoot({ SOLDR_EXTRACT_CACHE_DIR: "off" }), null);
  assert.equal(extractCacheRoot({ SOLDR_EXTRACT_CACHE_DIR: "0" }), null);
  assert.equal(extractCacheRoot({ SOLDR_CACHE_DIR: "/r" }), path.join("/r", "proxy", "trees"));
  assert.equal(extractCacheRoot({ HOME: "/home/x", USERPROFILE: "/home/x" }), path.join("/home/x", ".soldr", "proxy", "trees"));
});

test("key is sha256 of '<sha>\\n<extractor>\\n<options>' with no trailing newline", () => {
  assert.equal(treeKey(SHA, EXTRACTOR, ""), sha256(`${SHA}\n${EXTRACTOR}\n`));
  assert.equal(treeKey(SHA, EXTRACTOR, "strip=1"), sha256(`${SHA}\n${EXTRACTOR}\nstrip=1`));
  assert.notEqual(treeKey(SHA, "setup-soldr-tar-zst/2", ""), treeKey(SHA, EXTRACTOR, ""));
});

test("a miss extracts and publishes v1/<key>/{stamp.json,tree}; the next call extracts nothing", async () => {
  const root = mkTmp();
  const env = { SOLDR_EXTRACT_CACHE_DIR: root };
  let extracts = 0;
  const extract = async (dest: string) => { extracts++; await writeFiles(dest); };
  const first = await cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, extract });
  const key = treeKey(SHA, EXTRACTOR, "");
  assert.equal(first, path.join(root, "v1", key, "tree"));
  assert.equal(fs.readFileSync(path.join(first!, "bin", "tool"), "utf8"), "binary bytes");
  const stamp = JSON.parse(fs.readFileSync(path.join(root, "v1", key, "stamp.json"), "utf8"));
  assert.equal(stamp.archive_sha256, SHA);
  assert.equal(stamp.extractor, EXTRACTOR);
  assert.equal(stamp.options, "");
  assert.equal(stamp.files, 2);
  assert.equal(stamp.bytes, "binary bytes".length + "readme".length);
  assert.deepEqual(
    [...stamp.manifest].sort(),
    [["README", 6, sha256("readme")], ["bin/tool", 12, sha256("binary bytes")]],
  );
  assert.equal(typeof stamp.created_at, "number");
  assert.equal(typeof stamp.last_access, "number");
  // Published files are read-only (shared inodes).
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(first!, "bin", "tool")).mode & 0o222, 0);
    if (process.getuid?.() !== 0) {
      assert.throws(() => fs.writeFileSync(path.join(first!, "README"), "x"));
    }
  }
  assert.equal(lookupTree({ env, sha256: SHA, extractor: EXTRACTOR }), first);
  const second = await cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, extract });
  assert.equal(second, first);
  assert.equal(extracts, 1);
  assert.deepEqual(fs.readdirSync(path.join(root, "tmp")), []);
});

test("different options or extractor version never reuse a tree", async () => {
  const env = { SOLDR_EXTRACT_CACHE_DIR: mkTmp() };
  let extracts = 0;
  const extract = async (dest: string) => { extracts++; await writeFiles(dest); };
  await cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, extract });
  await cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, options: "strip=1", extract });
  await cachedExtract({ env, sha256: SHA, extractor: "setup-soldr-tar-zst/2", extract });
  assert.equal(extracts, 3);
});

test("off/0 disables the cache: nothing read or written, null returned", async () => {
  for (const value of ["off", "0"]) {
    const env = { SOLDR_EXTRACT_CACHE_DIR: value };
    let extracts = 0;
    const out = await cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, extract: async () => { extracts++; } });
    assert.equal(out, null);
    assert.equal(extracts, 0);
    assert.equal(lookupTree({ env, sha256: SHA, extractor: EXTRACTOR }), null);
  }
});

test("corrupt, partial or stamp-less entries are never used; they are quarantined and re-extracted", async () => {
  const cases: Array<[string, (entry: string) => void]> = [
    ["missing stamp", (entry) => fs.rmSync(path.join(entry, "stamp.json"))],
    ["unparseable stamp", (entry) => fs.writeFileSync(path.join(entry, "stamp.json"), "{nope")],
    ["wrong extractor in stamp", (entry) => {
      const file = path.join(entry, "stamp.json");
      const stamp = JSON.parse(fs.readFileSync(file, "utf8"));
      stamp.extractor = "other/1";
      fs.writeFileSync(file, JSON.stringify(stamp));
    }],
    ["missing file", (entry) => fs.rmSync(path.join(entry, "tree", "bin", "tool"))],
    ["truncated file", (entry) => {
      const file = path.join(entry, "tree", "bin", "tool");
      fs.chmodSync(file, 0o644);
      fs.writeFileSync(file, "bin");
    }],
  ];
  for (const [name, corrupt] of cases) {
    const root = mkTmp();
    const env = { SOLDR_EXTRACT_CACHE_DIR: root };
    let extracts = 0;
    const warnings: string[] = [];
    const extract = async (dest: string) => { extracts++; await writeFiles(dest); };
    await cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, extract });
    const entry = path.join(root, "v1", treeKey(SHA, EXTRACTOR, ""));
    corrupt(entry);
    assert.equal(lookupTree({ env, sha256: SHA, extractor: EXTRACTOR, warn: (m) => warnings.push(m) }), null, name);
    assert.ok(warnings.length > 0, `${name}: corrupt tree is reported`);
    const again = await cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, extract, warn: () => {} });
    assert.equal(extracts, 2, name);
    assert.equal(fs.readFileSync(path.join(again!, "bin", "tool"), "utf8"), "binary bytes", name);
  }
});

test("unknown layout directories are ignored", async () => {
  const root = mkTmp();
  const env = { SOLDR_EXTRACT_CACHE_DIR: root };
  const key = treeKey(SHA, EXTRACTOR, "");
  fs.mkdirSync(path.join(root, "v2", key, "tree"), { recursive: true });
  fs.writeFileSync(path.join(root, "v2", key, "stamp.json"), "{}");
  assert.equal(lookupTree({ env, sha256: SHA, extractor: EXTRACTOR }), null);
});

test("a failed extraction publishes nothing and leaves no staging entry", async () => {
  const root = mkTmp();
  const env = { SOLDR_EXTRACT_CACHE_DIR: root };
  await assert.rejects(
    cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, extract: async (dest) => { await writeFiles(dest); throw new Error("boom"); } }),
    /boom/,
  );
  assert.equal(lookupTree({ env, sha256: SHA, extractor: EXTRACTOR }), null);
  assert.deepEqual(fs.existsSync(path.join(root, "v1")) ? fs.readdirSync(path.join(root, "v1")) : [], []);
  assert.deepEqual(fs.existsSync(path.join(root, "tmp")) ? fs.readdirSync(path.join(root, "tmp")) : [], []);
});

test("concurrent extracts of one key run the extractor once", async () => {
  const env = { SOLDR_EXTRACT_CACHE_DIR: mkTmp() };
  let extracts = 0;
  const extract = async (dest: string) => {
    extracts++;
    await new Promise((resolve) => setTimeout(resolve, 50));
    await writeFiles(dest);
  };
  const results = await Promise.all(
    Array.from({ length: 6 }, () => cachedExtract({ env, sha256: SHA, extractor: EXTRACTOR, extract })),
  );
  assert.equal(extracts, 1);
  assert.equal(new Set(results).size, 1);
  assert.ok(fs.existsSync(path.join(results[0]!, "bin", "tool")));
});

test("the shared tree root is appended to SETUP_SOLDR_READONLY_PATHS once", () => {
  const d = path.delimiter;
  assert.equal(readOnlyPathsWithTrees({}), null);
  assert.equal(readOnlyPathsWithTrees({ SOLDR_EXTRACT_CACHE_DIR: "/cache/trees" }), "/cache/trees");
  assert.equal(
    readOnlyPathsWithTrees({ SOLDR_EXTRACT_CACHE_DIR: "/cache/trees", SETUP_SOLDR_READONLY_PATHS: "/a" }),
    `/a${d}/cache/trees`,
  );
  assert.equal(
    readOnlyPathsWithTrees({ SOLDR_EXTRACT_CACHE_DIR: "/cache/trees", SETUP_SOLDR_READONLY_PATHS: `/a${d}/cache/trees` }),
    null,
  );
});

test("a shared (explicit) cache dir is exposed read-only; the default private one is not", () => {
  assert.equal(extractCacheReadOnlyPath({ SOLDR_EXTRACT_CACHE_DIR: "/cache/trees" }), "/cache/trees");
  assert.equal(extractCacheReadOnlyPath({ SOLDR_EXTRACT_CACHE_DIR: "off" }), null);
  assert.equal(extractCacheReadOnlyPath({}), null);
});

// ---- bootstrap: the soldr binary archive ----

function bootstrapDeps(asset: ReturnType<typeof bootstrapAssetFor>, counters: { downloads: number; extracts: number }, bytes = "verified fixture") {
  return {
    download: async (_url: string, dest: string) => { counters.downloads++; fs.writeFileSync(dest, bytes); },
    digest: async (archive: string) => fs.readFileSync(archive, "utf8") === "verified fixture" ? asset.sha256 : "0".repeat(64),
    extract: async (_archive: string, _ext: "tar.zst", name: string, out: string) => {
      counters.extracts++;
      fs.mkdirSync(path.join(out, "soldr-dir"), { recursive: true });
      const binary = path.join(out, "soldr-dir", name);
      fs.writeFileSync(binary, "fixture");
      return binary;
    },
    version: async () => "0.9.41",
  };
}

test("bootstrap: the second install makes 0 downloads and 0 extractions", async () => {
  const root = mkTmp();
  const asset = bootstrapAssetFor("linux", "x64", "glibc");
  const env = { SOLDR_EXTRACT_CACHE_DIR: path.join(root, "trees") };
  const counters = { downloads: 0, extracts: 0 };
  const first = await ensureBootstrap(root, asset, bootstrapDeps(asset, counters), undefined, undefined, env);
  assert.deepEqual(counters, { downloads: 1, extracts: 1 });
  const second = await ensureBootstrap(root, asset, bootstrapDeps(asset, counters), undefined, undefined, env);
  assert.deepEqual(counters, { downloads: 1, extracts: 1 });
  assert.equal(fs.readFileSync(second, "utf8"), "fixture");
  assert.equal(path.basename(first), path.basename(second));
});

test("bootstrap: a tampered archive fails the digest and creates no tree", async () => {
  const root = mkTmp();
  const asset = bootstrapAssetFor("linux", "x64", "glibc");
  const trees = path.join(root, "trees");
  const counters = { downloads: 0, extracts: 0 };
  await assert.rejects(
    ensureBootstrap(root, asset, bootstrapDeps(asset, counters, "tampered"), undefined, undefined, { SOLDR_EXTRACT_CACHE_DIR: trees }),
    /SHA-256 mismatch/,
  );
  assert.equal(counters.extracts, 0);
  assert.equal(lookupTree({ env: { SOLDR_EXTRACT_CACHE_DIR: trees }, sha256: asset.sha256, extractor: EXTRACTOR }), null);
});

test("bootstrap: with the cache disabled behaviour matches today (download and extract every time)", async () => {
  const root = mkTmp();
  const asset = bootstrapAssetFor("linux", "x64", "glibc");
  const env = { SOLDR_EXTRACT_CACHE_DIR: "off" };
  const counters = { downloads: 0, extracts: 0 };
  await ensureBootstrap(root, asset, bootstrapDeps(asset, counters), undefined, undefined, env);
  await ensureBootstrap(root, asset, bootstrapDeps(asset, counters), undefined, undefined, env);
  assert.deepEqual(counters, { downloads: 2, extracts: 2 });
});

test("bootstrap: a corrupt tree is reported and re-extracted", async () => {
  const root = mkTmp();
  const asset = bootstrapAssetFor("linux", "x64", "glibc");
  const trees = path.join(root, "trees");
  const env = { SOLDR_EXTRACT_CACHE_DIR: trees };
  const counters = { downloads: 0, extracts: 0 };
  await ensureBootstrap(root, asset, bootstrapDeps(asset, counters), undefined, undefined, env);
  fs.rmSync(path.join(trees, "v1", treeKey(asset.sha256, EXTRACTOR, ""), "stamp.json"));
  await ensureBootstrap(root, asset, bootstrapDeps(asset, counters), undefined, undefined, env);
  assert.deepEqual(counters, { downloads: 2, extracts: 2 });
});

// ---- ensure-soldr: release archives ----

import { extractReleaseArchive, lookupReleaseTree, selectReleaseAsset, treeExtractorFor } from "../src/lib/ensure-soldr.js";

test("github release assets carry their published sha256 digest", () => {
  const release = {
    tag_name: "v1.2.3",
    assets: [{
      name: "soldr-v1.2.3-x86_64-unknown-linux-gnu.tar.zst",
      browser_download_url: "https://github.com/forge-ci/soldr/releases/download/v1.2.3/soldr-v1.2.3-x86_64-unknown-linux-gnu.tar.zst",
      digest: `sha256:${"C".repeat(64)}`,
    }],
  };
  assert.equal(selectReleaseAsset(release, "x86_64-unknown-linux-gnu")!.expectedSha256, "c".repeat(64));
  delete (release.assets[0] as Record<string, unknown>)["digest"];
  assert.equal(selectReleaseAsset(release, "x86_64-unknown-linux-gnu")!.expectedSha256, undefined);
});

test("release archive: the second extraction decompresses nothing and an undigested asset is never tree-cached", async () => {
  const root = mkTmp();
  const env = { SOLDR_EXTRACT_CACHE_DIR: path.join(root, "trees") };
  const archive = path.join(root, "soldr.tar.gz");
  fs.writeFileSync(archive, "not a real archive");
  const asset = {
    name: "soldr-v1.2.3-x.tar.gz", url: "https://example.invalid/x", archiveExt: "tar.gz" as const,
    source: "github-release" as const, expectedSha256: "d".repeat(64),
  };
  assert.equal(treeExtractorFor("tar.gz"), "setup-soldr-tar-gz/1");
  assert.equal(lookupReleaseTree(asset, env), null);
  // Publish a tree the way a first install would (the archive here is fake, so
  // go through the cache API with the same key).
  await cachedExtract({
    env, sha256: asset.expectedSha256, extractor: treeExtractorFor("tar.gz"),
    extract: async (dest) => { fs.writeFileSync(path.join(dest, "soldr"), "bin"); },
  });
  const tree = lookupReleaseTree(asset, env);
  assert.ok(tree);
  const reused = await extractReleaseArchive({ asset, archivePath: archive, binaryName: "soldr", outDir: path.join(root, "out"), env });
  assert.equal(reused.dir, tree);
  assert.equal(fs.readFileSync(reused.binary, "utf8"), "bin");
  // No digest: no tree lookup, falls through to a real extraction (fails on the fake archive).
  const { expectedSha256: _omit, ...undigested } = asset;
  assert.equal(lookupReleaseTree(undigested, env), null);
  await assert.rejects(extractReleaseArchive({ asset: undigested, archivePath: archive, binaryName: "soldr", outDir: path.join(root, "out2"), env }));
});
