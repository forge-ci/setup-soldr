// Soldr binary installer. Owned by Agent 2.
//
// Port of .github/actions/setup-soldr/ensure_soldr.py.
// Downloads the soldr binary from a GitHub release asset (or builds from a
// git ref when INPUT_REF is set) and places it under $SOLDR_INSTALL_DIR.

import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import * as core from "@actions/core";
import { ToolRunner } from "@actions/exec/lib/toolrunner.js";
import * as tc from "@actions/tool-cache";
import * as fzstd from "fzstd";
import { createLogger, streamExec } from "./log-utils.js";
import {
  isDevReleaseTag,
  isSymbolsSidecar,
  parseSha256Sidecar,
  pypiWheelHasTarget,
  retryReleaseRequest,
} from "./release-readiness.js";
import type { ResolveResult } from "./types.js";
import { githubApiUrl } from "./github-api.js";
import { parseVersionJsonOutput } from "./verify-soldr.js";
import { fetchToolchainJson } from "./soldr-toolchain-origins.cjs";
import { withMirror } from "./download-mirror.js";
import { OptionalAttemptBudget } from "./optional-attempt.js";
import { isGitHubAssetUrl, resolvePinnedSoldrRelease } from "./pinned-soldr-release.cjs";
import { extractCacheRoot, parseAssetDigest, releaseDigest, rememberReleaseDigest, withExtractedTree } from "./extract-cache.js";
import { forgeNodeMount } from "./forge-node-cache.js";
import { copyLocalOverride, displayVersion, overrideBanner, type SoldrOverride } from "./soldr-override.js";

type ArchiveExt = "tar.zst" | "tar.gz" | "zip" | "whl";

interface InstallAsset {
  name: string;
  url: string;
  /**
   * REST asset endpoint (`/repos/<repo>/releases/assets/<id>`), used instead
   * of the anonymous `releases/download` url when the run has a token
   * (obs-rust/obs-studio#4209: anonymous downloads returned HTTP 504).
   */
  apiUrl?: string;
  archiveExt: ArchiveExt;
  source: "github-release" | "pypi-wheel";
  expectedSha256?: string;
}

interface SupportAsset {
  filename: string;
  urls: string[];
  sha256: string;
  archiveExt: Exclude<ArchiveExt, "whl">;
}

const CARGO_CHEF_VERSION_BY_SOLDR: Readonly<Record<string, string>> = {
  "0.9.0": "0.1.73",
  "0.9.1": "0.1.73",
  "0.9.2": "0.1.73",
  "0.9.3": "0.1.73",
  "0.9.4": "0.1.73",
  "0.9.5": "0.1.73",
  "0.9.6": "0.1.73",
  "0.9.7": "0.1.73",
  "0.9.8": "0.1.73",
  "0.9.9": "0.1.73",
  "0.9.10": "0.1.73",
  "0.9.11": "0.1.73",
  "0.9.12": "0.1.73",
  "0.9.13": "0.1.73",
  "0.9.14": "0.1.73",
  "0.9.15": "0.1.73",
  "0.9.16": "0.1.73",
  "0.9.17": "0.1.73",
  "0.9.18": "0.1.73",
  "0.9.19": "0.1.73",
  "0.9.20": "0.1.73",
  "0.9.21": "0.1.73",
  "0.9.22": "0.1.73",
  "0.9.23": "0.1.73",
  "0.9.24": "0.1.73",
  "0.9.25": "0.1.73",
  "0.9.26": "0.1.73",
  "0.9.27": "0.1.73",
  "0.9.28": "0.1.73",
  "0.9.29": "0.1.73",
  "0.9.30": "0.1.73",
  "0.9.31": "0.1.73",
  "0.9.32": "0.1.73",
  "0.9.33": "0.1.73",
  "0.9.34": "0.1.73",
  "0.9.35": "0.1.73",
  "0.9.36": "0.1.73",
  "0.9.37": "0.1.73",
  "0.9.38": "0.1.73",
  "0.9.39": "0.1.73",
  "0.9.40": "0.1.73",
  "0.9.41": "0.1.73",
};

interface TargetInfo {
  target: string;
  binaryName: string;
}

export function detectTarget(): TargetInfo {
  const machine = process.arch;
  let arch: string;
  if (machine === "x64") arch = "x86_64";
  else if (machine === "arm64") arch = "aarch64";
  else throw new Error(`unsupported architecture: ${machine}`);

  if (process.platform === "linux") {
    return { target: `${arch}-unknown-linux-gnu`, binaryName: "soldr" };
  }
  if (process.platform === "darwin") {
    return { target: `${arch}-apple-darwin`, binaryName: "soldr" };
  }
  if (process.platform === "win32") {
    return { target: `${arch}-pc-windows-msvc`, binaryName: "soldr.exe" };
  }
  throw new Error(`unsupported operating system: ${process.platform}`);
}

function normalizeVersion(value: string): string {
  return value.startsWith("v") ? value.slice(1) : value;
}

function versionAtLeast(value: string, minimum: string): boolean {
  const parse = (v: string): [number, number, number] | null => {
    const m = normalizeVersion(v).match(/^(\d+)\.(\d+)\.(\d+)/);
    if (!m) return null;
    return [Number(m[1]!), Number(m[2]!), Number(m[3]!)];
  };
  const got = parse(value);
  const want = parse(minimum);
  if (!got || !want) return false;
  for (let i = 0; i < 3; i += 1) {
    if (got[i]! > want[i]!) return true;
    if (got[i]! < want[i]!) return false;
  }
  return true;
}

// The REST asset endpoint returns JSON metadata unless the client asks for the
// bytes; `downloadReleaseAsset` sets this on its API request.
const RELEASE_ASSET_ACCEPT = "application/octet-stream";

function requestHeaders(githubToken: string, accept = "application/vnd.github+json"): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "setup-soldr-action",
  };
  if (githubToken.trim()) {
    headers["Authorization"] = `Bearer ${githubToken.trim()}`;
  }
  return headers;
}

async function fetchJson(url: string, githubToken: string, source = "GitHub API", signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, { headers: requestHeaders(githubToken), signal });
  if (!response.ok) {
    throw httpError(`${source} returned HTTP ${response.status} for ${url}`, response, Date.now());
  }
  const payload = (await response.json()) as unknown;
  if (typeof payload !== "object" || payload === null) {
    throw new Error(`unexpected JSON payload from ${url}`);
  }
  return payload as Record<string, unknown>;
}

function releaseUrl(repo: string, version: string): string {
  if (version) {
    const tag = version.startsWith("v") || isDevReleaseTag(version) ? version : `v${version}`;
    return githubApiUrl(`repos/${repo}/releases/tags/${tag}`);
  }
  return githubApiUrl(`repos/${repo}/releases/latest`);
}

/**
 * Build a release payload for an exact tag without the REST API by probing
 * the conventional asset names on the plain `releases/download` URL (not
 * counted against the anonymous API quota). Returns null when no candidate
 * exists so the caller can fall back to the REST API.
 */
export async function probeReleaseWithoutApi(
  repo: string,
  version: string,
  target: string,
  env: NodeJS.ProcessEnv = process.env,
  budget = new OptionalAttemptBudget(),
): Promise<Record<string, unknown> | null> {
  if (!version || !target || isDevReleaseTag(version)) return null;
  const tag = version.startsWith("v") ? version : `v${version}`;
  for (const ext of ["tar.zst", "tar.gz", "zip"]) {
    const name = `soldr-${tag}-${target}.${ext}`;
    const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${name}`;
    try {
      // Probe the mirror without credentials, then try the exact public URL
      // when the mirror is unavailable or cannot serve that asset.
      const ok = await withMirror(url, env, async (candidate, viaMirror, signal) => {
        const response = await fetch(candidate, {
          method: "HEAD",
          signal,
          headers: { "User-Agent": "setup-soldr-action" },
        });
        if (viaMirror && !response.ok) throw new Error(`HTTP ${response.status}`);
        return response.ok;
      }, undefined, budget);
      if (ok) {
        return { tag_name: tag, assets: [{ name, browser_download_url: url }] };
      }
    } catch {
      // try the next candidate / fall back to the API
    }
  }
  return null;
}

async function fetchRelease(
  repo: string,
  version: string,
  githubToken: string,
  target = "",
  preferDigest = false,
  budget?: OptionalAttemptBudget,
): Promise<Record<string, unknown>> {
  const devRelease = isDevReleaseTag(version);
  const pinned = resolvePinnedSoldrRelease(repo, version);
  if (pinned) return pinned;
  if (!githubToken.trim() && !preferDigest) {
    const probed = await probeReleaseWithoutApi(repo, version, target, process.env, budget);
    if (probed) return probed;
  }
  const url = releaseUrl(repo, version);
  try {
    const release = await retryMetadataRequest(
      timeoutMs => fetchJson(url, githubToken, "GitHub API", AbortSignal.timeout(timeoutMs)),
    );
    if (devRelease && (release["tag_name"] !== version || release["prerelease"] !== true || release["draft"] === true)) {
      throw new Error(`expected a published Soldr prerelease with exact tag ${version}`);
    }
    return release;
  } catch (error) {
    if (preferDigest && !githubToken.trim()) {
      const probed = await probeReleaseWithoutApi(repo, version, target);
      if (probed) return probed;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to fetch exact soldr release ${version || "latest"} from ${repo}: ${detail}`, { cause: error });
  }
}

