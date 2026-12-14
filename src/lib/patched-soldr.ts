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
  version: "0.9.67+patch.16ff74832166",
  repo: "forge-ci/soldr",
  tag: "v0.9.67+patch.16ff74832166",
  assets: {
    "aarch64-apple-darwin": { name: "soldr-v0.9.67-patch.16ff74832166-aarch64-apple-darwin.tar.zst", sha256: "c5bc4427c741b7f0ab911f540a40de5c881a8ccf3cea3a71cd2b49ba478e8f84" },
    "aarch64-pc-windows-msvc": { name: "soldr-v0.9.67-patch.16ff74832166-aarch64-pc-windows-msvc.tar.zst", sha256: "cd4aecb6b4ddedeea6e6ea944ba77df6612a29494b0f3a2d203305776aa4cb0d" },
    "aarch64-unknown-linux-gnu": { name: "soldr-v0.9.67-patch.16ff74832166-aarch64-unknown-linux-gnu.tar.zst", sha256: "6c1ccbfdea40b736819c9763e50ca1341a7b3fe44202bda1dd723560df9230a5" },
    "x86_64-apple-darwin": { name: "soldr-v0.9.67-patch.16ff74832166-x86_64-apple-darwin.tar.zst", sha256: "08b522045a74dc35cc2f2b1ecce9ee30c3a52256be6343eb0da1f05bb210247a" },
    "x86_64-pc-windows-msvc": { name: "soldr-v0.9.67-patch.16ff74832166-x86_64-pc-windows-msvc.tar.zst", sha256: "6d4310f0fe24fdc65253df9ffd0a0b4c8b305eb314d0ef4b529bfe66b8d4f72a" },
    "x86_64-unknown-linux-gnu": { name: "soldr-v0.9.67-patch.16ff74832166-x86_64-unknown-linux-gnu.tar.zst", sha256: "9afc08cf3e8bcfa131c12c908cb271459e70a4ee7b122f32c6fbf9991c4fc3c4" },
    "x86_64-unknown-linux-musl": { name: "soldr-v0.9.67-patch.16ff74832166-x86_64-unknown-linux-musl.tar.zst", sha256: "c94ed4a07ceb44530ee19f29172935c134b661a8fbd226655e8d9b3a91eef808" },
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
  if (requested !== "" && requested !== "default" && requested !== defaultVersion) return null;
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
