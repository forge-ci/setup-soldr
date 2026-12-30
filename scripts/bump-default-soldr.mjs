// Bump the vendor-locked default soldr release in lockstep:
//   src/lib/default-soldr-version.ts  (DEFAULT_SOLDR_VERSION, compiled into dist/)
//   action.yml                        (inputs.version.default)
//   README.md                         ("The default Soldr version is `X`.")
//   tests/test_action_target_cache_wiring.py (EXPECTED_SOLDR_DEFAULT_VERSION)
// Usage:
//   node scripts/bump-default-soldr.mjs 0.9.26
//   node scripts/bump-default-soldr.mjs --channel dev dev-<40-hex>
//   node scripts/bump-default-soldr.mjs --allow-dev dev-<40-hex>
// Prints "unchanged" or "bumped <old> -> <new>". Rebuild dist/ afterwards.
//
// The bump is refused, before anything is written, unless the Dylint release the
// new soldr ships is the one src/lib/dylint-pins.ts maps it to (setup-soldr#814).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { dylintPinForSoldr } from "../src/lib/dylint-pins.ts";

const KNOWN_TOOLS = "crates/soldr-fetch/src/fetch/known_tools.rs";
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const DEV_TAG_RE = /^dev-[0-9a-fA-F]{40}$/;

function isDevTag(value) {
  return DEV_TAG_RE.test(value);
}

async function fetchFromRelease(version) {
  const ref = isDevTag(version) ? version.slice(4).toLowerCase() : `v${version}`;
  const url = `https://raw.githubusercontent.com/forge-ci/soldr/${ref}/${KNOWN_TOOLS}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return response.text();
}

function pinnedVersion(source, tool) {
  const specs = source
    .replace(/^\s*\/\/.*$/gm, "")
    .split(/\bToolSpec\s*\{/)
    .filter((spec) => spec.includes(`crate_name: "${tool}",`));
  const pin = specs.length === 1 ? specs[0].match(/\bpinned_version:\s*Some\("([^"]+)"\)/)?.[1] : undefined;
  if (!pin) throw new Error(`no single literal pinned_version for ${tool} in ${KNOWN_TOOLS}`);
  return pin;
}

async function assertDylintPin(version, fetchKnownTools) {
  const dev = isDevTag(version);
  const label = dev ? version : `v${version}`;
  let shipped;
  try {
    const source = await fetchKnownTools(version);
    shipped = ["cargo-dylint", "dylint-link"].map((tool) => pinnedVersion(source, tool));
  } catch (error) {
    throw new Error(`cannot verify the Dylint pin of soldr ${label}: ${error.message}`, { cause: error });
  }
  const expected = dylintPinForSoldr(version);
  const stale = shipped.find((pin) => pin !== expected);
  if (stale) {
    const guidance = dev
      ? `update src/lib/dylint-pins.ts for ${version} before promoting @dev`
      : `add a { since: [${version.split(".").join(", ")}], dylint: "${stale}" } row to src/lib/dylint-pins.ts`;
    throw new Error(
      `soldr ${label} ships Dylint ${stale}; ${guidance} ` +
        `(cargo-dylint ${shipped[0]}, dylint-link ${shipped[1]}, table ${expected})`,
    );
  }
}

const newer = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
};

export function parseBumpArgs(argv) {
  let channel = "stable";
  let allowDev = false;
  let requested;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--allow-dev") {
      allowDev = true;
    } else if (arg === "--channel") {
      channel = argv[++i] ?? "";
    } else if (arg.startsWith("--channel=")) {
      channel = arg.slice("--channel=".length);
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option ${arg}`);
    } else if (requested === undefined) {
      requested = arg;
    } else {
      throw new Error(`unexpected extra argument ${arg}`);
    }
  }
  if (channel !== "stable" && channel !== "dev") {
    throw new Error(`invalid --channel ${JSON.stringify(channel)}; expected stable or dev`);
  }
  return { requested, channel, allowDev };
}

