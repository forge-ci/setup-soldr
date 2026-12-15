import { test } from "node:test";
import assert from "node:assert/strict";
import { PATCHED_SOLDR, patchedDefaultOverride, type PatchedSoldr } from "../src/lib/patched-soldr.js";
import { DEFAULT_SOLDR_VERSION } from "../src/lib/default-soldr-version.js";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const PIN: PatchedSoldr = {
  base: "0.9.67",
  version: "0.9.67+patch.16ff74832166",
  repo: "forge-ci/soldr",
  tag: "v0.9.67+patch.16ff74832166",
  assets: {
    "x86_64-unknown-linux-gnu": { name: "soldr-v0.9.67-patch.16ff74832166-x86_64-unknown-linux-gnu.tar.zst", sha256: SHA_A },
    "x86_64-pc-windows-msvc": { name: "soldr-v0.9.67-patch.16ff74832166-x86_64-pc-windows-msvc.zip", sha256: SHA_B },
  },
};
const base = { pin: PIN, defaultVersion: "0.9.67", env: {} };

test("setup-soldr#773: default request on a covered target installs the patched pin", () => {
  const o = patchedDefaultOverride({ ...base, versionInput: "", target: "x86_64-unknown-linux-gnu" });
  assert.ok(o);
  assert.equal(o.version, "0.9.67+patch.16ff74832166");
  assert.equal(o.sha256, SHA_A);
  assert.equal(o.archiveExt, "tar.zst");
  assert.equal(o.localPath, null);
  assert.equal(
    o.url,
    "https://github.com/forge-ci/soldr/releases/download/v0.9.67%2Bpatch.16ff74832166/" +
      "soldr-v0.9.67-patch.16ff74832166-x86_64-unknown-linux-gnu.tar.zst",
  );
  const w = patchedDefaultOverride({ ...base, versionInput: "0.9.67", target: "x86_64-pc-windows-msvc" });
  assert.equal(w?.archiveExt, "zip");
  assert.ok(patchedDefaultOverride({ ...base, versionInput: "v0.9.67", target: "x86_64-unknown-linux-gnu" }));
  assert.ok(patchedDefaultOverride({ ...base, versionInput: "default", target: "x86_64-unknown-linux-gnu" }));
  assert.ok(
    patchedDefaultOverride({
      ...base,
      versionInput: PIN.version,
      target: "x86_64-unknown-linux-gnu",
    }),
  );
  assert.ok(
    patchedDefaultOverride({
      ...base,
      versionInput: `v${PIN.version}`,
      target: "x86_64-unknown-linux-gnu",
    }),
  );
});

test("setup-soldr#773: other versions, uncovered targets, opt-out and a moved default keep the release", () => {
  const t = "x86_64-unknown-linux-gnu";
  assert.equal(patchedDefaultOverride({ ...base, versionInput: "latest", target: t }), null);
  assert.equal(patchedDefaultOverride({ ...base, versionInput: "0.9.66", target: t }), null);
  assert.equal(patchedDefaultOverride({ ...base, versionInput: "", target: "aarch64-apple-darwin" }), null);
  for (const off of ["0", "false", "OFF", "no"]) {
    assert.equal(patchedDefaultOverride({ ...base, versionInput: "", target: t, env: { SETUP_SOLDR_PATCHED: off } }), null);
  }
  assert.ok(patchedDefaultOverride({ ...base, versionInput: "", target: t, env: { SETUP_SOLDR_PATCHED: "1" } }));
  // The pin expires when the default release moves past its base.
  assert.equal(patchedDefaultOverride({ ...base, defaultVersion: "0.9.68", versionInput: "", target: t }), null);
  assert.equal(patchedDefaultOverride({ ...base, pin: null, versionInput: "", target: t }), null);
});

function semverTuple(version: string): [number, number, number] {
  const [maj, min, pat] = version.split("+")[0]!.split(".").map(Number);
  return [maj ?? 0, min ?? 0, pat ?? 0];
}

function semverGte(a: string, b: string): boolean {
  const ta = semverTuple(a);
  const tb = semverTuple(b);
  for (let i = 0; i < 3; i++) {
    if (ta[i]! !== tb[i]!) return ta[i]! > tb[i]!;
  }
  return true;
}

test("setup-soldr#773: the shipped pin is internally consistent", () => {
  if (PATCHED_SOLDR === null) return;
  assert.equal(PATCHED_SOLDR.base, DEFAULT_SOLDR_VERSION, "patched pin must track the default release it replaces");
  assert.match(PATCHED_SOLDR.version, /^\d+\.\d+\.\d+\+patch\.[0-9a-f]{12}$/);
  assert.ok(
    semverGte(PATCHED_SOLDR.version, PATCHED_SOLDR.base),
    `patched version ${PATCHED_SOLDR.version} must be >= base ${PATCHED_SOLDR.base}`,
  );
  assert.ok(Object.keys(PATCHED_SOLDR.assets).length > 0);
  for (const [target, asset] of Object.entries(PATCHED_SOLDR.assets)) {
    assert.match(asset.sha256, /^[0-9a-f]{64}$/, target);
    assert.ok(asset.name.includes(target), `${asset.name} names ${target}`);
    assert.ok(/\.(tar\.zst|tar\.gz|zip)$/.test(asset.name), asset.name);
  }
});