async function fetchPypiRelease(version: string): Promise<Record<string, unknown>> {
  const normalized = normalizeVersion(version);
  if (!normalized) throw new Error("cannot resolve a PyPI wheel without an exact soldr version");
  const url = `https://pypi.org/pypi/soldr/${encodeURIComponent(normalized)}/json`;
  try {
    return await retryMetadataRequest(timeoutMs => fetchJson(url, "", "PyPI", AbortSignal.timeout(timeoutMs)));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to fetch soldr ${normalized} wheel metadata from PyPI: ${detail}`, { cause: error });
  }
}

function canUseOfficialPypiFallback(repo: string, version: string): boolean {
  return (
    ["zackees/soldr", "forge-ci/soldr"].includes(repo.trim().toLowerCase()) &&
    bundledCargoChefVersionForSoldr(version) !== null
  );
}

function bundledCargoChefVersionForSoldr(version: string): string | null {
  return CARGO_CHEF_VERSION_BY_SOLDR[normalizeVersion(version)] ?? null;
}

async function resolveRefCommitSha(repo: string, ref: string, githubToken: string): Promise<string> {
  const url = githubApiUrl(`repos/${repo}/commits/${encodeURIComponent(ref)}`);
  const payload = await fetchJson(url, githubToken);
  const sha = payload["sha"];
  if (typeof sha !== "string" || !sha) {
    throw new Error(`failed to resolve commit sha for ${repo}@${ref}`);
  }
  return sha;
}

async function installedVersion(binaryPath: string, expectedTag = ""): Promise<string | null> {
  if (!fs.existsSync(binaryPath)) return null;
  let stdout = "";
  const code = await new ToolRunner(binaryPath, ["version", "--json"], {
    silent: true,
    ignoreReturnCode: true,
    listeners: {
      stdout: (data: Buffer) => {
        stdout += data.toString("utf8");
      },
    },
  }).exec();
  if (code !== 0) return null;
  try {
    // Tolerant parse: extra fields, surrounding noise, and the silent-binary
    // regression (empty stdout, e.g. soldr v0.7.85/v0.7.87) all resolve to
    // null here, which makes the caller refresh the cached install.
    const payload = parseVersionJsonOutput(stdout);
    if (isDevReleaseTag(expectedTag) && payload["build_commit"] !== expectedTag.slice(4).toLowerCase()) return null;
    const v = payload["soldr_version"];
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

/**
 * Validate the complete cached release payload using the same contract as
 * ensureSoldr's reuse path: executable version plus every required bundled
 * companion for that release/install source.
 */
export async function installedSoldrReleaseIsUsable(
  binaryPath: string,
  expectedVersion: string,
): Promise<boolean> {
  const devRelease = isDevReleaseTag(expectedVersion);
  const current = await installedVersion(binaryPath, expectedVersion);
  if (current === null || (!devRelease && normalizeVersion(current) !== normalizeVersion(expectedVersion))) {
    return false;
  }
  const installDir = path.dirname(binaryPath);
  const binaryName = path.basename(binaryPath);
  const installMetadata = loadReleaseInstallMetadata(installDir);
  const { target } = detectTarget();
  const isPypiWheelInstall =
    installMetadata?.source === "pypi-wheel" &&
    installMetadata.target === target &&
    normalizeVersion(installMetadata.version ?? "") === normalizeVersion(expectedVersion);
  return hasRequiredReleasePayload(
    installDir,
    binaryName,
    devRelease ? current : expectedVersion,
    !isPypiWheelInstall || bundledCargoChefVersionForSoldr(expectedVersion) !== null,
  );
}

function sourceMetadataPath(installDir: string): string {
  return path.join(installDir, ".setup-soldr-source.json");
}

interface SourceMetadata {
  repo: string;
  ref: string;
  commit_sha: string;
  target: string;
  binary_name: string;
}

interface ReleaseInstallMetadata {
  source: "github-release" | "pypi-wheel" | "override";
  version: string;
  target: string;
  asset_name: string;
  /** Override installs only: the archive's pinned sha256. */
  sha256?: string;
}

function releaseInstallMetadataPath(installDir: string): string {
  return path.join(installDir, ".setup-soldr-install.json");
}

function loadReleaseInstallMetadata(installDir: string): Partial<ReleaseInstallMetadata> | null {
  const metadataPath = releaseInstallMetadataPath(installDir);
  if (!fs.existsSync(metadataPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(metadataPath, "utf8")) as unknown;
    if (typeof data !== "object" || data === null) return null;
    return data as Partial<ReleaseInstallMetadata>;
  } catch {
    return null;
  }
}

function writeReleaseInstallMetadata(installDir: string, metadata: ReleaseInstallMetadata): void {
  fs.writeFileSync(
    releaseInstallMetadataPath(installDir),
    JSON.stringify(metadata, Object.keys(metadata).sort(), 2),
    "utf8",
  );
}

function loadSourceMetadata(p: string): Partial<SourceMetadata> | null {
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
    if (typeof data !== "object" || data === null) return null;
    const out: Partial<SourceMetadata> = {};
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      out[k as keyof SourceMetadata] = String(v);
    }
    return out;
  } catch {
    return null;
  }
}

function writeSourceMetadata(p: string, metadata: SourceMetadata): void {
  fs.writeFileSync(p, JSON.stringify(metadata, Object.keys(metadata).sort(), 2), "utf8");
}

function sourceInstallMatches(
  installDir: string,
  repo: string,
  ref: string,
  commitSha: string,
  target: string,
  binaryName: string,
): boolean {
  const binaryPath = path.join(installDir, binaryName);
  const metadata = loadSourceMetadata(sourceMetadataPath(installDir));
  if (!metadata || !fs.existsSync(binaryPath)) return false;
  return (
    metadata.repo === repo &&
    metadata.ref === ref &&
    metadata.commit_sha === commitSha &&
    metadata.target === target &&
    metadata.binary_name === binaryName
  );
}

/**
 * REST asset url for an asset id reported by the release payload. Only ids the
 * API owns are accepted and the url is always built on our own API base, so a
 * crafted payload can never point the token at another host.
 */
function releaseAssetApiUrl(repo: string, id: unknown): string | undefined {
  const slug = repo.trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(slug)) return undefined;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
  return githubApiUrl(`repos/${slug}/releases/assets/${id}`);
}

function selectReleaseAsset(
  release: Record<string, unknown>,
  target: string,
  includeDigest = false,
  repo = "",
): InstallAsset | null {
  const assets = release["assets"];
  if (!Array.isArray(assets)) throw new Error("release payload has no assets array");
  const tag = typeof release["tag_name"] === "string" ? (release["tag_name"] as string).trim() : "";
  const devRelease = isDevReleaseTag(tag);
  // Preference order: tar.zst (newer releases — soldr 0.7.30+ ships these
  // for every platform including Windows MSVC), tar.gz (older Linux/macOS),
  // zip (older Windows). Within each extension class, an asset named exactly
  // `soldr-<tag>-<target>.<ext>` wins; otherwise the first substring match
  // wins (matching earlier, pre-#1010 release naming). Debug-symbol sidecar
  // assets (`soldr-vX.Y.Z-<triple>-symbols.tar.zst`, soldr#? / DEBUG_SIDECARS.md)
  // are never eligible — GitHub lists them ahead of the real binary archive.
  const extPreference: ArchiveExt[] = devRelease ? ["tar.zst"] : ["tar.zst", "tar.gz", "zip"];
  for (const ext of extPreference) {
    const suffix = `.${ext}`;
    const exactName = devRelease ? `soldr-${target}.${ext}` : tag ? `soldr-${tag}-${target}.${ext}` : null;
    let fallback: InstallAsset | null = null;
    for (const asset of assets) {
      if (typeof asset !== "object" || asset === null) continue;
      const a = asset as Record<string, unknown>;
      const name = typeof a["name"] === "string" ? (a["name"] as string) : "";
      if (devRelease && name !== exactName) continue;
      if (!name.includes(target) || !name.endsWith(suffix) || isSymbolsSidecar(name)) continue;
      const url = a["browser_download_url"];
      if (typeof url !== "string") continue;
      const candidate: InstallAsset = { name, url, archiveExt: ext, source: "github-release" };
      const apiUrl = isGitHubAssetUrl(url) ? releaseAssetApiUrl(repo, a["id"]) : undefined;
      if (apiUrl) candidate.apiUrl = apiUrl;
      const digest = includeDigest || !isGitHubAssetUrl(url) ? parseAssetDigest(a["digest"]) : undefined;
      if (digest) candidate.expectedSha256 = digest;
      if (exactName && name === exactName) return candidate;
      fallback ??= candidate;
    }
    if (fallback) return fallback;
  }
  return null;
}

function selectPypiWheel(pypiRelease: Record<string, unknown>, target: string, version?: string): InstallAsset | null {
  const files = pypiRelease["urls"];
  if (!Array.isArray(files)) throw new Error("PyPI release payload has no urls array");
  for (const file of files) {
    if (!pypiWheelHasTarget(file, target) || typeof file !== "object" || file === null) continue;
    const record = file as Record<string, unknown>;
    const name = record["filename"] as string;
    const url = record["url"] as string;
    if (version && name.split("-")[1] !== normalizeVersion(version)) continue;
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "files.pythonhosted.org" || parsedUrl.username || parsedUrl.password) {
      throw new Error(`PyPI wheel ${name} has an untrusted URL: ${url}`);
    }
    const digests = record["digests"];
    const expectedSha256 =
      typeof digests === "object" &&
      digests !== null &&
      typeof (digests as Record<string, unknown>)["sha256"] === "string"
        ? ((digests as Record<string, unknown>)["sha256"] as string).toLowerCase()
        : undefined;
    if (!expectedSha256 || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
      throw new Error(`PyPI wheel ${name} has no valid SHA-256 digest`);
    }
    return {
      name,
      url,
      archiveExt: "whl",
      source: "pypi-wheel",
      expectedSha256,
    };
  }
  return null;
}

function archiveExtForFilename(filename: string): Exclude<ArchiveExt, "whl"> | null {
  if (filename.endsWith(".tar.zst")) return "tar.zst";
  if (filename.endsWith(".tar.gz") || filename.endsWith(".tgz")) return "tar.gz";
  if (filename.endsWith(".zip")) return "zip";
  return null;
}

function toolchainPlatformForTarget(target: string): Record<string, string> | null {
  const platforms: Readonly<Record<string, Record<string, string>>> = {
    // cargo-chef is a host utility. Prefer the catalogue's static musl builds
    // on Linux so installing a manylinux Soldr wheel does not silently raise
    // the host glibc floor to whatever built the helper.
    "x86_64-unknown-linux-gnu": { os: "linux", arch: "x86_64", libc: "musl" },
    "aarch64-unknown-linux-gnu": { os: "linux", arch: "aarch64", libc: "musl" },
    "x86_64-apple-darwin": { os: "darwin", arch: "x86_64" },
    "aarch64-apple-darwin": { os: "darwin", arch: "aarch64" },
    "x86_64-pc-windows-msvc": { os: "windows", arch: "x86_64", abi: "msvc" },
    "aarch64-pc-windows-msvc": { os: "windows", arch: "aarch64", abi: "msvc" },
  };
  return platforms[target] ?? null;
}

function selectToolchainSupportAsset(
  catalog: Record<string, unknown>,
  version: string,
  target: string,
): SupportAsset | null {
  const releases = catalog["releases"];
  if (!Array.isArray(releases)) throw new Error("soldr-toolchain cargo-chef catalogue has no releases array");
  const releaseTag = version.startsWith("v") ? version : `v${version}`;
  const release = releases.find(
    (candidate) =>
      typeof candidate === "object" &&
      candidate !== null &&
      (candidate as Record<string, unknown>)["version"] === releaseTag,
  ) as Record<string, unknown> | undefined;
  if (!release) return null;
  const expectedPlatform = toolchainPlatformForTarget(target);
  if (!expectedPlatform) return null;
  const platforms = release["platforms"];
  if (!Array.isArray(platforms)) return null;
  for (const candidate of platforms) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const record = candidate as Record<string, unknown>;
    const platform = record["platform"];
    const asset = record["asset"];
    if (typeof platform !== "object" || platform === null || typeof asset !== "object" || asset === null) continue;
    const platformRecord = platform as Record<string, unknown>;
    if (!Object.entries(expectedPlatform).every(([key, value]) => platformRecord[key] === value)) continue;
    const assetRecord = asset as Record<string, unknown>;
    const filename = typeof assetRecord["filename"] === "string" ? assetRecord["filename"] : "";
    const archiveExt = archiveExtForFilename(filename);
    let urls = Array.isArray(assetRecord["urls"])
      ? assetRecord["urls"].filter((url): url is string => typeof url === "string" && url.length > 0)
      : [];
    const sha256 = typeof assetRecord["sha256"] === "string" ? assetRecord["sha256"].toLowerCase() : "";
    if (assetRecord["urls"] === undefined) {
      // The current catalogue stores even small archives as parts. A single
      // part is the complete archive only when its number, size, and digest
      // prove that identity. Multipart reassembly is deliberately unsupported.
      const parts = assetRecord["parts"];
      const part = Array.isArray(parts) && parts.length === 1 && typeof parts[0] === "object" && parts[0] !== null
        ? parts[0] as Record<string, unknown>
        : undefined;
      const size = assetRecord["size_bytes"];
      const partUrls = part?.["urls"];
      if (
        part?.["number"] === 1 &&
        typeof part["sha256"] === "string" && part["sha256"].toLowerCase() === sha256 &&
        typeof size === "number" && Number.isSafeInteger(size) && size > 0 && part["size_bytes"] === size &&
        Array.isArray(partUrls) && partUrls.length > 0 &&
        partUrls.every((url): url is string => typeof url === "string" && url.trim().length > 0)
      ) {
        urls = partUrls;
      }
    }
    if (!archiveExt || urls.length === 0 || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`soldr-toolchain cargo-chef ${releaseTag} asset for ${target} is incomplete`);
    }
    return { filename, urls, sha256, archiveExt };
  }
  return null;
}

function prepareZipArchivePath(archivePath: string, archiveExt: ArchiveExt): string {
  if (archiveExt !== "whl") return archivePath;
  const zipPath = `${archivePath}.zip`;
  fs.copyFileSync(archivePath, zipPath);
  return zipPath;
}

export function releaseTreeExtractor(extension: ArchiveExt): string {
  return `setup-soldr-${extension}/1`;
}

export async function extractBinary(
  archivePath: string,
  archiveExt: ArchiveExt,
  binaryName: string,
  outDir: string,
): Promise<string> {
  fs.mkdirSync(outDir, { recursive: true });
  if (archiveExt === "zip" || archiveExt === "whl") {
    // Windows PowerShell's Expand-Archive rejects a valid ZIP payload when
    // its filename ends in .whl. tool-cache can fall back to that extractor
    // on self-hosted Windows runners, so give the verified wheel a .zip name.
    const zipPath = prepareZipArchivePath(archivePath, archiveExt);
    await tc.extractZip(zipPath, outDir);
  } else if (archiveExt === "tar.gz") {
    await tc.extractTar(archivePath, outDir, "xz");
  } else {
    // Extract tar.zst in-process so setup does not depend on zstd being installed
    // before soldr itself is available.
    await extractTarZst(archivePath, outDir);
  }
  const found = findFile(outDir, binaryName);
  if (!found) throw new Error(`downloaded archive did not contain ${binaryName}`);
  return found;
}

async function extractTarZst(archivePath: string, outDir: string): Promise<void> {
  const compressed = fs.readFileSync(archivePath);
  let decompressed: Uint8Array;
  try {
    decompressed = fzstd.decompress(compressed);
  } catch (err) {
    throw new Error(
      `failed to decompress ${path.basename(archivePath)} with embedded zstd: ${
        err instanceof Error ? err.message : String(err)
      }`, { cause: err },
    );
  }
  extractTarBuffer(decompressed, outDir);
}

const TAR_BLOCK_SIZE = 512;

function tarString(block: Uint8Array, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  let end = slice.indexOf(0);
  if (end < 0) end = slice.length;
  return Buffer.from(slice.subarray(0, end)).toString("utf8");
}

function tarOctal(block: Uint8Array, start: number, length: number): number {
  const raw = tarString(block, start, length).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed)) {
    throw new Error(`invalid tar octal field: ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (const byte of block) {
    if (byte !== 0) return false;
  }
  return true;
}

function tarEntryName(block: Uint8Array): string {
  const name = tarString(block, 0, 100);
  const prefix = tarString(block, 345, 155);
  return prefix ? `${prefix}/${name}` : name;
}

function safeTarDestination(outDir: string, entryName: string): string {
  const normalizedName = entryName.replace(/\\/g, "/");
  if (!normalizedName || path.isAbsolute(normalizedName)) {
    throw new Error(`unsafe tar entry path: ${JSON.stringify(entryName)}`);
  }
  const destination = path.resolve(outDir, normalizedName);
  const root = path.resolve(outDir);
  if (destination !== root && !destination.startsWith(`${root}${path.sep}`)) {
    throw new Error(`unsafe tar entry path: ${JSON.stringify(entryName)}`);
  }
  return destination;
}

function extractTarBuffer(tarData: Uint8Array, outDir: string): void {
  fs.mkdirSync(outDir, { recursive: true });
  let offset = 0;
  let pendingLongName: string | null = null;
  while (offset + TAR_BLOCK_SIZE <= tarData.length) {
    const header = tarData.subarray(offset, offset + TAR_BLOCK_SIZE);
    offset += TAR_BLOCK_SIZE;
    if (isZeroBlock(header)) break;

    const typeflag = String.fromCharCode(header[156] ?? 0);
    const size = tarOctal(header, 124, 12);
    const dataStart = offset;
    const dataEnd = dataStart + size;
    if (dataEnd > tarData.length) {
      throw new Error("truncated tar archive");
    }
    const data = tarData.subarray(dataStart, dataEnd);
    offset += Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;

    if (typeflag === "L") {
      pendingLongName = Buffer.from(data).toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (typeflag === "x" || typeflag === "g") {
      continue;
    }

    const entryName = pendingLongName ?? tarEntryName(header);
    pendingLongName = null;
    if (!entryName) continue;

    const destination = safeTarDestination(outDir, entryName);
    if (typeflag === "5") {
      fs.mkdirSync(destination, { recursive: true });
      continue;
    }
    if (typeflag !== "0" && typeflag !== "\0") {
      continue;
    }

    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, Buffer.from(data));
    if (process.platform !== "win32") {
      const mode = tarOctal(header, 100, 8);
      if (mode > 0) fs.chmodSync(destination, mode);
    }
  }
}

export function findFile(root: string, name: string): string | null {
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name === name) return p;
      if (e.isDirectory()) stack.push(p);
    }
  }
  return null;
}

