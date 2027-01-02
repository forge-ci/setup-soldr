// Static offline fallback table for Dylint tool versions (setup-soldr#812).
//
// Keep this module free of runtime relative imports: the release-ingest bump
// script imports `dylintPinForSoldr` directly under bare Node without the test
// `.js` -> `.ts` loader (setup-soldr#855). Manifest-backed resolution
// (`resolveDylintPins`) lives in `src/lib/toolchain-channels.ts`.

// Offline fallback: the cargo-dylint / dylint-link release each soldr release
// materializes in `soldr dylint prepare` (setup-soldr#812).
// Newest first: a release uses the first row it is at or above.
const SOLDR_DYLINT_PINS: ReadonlyArray<{ since: readonly [number, number, number]; dylint: string }> = [
  { since: [0, 9, 72], dylint: "6.8.0" },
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
 * Whether soldr keeps its Dylint drivers only in `<soldr root>/dylint/drivers/v<version>`.
 * From 0.9.72 it reads a caller's `DYLINT_DRIVER_PATH` but never fills it
 * (forge-ci/soldr#6026). A source-built version counts as new.
 */
export function soldrOwnsDylintDrivers(version: string): boolean {
  const parsed = parseSoldrVersion(version);
  return !parsed || atLeast(parsed, [0, 9, 72]);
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