function normalizeRequestedVersion(requested, channel, allowDev) {
  const raw = (requested ?? "").trim();
  if (channel === "dev") {
    if (!isDevTag(raw)) {
      throw new Error(`--channel dev requires a dev-<40-hex> prerelease tag, got ${requested ?? "(nothing)"}`);
    }
    return `dev-${raw.slice(4).toLowerCase()}`;
  }
  if (allowDev && isDevTag(raw)) {
    return `dev-${raw.slice(4).toLowerCase()}`;
  }
  const semver = raw.replace(/^v/, "");
  if (!SEMVER_RE.test(semver)) {
    const hint = isDevTag(raw) ? " (pass --channel dev or --allow-dev for dev-<40-hex> prereleases)" : "";
    throw new Error(`expected X.Y.Z, got ${requested ?? "(nothing)"}${hint}`);
  }
  return semver;
}

export async function bumpDefaultSoldr(
  requested,
  { root = ".", channel = "stable", allowDev = false, fetchKnownTools = fetchFromRelease } = {},
) {
  if (channel !== "stable" && channel !== "dev") {
    throw new Error(`invalid channel ${JSON.stringify(channel)}; expected stable or dev`);
  }
  const next = normalizeRequestedVersion(requested, channel, allowDev);

  const srcPath = join(root, "src/lib/default-soldr-version.ts");
  const src = readFileSync(srcPath, "utf8");
  const constRe = /export const DEFAULT_SOLDR_VERSION = "([^"]+)";/;
  const current = src.match(constRe)?.[1];
  if (!current) throw new Error(`DEFAULT_SOLDR_VERSION not found in ${srcPath}`);
  if (current === next) return "unchanged";
  if (
    !isDevTag(next) &&
    !isDevTag(current) &&
    !newer(next, current) &&
    process.env.ALLOW_DOWNGRADE !== "1"
  ) {
    throw new Error(`refusing to move default ${current} -> ${next} (older); set ALLOW_DOWNGRADE=1`);
  }
  await assertDylintPin(next, fetchKnownTools);
  const stableRe = /export const STABLE_SOLDR_VERSION = "([^"]+)";/;
  const stable = src.match(stableRe)?.[1];
  if (!stable || !SEMVER_RE.test(stable) || (!isDevTag(current) && current !== stable)) {
    throw new Error("missing or inconsistent STABLE_SOLDR_VERSION");
  }
  // A literal dev tag in action.yml would make an omitted input and an
  // explicit request indistinguishable to the action.
  const inputDefault = isDevTag(next) ? "default" : next;
  writeFileSync(srcPath, src
    .replace(constRe, `export const DEFAULT_SOLDR_VERSION = "${next}";`)
    .replace(stableRe, `export const STABLE_SOLDR_VERSION = "${isDevTag(next) ? stable : next}";`));

  const actionPath = join(root, "action.yml");
  const action = readFileSync(actionPath, "utf8");
  const defaultRe = /(^  version:\r?\n[\s\S]*?^    default:\s*)["']?[^"'\r\n]+["']?([ \t]*)$/m;
  if (!defaultRe.test(action)) throw new Error("inputs.version.default not found in action.yml");
  writeFileSync(actionPath, action.replace(defaultRe, `$1"${inputDefault}"$2`));
  const replaceIn = (file, re, replacement) => {
    const path = join(root, file);
    const text = readFileSync(path, "utf8");
    if (!re.test(text)) throw new Error(`pattern ${re} not found in ${file}`);
    writeFileSync(path, text.replace(re, replacement));
  };
  replaceIn("README.md", /The default Soldr version is `[^`]+`\./, `The default Soldr version is \`${next}\`.`);
  replaceIn(
    "tests/test_action_target_cache_wiring.py",
    /EXPECTED_SOLDR_DEFAULT_VERSION = "[^"]+"/,
    `EXPECTED_SOLDR_DEFAULT_VERSION = "${inputDefault}"`,
  );
  return `bumped ${current} -> ${next}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { requested, channel, allowDev } = parseBumpArgs(process.argv.slice(2));
  console.log(await bumpDefaultSoldr(requested, { channel, allowDev }));
}
