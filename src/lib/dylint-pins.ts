// The cargo-dylint / dylint-link release each soldr release materializes in
// `soldr dylint prepare` (soldr crates/soldr-fetch/src/fetch/known_tools.rs,
// `pinned_version`). prepare-dylint verifies `<soldr root>/bin/<tool>-<pin>`,
// so the pin must be the one the installed soldr ships (setup-soldr#812).
//
// Newest first: a release uses the first row it is at or above. Add a row
// whenever a soldr release moves its Dylint pin.
const SOLDR_DYLINT_PINS: ReadonlyArray<{ since: readonly [number, number, number]; dylint: string }> = [
  { since: [0, 9, 68], dylint: "6.6.0" },
  { since: [0, 0, 0], dylint: "6.2.0" },
];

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
 * The Dylint release the given soldr version materializes. An empty,
 * `latest`, or source-built version uses the newest catalogued pin.
 */
export function dylintPinForSoldr(version: string): string {
  const parsed = parseSoldrVersion(version);
  const newest = SOLDR_DYLINT_PINS[0]!.dylint;
  if (!parsed) return newest;
  return SOLDR_DYLINT_PINS.find((row) => atLeast(parsed, row.since))?.dylint ?? newest;
}