function platformBinarySuffix(binaryName: string): string {
  return binaryName.endsWith(".exe") ? ".exe" : "";
}

function bundledReleasePayloadNames(binaryName: string): string[] {
  const suffix = platformBinarySuffix(binaryName);
  return [
    `zccache${suffix}`,
    `zccache-soldr${suffix}`,
    `zccache-daemon${suffix}`,
    `zccache-fp${suffix}`,
    `soldr-daemon${suffix}`,
    `soldr-shim${suffix}`,
    `crgx${suffix}`,
    `cargo-chef${suffix}`,
    `soldr-clang-shim${suffix}`,
    "manifest.json",
  ];
}

function bundledZccacheBinaryNames(binaryName: string): string[] {
  const suffix = platformBinarySuffix(binaryName);
  return [`zccache${suffix}`, `zccache-daemon${suffix}`, `zccache-fp${suffix}`];
}

function hasBundledZccachePayload(installDir: string, binaryName: string): boolean {
  return bundledZccacheBinaryNames(binaryName).every((name) =>
    fs.existsSync(path.join(installDir, name)),
  );
}

function embeddedZccacheBinaryNames(binaryName: string): string[] {
  const suffix = platformBinarySuffix(binaryName);
  return [`soldr-daemon${suffix}`, `soldr-shim${suffix}`];
}

