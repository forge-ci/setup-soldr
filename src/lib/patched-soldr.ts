// Built-in patched soldr (setup-soldr#773, gh-runner#932).
//
// Release soldr 0.9.67 carries the admission stall / Barrier deadlock bugs
// (soldr#4858, #4740, #4767). Until the fixed release lands, a step that
// asks for the default soldr (no `version`, or exactly the default) gets a
// pinned build of soldr main instead, published as a pre-release of
// forge-ci/soldr. It rides the job-env override machinery: the install is
// sha256-pinned and the binary must report the exact patched version, which
// carries `+patch.<sha12>` build metadata so it never passes for a release
// and never shares a version-keyed cache with one.
//
// A target without an entry here keeps the plain release. The pin expires on
// its own: once DEFAULT_SOLDR_VERSION moves past `base`, nothing applies.
//
//   SETUP_SOLDR_PATCHED=0   opt out (use the release soldr)
//   SETUP_SOLDR_SOLDR_URL   an operator override always wins over this pin

import { DEFAULT_SOLDR_VERSION } from "./default-soldr-version.js";
import type { SoldrOverride } from "./soldr-override.js";

export const PATCHED_OPT_OUT_ENV = "SETUP_SOLDR_PATCHED";

export interface PatchedAsset {
  /** Asset file name on the pre-release. */
  name: string;
  sha256: string;
}

export interface PatchedSoldr {
  /** The release version this build replaces. */
  base: string;
  /** What the binary reports, e.g. 0.9.67+patch.16ff74832166. */
  version: string;
  repo: string;
  /** Pre-release tag holding the assets. */
  tag: string;
  assets: Readonly<Record<string, PatchedAsset>>;
}

// Retired with the move to soldr 0.9.70, which contains what the last pin
// (0.9.70+patch.5db2398b2225) carried plus the dash environment fix it lacked
// (soldr#5287). The machinery stays for the next fix that cannot wait for a
// release.
export const PATCHED_SOLDR: PatchedSoldr | null = null;

function archiveExt(name: string): SoldrOverride["archiveExt"] | null {
  if (name.endsWith(".tar.zst")) return "tar.zst";
  if (name.endsWith(".tar.gz")) return "tar.gz";
  if (name.endsWith(".zip")) return "zip";
  return null;
}

/**
 * The override this step should install, or null for the plain release.
 * `versionInput` is the raw `version` input.
 */
export function patchedDefaultOverride(opts: {
  versionInput: string;
  target: string;
  env?: NodeJS.ProcessEnv;
  pin?: PatchedSoldr | null;
  defaultVersion?: string;
}): SoldrOverride | null {
  const pin = opts.pin === undefined ? PATCHED_SOLDR : opts.pin;
  const env = opts.env ?? process.env;
  if (!pin) return null;
  const defaultVersion = opts.defaultVersion ?? DEFAULT_SOLDR_VERSION;
  if (pin.base !== defaultVersion) return null;
  const requested = opts.versionInput.trim().replace(/^v/, "");
  if (
    requested !== "" &&
    requested !== "default" &&
    requested !== defaultVersion &&
    requested !== pin.version
  ) {
    return null;
  }
  const optOut = (env[PATCHED_OPT_OUT_ENV] ?? "").trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(optOut)) return null;
  const asset = pin.assets[opts.target];
  if (!asset) return null;
  const ext = archiveExt(asset.name);
  if (!ext) return null;
  return {
    source: "built-in patch",
    url: `https://github.com/${pin.repo}/releases/download/${encodeURIComponent(pin.tag)}/${asset.name}`,
    localPath: null,
    sha256: asset.sha256,
    version: pin.version,
    name: asset.name,
    archiveExt: ext,
  };
}
