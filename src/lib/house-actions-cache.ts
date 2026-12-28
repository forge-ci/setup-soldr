import { createWriteStream } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as cache from "@actions/cache";
import * as core from "@actions/core";
import { getCacheServiceVersion } from "@actions/cache/lib/internal/config.js";
import * as cacheUtils from "@actions/cache/lib/internal/cacheUtils.js";
import { extractTar } from "@actions/cache/lib/internal/tar.js";
import { EnvKey, getEnv } from "./env.js";
import { restoreCache } from "./symlinked-workspace.js";

const lookupPath = "/twirp/github.actions.results.api.v1.CacheService/GetCacheEntryDownloadURL";
const delegatedPath = "/_soldr/actions/delegated/";
const rpcTimeoutMs = 10_000;
const downloadTimeoutMs = 120_000;

async function allowProxyRestore(): Promise<boolean> {
  if (!getEnv(EnvKey.GITHUB_EVENT_NAME)?.startsWith("pull_request")) return true;
  try {
    const payload = JSON.parse(await readFile(getEnv(EnvKey.GITHUB_EVENT_PATH) ?? "", "utf8")) as {
      pull_request?: { head?: { repo?: { full_name?: string; fork?: boolean } } };
    };
    const head = payload.pull_request?.head?.repo;
    return Boolean(head?.full_name && head.full_name === getEnv(EnvKey.GITHUB_REPOSITORY) && head.fork === false);
  } catch {
    return false;
  }
}

function httpsOrigin(value: string | undefined): URL | undefined {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === "https:" && url.href === `${url.origin}/`) return url;
}

export async function restoreHouseActionsCache(
  paths: string[],
  key: string,
  restoreKeys: string[] = [],
  options: NonNullable<Parameters<typeof cache.restoreCache>[3]> = {},
  github: typeof cache.restoreCache = restoreCache,
): Promise<string | undefined> {
  const origin = httpsOrigin(getEnv(EnvKey.SETUP_SOLDR_HOUSE_CACHE_URL));
  const token = getEnv(EnvKey.ACTIONS_RUNTIME_TOKEN);
  // Require the original step-time cache environment. The proxy uses its own
  // operator-pinned results origin for authorization.
  if (!origin || !token || !httpsOrigin(process.env.ACTIONS_RESULTS_URL) ||
      getCacheServiceVersion() !== "v2" || !await allowProxyRestore()) {
    return github(paths, key, restoreKeys, options);
  }

  const authorization = `Bearer ${token}`;
  let directory: string | undefined;
  try {
    const compressionMethod = await cacheUtils.getCompressionMethod();
    const version = cacheUtils.getCacheVersion(paths, compressionMethod);
    const lookup = await fetch(new URL(lookupPath, origin), {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ key, version, restoreKeys }),
      redirect: "error",
      signal: AbortSignal.timeout(rpcTimeoutMs),
    });
    if (!lookup.ok) {
      await lookup.body?.cancel();
      throw new Error("House cache lookup failed");
    }
    const result = await lookup.json() as Record<string, unknown> | null;
    if (result?.ok === false) return undefined;
    const matchedKey = result?.matchedKey ?? result?.matched_key;
    if (result?.ok !== true || typeof matchedKey !== "string" || !matchedKey || matchedKey.includes(token)) {
      throw new Error("Invalid house cache lookup");
    }
    if (options.lookupOnly) return matchedKey;

    const url = result.signedDownloadUrl ?? result.signed_download_url;
    if (typeof url !== "string" || url.includes(token)) throw new Error("Invalid cache blob URL");
    const blob = new URL(url);
    if (blob.protocol !== "https:" || blob.username || blob.password) throw new Error("Invalid cache blob URL");

    directory = await cacheUtils.createTempDirectory();
    const archive = path.join(directory, cacheUtils.getCacheFileName(compressionMethod));
    const signal = AbortSignal.timeout(downloadTimeoutMs);
    const delegated = blob.origin === origin.origin && blob.pathname.startsWith(delegatedPath);
    const response = await fetch(blob, { headers: delegated ? { authorization } : undefined, redirect: "error", signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("House cache blob download failed");
    }
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(archive), { signal });
    await extractTar(archive, compressionMethod);
    return matchedKey;
  } catch {
    core.warning("solo-toolchain-cache: house restore failed, retrying with GitHub Actions cache");
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
  return github(paths, key, restoreKeys, { timeoutInMs: rpcTimeoutMs, segmentTimeoutInMs: downloadTimeoutMs, ...options });
}
