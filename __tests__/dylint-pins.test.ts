import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { DEFAULT_SOLDR_VERSION } from "../src/lib/default-soldr-version.js";
import { dylintPinForSoldr } from "../src/lib/dylint-pins.js";

// soldr crates/soldr-fetch/src/fetch/known_tools.rs `pinned_version` for
// cargo-dylint and dylint-link: 6.2.0 through v0.9.67, 6.6.0 from v0.9.68,
// 6.8.0 from v0.9.72.
test("Dylint pin follows the soldr release that materializes it", () => {
  assert.equal(dylintPinForSoldr("0.9.46"), "6.2.0");
  assert.equal(dylintPinForSoldr("0.9.67"), "6.2.0");
  assert.equal(dylintPinForSoldr("v0.9.67"), "6.2.0");
  assert.equal(dylintPinForSoldr("0.9.68"), "6.6.0");
  assert.equal(dylintPinForSoldr("0.9.69"), "6.6.0");
  assert.equal(dylintPinForSoldr("v0.9.69"), "6.6.0");
  assert.equal(dylintPinForSoldr("0.9.71"), "6.6.0");
  assert.equal(dylintPinForSoldr("0.9.72"), "6.8.0");
});

test("operator and patched builds use their base release's Dylint pin", () => {
  assert.equal(dylintPinForSoldr("0.9.69+dell.5824733c2976"), "6.6.0");
  assert.equal(dylintPinForSoldr("0.9.68+patch.afb40697c387"), "6.6.0");
  assert.equal(dylintPinForSoldr("0.9.67+dell.0123456789ab"), "6.2.0");
});

test("unknown or unversioned soldr uses the newest catalogued pin", () => {
  assert.equal(dylintPinForSoldr(""), "6.8.0");
  assert.equal(dylintPinForSoldr("latest"), "6.8.0");
  assert.equal(dylintPinForSoldr("source-ref"), "6.8.0");
});

// The default moves with every automated bump, so read it, never spell it. The
// bump itself refuses a release whose shipped pin differs from the table
// (bump-default-soldr.test.ts); this pins what the committed tree must satisfy:
// both places the action reads the default agree, and the default release, the
// newest one, resolves to the newest catalogued pin.
function assertDefaultPin(version: string): void {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(dylintPinForSoldr(version), dylintPinForSoldr("latest"), `stale Dylint pin for default soldr ${version}`);
}

test("the default soldr release's Dylint pin is the one it ships (setup-soldr#793 regression)", () => {
  const action = readFileSync("action.yml", "utf8");
  const input = /^  version:\r?\n[\s\S]*?^    default:\s*"([^"]+)"/m.exec(action)?.[1];
  assert.equal(input, DEFAULT_SOLDR_VERSION);
  assertDefaultPin(DEFAULT_SOLDR_VERSION);
});

test("a default that resolves to an older Dylint pin is caught", () => {
  assert.throws(() => assertDefaultPin("0.9.67"), /stale Dylint pin for default soldr 0\.9\.67/);
});