function hasEmbeddedZccachePayload(installDir: string, binaryName: string): boolean {
  return embeddedZccacheBinaryNames(binaryName).every((name) =>
    fs.existsSync(path.join(installDir, name)),
  );
}

function hasMulticallRuntimePayload(installDir: string, binaryName: string): boolean {
  const suffix = platformBinarySuffix(binaryName);
  return fs.existsSync(path.join(installDir, `soldr-daemon${suffix}`));
}

function hasBundledCargoChefPayload(installDir: string, binaryName: string): boolean {
  const suffix = platformBinarySuffix(binaryName);
  return fs.existsSync(path.join(installDir, `cargo-chef${suffix}`));
}

// Sidecar-based soldr releases from 0.7.66 through 0.8.0 ship
// `soldr-clang-shim`, and their blessed `soldr build` surface requires it
// next to the running executable. Soldr 0.8.1+ folds clang/toolchain/zccache
// shims into the main multicall binary, so those releases deliberately omit
// this sidecar.
function hasBundledClangShimPayload(installDir: string, binaryName: string): boolean {
  const suffix = platformBinarySuffix(binaryName);
  return fs.existsSync(path.join(installDir, `soldr-clang-shim${suffix}`));
}

function hasRequiredReleasePayload(
  installDir: string,
  binaryName: string,
  resolvedVersion: string,
  requireBundledCargoChef = true,
): boolean {
  const usesMulticallRuntime = versionAtLeast(resolvedVersion, "0.8.1");
  const needsEmbeddedZccachePayload = versionAtLeast(resolvedVersion, "0.7.103");
  const needsCargoChef = versionAtLeast(resolvedVersion, "0.7.43");
  const needsLegacyClangShim =
    versionAtLeast(resolvedVersion, "0.7.66") && !usesMulticallRuntime;

  const hasRuntimePayload = usesMulticallRuntime
    ? hasMulticallRuntimePayload(installDir, binaryName)
    : needsEmbeddedZccachePayload
      ? hasEmbeddedZccachePayload(installDir, binaryName)
      : hasBundledZccachePayload(installDir, binaryName);

  return (
    hasRuntimePayload &&
    (!needsCargoChef || !requireBundledCargoChef || hasBundledCargoChefPayload(installDir, binaryName)) &&
    (!needsLegacyClangShim || hasBundledClangShimPayload(installDir, binaryName))
  );
}

function ensureMulticallRuntimeAlias(installDir: string, binaryName: string): string {
  const suffix = platformBinarySuffix(binaryName);
  const source = path.join(installDir, binaryName);
  const destination = path.join(installDir, `soldr-daemon${suffix}`);
  try {
    fs.rmSync(destination, { force: true });
  } catch {
    // The following link/copy reports the actionable failure.
  }
  try {
    fs.linkSync(source, destination);
  } catch {
    fs.copyFileSync(source, destination);
  }
  if (process.platform !== "win32") fs.chmodSync(destination, 0o755);
  return path.basename(destination);
}

function exportBundledCargoChefIfPresent(installDir: string, binaryName: string): void {
  if (hasBundledCargoChefPayload(installDir, binaryName)) {
    core.exportVariable("SOLDR_CARGO_CHEF_LOCAL_DIR", installDir);
  }
}

function clearBundledReleasePayload(installDir: string, binaryName: string): void {
  for (const name of bundledReleasePayloadNames(binaryName)) {
    try {
      fs.rmSync(path.join(installDir, name), { force: true });
    } catch {
      // best effort stale-payload cleanup
    }
  }
}

function copyBundledReleasePayload(
  extractDir: string,
  installDir: string,
  binaryName: string,
): string[] {
  const copied: string[] = [];
  for (const name of bundledReleasePayloadNames(binaryName)) {
    const source = findFile(extractDir, name);
    if (!source) continue;
    const destination = path.join(installDir, name);
    fs.copyFileSync(source, destination);
    if (name !== "manifest.json" && process.platform !== "win32") {
      fs.chmodSync(destination, 0o755);
    }
    copied.push(name);
  }
  return copied;
}

async function buildFromSource(opts: {
  repo: string;
  ref: string;
  commitSha: string;
  installDir: string;
  target: string;
  binaryName: string;
  githubToken: string;
  bootstrapSoldr: string;
  log: (msg: string) => void;
}): Promise<string> {
  const { repo, ref, commitSha, installDir, target, binaryName, githubToken, bootstrapSoldr, log } = opts;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-source-"));
  try {
    const archivePath = path.join(tmp, "source.zip");
    const sourceRoot = path.join(tmp, "source");
    log(`Downloading soldr source from ${repo}@${ref} (${commitSha})`);
    const archiveUrl = githubApiUrl(`repos/${repo}/zipball/${commitSha}`);
    await downloadWithHeaders(archiveUrl, archivePath, requestHeaders(githubToken));
    fs.mkdirSync(sourceRoot, { recursive: true });
    await tc.extractZip(archivePath, sourceRoot);
    const dirs = fs.readdirSync(sourceRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
    if (dirs.length !== 1) {
      throw new Error("source archive did not contain exactly one repository root");
    }
    const repoRoot = path.join(sourceRoot, (dirs[0] as fs.Dirent).name);
    const buildEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) buildEnv[k] = v;
    }
    buildEnv["CARGO_TERM_COLOR"] = buildEnv["CARGO_TERM_COLOR"] ?? "always";
    // The intermediate compiler must not start a persistent broker that a
    // different requested Soldr image inherits later in this action.
    buildEnv["SOLDR_RUSTC_WRAPPER"] = "none";
    buildEnv["SOLDR_BROKER_AUTOSPAWN"] = "0";
    buildEnv["SOLDR_NO_GLOBAL_DELEGATION"] = "1";
    buildEnv["SOLDR_AS"] = "";
    log(`Building soldr from source ref ${ref} (${commitSha})`);
    // #389: streamExec prefixes each `Compiling foo` line so the
    // forensic log shows where the soldr build wall-clock went.
    await streamExec(
      bootstrapSoldr,
      ["--no-cache", "cargo", "build", "--locked", "--bin", "soldr", "--target", target],
      { cwd: repoRoot, env: buildEnv },
    );
    const builtBinary = path.join(repoRoot, "target", target, "debug", binaryName);
    if (!fs.existsSync(builtBinary)) {
      throw new Error(`built soldr binary not found at ${builtBinary}`);
    }
    clearBundledReleasePayload(installDir, binaryName);
    const destination = path.join(installDir, binaryName);
    fs.copyFileSync(builtBinary, destination);
    if (process.platform !== "win32") {
      fs.chmodSync(destination, 0o755);
    }
    writeSourceMetadata(sourceMetadataPath(installDir), {
      repo,
      ref,
      commit_sha: commitSha,
      target,
      binary_name: binaryName,
    });
    try {
      fs.rmSync(releaseInstallMetadataPath(installDir), { force: true });
    } catch {
      // best effort stale release-metadata cleanup
    }
    return destination;
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
}

/**
 * What cargo-chef a source build should carry, or null when there is nothing to do.
 *
 * A release bundle ships cargo-chef beside the binary; a build from local source
 * produces a bare binary. Without it, `soldr cook` falls back to an
 * *unauthenticated* GitHub-Releases fetch for cargo-chef from a repository it has
 * no token for -- which a shared runner IP routinely gets a 403 for
 * (setup-soldr#703). The pure decision lives here so it is testable.
 */
export function cargoChefForSourceBuild(version: string | null, hasPayload: boolean): string | null {
  if (hasPayload || !version) return null;
  return bundledCargoChefVersionForSoldr(version);
}

/**
 * Give a source build the cargo-chef its release bundle would have carried,
 * installed from the authenticated toolchain catalogue, and point soldr at it via
 * SOLDR_CARGO_CHEF_LOCAL_DIR so `soldr cook` needs no network.
 *
 * Best effort on purpose: a job that cannot install it should still be able to
 * cook the slow way rather than fail at setup.
 */
