import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  catalogueBundleKey, catalogueBundlePaths, catalogueEntryDigests, catalogueExecutionContext,
  catalogueGeneration, catalogueJobIdentity, cataloguePlanKeys, catalogueSaveSet, catalogueStoreDigests,
  parseCataloguePlan, resolveSharedToolsDir, serializeCataloguePlan,
  type CatalogueKeyParts,
} from "../src/lib/catalogue-cache.js";

const digest = (c: string): string => c.repeat(64);
const parts: CatalogueKeyParts = {
  runnerOs: "linux", runnerArch: "x64", libc: "glibc", context: "host",
  soldrVersion: "0.9.69", generation: "source-882da61a2f59-p6", job: "build-project.yaml#rust-cross-lint-release",
};

// setup-soldr#819 RED: obs-rust/obs-studio's Fast Gate and Rust Cross Lint
// (release targets) pass the same `targets`, so the v1 key was the same and
// the cross job's 3.8 GiB entry served every Linux job. The bundle is now
// keyed on the catalogue assets a job actually fetched.
test("#819: two jobs with the same targets but different fetched sets get different bundle keys", () => {
  const plain = [digest("a"), digest("b")];
  const cross = [digest("a"), digest("b"), digest("c"), digest("d")];
  const plainKey = catalogueBundleKey(parts, plain);
  const crossKey = catalogueBundleKey(parts, cross);
  assert.notEqual(plainKey, crossKey);
  assert.match(plainKey, /^setup-soldr-catalogue-v2-linux-x64-glibc-host-s[0-9a-f]{16}$/);
  // Order and duplicates do not change the key: it names a set.
  assert.equal(catalogueBundleKey(parts, [digest("b"), digest("a"), digest("a")]), plainKey);
  // Jobs that fetch the same set share one entry whatever their identity.
  assert.equal(catalogueBundleKey({ ...parts, job: "ci.yml#fast-gate" }, plain), plainKey);
  // soldr version and generation do not split a bundle: digests are content.
  assert.equal(catalogueBundleKey({ ...parts, soldrVersion: "0.9.70", generation: "g2" }, plain), plainKey);
});

test("#819: host and container layouts never share a key", () => {
  const set = [digest("a")];
  const container = { ...parts, context: "container" as const };
  assert.notEqual(catalogueBundleKey(container, set), catalogueBundleKey(parts, set));
  assert.notEqual(cataloguePlanKeys(container, set).key, cataloguePlanKeys(parts, set).key);
  for (const prefix of cataloguePlanKeys(container, null).restoreKeys) {
    assert.ok(!cataloguePlanKeys(parts, set).key.startsWith(prefix), `${prefix} must not match a host plan`);
  }
  assert.equal(catalogueExecutionContext({ soldrRoot: "/home/runner/work/_temp/soldr", dockerenv: false }), "host");
  assert.equal(catalogueExecutionContext({ soldrRoot: "/__w/_temp/soldr", dockerenv: false }), "container");
  assert.equal(catalogueExecutionContext({ soldrRoot: "/tmp/soldr", dockerenv: true }), "container");
  assert.equal(catalogueExecutionContext({ soldrRoot: "D:\\a\\_temp\\soldr", dockerenv: false }), "host");
});

test("#819: the job's plan pointer is keyed on job, soldr and generation; restore-keys fall back in that order", () => {
  const set = [digest("a"), digest("b")];
  const k = cataloguePlanKeys(parts, set);
  assert.match(k.key, /^setup-soldr-catalogue-plan-v1-linux-x64-glibc-host-j[0-9a-f]{16}-soldr0\.9\.69-gsource-882da61a2f59-p6-s[0-9a-f]{16}$/);
  const lookup = cataloguePlanKeys(parts, null);
  assert.equal(lookup.restoreKeys.length, 2);
  assert.ok(k.key.startsWith(lookup.restoreKeys[0]!), "exact generation first");
  assert.ok(lookup.restoreKeys[0]!.startsWith(lookup.restoreKeys[1]!), "then any generation of this job");
  assert.match(lookup.restoreKeys[1]!, /-j[0-9a-f]{16}-$/);
  // A different job has its own pointer; the same set still maps to one bundle.
  const other = cataloguePlanKeys({ ...parts, job: "ci.yml#fast-gate" }, null);
  assert.ok(!k.key.startsWith(other.restoreKeys[1]!));
  // A changed set is a new pointer, so the newest wins the prefix restore.
  assert.notEqual(cataloguePlanKeys(parts, [digest("a")]).key, k.key);
  assert.match(cataloguePlanKeys({ ...parts, generation: null }, set).key, /-gunknown-s/);
});

test("#819: job identity is workflow path, job id and targets, never the ref", () => {
  const env = { GITHUB_WORKFLOW_REF: "obs-rust/obs-studio/.github/workflows/ci.yml@refs/pull/7/merge", GITHUB_JOB: "fast-gate" };
  const a = catalogueJobIdentity(env, ["x86_64-unknown-linux-gnu"]);
  assert.equal(catalogueJobIdentity({ ...env, GITHUB_WORKFLOW_REF: "obs-rust/obs-studio/.github/workflows/ci.yml@refs/heads/master" }, ["x86_64-unknown-linux-gnu"]), a);
  assert.notEqual(catalogueJobIdentity({ ...env, GITHUB_JOB: "rust-cross-lint-release" }, ["x86_64-unknown-linux-gnu"]), a);
  assert.notEqual(catalogueJobIdentity(env, ["x86_64-unknown-linux-gnu", "aarch64-apple-darwin"]), a);
  assert.equal(catalogueJobIdentity(env, ["x86_64-unknown-linux-gnu", "x86_64-unknown-linux-gnu"]), a);
});

