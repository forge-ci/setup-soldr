import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { fetchToolchainJson } from "../src/lib/soldr-toolchain-origins.cjs";
import { resolvePinnedSoldrRelease } from "../src/lib/pinned-soldr-release.cjs";

const requiredTargets = [
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "x86_64-apple-darwin",
  "aarch64-apple-darwin",
  "x86_64-pc-windows-msvc",
  "aarch64-pc-windows-msvc",
];

const devRequiredTargets = [
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
];

const DEV_TAG_RE = /^dev-[0-9a-fA-F]{40}$/;

const wheelPlatformTags = {
  "x86_64-unknown-linux-gnu": "manylinux_2_17_x86_64.manylinux2014_x86_64",
  "aarch64-unknown-linux-gnu": "manylinux_2_17_aarch64.manylinux2014_aarch64",
  "x86_64-apple-darwin": "macosx_10_12_x86_64",
  "aarch64-apple-darwin": "macosx_11_0_arm64",
  "x86_64-pc-windows-msvc": "win_amd64",
  "aarch64-pc-windows-msvc": "win_arm64",
};

const cargoChefVersionBySoldr = {
  "0.9.0": "0.1.73",
  "0.9.1": "0.1.73",
  "0.9.2": "0.1.73",
  "0.9.3": "0.1.73",
  "0.9.4": "0.1.73",
};

const cargoChefPlatforms = {
  "x86_64-unknown-linux-gnu": { os: "linux", arch: "x86_64", libc: "musl" },
  "aarch64-unknown-linux-gnu": { os: "linux", arch: "aarch64", libc: "musl" },
  "x86_64-apple-darwin": { os: "darwin", arch: "x86_64" },
  "aarch64-apple-darwin": { os: "darwin", arch: "aarch64" },
  "x86_64-pc-windows-msvc": { os: "windows", arch: "x86_64", abi: "msvc" },
  "aarch64-pc-windows-msvc": { os: "windows", arch: "aarch64", abi: "msvc" },
};

function isDevTag(value) {
  return DEV_TAG_RE.test(value);
}

/** HTTP failure with the API's own reason; a bare 403 cannot tell a rate limit from a refusal. */
async function httpFailure(response) {
  const limits = ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-used", "x-ratelimit-reset", "x-ratelimit-resource", "retry-after"]
    .filter((name) => response.headers.get(name) !== null)
    .map((name) => `${name}=${response.headers.get(name)}`)
    .join(" ");
  const body = (await response.text().catch(() => "")).slice(0, 300);
  return [`HTTP ${response.status}`, limits, body].filter(Boolean).join("; ");
}

function parseSidecarDigest(content, filename) {
  for (const line of content.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match?.[2]?.trim() === filename) return match[1]?.toLowerCase();
  }
  return undefined;
}

export function parseReadinessArgs(argv) {
  let channel = "stable";
  let allowDev = false;
  let version;
  let repo = "zackees/soldr";
  let actionPath = "action.yml";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--allow-dev") {
      allowDev = true;
    } else if (arg === "--channel") {
      channel = argv[++i] ?? "";
    } else if (arg.startsWith("--channel=")) {
      channel = arg.slice("--channel=".length);
    } else if (arg === "--version") {
      version = argv[++i] ?? "";
    } else if (arg.startsWith("--version=")) {
      version = arg.slice("--version=".length);
    } else if (arg === "--repo") {
      repo = argv[++i] ?? "";
    } else if (arg.startsWith("--repo=")) {
      repo = arg.slice("--repo=".length);
    } else if (arg === "--action-path") {
      actionPath = argv[++i] ?? "";
    } else if (arg.startsWith("--action-path=")) {
      actionPath = arg.slice("--action-path=".length);
    } else {
      throw new Error(`unknown option ${arg}`);
    }
  }
  if (channel !== "stable" && channel !== "dev") {
    throw new Error(`invalid --channel ${JSON.stringify(channel)}; expected stable or dev`);
  }
  return { channel, allowDev, version, repo, actionPath };
}