async function provideCargoChefForSourceBuild(opts: {
  installDir: string;
  target: string;
  binaryName: string;
  version: string | null;
  log: (msg: string) => void;
}): Promise<void> {
  const { installDir, target, binaryName, version, log } = opts;
  const wanted = cargoChefForSourceBuild(version, hasBundledCargoChefPayload(installDir, binaryName));
  if (wanted === null) {
    if (version === null) log("source build: soldr version unknown; leaving cargo-chef resolution to soldr");
    return;
  }
  try {
    await installCargoChefSupport({ version: wanted, target, installDir, binaryName, log });
    exportBundledCargoChefIfPresent(installDir, binaryName);
    log(`source build: installed cargo-chef ${wanted} locally so \`soldr cook\` needs no GitHub fetch`);
  } catch (error) {
    log(
      `source build: cargo-chef ${wanted} install failed, cook will fetch it instead: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function buildFromLocalSource(opts: {
  sourcePath: string;
  sourceIdentity: string;
  installDir: string;
  target: string;
  binaryName: string;
  bootstrapSoldr: string;
  log: (msg: string) => void;
}): Promise<string> {
  const { sourcePath, sourceIdentity, installDir, target, binaryName, bootstrapSoldr, log } = opts;
  const buildEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) buildEnv[key] = value;
  }
  buildEnv["CARGO_TERM_COLOR"] = buildEnv["CARGO_TERM_COLOR"] ?? "always";
  // Keep the bootstrap's broker out of the requested source version's run.
  buildEnv["SOLDR_RUSTC_WRAPPER"] = "none";
  buildEnv["SOLDR_BROKER_AUTOSPAWN"] = "0";
  buildEnv["SOLDR_NO_GLOBAL_DELEGATION"] = "1";
  buildEnv["SOLDR_AS"] = "";
  const cargoTargetDir = path.join(os.tmpdir(), "setup-soldr-source-build", sourceIdentity);
  fs.mkdirSync(cargoTargetDir, { recursive: true });
  buildEnv["CARGO_TARGET_DIR"] = cargoTargetDir;

  log(`Building soldr from local source ${sourcePath} (${sourceIdentity})`);
  await streamExec(
    bootstrapSoldr,
    ["--no-cache", "cargo", "build", "--locked", "--bin", "soldr", "--target", target],
    { cwd: sourcePath, env: buildEnv },
  );
  const builtBinary = path.join(cargoTargetDir, target, "debug", binaryName);
  if (!fs.existsSync(builtBinary)) {
    throw new Error(`built soldr binary not found at ${builtBinary}`);
  }

  clearBundledReleasePayload(installDir, binaryName);
  const destination = path.join(installDir, binaryName);
  fs.copyFileSync(builtBinary, destination);
  if (process.platform !== "win32") fs.chmodSync(destination, 0o755);
  writeSourceMetadata(sourceMetadataPath(installDir), {
    repo: "local",
    ref: "working-tree",
    commit_sha: sourceIdentity,
    target,
    binary_name: binaryName,
  });
  try {
    fs.rmSync(releaseInstallMetadataPath(installDir), { force: true });
  } catch {
    // best effort stale release-metadata cleanup
  }
  return destination;
}

export const DOWNLOAD_ATTEMPTS = 7;
// Maximum cumulative backoff, excluding time spent in the unchanged requests.
// Six doubling delays total 180s at maximum jitter (144s at minimum jitter).
export const DOWNLOAD_RETRY_BUDGET_MS = 180_000;
const DOWNLOAD_RETRY_DELAY_MS = DOWNLOAD_RETRY_BUDGET_MS / (2 ** (DOWNLOAD_ATTEMPTS - 1) - 1);

// Wall-clock cap for one URL, requests and backoff together, and for one
// request inside it, so a real outage fails in minutes and a hung socket is
// abandoned while there is still time to retry (setup-soldr#668).
export const DOWNLOAD_TOTAL_MS = 360_000;
const DOWNLOAD_ATTEMPT_TIMEOUT_MS = 180_000;
const MIRROR_TRANSFER_TIMEOUT_MS = 60_000;
const METADATA_ATTEMPTS = 5;
const METADATA_RETRY_DELAY_MS = 2_000;
const METADATA_TOTAL_MS = 90_000;
const METADATA_ATTEMPT_TIMEOUT_MS = 30_000;

export interface RetryOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (delayMs: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  totalMs?: number;
  attemptTimeoutMs?: number;
}

/** `Retry-After` in milliseconds: delta-seconds or an HTTP date. */
function retryAfterMs(response: Response, now: number): number | undefined {
  const value = response.headers.get("Retry-After")?.trim();
  if (!value) return undefined;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}

function httpError(message: string, response: Response, now: number): Error {
  return Object.assign(new Error(message), { retryAfterMs: retryAfterMs(response, now) });
}

function requestedDelay(error: unknown): number | undefined {
  return (error as { retryAfterMs?: number } | undefined)?.retryAfterMs;
}

// A rate limit (429, or 403 naming a wait), a timeout or a server error.
function isTransientStatus(message: string, error: unknown): boolean {
  const code = Number(message.match(/HTTP\s+(\d{3})\b/)?.[1] ?? 0);
  return code >= 500 || code === 408 || code === 429 || (code === 403 && requestedDelay(error) !== undefined);
}

// Transient = the above, or a network-level failure (fetch threw or the body
// stream broke). Other 4xx (404, plain 403, ...) are permanent and fail fast.
export function isRetryableDownloadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("download failed for ")) return false;
  return message.includes(": network error: ") || isTransientStatus(message, error);
}

function isRetryableMetadataError(error: unknown): boolean {
  if (error instanceof TypeError || (error as Error | undefined)?.name === "TimeoutError") return true;
  return isTransientStatus(error instanceof Error ? error.message : String(error), error);
}

/** Jittered exponential backoff, never shorter than `Retry-After`, under one time cap. */
async function retryWithBackoff<T>(
  request: (timeoutMs: number) => Promise<T>,
  isRetryable: (error: unknown) => boolean,
  options: Required<Pick<RetryOptions, "attempts" | "delayMs" | "totalMs" | "attemptTimeoutMs">> & RetryOptions,
  report: (message: string) => void,
): Promise<T> {
  const { attempts, totalMs, attemptTimeoutMs } = options;
  const sleep = options.sleep ?? ((delay: number) => new Promise<void>(resolve => setTimeout(resolve, delay)));
  const now = options.now ?? Date.now;
  const deadline = now() + totalMs;
  let failed = 0;
  let lastError: unknown;
  const detail = (): string => lastError instanceof Error ? lastError.message : String(lastError);
  return retryReleaseRequest(() => request(Math.max(1, Math.min(attemptTimeoutMs, deadline - now()))), {
    attempts,
    delayMs: options.delayMs,
    backoffFactor: 2,
    isRetryable,
    onRetry: (attempt, error) => {
      failed = attempt;
      lastError = error;
    },
    sleep: async backoff => {
      // Downward jitter spreads concurrent runners without exceeding the backoff.
      const jittered = Math.floor(backoff * (0.8 + 0.2 * (options.random ?? Math.random)()));
      const delay = Math.max(jittered, requestedDelay(lastError) ?? 0);
      if (now() + delay >= deadline) {
        throw new Error(
          `release request gave up after ${failed} attempt${failed === 1 ? "" : "s"}: waiting ${Math.ceil(delay / 1000)}s ` +
            `would pass the ${totalMs / 1000}s time limit; the server or network is unavailable or rate limiting: ${detail()}`,
        );
      }
      report(`attempt ${failed}/${attempts} failed (${detail()}); retrying in ${delay}ms`);
      await sleep(delay);
    },
  });
}

export async function retryMetadataRequest<T>(
  request: (timeoutMs: number) => Promise<T>,
  retry: RetryOptions = {},
): Promise<T> {
  return retryWithBackoff(request, isRetryableMetadataError, {
    attempts: METADATA_ATTEMPTS,
    delayMs: METADATA_RETRY_DELAY_MS,
    totalMs: METADATA_TOTAL_MS,
    attemptTimeoutMs: METADATA_ATTEMPT_TIMEOUT_MS,
    ...retry,
  }, message => core.info(`release lookup ${message}`));
}

// A fetch error can include a signed URL in its message or its cause.
// Preserve the retry classification without exposing either on private downloads.
function downloadNetworkError(source: string, privateSource: boolean, error: unknown): Error {
  const prefix = `download failed for ${source}: network error: `;
  if (privateSource) return new Error(prefix + "request failed");
  return new Error(prefix + (error instanceof Error ? error.message : String(error)), { cause: error });
}

async function downloadOnce(url: string, dest: string, headers: Record<string, string>, signal: AbortSignal, now: number, privateSource = false, progress?: () => void): Promise<void> {
  const source = privateSource ? "soldr override" : url;
  // Never leave (or reuse) a stale/partial file from a previous attempt.
  fs.rmSync(dest, { force: true });
  let buffer: Buffer;
  try {
    const response = await fetch(url, { headers, signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw httpError(`download failed for ${source}: HTTP ${response.status}`, response, now);
    }
    if (progress) {
      const monitored = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          if (chunk.byteLength) progress();
          controller.enqueue(chunk);
        },
      }), { signal });
      buffer = Buffer.from(await new Response(monitored).arrayBuffer());
    } else {
      buffer = Buffer.from(await response.arrayBuffer());
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("download failed for ")) throw error;
    throw downloadNetworkError(source, privateSource, error);
  }
  signal.throwIfAborted();
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buffer);
}

export async function downloadWithHeaders(
  url: string,
  dest: string,
  headers: Record<string, string>,
  retry: RetryOptions & { privateSource?: boolean } = {},
  signal?: AbortSignal,
  progress?: () => void,
): Promise<void> {
  // Manual fetch (not tc.downloadTool) for header parity with the Python
  // implementation. Transient GitHub CDN failures are retried with a bounded
  // delay; integrity (SHA-256 / trust mode) is checked by callers afterwards
  // against the final, fully re-downloaded file. A caller's signal means one
  // bounded optional attempt (a mirror), never a retry.
  await retryWithBackoff(
    timeoutMs => downloadOnce(url, dest, headers, signal ?? AbortSignal.timeout(timeoutMs), (retry.now ?? Date.now)(), retry.privateSource, progress),
    isRetryableDownloadError,
    {
      delayMs: DOWNLOAD_RETRY_DELAY_MS,
      totalMs: DOWNLOAD_TOTAL_MS,
      attemptTimeoutMs: DOWNLOAD_ATTEMPT_TIMEOUT_MS,
      ...retry,
      attempts: signal ? 1 : retry.attempts ?? DOWNLOAD_ATTEMPTS,
    },
    message => core.warning(`download ${message}`),
  );
}

/**
 * Fetch the release archive. A run with a token asks the REST asset endpoint,
 * which is authenticated traffic and therefore unaffected by the anonymous
 * release-download outages of 2026-11-09 (obs-rust/obs-studio#4209). The
 * anonymous `releases/download` url stays the fallback for a client that
 * cannot use the API — local runs without a token, and a proxy in front of
 * `GITHUB_API_URL` that serves metadata but not asset bytes.
 */
async function downloadReleaseArchive(
  asset: InstallAsset,
  archivePath: string,
  githubToken: string,
  log: (message: string) => void,
  retry?: Parameters<typeof downloadWithHeaders>[3],
): Promise<void> {
  if (githubToken.trim() && asset.apiUrl) {
    try {
      await downloadWithHeaders(asset.apiUrl, archivePath, requestHeaders(githubToken, RELEASE_ASSET_ACCEPT), retry);
      return;
    } catch (error) {
      // A transient failure stays transient: the caller's PyPI fallback owns
      // that budget, and the anonymous url fails with it during an outage. A
      // rate limit is the API's own, so the public url is still worth trying.
      if (isRetryableDownloadError(error) && !/HTTP 429\b/.test(String(error))) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      log(`Release asset API unavailable for ${asset.name} (${detail}); using the public release url`);
    }
  }
  await downloadWithHeaders(asset.url, archivePath, requestHeaders(githubToken), retry);
}

/** Download the primary archive, or an exact official wheel after a transient outage. */
export function forgeNodeCacheRoot(env: NodeJS.ProcessEnv): string | undefined {
  if (env["FORGE_NODE_CACHE"] !== "1") return undefined;
  const root = env["SOLDR_CACHE_DIR"]?.trim();
  if (root && path.isAbsolute(root)) {
    return path.join(root, "setup-soldr");
  }
  const mounted = forgeNodeMount("SOLDR_CACHE_DIR", env);
  if (mounted) {
    return path.join(mounted, "setup-soldr");
  }
}

function pinnedReleaseAsset(root: string, repo: string, tag: string, target: string): InstallAsset | null {
  for (const archiveExt of ["tar.zst", "tar.gz", "zip"] as const) {
    const name = `soldr-${tag}-${target}.${archiveExt}`;
    const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${name}`;
    const expectedSha256 = releaseDigest(root, url);
    if (expectedSha256) return { name, url, archiveExt, expectedSha256, source: "github-release" };
  }
  return null;
}

// The release API can redirect through a repository rename and then to a
// signed asset URL. Never forward the token across origins or restore it
// later in the redirect chain. Keep signed URLs out of retry diagnostics.
async function fetchDevSidecar(url: string, token: string, signal: AbortSignal): Promise<Buffer> {
  let current = new URL(url);
  for (let redirects = 0; redirects <= 5; redirects++) {
    let response: Response;
    try {
      response = await fetch(current.href, {
        headers: requestHeaders(token, RELEASE_ASSET_ACCEPT), signal, redirect: "manual",
      });
    } catch (error) {
      throw new TypeError(signal.aborted ? "sidecar request timed out" : "sidecar network failure", { cause: error });
    }
    if (response.status === 200) {
      try {
        return Buffer.from(await response.arrayBuffer());
      } catch (error) {
        throw new TypeError("sidecar response interrupted", { cause: error });
      }
    }
    await response.body?.cancel().catch(() => {});
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      throw httpError(`sidecar HTTP ${response.status}`, response, Date.now());
    }
    const next = URL.parse(location, current.href);
    if (!next || next.username || next.password || (next.origin !== current.origin && next.protocol !== "https:")) {
      throw new Error("unsafe sidecar redirect");
    }
    if (next.origin !== current.origin) token = "";
    current = next;
  }
  throw new Error("too many sidecar redirects");
}