// setup-soldr#819: soldr keeps a multipart asset as parts, as the assembled
// asset and as an extracted tree. `assets/<sha256>` is the verified
// representation soldr reads first (catalogue_transport.rs
// `materialize_catalogue_entry`) and re-extracts from, so it is the only one
// cached: no `parts/`, no SOLDR_SHARED_TOOLS_DIR.
test("#819: the bundle caches only the content-addressed assets, one path per digest", () => {
  const root = "/r/soldr";
  const paths = catalogueBundlePaths(root, [digest("b"), digest("a"), digest("b")]);
  assert.deepEqual(paths, [
    path.join(root, "cache", "catalogue-v2", "assets", digest("a")),
    path.join(root, "cache", "catalogue-v2", "assets", digest("b")),
  ]);
  for (const p of paths) {
    assert.ok(!p.includes(`${path.sep}parts${path.sep}`));
    assert.ok(!p.includes("shared-tools"));
  }
});

test("#819: the store listing names only verified objects, and the save set drops digests the catalogue no longer lists", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalogue-cache-"));
  try {
    const assets = path.join(dir, "assets");
    assert.deepEqual(catalogueStoreDigests(assets), [], "a missing store is empty");
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, digest("b")), "x");
    fs.writeFileSync(path.join(assets, digest("a")), "x");
    fs.writeFileSync(path.join(assets, `${digest("c")}.partial`), "x");
    fs.writeFileSync(path.join(assets, `.tmp-${digest("d")}`), "x");
    fs.writeFileSync(path.join(assets, `${digest("e")}.lock`), "x");
    fs.mkdirSync(path.join(assets, digest("f")));
    assert.deepEqual(catalogueStoreDigests(assets), [digest("a"), digest("b")]);

    assert.deepEqual(catalogueSaveSet([digest("a"), digest("b")], null), [digest("a"), digest("b")]);
    assert.deepEqual(catalogueSaveSet([digest("b"), digest("a")], new Set([digest("a")])), [digest("a")]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#819: the catalogue's asset digests and the plan file round-trip", () => {
  const body = JSON.stringify({
    generation: "g", entries: [
      { asset: "x", sha256: digest("a"), parts: [{ sha256: digest("9") }] },
      { asset: "y", sha256: digest("B") },
      { asset: "z" },
    ],
  });
  assert.deepEqual([...catalogueEntryDigests(body)].sort(), [digest("a"), digest("b")]);
  assert.deepEqual(catalogueEntryDigests("not json"), []);
  const plan = serializeCataloguePlan([digest("b"), digest("a")]);
  assert.deepEqual(parseCataloguePlan(plan), [digest("a"), digest("b")]);
  assert.deepEqual(parseCataloguePlan("garbage"), []);
  assert.deepEqual(parseCataloguePlan(JSON.stringify({ digests: ["../../etc/passwd", digest("c")] })), [digest("c")]);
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
  assert.deepEqual(resolveSharedToolsDir({ SOLDR_SHARED_TOOLS_DIR: "off" }, root), { dir: null, exportValue: null });
  assert.deepEqual(resolveSharedToolsDir({ SOLDR_SHARED_TOOLS_DIR: "0" }, root), { dir: null, exportValue: null });
});

test("#824: matrix legs of one job get distinct plan keys", () => {
  const env = {
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/pull/1/merge", GITHUB_JOB: "rust-cross-lint",
    "INPUT_LANE-MATRIX": '{"target":"x86_64-pc-windows-msvc","os":"linux"}',
  };
  const targets = ["x86_64-unknown-linux-gnu"];
  const planFor = (e: Record<string, string>) =>
    cataloguePlanKeys({ ...parts, job: catalogueJobIdentity(e, targets) }, null).restoreKeys;
  const windows = planFor(env);
  const darwin = planFor({ ...env, "INPUT_LANE-MATRIX": '{"target":"aarch64-apple-darwin","os":"linux"}' });
  assert.notEqual(windows[1], darwin[1]);
  // Key order and formatting of the matrix do not split a leg.
  assert.deepEqual(planFor({ ...env, "INPUT_LANE-MATRIX": '{\n  "os": "linux",\n  "target": "x86_64-pc-windows-msvc"\n}' }), windows);
  // Outside a matrix the identity is what it was, so existing plans still restore.
  const plain = { GITHUB_WORKFLOW_REF: env.GITHUB_WORKFLOW_REF, GITHUB_JOB: env.GITHUB_JOB };
  for (const none of ["", "null", "{}"]) {
    assert.equal(catalogueJobIdentity({ ...plain, "INPUT_LANE-MATRIX": none }, targets),
      "o/r/.github/workflows/ci.yml#rust-cross-lint#x86_64-unknown-linux-gnu");
  }
  assert.notEqual(catalogueJobIdentity({ ...plain, "INPUT_CACHE-KEY-SUFFIX": "release" }, targets), catalogueJobIdentity(plain, targets));
});

test("#824: action.yml hands the action the matrix leg", () => {
  const yml = fs.readFileSync("action.yml", "utf8");
  assert.match(yml, /^  lane-matrix:\n(?:    .*\n)*?    default: \$\{\{ toJSON\(matrix\) \}\}$/m);
});
