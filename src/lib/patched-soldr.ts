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

export const PATCHED_SOLDR: PatchedSoldr | null = {
  base: "0.9.67",
  version: "0.9.68+patch.afb40697c387",
  repo: "forge-ci/soldr",
  tag: "v0.9.68+patch.afb40697c387",
  assets: {
    "aarch64-apple-darwin": { name: "soldr-v0.9.68-patch.afb40697c387-aarch64-apple-darwin.tar.zst", sha256: "d9e8b3e7cab20d02fe604f2adda1e114f3b86459783d688c46a49ebcdb121810" },
    "aarch64-pc-windows-msvc": { name: "soldr-v0.9.68-patch.afb40697c387-aarch64-pc-windows-msvc.tar.zst", sha256: "64fdaefbd774fcfcc30cd47216d73ab5de0868cde2041bf8fcc6df4a4a20dfd9" },
    "aarch64-unknown-linux-gnu": { name: "soldr-v0.9.68-patch.afb40697c387-aarch64-unknown-linux-gnu.tar.zst", sha256: "17cb08fc3a35ee5b09e4031a6474520d6460b013c5c2d26394455f461ea6560b" },
    "x86_64-apple-darwin": { name: "soldr-v0.9.68-patch.afb40697c387-x86_64-apple-darwin.tar.zst", sha256: "2ef5f5b452c604bf32f9a8e8261449becf10d74230a97e7bb6f3b045b114914f" },
    "x86_64-pc-windows-msvc": { name: "soldr-v0.9.68-patch.afb40697c387-x86_64-pc-windows-msvc.tar.zst", sha256: "d6cd60ded9941a7b3527f4d97aa014fa44599a33e5c3592f967ae642f9e71dbd" },
    "x86_64-unknown-linux-gnu": { name: "soldr-v0.9.68-patch.afb40697c387-x86_64-unknown-linux-gnu.tar.zst", sha256: "f41603c863e8d7aaed2f7b52bb98db0ccd1088b68034d9c55ed24a43d41cf667" },
    "x86_64-unknown-linux-musl": { name: "soldr-v0.9.68-patch.afb40697c387-x86_64-unknown-linux-musl.tar.zst", sha256: "24ba3f6c69b8eaea626144d5b40a234404e2a8d725415f765252c98852afeeb7" },
  },
};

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
