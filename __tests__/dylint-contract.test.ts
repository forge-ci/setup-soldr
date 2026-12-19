import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const action = readFileSync("action.yml", "utf8");
const rustCi = readFileSync(".github/workflows/rust-ci.yml", "utf8");

test("action and reusable Rust CI leave the Dylint pins empty so setup-soldr derives them from soldr", () => {
  // setup-soldr#793 regression: a literal default (6.2.0) is passed by the
  // runner on every call and overrides the soldr-derived pin.
  for (const name of ["cargo-dylint-version", "dylint-link-version"]) {
    assert.match(
      action,
      new RegExp(`${name}:[\\s\\S]*?default: ""`),
      `${name} action default must be empty`,
    );
    assert.match(
      rustCi,
      new RegExp(`${name}:[\\s\\S]*?default: ""`),
      `${name} reusable-workflow default must be empty`,
    );
    assert.doesNotMatch(
      action,
      new RegExp(`${name}:[\\s\\S]{0,200}?default: "6\\.`),
      `${name} action must not hard-code a Dylint release`,
    );
    assert.doesNotMatch(
      rustCi,
      new RegExp(`${name}:[\\s\\S]{0,200}?default: "6\\.`),
      `${name} reusable-workflow must not hard-code a Dylint release`,
    );
  }
});

test("reusable Rust CI delegates the complete Dylint foundation to setup-soldr", () => {
  assert.match(rustCi, /dylint: true/);
  assert.doesNotMatch(rustCi, /soldr cargo install[\s\S]*cargo-dylint/);
  assert.match(
    rustCi,
    /cargo-dylint-version: \$\{\{ inputs\.cargo-dylint-version \}\}/,
  );
  assert.match(
    rustCi,
    /dylint-link-version: \$\{\{ inputs\.dylint-link-version \}\}/,
  );
});
