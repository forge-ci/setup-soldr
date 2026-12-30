// Job-env soldr override (gh-runner#930): install a locally built, patched
// soldr archive instead of the release this action would pick.
//
// Set as job (or runner) environment, so a runner fleet can swap the soldr
// every workflow installs without editing workflows:
//
//   SETUP_SOLDR_SOLDR_URL      http(s):// URL, file:// URL or absolute path of
//                              a release-layout archive (.tar.zst/.tar.gz/.zip)
//   SETUP_SOLDR_SOLDR_SHA256   its sha256 -- mandatory; a mismatch is fatal
//   SETUP_SOLDR_SOLDR_VERSION  optional label, e.g. 0.9.67+dell.0a6491f5abcd;
//                              the installed binary must report it exactly
//
// An explicit `ref` or `source-path` input still wins: those build soldr from
// source on purpose (soldr's own CI). Everything else -- the `version` input,
// `latest`, the pinned default -- is replaced, loudly.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const OVERRIDE_URL_ENV = "SETUP_SOLDR_SOLDR_URL";
export const OVERRIDE_SHA256_ENV = "SETUP_SOLDR_SOLDR_SHA256";
export const OVERRIDE_VERSION_ENV = "SETUP_SOLDR_SOLDR_VERSION";

export type OverrideArchiveExt = "tar.zst" | "tar.gz" | "zip";

export interface SoldrOverride {
  source?: "built-in patch" | "operator override";
  /** As given: an http(s) URL, a file:// URL or an absolute path. */
  url: string;
  /** Local file to copy instead of downloading, for file:// and paths. */
  localPath: string | null;
  sha256: string;
  /** The version the installed binary must report. */
  version: string;
  /** Archive file name, from the URL path. */
  name: string;
  archiveExt: OverrideArchiveExt;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
// Semver with optional build metadata: 0.9.67, 0.9.67+dell.0a6491f5abcd.
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function archiveExt(name: string): OverrideArchiveExt | null {
  if (name.endsWith(".tar.zst")) return "tar.zst";
  if (name.endsWith(".tar.gz")) return "tar.gz";
  if (name.endsWith(".zip")) return "zip";
  return null;
}

/**
 * The override requested by `env`, or null when none is. Throws when one is
 * requested but incomplete or malformed: a fleet that asked for a patched
 * soldr must never silently get the release one.
 */
export function parseSoldrOverride(env: NodeJS.ProcessEnv = process.env): SoldrOverride | null {
  const url = (env[OVERRIDE_URL_ENV] ?? "").trim();
  const sha256 = (env[OVERRIDE_SHA256_ENV] ?? "").trim().toLowerCase();
  const version = (env[OVERRIDE_VERSION_ENV] ?? "").trim();
  if (!url) {
    if (sha256 || version) {
      throw new Error(
        `${OVERRIDE_SHA256_ENV}/${OVERRIDE_VERSION_ENV} are set without ${OVERRIDE_URL_ENV}; ` +
          "set all of the override or none of it",
      );
    }
    return null;
  }
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`${OVERRIDE_URL_ENV} requires ${OVERRIDE_SHA256_ENV} (64 hex chars)`);
  }
  if (version && !VERSION_RE.test(version)) {
    throw new Error(`${OVERRIDE_VERSION_ENV} must be a semver version`);
  }
  let localPath: string | null = null;
  let pathname: string;
  if (url.startsWith("file://")) {
    localPath = fileURLToPath(url);
    pathname = localPath;
  } else if (/^https?:\/\//i.test(url)) {
    pathname = new URL(url).pathname;
  } else if (path.isAbsolute(url)) {
    localPath = url;
    pathname = url;
  } else {
    throw new Error(`${OVERRIDE_URL_ENV} must be an http(s):// or file:// URL or an absolute path`);
  }
  const name = path.posix.basename(pathname.replaceAll("\\", "/"));
  const ext = archiveExt(name);
  if (!ext) {
    throw new Error(`${OVERRIDE_URL_ENV} must name a .tar.zst, .tar.gz or .zip soldr archive`);
  }
  return {
    source: "operator override",
    url,
    localPath,
    sha256,
    version: version.replace(/^v/, "") || `override-${sha256.slice(0, 12)}`,
    name,
    archiveExt: ext,
  };
}

/** Keep arbitrary inputs and binary output out of Markdown and annotations. */
export function displayVersion(version: string): string {
  return version.length <= 96 && (VERSION_RE.test(version) || /^dev-[0-9a-f]{40}$/i.test(version))
    ? version : "unrecognized";
}

/** The one-line banner every override install prints. */
export function overrideBanner(override: SoldrOverride, action: "installing" | "reusing"): string {
  const description = override.source === "built-in patch" ? "built-in patch" : `SOLDR OVERRIDE (${OVERRIDE_URL_ENV})`;
  const label = override.version.startsWith("override-") ? "by digest" : displayVersion(override.version);
  return `setup-soldr: ${description} ${action} soldr ${label} sha256=${override.sha256}`;
}

/** Copy a local override archive to `destination`. */
export function copyLocalOverride(override: SoldrOverride, destination: string): void {
  if (!override.localPath) throw new Error("override is not a local file");
  try {
    fs.copyFileSync(override.localPath, destination);
  } catch {
    throw new Error("could not copy local soldr override archive");
  }
}
