// Dylint tool version resolution: prefers `dylint_bundles` from
// `toolchain-channels.v1.json` (forge-ci/soldr#5423), keeping the static
// `SOLDR_DYLINT_PINS` table only as an offline fallback when no manifest
// bundle is available.

import {
  lookupDylintBundle,
  type ToolchainChannelsManifest,
} from "./toolchain-channels.js";
import type { DylintBundleInfo } from "./types.js";

// Offline fallback: the cargo-dylint / dylint-link release each soldr release
// materializes in `soldr dylint prepare` (setup-soldr#812).
// Newest first: a release uses the first row it is at or above.
const SOLDR_DYLINT_PINS: ReadonlyArray<{ since: readonly [number, number, number]; dylint: string }> = [
  { since: [0, 9, 68], dylint: "6.6.0" },
  { since: [0, 0, 0], dylint: "6.2.0" },
];

export interface ResolvedDylintPins {
  cargoDylintVersion: string;
  dylintLinkVersion: string;
  bundleId?: string;
  nightly?: string;
  rustcRelease?: string;
  rustcCommitHash?: string;
  source: "dylint-bundles" | "static-fallback";
}

function parseSoldrVersion(version: string): [number, number, number] | undefined {
  // `v0.9.69`, `0.9.69`, and operator/patched builds such as
  // `0.9.69+dell.5824733c2976` or `0.9.68+patch.afb40697c387` all map to
  // their base release.
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeast(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/**
 * Offline fallback: the Dylint release the given soldr version materializes.
 * An empty, `latest`, or source-built version uses the newest catalogued pin.
 */
export function dylintPinForSoldr(version: string): string {
  const parsed = parseSoldrVersion(version);
  const newest = SOLDR_DYLINT_PINS[0]!.dylint;
  if (!parsed) return newest;
  return SOLDR_DYLINT_PINS.find((row) => atLeast(parsed, row.since))?.dylint ?? newest;
}

/**
 * Resolve `cargo-dylint` and `dylint-link` versions from `dylint_bundles` in
 * `toolchain-channels.v1.json`, falling back to the static `SOLDR_DYLINT_PINS`
 * table only when no manifest bundle is available (offline fallback).
 */
export function resolveDylintPins(opts: {
  soldrVersion: string;
  bundle?: DylintBundleInfo;
  manifest?: ToolchainChannelsManifest;
  bundleId?: string;
  channelName?: string;
  nightly?: string;
}): ResolvedDylintPins {
  const resolvedBundle =
    opts.bundle ??
    (opts.manifest
      ? lookupDylintBundle(opts.manifest, {
          bundleId: opts.bundleId,
          channelName: opts.channelName,
          nightly: opts.nightly,
        })
      : undefined);

  if (resolvedBundle) {
    return {
      cargoDylintVersion: resolvedBundle.cargoDylintVersion,
      dylintLinkVersion: resolvedBundle.dylintLinkVersion,
      bundleId: resolvedBundle.bundleId,
      nightly: resolvedBundle.nightly,
      rustcRelease: resolvedBundle.rustcRelease,
      rustcCommitHash: resolvedBundle.rustcCommitHash,
      source: "dylint-bundles",
    };
  }

  const fallback = dylintPinForSoldr(opts.soldrVersion);
  return {
    cargoDylintVersion: fallback,
    dylintLinkVersion: fallback,
    source: "static-fallback",
  };
}
