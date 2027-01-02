import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_SOLDR_VERSION } from "../src/lib/default-soldr-version.js";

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
  "src/lib/default-soldr-version.ts": 'export const DEFAULT_SOLDR_VERSION = "0.9.69";\nexport const STABLE_SOLDR_VERSION = "0.9.69";\n',
  "action.yml": 'inputs:\n  version:\n    default: "0.9.69"\n',
  "README.md": "The default Soldr version is `0.9.69`.\n",
  "tests/test_action_target_cache_wiring.py": 'EXPECTED_SOLDR_DEFAULT_VERSION = "0.9.69"\n',
};

async function bumpIn(
  fetchKnownTools: (version: string) => Promise<string>,
  requested = "0.9.70",
  options: { channel?: "stable" | "dev"; allowDev?: boolean } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "bump-soldr-"));
  mkdirSync(join(root, "src/lib"), { recursive: true });
  mkdirSync(join(root, "tests"));
  for (const [file, text] of Object.entries(BUMP_FILES)) writeFileSync(join(root, file), text);
  let result = "";
  let error = "";
  try {
    const { bumpDefaultSoldr } = await import("../scripts/bump-default-soldr.mjs");
    result = await bumpDefaultSoldr(requested, { root, fetchKnownTools, ...options });
    const { readActionDefaultVersion } = await import("../scripts/check-default-release-readiness.mjs");
    assert.equal(readActionDefaultVersion(join(root, "action.yml")), requested.toLowerCase());
  } catch (err) {
    error = (err as Error).message;
  }
  const files = Object.fromEntries(
    Object.keys(BUMP_FILES).map((file) => [file, readFileSync(join(root, file), "utf8")]),
  );
  const untouched = Object.entries(BUMP_FILES).every(
    ([file, text]) => files[file] === text,
  );
  rmSync(root, { recursive: true, force: true });
  return { result, error, untouched, files };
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
  assert.match(outcome.files["src/lib/default-soldr-version.ts"] ?? "", /STABLE_SOLDR_VERSION = "0.9.70"/);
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

test("bump rejects dev-<40-hex> on the default stable channel and leaves files untouched", async () => {
  const devTag = `dev-${"a".repeat(40)}`;
  const outcome = await bumpIn(async () => knownTools("6.6.0"), devTag);
  assert.match(outcome.error, /expected X\.Y\.Z/);
  assert.match(outcome.error, /--channel dev|--allow-dev/);
  assert.equal(outcome.untouched, true);
});

test("bump accepts dev-<40-hex> with channel=dev or allowDev=true and normalizes hex", async () => {
  const sha = "a1b2c3d4e5".repeat(4);
  const upperTag = `dev-${sha.toUpperCase()}`;
  const canonicalTag = `dev-${sha}`;
  for (const options of [{ channel: "dev" as const }, { allowDev: true }]) {
    const asked: string[] = [];
    const outcome = await bumpIn(
      async (version) => {
        asked.push(version);
        return knownTools("6.8.0");
      },
      upperTag,
      options,
    );
    assert.equal(outcome.error, "");
    assert.equal(outcome.result, `bumped 0.9.69 -> ${canonicalTag}`);
    assert.deepEqual(asked, [canonicalTag]);
    assert.equal(
      outcome.files["src/lib/default-soldr-version.ts"],
      `export const DEFAULT_SOLDR_VERSION = "${canonicalTag}";\nexport const STABLE_SOLDR_VERSION = "0.9.69";\n`,
    );
    assert.match(outcome.files["action.yml"] ?? "", /default: "default"/);
    assert.equal(outcome.files["README.md"], `The default Soldr version is \`${canonicalTag}\`.\n`);
    assert.equal(
      outcome.files["tests/test_action_target_cache_wiring.py"],
      `EXPECTED_SOLDR_DEFAULT_VERSION = "default"\n`,
    );
  }
});

test("bump channel=dev rejects malformed dev tags, semver versions, and stale Dylint pins", async () => {
  const shortDev = await bumpIn(async () => knownTools("6.6.0"), "dev-deadbeef", { channel: "dev" });
  assert.match(shortDev.error, /dev-<40-hex>/);
  assert.equal(shortDev.untouched, true);

  const stableOnDev = await bumpIn(async () => knownTools("6.6.0"), "0.9.70", { channel: "dev" });
  assert.match(stableOnDev.error, /dev-<40-hex>/);
  assert.equal(stableOnDev.untouched, true);

  const stalePin = await bumpIn(async () => knownTools("6.7.0"), `dev-${"b".repeat(40)}`, { channel: "dev" });
  assert.match(stalePin.error, /ships Dylint 6\.7\.0/);
  assert.equal(stalePin.untouched, true);
});

test("parseBumpArgs parses channel and allow-dev flags and rejects unknown options", async () => {
  const { parseBumpArgs } = await import("../scripts/bump-default-soldr.mjs");
  const devTag = `dev-${"f".repeat(40)}`;
  assert.deepEqual(parseBumpArgs([devTag, "--channel", "dev"]), {
    requested: devTag,
    channel: "dev",
    allowDev: false,
  });
  assert.deepEqual(parseBumpArgs(["--channel=dev", devTag]), {
    requested: devTag,
    channel: "dev",
    allowDev: false,
  });
  assert.deepEqual(parseBumpArgs(["--allow-dev", devTag]), {
    requested: devTag,
    channel: "stable",
    allowDev: true,
  });
  assert.throws(() => parseBumpArgs(["--channel", "nightly", devTag]), /invalid --channel/);
});

test("scripts/bump-default-soldr.mjs executes directly under bare node without register-loader (setup-soldr#855)", () => {
  const env = { ...process.env };
  delete env["NODE_OPTIONS"];
  const stdout = execFileSync(
    process.execPath,
    ["scripts/bump-default-soldr.mjs", DEFAULT_SOLDR_VERSION],
    { encoding: "utf8", env },
  );
  assert.equal(stdout.trim(), "unchanged");
});
