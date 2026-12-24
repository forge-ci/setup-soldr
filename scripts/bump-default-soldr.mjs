// Bump the vendor-locked default soldr release in lockstep:
//   src/lib/default-soldr-version.ts  (DEFAULT_SOLDR_VERSION, compiled into dist/)
//   action.yml                        (inputs.version.default)
//   README.md                         ("The default Soldr version is `X`.")
//   tests/test_action_target_cache_wiring.py (EXPECTED_SOLDR_DEFAULT_VERSION)
// Usage: node scripts/bump-default-soldr.mjs 0.9.26
// Prints "unchanged" or "bumped <old> -> <new>". Rebuild dist/ afterwards.
//
// The bump is refused, before anything is written, unless the Dylint release the
// new soldr ships is the one src/lib/dylint-pins.ts maps it to (setup-soldr#814).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { dylintPinForSoldr } from "../src/lib/dylint-pins.ts";

const KNOWN_TOOLS = "crates/soldr-fetch/src/fetch/known_tools.rs";

async function fetchFromRelease(version) {
  const url = `https://raw.githubusercontent.com/forge-ci/soldr/v${version}/${KNOWN_TOOLS}`;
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
  let shipped;
  try {
    const source = await fetchKnownTools(version);
    shipped = ["cargo-dylint", "dylint-link"].map((tool) => pinnedVersion(source, tool));
  } catch (error) {
    throw new Error(`cannot verify the Dylint pin of soldr v${version}: ${error.message}`, { cause: error });
  }
  const expected = dylintPinForSoldr(version);
  const stale = shipped.find((pin) => pin !== expected);
  if (stale) {
    throw new Error(
      `soldr v${version} ships Dylint ${stale}; add a { since: [${version.split(".").join(", ")}], ` +
        `dylint: "${stale}" } row to src/lib/dylint-pins.ts (cargo-dylint ${shipped[0]}, ` +
        `dylint-link ${shipped[1]}, table ${expected})`,
    );
  }
}

const newer = (a, b) => {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
};

export async function bumpDefaultSoldr(requested, { root = ".", fetchKnownTools = fetchFromRelease } = {}) {
  const next = (requested ?? "").trim().replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(next)) throw new Error(`expected X.Y.Z, got ${requested ?? "(nothing)"}`);

  const srcPath = join(root, "src/lib/default-soldr-version.ts");
  const src = readFileSync(srcPath, "utf8");
  const constRe = /export const DEFAULT_SOLDR_VERSION = "([^"]+)";/;
  const current = src.match(constRe)?.[1];
  if (!current) throw new Error(`DEFAULT_SOLDR_VERSION not found in ${srcPath}`);
  if (current === next) return "unchanged";
  if (!newer(next, current) && process.env.ALLOW_DOWNGRADE !== "1") {
    throw new Error(`refusing to move default ${current} -> ${next} (older); set ALLOW_DOWNGRADE=1`);
  }
  await assertDylintPin(next, fetchKnownTools);
  writeFileSync(srcPath, src.replace(constRe, `export const DEFAULT_SOLDR_VERSION = "${next}";`));

  const actionPath = join(root, "action.yml");
  const action = readFileSync(actionPath, "utf8");
  const defaultRe = /(^  version:\r?\n[\s\S]*?^    default:\s*)["']?[^"'\r\n]+["']?([ \t]*)$/m;
  if (!defaultRe.test(action)) throw new Error("inputs.version.default not found in action.yml");
  writeFileSync(actionPath, action.replace(defaultRe, `$1"${next}"$2`));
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
    `EXPECTED_SOLDR_DEFAULT_VERSION = "${next}"`,
  );
  return `bumped ${current} -> ${next}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(await bumpDefaultSoldr(process.argv[2]));
}
