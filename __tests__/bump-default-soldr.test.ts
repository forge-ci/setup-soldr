import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// setup-soldr#814: the ingest bump reads the release's own pins and refuses a
// stale dylint-pins.ts before writing anything.
const knownTools = (dylint: string, link = dylint): string =>
  [
    ["cargo-dylint", dylint],
    ["dylint-link", link],
  ]
    .map(
      ([name, pin]) => `    ToolSpec {
        crate_name: "${name}",
        // comment
        binary_name: "${name}",
        pinned_version: Some("${pin}"),
    },`,
    )
    .join("\n");

const BUMP_FILES: Record<string, string> = {
  "src/lib/default-soldr-version.ts": 'export const DEFAULT_SOLDR_VERSION = "0.9.69";\n',
  "action.yml": 'inputs:\n  version:\n    default: "0.9.69"\n',
  "README.md": "The default Soldr version is `0.9.69`.\n",
  "tests/test_action_target_cache_wiring.py": 'EXPECTED_SOLDR_DEFAULT_VERSION = "0.9.69"\n',
};

async function bumpIn(fetchKnownTools: (version: string) => Promise<string>) {
  const root = mkdtempSync(join(tmpdir(), "bump-soldr-"));
  mkdirSync(join(root, "src/lib"), { recursive: true });
  mkdirSync(join(root, "tests"));
  for (const [file, text] of Object.entries(BUMP_FILES)) writeFileSync(join(root, file), text);
  let result = "";
  let error = "";
  try {
    const { bumpDefaultSoldr } = await import("../scripts/bump-default-soldr.mjs");
    result = await bumpDefaultSoldr("0.9.70", { root, fetchKnownTools });
  } catch (err) {
    error = (err as Error).message;
  }
  const untouched = Object.entries(BUMP_FILES).every(
    ([file, text]) => readFileSync(join(root, file), "utf8") === text,
  );
  rmSync(root, { recursive: true, force: true });
  return { result, error, untouched };
}

test("bump accepts a soldr release whose Dylint pin matches the table", async () => {
  const asked: string[] = [];
  const outcome = await bumpIn(async (version) => {
    asked.push(version);
    return knownTools("6.6.0");
  });
  assert.equal(outcome.error, "");
  assert.equal(outcome.result, "bumped 0.9.69 -> 0.9.70");
  assert.deepEqual(asked, ["0.9.70"]);
});

test("bump refuses a stale Dylint pin table", async () => {
  for (const source of [knownTools("6.7.0"), knownTools("6.6.0", "6.7.0")]) {
    const outcome = await bumpIn(async () => source);
    assert.match(outcome.error, /soldr v0\.9\.70 ships Dylint 6\.7\.0/);
    assert.match(outcome.error, /\{ since: \[0, 9, 70\], dylint: "6\.7\.0" \}/);
    assert.equal(outcome.untouched, true);
  }
});

test("bump fails closed when known_tools.rs cannot be read or parsed", async () => {
  const unreadable = await bumpIn(async () => {
    throw new Error("HTTP 404");
  });
  assert.match(unreadable.error, /cannot verify the Dylint pin.*HTTP 404/);
  assert.equal(unreadable.untouched, true);
  const computed = knownTools("6.6.0").replace('Some("6.6.0")', "Some(DYLINT_PIN)");
  for (const source of ["", "not rust", computed]) {
    const outcome = await bumpIn(async () => source);
    assert.match(outcome.error, /cannot verify the Dylint pin.*cargo-dylint/);
    assert.equal(outcome.untouched, true);
  }
});
