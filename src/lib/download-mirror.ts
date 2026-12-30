// forge-ci/setup-soldr#717 (design: forge-ci/gh-runner#347; soldr side:
// forge-ci/soldr#4315). SOLDR_DOWNLOAD_MIRROR names a node-local cache for
// GitHub release-asset downloads. A github.com URL becomes
// `<mirror>/<host>/<path>`. Plain http is accepted only for private,
// loopback or link-local hosts. Integrity is unchanged: callers still verify
// their sha256 inside the attempt, and a mirror failure (including a failed
// digest check) falls back to the direct URL once unless
// SOLDR_DOWNLOAD_MIRROR_STRICT=1.

import * as core from "@actions/core";
import { OptionalAttemptBudget } from "./optional-attempt.js";

export const MIRROR_ENV = "SOLDR_DOWNLOAD_MIRROR";
const RUNNER_RELEASE_MIRROR_ENV = "FORGE_PUBLIC_RELEASE_MIRROR_URL";
export const MIRROR_STRICT_ENV = "SOLDR_DOWNLOAD_MIRROR_STRICT";

type Env = Record<string, string | undefined>;

const MIRRORED_HOSTS = new Set(["github.com"]);

function isPrivateHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (host.includes(":")) {
    return host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
  }
  return false;
}

/** The mirror from the input, else the environment; "" when unset. Throws on an invalid value. */
export function resolveDownloadMirror(input: string | undefined, env: Env): string {
  const raw = (input ?? "").trim() || (env[MIRROR_ENV] ?? "").trim();
  if (!raw) return "";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid ${MIRROR_ENV} / download-mirror value: not a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`invalid ${MIRROR_ENV} / download-mirror value: only http(s) is supported`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`invalid ${MIRROR_ENV} / download-mirror value: credentials, query and fragment are not allowed`);
  }
  if (url.protocol === "http:" && !isPrivateHost(url.hostname)) {
    throw new Error(`${MIRROR_ENV} / download-mirror: plain http is allowed only for private or link-local hosts (got ${url.hostname})`);
  }
  return raw.replace(/\/+$/, "");
}

export function isMirrorStrict(env: Env): boolean {
  return /^(1|true|yes|on)$/i.test((env[MIRROR_STRICT_ENV] ?? "").trim());
}

/** `<mirror>/<host>/<path>` for a github.com URL; any other URL, or no mirror, is returned as is. */
export function mirrorUrl(url: string, mirror: string): string {
  if (!mirror) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== "https:" || !MIRRORED_HOSTS.has(parsed.hostname)) return url;
  return `${mirror.replace(/\/+$/, "")}/${parsed.hostname}${parsed.pathname}${parsed.search}`;
}

function runnerReleaseMirror(url: string, env: Env): string {
  const candidate = env[RUNNER_RELEASE_MIRROR_ENV]?.trim();
  if (!candidate) return "";
  try {
    const release = new URL(url);
    if (
      release.origin !== "https://github.com" || release.username || release.password ||
      release.search || release.hash ||
      !/^\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+$/.test(release.pathname)
    ) return "";
    return resolveDownloadMirror(candidate, {});
  } catch {
    return "";
  }
}

/**
 * Run `attempt` against the mirror URL, then against the direct URL once if it
 * throws (unless strict). The attempt must verify integrity itself, so a
 * tampered mirror response fails here and is never accepted.
 */
export async function withMirror<T>(
  url: string,
  env: Env,
  attempt: (url: string, viaMirror: boolean, signal?: AbortSignal, progress?: () => void) => Promise<T>,
  warn: (message: string) => void = (m) => core.warning(m),
  budget = new OptionalAttemptBudget(),
  transferMaxMs?: number,
): Promise<T> {
  const mirror = resolveDownloadMirror("", env) || runnerReleaseMirror(url, env);
  const target = mirrorUrl(url, mirror);
  if (target === url) return attempt(url, false);
  if (isMirrorStrict(env)) return attempt(target, true);
  const result = await budget.run((signal, _, progress) => attempt(target, true, signal, progress), undefined, transferMaxMs);
  if (result.kind === "completed") return result.value;
  const detail = result.error instanceof Error ? result.error.message : String(result.error);
  const origin = new URL(target).origin;
  warn(`${MIRROR_ENV}: ${origin} failed (${detail.replaceAll(target, origin)}); trying the public URL`);
  return attempt(url, false);
}
