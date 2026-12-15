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
  version: "0.9.68+patch.f4e073915414",
  repo: "forge-ci/soldr",
  tag: "v0.9.68+patch.f4e073915414",
  assets: {
    "aarch64-apple-darwin": { name: "soldr-v0.9.68-patch.f4e073915414-aarch64-apple-darwin.tar.zst", sha256: "bab626118a64b2ee0233382f986968524eda732efdc4deef362661c98cdec6e9" },
    "aarch64-pc-windows-msvc": { name: "soldr-v0.9.68-patch.f4e073915414-aarch64-pc-windows-msvc.tar.zst", sha256: "7d4da1c1fdeab5e36df3e09b8b62d1c56ede069eb14b53b31d8ce31bea54d8e8" },
    "aarch64-unknown-linux-gnu": { name: "soldr-v0.9.68-patch.f4e073915414-aarch64-unknown-linux-gnu.tar.zst", sha256: "551bfbeac18b18522c05016875168fdda20c2128f8bdb810d8123afda4ff406c" },
    "x86_64-apple-darwin": { name: "soldr-v0.9.68-patch.f4e073915414-x86_64-apple-darwin.tar.zst", sha256: "6c3af20327e55b8b1ecfac056d00f822de217115fa3fc169a4a33d015d837f92" },
    "x86_64-pc-windows-msvc": { name: "soldr-v0.9.68-patch.f4e073915414-x86_64-pc-windows-msvc.tar.zst", sha256: "5390dbb2a0726abfa69885eef04eb7ba3b7f7dd8981eaac2af49bb4e9a7c9d3e" },
    "x86_64-unknown-linux-gnu": { name: "soldr-v0.9.68-patch.f4e073915414-x86_64-unknown-linux-gnu.tar.zst", sha256: "07b4a2994c05d48da31209389d26e1ca5acf395450c2bf9ddce2e5ef36e8fd21" },
    "x86_64-unknown-linux-musl": { name: "soldr-v0.9.68-patch.f4e073915414-x86_64-unknown-linux-musl.tar.zst", sha256: "52a95e6dde5491fe6a370d19837ee7f0f332d73390b358ab1c96d0c6426e1e63" },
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
