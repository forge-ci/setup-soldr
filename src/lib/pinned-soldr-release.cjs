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
  "https://forge-ci-cache.sfo3.digitaloceanspaces.com/soldr-releases/v0.9.66-cde509c0";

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
    commitSha: "cde509c0f94d82e802ef0145ba4391d818ab23b7",
    baseUrl: DO_SPACES_0_9_66_BASE,
    assets: Object.freeze([
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "x86_64-unknown-linux-gnu",
        "4013dca69be7a178e302fb549fd43b9429da753fcece0bfb4fc9b6852d250fe2",
        35638557,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "aarch64-unknown-linux-gnu",
        "862780b854aba4377f9896e486a055a614a91efd1fb3f023dc3b53aa50700ae7",
        34194193,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "x86_64-unknown-linux-musl",
        "77cdbc50cbd2eb38ffdd551ac29b23dbf7d60a3bd57ce43404728f679d670685",
        35726776,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "x86_64-apple-darwin",
        "e509d0e214900c520094d5187316705252f8b3a2e6a3d743b24e41f93b1028b7",
        30893617,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "aarch64-apple-darwin",
        "72bd9806178ec3918cb5ecfc87a485a781b7eca6821db9b60d643d65cd257222",
        28492366,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "x86_64-pc-windows-msvc",
        "a51ae44df4571ba94ef2226cba00fdcba23d7aab1c70e9c7522ff2ec6624d313",
        78103231,
      ),
      assetEntry(
        DO_SPACES_0_9_66_BASE,
        "v0.9.66",
        "aarch64-pc-windows-msvc",
        "c41ef4b3e796d602d4b662df03c15be4f98341bc7fd71f8dd020bb45d6b2cf08",
        73396060,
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