export function readActionDefaultVersion(actionPath) {
  const action = readFileSync(actionPath, "utf8");
  const requestedVersion = action
    .match(/^  version:\r?\n[\s\S]*?^    default:\s*["']?([^"'\r\n]+)["']?\s*$/m)?.[1]
    ?.trim();
  if (!requestedVersion) throw new Error("could not read inputs.version default from action.yml");
  if (requestedVersion !== "default") return requestedVersion;
  const pins = readFileSync(join(dirname(actionPath), "src/lib/default-soldr-version.ts"), "utf8");
  const generated = pins.match(/export const DEFAULT_SOLDR_VERSION = "([^"]+)";/)?.[1];
  if (!generated || !isDevTag(generated)) throw new Error("expected an exact generated dev pin for default");
  return generated;
}

async function verifyDevRelease({
  requestedVersion,
  repo,
  apiBase,
  headers,
  fetchImpl,
  log,
}) {
  if (!isDevTag(requestedVersion)) {
    throw new Error(`dev channel readiness requires a dev-<40-hex> tag, got ${requestedVersion}`);
  }
  const tag = `dev-${requestedVersion.slice(4).toLowerCase()}`;
  const releaseEndpoint = `${apiBase}/repos/${repo}/releases/tags/${tag}`;
  const response = await fetchImpl(releaseEndpoint, { headers });
  if (!response.ok) throw new Error(`dev release ${tag} returned ${await httpFailure(response)}`);
  const release = await response.json();
  const actualTag = typeof release?.tag_name === "string" ? release.tag_name.trim() : "";
  if (actualTag !== tag) throw new Error(`dev release tag mismatch: expected ${tag}, got ${actualTag || "(empty)"}`);
  if (release.draft) throw new Error(`dev release ${tag} is a draft`);
  if (release.prerelease !== true) throw new Error(`dev release ${tag} must be marked as a prerelease`);
  if (!Array.isArray(release.assets)) throw new Error(`dev release ${tag} has no assets array`);

  for (const target of devRequiredTargets) {
    const archiveName = `soldr-${target}.tar.zst`;
    const sidecarName = `${archiveName}.sha256`;
    const archiveAsset = release.assets.find((asset) => {
      const name = typeof asset?.name === "string" ? asset.name : "";
      const url = typeof asset?.browser_download_url === "string" ? asset.browser_download_url.trim() : "";
      return name === archiveName && url.startsWith("https://");
    });
    if (!archiveAsset) {
      throw new Error(`dev release ${tag} lacks required archive ${archiveName}`);
    }
    const sidecarAsset = release.assets.find((asset) => {
      const name = typeof asset?.name === "string" ? asset.name : "";
      const url = typeof asset?.browser_download_url === "string" ? asset.browser_download_url.trim() : "";
      return name === sidecarName && url.startsWith("https://");
    });
    if (!sidecarAsset) {
      throw new Error(`dev release ${tag} lacks required SHA-256 sidecar ${sidecarName}`);
    }
    const sidecarResponse = await fetchImpl(sidecarAsset.browser_download_url.trim(), {
      headers: { "User-Agent": "setup-soldr-release-readiness" },
    });
    if (!sidecarResponse.ok) {
      throw new Error(`dev release ${tag} sidecar ${sidecarName} returned HTTP ${sidecarResponse.status}`);
    }
    const sidecarDigest = parseSidecarDigest(await sidecarResponse.text(), archiveName);
    if (!sidecarDigest) {
      throw new Error(`dev release ${tag} sidecar ${sidecarName} has no valid SHA-256 entry for ${archiveName}`);
    }
    const rawApiDigest = typeof archiveAsset.digest === "string" ? archiveAsset.digest.trim().toLowerCase() : "";
    if (rawApiDigest) {
      const apiDigest = rawApiDigest.startsWith("sha256:") ? rawApiDigest.slice("sha256:".length) : rawApiDigest;
      if (apiDigest !== sidecarDigest) {
        throw new Error(
          `dev release ${tag} SHA-256 digest mismatch for ${archiveName}: sidecar=${sidecarDigest}, api=${apiDigest}`,
        );
      }
    }
  }

  const summary =
    `Dev release readiness passed for ${tag} ` +
    `(${devRequiredTargets.length} Linux gnu targets with verified SHA-256 sidecars).`;
  log(summary);
  return summary;
}