async function devReleaseChecksum(
  repo: string, tag: string, filename: string, release: Record<string, unknown>, token: string,
  retry: RetryOptions = {},
): Promise<string> {
  const name = `${filename}.sha256`;
  const assets = release["assets"];
  const entry = Array.isArray(assets) ? assets.find(asset => asset?.name === name) : undefined;
  // Construct both destinations ourselves, never from payload-provided URLs.
  const api = token.trim() ? releaseAssetApiUrl(repo, entry?.id) : undefined;
  const browser = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${name}`;
  let attempt = 0;
  const content = await retryMetadataRequest(timeoutMs => {
    const signal = AbortSignal.timeout(timeoutMs);
    if (api && ++attempt % 2 === 1) return fetchDevSidecar(api, token, signal);
    return fetchDevSidecar(browser, "", signal);
  }, { attempts: 3, delayMs: 500, attemptTimeoutMs: 15_000, totalMs: 45_000, ...retry });
  // Verification is outside the retry boundary. A bad response must not be
  // replaced by another source even if the alternate has a valid checksum.
  const digest = parseAssetDigest(entry?.digest);
  if (digest && createHash("sha256").update(content).digest("hex") !== digest) {
    throw new Error("sidecar content does not match its published SHA-256 digest");
  }
  const checksum = parseSha256Sidecar(content.toString("utf8"), filename);
  if (!checksum) throw new Error("missing or inconsistent SHA-256 sidecar (no matching archive)");
  return checksum;
}

async function releaseChecksum(repo: string, tag: string, filename: string): Promise<string | undefined> {
  const manifest = `soldr-${tag}-SHA256SUMS.txt`;
  const url = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${manifest}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (response.ok) {
      return parseSha256Sidecar(await response.text(), filename);
    }
  } catch {
    // Older releases may lack a checksum manifest. Download normally in that case.
  }
}

export function restoreNodeArchive(cached: string, destination: string, digest: string): boolean {
  try {
    if (!fs.lstatSync(cached).isFile()) return false;
    fs.copyFileSync(cached, destination, fs.constants.COPYFILE_EXCL);
    // Verify the private copy that extraction will actually consume.
    verifyDownloadedAsset(destination, digest);
    return true;
  } catch {
    return false;
  }
}

export function publishNodeArchive(source: string, cached: string): void {
  const parent = path.dirname(cached);
  let staging: string | undefined;
  try {
    fs.mkdirSync(parent, { recursive: true });
    staging = fs.mkdtempSync(path.join(parent, ".pending-"));
    const temporary = path.join(staging, "archive");
    fs.copyFileSync(source, temporary);
    fs.renameSync(temporary, cached);
  } catch {
    // A full or unavailable node cache must leave the normal install usable.
  } finally {
    if (staging) {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

export async function downloadReleaseAsset(opts: {
  asset: InstallAsset | null;
  version: string;
  target: string;
  repo: string;
  directory: string;
  githubToken: string;
  log: (message: string) => void;
  retry?: Parameters<typeof downloadWithHeaders>[3];
  budget?: OptionalAttemptBudget;
  env?: NodeJS.ProcessEnv;
  nodeCacheRoot?: string;
}): Promise<{ asset: InstallAsset; archivePath: string }> {
  const { version, target, repo, directory, githubToken, log, retry } = opts;
  const env = opts.env ?? process.env;
  const nodeRoot = opts.nodeCacheRoot ?? forgeNodeCacheRoot(env);
  let githubFailure: unknown = new Error(`no release asset found for target ${target} in ${repo}`);
  if (opts.asset) {
    const archivePath = path.join(directory, opts.asset.name);
    try {
      const asset = opts.asset;
      const digest = asset.expectedSha256;
      const cached = nodeRoot && version && digest && /^[a-f0-9]{64}$/.test(digest)
        ? path.join(nodeRoot, "release-archives", digest)
        : undefined;
      if (cached && digest && restoreNodeArchive(cached, archivePath, digest)) {
        log(`Forge node cache hit: ${asset.name}`);
        log("soldr source: github-release");
        return { asset, archivePath };
      }
      log(`Downloading ${asset.name}`);
      // #717: a mirror attempt carries no GitHub token, is not retried (a dead
      // mirror must not burn the backoff budget) and is digest-verified before
      // it is accepted; failure falls back to the direct URL once.
      await withMirror(asset.url, env, async (url, viaMirror, signal, progress) => {
        const started = performance.now();
        if (viaMirror) {
          await downloadWithHeaders(url, archivePath, { "User-Agent": "setup-soldr-action" }, { ...retry, attempts: 1 }, signal, progress);
        } else if (isGitHubAssetUrl(url)) {
          await downloadReleaseArchive(asset, archivePath, githubToken, log, retry);
        } else {
          await downloadWithHeaders(url, archivePath, { "User-Agent": "setup-soldr-action" }, retry);
        }
        verifyDownloadedAsset(archivePath, asset.expectedSha256);
        log(`Verified release archive from ${viaMirror ? "mirror" : "origin"} in ${Math.round(performance.now() - started)}ms`);
      }, log, opts.budget, MIRROR_TRANSFER_TIMEOUT_MS);
      if (cached) publishNodeArchive(archivePath, cached);
      log("soldr source: github-release");
      return { asset: opts.asset, archivePath };
    } catch (error) {
      // Integrity failures and all 4xx remain fatal; only an exhausted transient
      // download failure may switch source.
      if (!isRetryableDownloadError(error)) throw error;
      githubFailure = error;
    }
  }
  const githubReason = githubFailure instanceof Error ? githubFailure.message : String(githubFailure);
  try {
    if (!canUseOfficialPypiFallback(repo, version)) {
      throw new Error(`PyPI fallback is supported only for known wheel-compatible official releases (${repo}@${version})`);
    }
    log(`GitHub release unavailable (${githubReason}); resolving the exact ${version} PyPI wheel`);
    const metadata = await fetchPypiRelease(version);
    const info = metadata["info"] as Record<string, unknown> | undefined;
    if (info?.["version"] !== normalizeVersion(version)) {
      throw new Error(`PyPI metadata version ${String(info?.["version"])} does not match requested ${normalizeVersion(version)}`);
    }
    const asset = selectPypiWheel(metadata, target, version);
    if (!asset) throw new Error(`no exact PyPI wheel found for target ${target} at ${version}`);
    const archivePath = path.join(directory, asset.name);
    await downloadWithHeaders(asset.url, archivePath, {}, retry);
    verifyDownloadedAsset(archivePath, asset.expectedSha256);
    log("soldr source: pypi-fallback");
    return { asset, archivePath };
  } catch (error) {
    const pypiReason = error instanceof Error ? error.message : String(error);
    throw new Error(`soldr ${version} download failed; github-release: ${githubReason}; pypi-fallback: ${pypiReason}`, { cause: error });
  }
}

function fileSha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function verifyDownloadedAsset(filePath: string, expectedSha256?: string): void {
  if (!expectedSha256) return;
  const actual = fileSha256(filePath);
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch for ${path.basename(filePath)}: expected ${expectedSha256}, got ${actual}`,
    );
  }
}

