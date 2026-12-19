import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_SOLDR_VERSION } from "../src/lib/default-soldr-version.js";
import { dylintPinForSoldr } from "../src/lib/dylint-pins.js";

// soldr crates/soldr-fetch/src/fetch/known_tools.rs `pinned_version` for
// cargo-dylint and dylint-link: 6.2.0 through v0.9.67, 6.6.0 from v0.9.68.
test("Dylint pin follows the soldr release that materializes it", () => {
  assert.equal(dylintPinForSoldr("0.9.46"), "6.2.0");
  assert.equal(dylintPinForSoldr("0.9.67"), "6.2.0");
  assert.equal(dylintPinForSoldr("v0.9.67"), "6.2.0");
  assert.equal(dylintPinForSoldr("0.9.68"), "6.6.0");
  assert.equal(dylintPinForSoldr("0.9.69"), "6.6.0");
  assert.equal(dylintPinForSoldr("v0.9.69"), "6.6.0");
});

test("operator and patched builds use their base release's Dylint pin", () => {
  assert.equal(dylintPinForSoldr("0.9.69+dell.5824733c2976"), "6.6.0");
  assert.equal(dylintPinForSoldr("0.9.68+patch.afb40697c387"), "6.6.0");
  assert.equal(dylintPinForSoldr("0.9.67+dell.0123456789ab"), "6.2.0");
});

test("unknown or unversioned soldr uses the newest catalogued pin", () => {
  assert.equal(dylintPinForSoldr(""), "6.6.0");
  assert.equal(dylintPinForSoldr("latest"), "6.6.0");
  assert.equal(dylintPinForSoldr("source-ref"), "6.6.0");
});

test("the default soldr release's Dylint pin is the one it ships (setup-soldr#793 regression)", () => {
  assert.equal(DEFAULT_SOLDR_VERSION, "0.9.69");
  assert.equal(dylintPinForSoldr(DEFAULT_SOLDR_VERSION), "6.6.0");
});
