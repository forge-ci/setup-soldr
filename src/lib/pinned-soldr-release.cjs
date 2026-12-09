// Pinned direct-hosted Soldr release manifests (sha256-verified).
//
// Plain CommonJS so both the action's TypeScript (CommonJS) and ESM scripts
// under `scripts/` (e.g. check-default-release-readiness.mjs) read one single
// source of truth. Types live in the sibling `.d.cts`.

"use strict";

const OFFICIAL_SOLDR_REPOS = new Set(["zackees/soldr", "forge-ci/soldr"]);

const GITHUB_ASSET_HOSTS = new Set([
  "github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

const DO_SPACES_0_9_66_BASE =
  "https://forge-ci-cache.sfo3.digitaloceanspaces.com/soldr-releases/v0.9.66-8888e79e";

function assetEntry(baseUrl, tag, target, sha256, sizeBytes) {
  const name = `soldr-${tag}-${target}.tar.zst`;
  return Object.freeze({
    target,
    name,
    url: `${baseUrl}/${name}`,
    sha256,
    sizeBytes,
  });
}

const PINNED_SOLDR_RELEASES = Object.freeze({
  "0.9.66": Object.freeze({
    tagName: "v0.9.66",
    commitSha: "8888e79e1fa673b28959674b72130f0521286f6e",
    baseUrl: DO_SPACES_0_9_66_BASE,
    assets: Object.freeze([
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "x86_64-unknown-linux-gnu",
        "3bdfc6d9838312232dfe3e35a077b418702b1d7509b7add03d388465983ec374",
        36667972,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "aarch64-unknown-linux-gnu",
        "09be31714d871ab0fa20aeed1ff786c6f107d3581017f86755d0c885831dea69",
        41317079,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "x86_64-unknown-linux-musl",
        "41cda380a11c86867507fc3b31acbfd670f6d0ff1d0f34b1e5a7c89c34192415",
        42510420,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "x86_64-apple-darwin",
        "5b21b3a07b426c060c7189695f449dc2e9953dd97be5e89d610af42ba62e4a54",
        36182883,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "aarch64-apple-darwin",
        "b731095813c4f8ebe4ea8ce5bb57fff1229ad10b4d45177905d7316547e48189",
        33706012,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "x86_64-pc-windows-msvc",
        "fcb4090d7218347be1a6be921c8ca9096baa70dcdb4a07781c31f1863b14f431",
        84065810,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "aarch64-pc-windows-msvc",
        "caa32a1cb7a4cbd83b55cece607cbaf8a162fb8386adf1fa7faef762ea0a0824",
        79170737,
      ),
    ]),
  }),
});

function normalizeVersion(value) {
  const trimmed = String(value ?? "").trim();
  return trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
}

/**
 * True only when `url` points to a trusted GitHub host that may receive a
 * GitHub API bearer token. Non-GitHub mirrors (e.g. DigitalOcean Spaces / B2)
 * must never receive `Authorization` headers.
 */
function isGitHubAssetUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && GITHUB_ASSET_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Return a GitHub-release-compatible payload for a pinned official release
 * hosted on an immutable object-store mirror, or null when the requested repo
 * or version is not in the pinned table.
 */
function resolvePinnedSoldrRelease(repo, version) {
  const normalizedRepo = String(repo ?? "").trim().toLowerCase();
  if (!OFFICIAL_SOLDR_REPOS.has(normalizedRepo)) return null;
  const normalizedVersion = normalizeVersion(version);
  if (!normalizedVersion) return null;
  const spec = PINNED_SOLDR_RELEASES[normalizedVersion];
  if (!spec) return null;
  return {
    tag_name: spec.tagName,
    draft: false,
    commit_sha: spec.commitSha,
    base_url: spec.baseUrl,
    pinned_mirror: true,
    assets: spec.assets.map((entry) => ({
      name: entry.name,
      browser_download_url: entry.url,
      digest: `sha256:${entry.sha256}`,
      size: entry.sizeBytes,
    })),
  };
}

module.exports = {
  PINNED_SOLDR_RELEASES,
  isGitHubAssetUrl,
  resolvePinnedSoldrRelease,
};