async function installCargoChefSupport(opts: {
  version: string;
  target: string;
  installDir: string;
  binaryName: string;
  log: (message: string) => void;
}): Promise<string> {
  const { version, target, installDir, binaryName, log } = opts;
  // Resolved through the soldr toolchain redirect manifest with per-origin
  // failover; never a hard-coded Pages origin (see soldr-toolchain-origins.cjs).
  const { payload: catalog } = await fetchToolchainJson("cargo-chef/manifest.json", {
    env: process.env,
    log,
  });
  const asset = selectToolchainSupportAsset(catalog, version, target);
  if (!asset) {
    throw new Error(`soldr-toolchain has no cargo-chef ${version} support asset for ${target}`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-cargo-chef-"));
  const cargoChefName = `cargo-chef${platformBinarySuffix(binaryName)}`;
  const failures: string[] = [];
  try {
    for (const [index, url] of asset.urls.entries()) {
      const archivePath = path.join(tmp, `${index}-${asset.filename}`);
      const extractDir = path.join(tmp, `extract-${index}`);
      try {
        log(`Downloading cargo-chef ${version} support for ${target}`);
        await downloadWithHeaders(url, archivePath, {});
        verifyDownloadedAsset(archivePath, asset.sha256);
        const source = await extractBinary(archivePath, asset.archiveExt, cargoChefName, extractDir);
        const destination = path.join(installDir, cargoChefName);
        fs.copyFileSync(source, destination);
        if (process.platform !== "win32") fs.chmodSync(destination, 0o755);
        return cargoChefName;
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
  throw new Error(`failed to install cargo-chef ${version} support for ${target}: ${failures.join("; ")}`);
}

export async function ensureSoldr(opts: {
  resolveResult: ResolveResult;
  githubToken: string;
  bootstrapSoldr?: string;
  getBootstrapSoldr?: () => Promise<string>;
  nodeCacheRoot?: string;
  budget?: OptionalAttemptBudget;
}): Promise<void> {
  const logger = createLogger(process.env);
  const log = (msg: string): void => logger.log(msg);
  const { resolveResult, githubToken } = opts;

  const installDir = path.dirname(resolveResult.soldrPath);
  fs.mkdirSync(installDir, { recursive: true });
  const { target, binaryName } = detectTarget();
  const binaryPath = path.join(installDir, binaryName);
  const requestedRef = resolveResult.soldrRef.trim();
  const requestedVersion = resolveResult.soldrVersionRequested.trim();
  const repo = resolveResult.soldrRepo.trim() || "zackees/soldr";
  const sourcePath = resolveResult.soldrSourcePath.trim();
  const sourceIdentity = resolveResult.soldrSourceIdentity.trim();

  if (sourcePath) {
    const localRepo = "local";
    if (
      sourceInstallMatches(
        installDir,
        localRepo,
        "working-tree",
        sourceIdentity,
        target,
        binaryName,
      )
    ) {
      const current = await installedVersion(binaryPath);
      if (current !== null) {
        clearBundledReleasePayload(installDir, binaryName);
        await provideCargoChefForSourceBuild({ installDir, target, binaryName, version: current, log });
        log(`Using cached soldr ${current} built from ${sourcePath} (${sourceIdentity})`);
        core.setOutput("installed_version", current);
        return;
      }
    }
    const bootstrapSoldr = opts.bootstrapSoldr ?? await opts.getBootstrapSoldr?.();
    if (!bootstrapSoldr) throw new Error("verified Soldr bootstrap required for source build");
    const builtPath = await buildFromLocalSource({
      bootstrapSoldr,
      sourcePath,
      sourceIdentity,
      installDir,
      target,
      binaryName,
      log,
    });
    const current = await installedVersion(builtPath);
    await provideCargoChefForSourceBuild({ installDir, target, binaryName, version: current, log });
    log(`Installed soldr ${current ?? sourceIdentity} from ${sourcePath} (${sourceIdentity}) at ${builtPath}`);
    core.setOutput("installed_version", current ?? sourceIdentity);
    return;
  }

  if (requestedRef) {
    if (requestedVersion) {
      log(`Ignoring requested release version ${JSON.stringify(requestedVersion)} because ref is set`);
    }
    const commitSha = await resolveRefCommitSha(repo, requestedRef, githubToken);
    if (sourceInstallMatches(installDir, repo, requestedRef, commitSha, target, binaryName)) {
      const current = await installedVersion(binaryPath);
      if (current !== null) {
        clearBundledReleasePayload(installDir, binaryName);
        log(`Using cached soldr ${current} built from ${repo}@${requestedRef} (${commitSha})`);
        core.setOutput("installed_version", current);
        return;
      }
    }
    const bootstrapSoldr = opts.bootstrapSoldr ?? await opts.getBootstrapSoldr?.();
    if (!bootstrapSoldr) throw new Error("verified Soldr bootstrap required for source build");
    const builtPath = await buildFromSource({
      bootstrapSoldr,
      repo,
      ref: requestedRef,
      commitSha,
      installDir,
      target,
      binaryName,
      githubToken,
      log,
    });
    const current = await installedVersion(builtPath);
    log(
      `Installed soldr ${current ?? requestedRef} from ${repo}@${requestedRef} (${commitSha}) at ${builtPath}`,
    );
    core.setOutput("installed_version", current ?? requestedRef);
    return;
  }

  if (resolveResult.soldrOverride) {
    await installSoldrOverride({
      override: resolveResult.soldrOverride, installDir, binaryName, binaryPath, target, log,
    });
    return;
  }

  // Release branch
  const resolvedVersion = resolveResult.soldrVersionResolved.trim() || requestedVersion;
  const devRelease = isDevReleaseTag(resolvedVersion);
  const nodeCacheRoot = opts.nodeCacheRoot ?? forgeNodeCacheRoot(process.env);
  const current = nodeCacheRoot ? null : await installedVersion(binaryPath, resolvedVersion);
  if (current !== null && resolvedVersion) {
    const matches = devRelease || normalizeVersion(current) === normalizeVersion(resolvedVersion);
    if (matches) {
      const installMetadata = loadReleaseInstallMetadata(installDir);
      const isPypiWheelInstall =
        installMetadata?.source === "pypi-wheel" &&
        installMetadata.target === target &&
        normalizeVersion(installMetadata.version ?? "") === normalizeVersion(resolvedVersion);
      const hasRequiredPayload = hasRequiredReleasePayload(
        installDir,
        binaryName,
        devRelease ? current : resolvedVersion,
        !isPypiWheelInstall || bundledCargoChefVersionForSoldr(resolvedVersion) !== null,
      );
      if (hasRequiredPayload) {
        exportBundledCargoChefIfPresent(installDir, binaryName);
        log(`Using cached soldr ${current} at ${binaryPath}`);
        core.setOutput("installed_version", devRelease ? resolvedVersion : current);
        return;
      }
      log(`Cached soldr ${current} is missing bundled release payload; refreshing`);
    }
    if (!matches) {
      log(`Cached soldr ${current} does not match requested release ${resolvedVersion}; refreshing`);
    }
  }

  log(`Resolving soldr release ${resolvedVersion || "(latest)"} from ${repo}`);
  const treeRoot = extractCacheRoot();
  // Cache tag-to-digest pins only for exact official releases.
  const pinRoot = treeRoot && !devRelease && /^(?:forge-ci|zackees)\/soldr$/i.test(repo) ? treeRoot : undefined;
  let tagName = resolvedVersion.startsWith("v") || devRelease ? resolvedVersion : `v${resolvedVersion}`;
  let releaseAsset = pinRoot && resolvedVersion ? pinnedReleaseAsset(pinRoot, repo, tagName, target) : null;
  if (!releaseAsset) {
    const preferDigest = Boolean(nodeCacheRoot || treeRoot);
    const release = await fetchRelease(repo, resolvedVersion, githubToken, target, preferDigest, opts.budget);
    tagName = typeof release["tag_name"] === "string" ? release["tag_name"] : resolvedVersion;
    if (resolvedVersion && normalizeVersion(tagName) !== normalizeVersion(resolvedVersion)) {
      throw new Error(`GitHub release version ${tagName} does not match requested ${resolvedVersion}`);
    }
    releaseAsset = selectReleaseAsset(release, target, preferDigest || devRelease, repo);
    if (devRelease && !releaseAsset) {
      throw new Error(`Soldr prerelease ${tagName} does not contain soldr-${target}.tar.zst`);
    }
    if (releaseAsset && tagName && (devRelease || (preferDigest && !releaseAsset.expectedSha256))) {
      const checksum = devRelease
        ? await devReleaseChecksum(repo, tagName, releaseAsset.name, release, githubToken)
        : await releaseChecksum(repo, tagName, releaseAsset.name);
      if (devRelease && (!checksum || (releaseAsset.expectedSha256 && releaseAsset.expectedSha256 !== checksum))) {
        throw new Error(`missing or inconsistent SHA-256 sidecar for ${releaseAsset.name} in ${tagName}`);
      }
      releaseAsset.expectedSha256 = checksum;
    }
  }
  let asset: InstallAsset;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-release-"));
  try {
    const fallback = path.join(tmp, "extract");
    const download = () => downloadReleaseAsset({
      asset: releaseAsset, version: tagName, target, repo,
      directory: tmp, githubToken, log: core.info, nodeCacheRoot, budget: opts.budget,
    });
    const install = async (selected: InstallAsset, tree: string, fromCache = false): Promise<string[]> => {
      const sourceBinary = findFile(tree, binaryName);
      if (!sourceBinary) throw new Error(`downloaded archive did not contain ${binaryName}`);
      if (devRelease && !(await installedSoldrReleaseIsUsable(sourceBinary, tagName))) {
        throw new Error(`Soldr development build does not match ${tagName} or is missing its runtime payload`);
      }
      clearBundledReleasePayload(installDir, binaryName);
      fs.copyFileSync(sourceBinary, binaryPath);
      if (process.platform !== "win32") fs.chmodSync(binaryPath, 0o755);
      if (selected.source === "pypi-wheel") return [ensureMulticallRuntimeAlias(installDir, binaryName)];
      const copied = copyBundledReleasePayload(tree, installDir, binaryName);
      if (fromCache && copied.includes("manifest.json")) fs.chmodSync(path.join(installDir, "manifest.json"), 0o644);
      return copied;
    };
    let copied: string[] | undefined;
    let alternate: Awaited<ReturnType<typeof download>> | undefined;
    const switchedSource = new Error("release download switched source");
    if (treeRoot && releaseAsset?.expectedSha256) {
      const selected = releaseAsset;
      const sha256 = releaseAsset.expectedSha256;
      try {
        copied = await withExtractedTree({
          root: treeRoot, sha256, extractor: releaseTreeExtractor(selected.archiveExt), fallback, warn: core.warning,
          extract: async (dir) => {
            const downloaded = await download();
            if (downloaded.asset !== selected) {
              alternate = downloaded;
              throw switchedSource;
            }
            await extractBinary(downloaded.archivePath, selected.archiveExt, binaryName, dir);
          },
          use: async (tree, stamp) => {
            const installed = await install(selected, tree, Boolean(stamp));
            if (stamp && pinRoot && resolvedVersion) rememberReleaseDigest(pinRoot, selected.url, sha256);
            return installed;
          },
        });
      } catch (error) {
        if (error !== switchedSource) throw error;
      }
    }
    if (copied && releaseAsset) {
      asset = releaseAsset;
    } else {
      const downloaded = alternate ?? await download();
      asset = downloaded.asset;
      await extractBinary(downloaded.archivePath, asset.archiveExt, binaryName, fallback);
      copied = await install(asset, fallback);
    }
    const cargoChefVersion = asset.source === "pypi-wheel"
      ? bundledCargoChefVersionForSoldr(tagName)
      : null;
    if (cargoChefVersion) {
      copied.push(
        await installCargoChefSupport({
          version: cargoChefVersion,
          target,
          installDir,
          binaryName,
          log,
        }),
      );
    }
    if (copied.length > 0) {
      log(`Installed bundled soldr release payload: ${copied.join(", ")}`);
    }
    exportBundledCargoChefIfPresent(installDir, binaryName);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
  if (asset.source === "pypi-wheel") {
    const installed = await installedVersion(binaryPath);
    if (installed === null || normalizeVersion(installed) !== normalizeVersion(tagName)) {
      throw new Error(
        `installed PyPI wheel did not execute as exact soldr ${normalizeVersion(tagName)} ` +
        `(reported ${installed ?? "no valid version"})`,
      );
    }
    if (!hasRequiredReleasePayload(installDir, binaryName, tagName, true)) {
      throw new Error(`installed PyPI wheel is missing required runtime payload for soldr ${tagName}`);
    }
  }
  const metadataPath = sourceMetadataPath(installDir);
  if (fs.existsSync(metadataPath)) fs.unlinkSync(metadataPath);
  writeReleaseInstallMetadata(installDir, {
    source: asset.source,
    version: tagName,
    target,
    asset_name: asset.name,
  });
  if (devRelease) {
    log(`setup-soldr: verified dev release ${tagName} from ${repo} for ${target} (SHA-256 sidecar and build commit)`);
  }
  log(`Installed soldr ${tagName} at ${binaryPath}`);
  core.setOutput("installed_version", tagName);
}

/** Whether the override names the version the binary must report. */
function overrideVersionIsExplicit(override: SoldrOverride): boolean {
  return !override.version.startsWith("override-");
}

/**
 * gh-runner#930: install the job-env override archive. The sha256 is always
 * verified; an explicit version must match what the binary reports, so a
 * patched build can never pass for the release it is based on.
 */
export async function installSoldrOverride(opts: {
  override: SoldrOverride;
  installDir: string;
  binaryName: string;
  binaryPath: string;
  target: string;
  log: (message: string) => void;
  download?: typeof downloadWithHeaders;
  notice?: (message: string) => void;
  setOutput?: (name: string, value: string) => void;
}): Promise<string> {
  const { override, installDir, binaryName, binaryPath, target, log } = opts;
  const notice = opts.notice ?? ((message: string) => core.notice(message));
  const setOutput = opts.setOutput ?? ((name: string, value: string) => core.setOutput(name, value));
  const expectVersion = (reported: string): boolean =>
    !overrideVersionIsExplicit(override) || normalizeVersion(reported) === override.version;

  const metadata = loadReleaseInstallMetadata(installDir);
  if (
    metadata?.source === "override" &&
    metadata.sha256 === override.sha256 &&
    metadata.target === target &&
    fs.existsSync(binaryPath)
  ) {
    const current = await installedVersion(binaryPath);
    if (current !== null && expectVersion(current)) {
      exportBundledCargoChefIfPresent(installDir, binaryName);
      notice(`${overrideBanner(override, "reusing")} (reports ${displayVersion(current)})`);
      setOutput("installed_version", current);
      return current;
    }
  }

  notice(overrideBanner(override, "installing"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-override-"));
  try {
    const archivePath = path.join(tmp, override.name);
    if (override.localPath) {
      copyLocalOverride(override, archivePath);
    } else {
      // No mirror: the override URL is already the fleet's local cache.
      await (opts.download ?? downloadWithHeaders)(override.url, archivePath, { "User-Agent": "setup-soldr-action" }, { privateSource: true });
    }
    verifyDownloadedAsset(archivePath, override.sha256);
    const tree = path.join(tmp, "extract");
    await extractBinary(archivePath, override.archiveExt, binaryName, tree);
    const sourceBinary = findFile(tree, binaryName);
    if (!sourceBinary) throw new Error(`override archive did not contain ${binaryName}`);
    clearBundledReleasePayload(installDir, binaryName);
    fs.copyFileSync(sourceBinary, binaryPath);
    if (process.platform !== "win32") fs.chmodSync(binaryPath, 0o755);
    const copied = copyBundledReleasePayload(tree, installDir, binaryName);
    if (copied.length > 0) log(`Installed bundled override payload: ${copied.join(", ")}`);
    exportBundledCargoChefIfPresent(installDir, binaryName);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
  const installed = await installedVersion(binaryPath);
  if (installed === null || !expectVersion(installed)) {
    throw new Error(
      `SETUP_SOLDR_SOLDR_URL archive reports soldr ${installed ? displayVersion(installed) : "(no valid version)"}, ` +
        `expected ${override.version}`,
    );
  }
  const sourceMetadata = sourceMetadataPath(installDir);
  if (fs.existsSync(sourceMetadata)) fs.unlinkSync(sourceMetadata);
  writeReleaseInstallMetadata(installDir, {
    source: "override",
    version: override.version,
    target,
    asset_name: override.name,
    sha256: override.sha256,
  });
  notice(`setup-soldr: installed soldr ${displayVersion(installed)} (sha256=${override.sha256})`);
  setOutput("installed_version", installed);
  return installed;
}

export const _internal = {
  devReleaseChecksum,
  detectTarget,
  fetchRelease,
  installCargoChefSupport,
  downloadReleaseAsset,
  resolveRefCommitSha,
  probeReleaseWithoutApi,
  bundledReleasePayloadNames,
  bundledZccacheBinaryNames,
  bundledCargoChefVersionForSoldr,
  canUseOfficialPypiFallback,
  clearBundledReleasePayload,
  copyBundledReleasePayload,
  embeddedZccacheBinaryNames,
  ensureMulticallRuntimeAlias,
  extractTarBuffer,
  hasBundledCargoChefPayload,
  hasBundledClangShimPayload,
  hasBundledZccachePayload,
  hasEmbeddedZccachePayload,
  hasMulticallRuntimePayload,
  hasRequiredReleasePayload,
  prepareZipArchivePath,
  selectPypiWheel,
  selectReleaseAsset,
  selectToolchainSupportAsset,
  verifyDownloadedAsset,
  versionAtLeast,
};