export async function checkDefaultReleaseReadiness({
  requestedVersion,
  channel = "stable",
  allowDev = false,
  repo = "zackees/soldr",
  actionPath = "action.yml",
  env = process.env,
  fetchImpl = fetch,
  log = (message) => console.log(message),
} = {}) {
  if (channel !== "stable" && channel !== "dev") {
    throw new Error(`invalid channel ${JSON.stringify(channel)}; expected stable or dev`);
  }
  const targetVersion = (requestedVersion ?? readActionDefaultVersion(actionPath)).trim();
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "setup-soldr-release-readiness" };
  const token = env.GITHUB_TOKEN?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const apiBase = (env.GITHUB_API_URL?.trim() || "https://api.github.com").replace(/\/+$/, "");

  if (channel === "dev" || (allowDev && isDevTag(targetVersion))) {
    return verifyDevRelease({
      requestedVersion: targetVersion,
      repo,
      apiBase,
      headers,
      fetchImpl,
      log,
    });
  }

  if (isDevTag(targetVersion)) {
    throw new Error(
      `default release ${targetVersion} is a dev prerelease; pass --channel dev or --allow-dev to validate it`,
    );
  }

  const pinnedRelease = resolvePinnedSoldrRelease(repo, targetVersion);
  let release;
  if (pinnedRelease) {
    release = pinnedRelease;
    const assets = Array.isArray(release.assets) ? release.assets : [];
    for (const target of requiredTargets) {
      const match = assets.find((asset) => {
        const name = typeof asset?.name === "string" ? asset.name : "";
        const url = typeof asset?.browser_download_url === "string" ? asset.browser_download_url.trim() : "";
        const digest = typeof asset?.digest === "string" ? asset.digest.trim().toLowerCase() : "";
        return (
          name.includes(target) &&
          /\.(tar\.zst|tar\.gz|zip)$/.test(name) &&
          url.startsWith("https://") &&
          /^sha256:[0-9a-f]{64}$/.test(digest)
        );
      });
      if (!match) {
        throw new Error(`pinned default release ${targetVersion} lacks valid sha256 asset for ${target}`);
      }
      const probe = await fetchImpl(match.browser_download_url, {
        method: "HEAD",
        headers: { "User-Agent": "setup-soldr-release-readiness" },
      });
      if (!probe.ok) {
        throw new Error(`pinned default release asset ${match.browser_download_url} returned HTTP ${probe.status}`);
      }
      const contentLength = Number(probe.headers.get("content-length") ?? "0");
      if (!Number.isFinite(contentLength) || contentLength <= 0) {
        throw new Error(`pinned default release asset ${match.browser_download_url} has invalid content-length`);
      }
    }
  } else {
    const releaseEndpoint =
      targetVersion.toLowerCase() === "latest"
        ? `${apiBase}/repos/${repo}/releases/latest`
        : `${apiBase}/repos/${repo}/releases/tags/${targetVersion.startsWith("v") ? targetVersion : `v${targetVersion}`}`;
    const response = await fetchImpl(releaseEndpoint, { headers });
    if (!response.ok) throw new Error(`default release ${targetVersion} returned ${await httpFailure(response)}`);
    release = await response.json();
  }
  const tag = typeof release.tag_name === "string" ? release.tag_name.trim() : "";
  if (!/^v?\d+\.\d+\.\d+$/.test(tag)) throw new Error("default release has no semantic tag_name");
  const version = tag.replace(/^v/, "");
  if (release.draft) throw new Error(`default release ${tag} is a draft`);
  if (!Array.isArray(release.assets)) throw new Error(`default release ${tag} has no assets array`);

  const archiveTargets = new Set(
    requiredTargets.filter((target) =>
      release.assets.some((asset) => {
        const name = typeof asset?.name === "string" ? asset.name : "";
        const url = typeof asset?.browser_download_url === "string" ? asset.browser_download_url.trim() : "";
        return name.includes(target) && /\.(tar\.zst|tar\.gz|zip)$/.test(name) && url;
      }),
    ),
  );
  const missingArchives = requiredTargets.filter((target) => !archiveTargets.has(target));
  let wheelFiles = [];
  if (missingArchives.length > 0) {
    const pypiResponse = await fetchImpl(`https://pypi.org/pypi/soldr/${encodeURIComponent(version.replace(/^v/, ""))}/json`, {
      headers: { Accept: "application/json", "User-Agent": "setup-soldr-release-readiness" },
    });
    if (!pypiResponse.ok) throw new Error(`default release ${tag} PyPI metadata returned HTTP ${pypiResponse.status}`);
    const pypi = await pypiResponse.json();
    if (!Array.isArray(pypi.urls)) throw new Error(`default release ${tag} PyPI metadata has no urls array`);
    wheelFiles = pypi.urls;
  }
  const missing = missingArchives.filter(
    (target) =>
      !wheelFiles.some((file) => {
        const platformTag = wheelPlatformTags[target];
        const filename = typeof file?.filename === "string" ? file.filename : "";
        const url = typeof file?.url === "string" ? file.url.trim() : "";
        const digest = typeof file?.digests?.sha256 === "string" ? file.digests.sha256.toLowerCase() : "";
        return (
          filename.startsWith("soldr-") &&
          filename.endsWith(`-${platformTag}.whl`) &&
          url &&
          !file.yanked &&
          /^[0-9a-f]{64}$/.test(digest)
        );
      }),
  );
  if (missing.length > 0) throw new Error(`default release ${tag} lacks usable assets: ${missing.join(", ")}`);

  if (missingArchives.length > 0) {
    const normalizedVersion = version.replace(/^v/, "");
    const cargoChefVersion = cargoChefVersionBySoldr[normalizedVersion];
    if (!cargoChefVersion) {
      throw new Error(`default release ${tag} has wheel fallbacks but no pinned cargo-chef support version`);
    }
    // Same origin resolution as the action: redirect manifest, then the
    // built-in mirrors, failing over on network errors, 404 and 5xx.
    const { url: catalogUrl, payload: catalog } = await fetchToolchainJson("cargo-chef/manifest.json", {
      headers: { Accept: "application/json", "User-Agent": "setup-soldr-release-readiness" },
      log,
    });
    log(`cargo-chef catalogue: ${catalogUrl}`);
    const supportRelease = Array.isArray(catalog.releases)
      ? catalog.releases.find((candidate) => candidate?.version === `v${cargoChefVersion}`)
      : undefined;
    const supportPlatforms = Array.isArray(supportRelease?.platforms) ? supportRelease.platforms : [];
    const missingSupport = missingArchives.filter((target) => {
      const expected = cargoChefPlatforms[target];
      return !supportPlatforms.some((candidate) => {
        const platform = candidate?.platform;
        const asset = candidate?.asset;
        const filename = typeof asset?.filename === "string" ? asset.filename : "";
        const urls = Array.isArray(asset?.urls) ? asset.urls.filter((url) => typeof url === "string" && url) : [];
        const digest = typeof asset?.sha256 === "string" ? asset.sha256.toLowerCase() : "";
        return (
          expected &&
          Object.entries(expected).every(([key, value]) => platform?.[key] === value) &&
          /\.(tar\.zst|tar\.gz|tgz|zip)$/.test(filename) &&
          urls.length > 0 &&
          /^[0-9a-f]{64}$/.test(digest)
        );
      });
    });
    if (missingSupport.length > 0) {
      throw new Error(`cargo-chef ${cargoChefVersion} lacks usable support assets for: ${missingSupport.join(", ")}`);
    }
  }

  const summary =
    `Release readiness passed for ${tag} (${requiredTargets.length} supported targets: ` +
    `${archiveTargets.size} combined archives, ${missingArchives.length} PyPI wheel fallbacks).`;
  log(summary);
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseReadinessArgs(process.argv.slice(2));
  await checkDefaultReleaseReadiness({
    requestedVersion: args.version,
    channel: args.channel,
    allowDev: args.allowDev,
    repo: args.repo,
    actionPath: args.actionPath,
  });
}
