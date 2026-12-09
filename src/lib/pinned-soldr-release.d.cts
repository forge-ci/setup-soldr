// Type declarations for pinned-soldr-release.cjs. Keep in sync with its exports.

export interface PinnedSoldrAssetSpec {
  readonly target: string;
  readonly name: string;
  readonly url: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface PinnedSoldrReleaseSpec {
  readonly tagName: string;
  readonly commitSha: string;
  readonly baseUrl: string;
  readonly assets: ReadonlyArray<PinnedSoldrAssetSpec>;
}

export const PINNED_SOLDR_RELEASES: Readonly<Record<string, PinnedSoldrReleaseSpec>>;

export function isGitHubAssetUrl(url: string): boolean;

export function resolvePinnedSoldrRelease(
  repo: string,
  version: string,
): Record<string, unknown> | null;
