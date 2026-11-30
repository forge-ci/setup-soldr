import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as cache from "@actions/cache";
import * as core from "@actions/core";
import { getCacheServiceVersion } from "@actions/cache/lib/internal/config.js";
import * as cacheUtils from "@actions/cache/lib/internal/cacheUtils.js";
import { extractTar } from "@actions/cache/lib/internal/tar.js";

const servicePath = "/twirp/github.actions.results.api.v1.CacheService/";
const healthTimeoutMs = 2_000;
const rpcTimeoutMs = 10_000;
const downloadTimeoutMs = 120_000;

export class HouseCacheHttpError extends Error {
  readonly status: number;

  constructor(status: number, method: string) {
    super(`House cache ${method} failed: Failed request: (${status})`);
    this.status = status;
  }

  get retryable(): boolean {
    return this.status >= 500 || this.status === 408 || this.status === 429;
  }
}

interface LookupResponse {
  ok: boolean;
  matchedKey: string;
  signedDownloadUrl: string;
}

export interface HouseCacheFinalizer {
  finalize(request: { key: string; version: string; sizeBytes: string }): Promise<{
    ok: boolean;
    entryId: string;
  }>;
}

interface HouseCache extends HouseCacheFinalizer {
  lookup(request: { key: string; version: string; restoreKeys: string[] }, signal: AbortSignal): Promise<LookupResponse>;
  reserve(request: { key: string; version: string }): Promise<{
    ok: boolean;
    signedUploadUrl: string;
    message: string;
  }>;
}

export async function selectHouseCache(): Promise<HouseCache | undefined> {
  const endpoint = process.env.SETUP_SOLDR_HOUSE_CACHE_URL;
  const token = process.env.ACTIONS_RUNTIME_TOKEN;
  const registration = process.env.SETUP_SOLDR_HOUSE_CACHE_REGISTRATION;
  if (!endpoint || !registration || !token || getCacheServiceVersion() !== "v2") return;
  if (registration !== createHash("sha256").update(token).digest("hex")) return;

  let origin: URL;
  try {
    origin = new URL(endpoint);
    if (origin.protocol !== "https:" || origin.href !== `${origin.origin}/`) return;
    // Soldr's enabled cache route rejects an unauthenticated Twirp request.
    // Probe it without sending any job credential.
    const health = await fetch(new URL(servicePath + "GetCacheEntryDownloadURL", origin), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(healthTimeoutMs),
    });
    await health.body?.cancel();
    if (health.status !== 403) return;
  } catch {
    return;
  }

  async function rpc<T>(method: string, request: object, signal: AbortSignal): Promise<T> {
    const response = await fetch(new URL(servicePath + method, origin), {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(request),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(rpcTimeoutMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new HouseCacheHttpError(response.status, method);
    }
    const result = await response.json() as T & { ok?: boolean };
    if (typeof result?.ok !== "boolean") throw new Error("Invalid house cache response");
    return result;
  }

  return {
    lookup: (request, signal) => rpc("GetCacheEntryDownloadURL", request, signal),
    reserve: (request) => rpc("CreateCacheEntry", request, AbortSignal.timeout(rpcTimeoutMs)),
    finalize: (request) => rpc("FinalizeCacheEntryUpload", request, AbortSignal.timeout(rpcTimeoutMs)),
  };
}

export async function restoreHouseActionsCache(
  paths: string[],
  key: string,
  restoreKeys: string[] = [],
  options: NonNullable<Parameters<typeof cache.restoreCache>[3]> = {},
  github: typeof cache.restoreCache = cache.restoreCache,
): Promise<string | undefined> {
  const house = await selectHouseCache();
  if (!house) return github(paths, key, restoreKeys, options);

  const signal = AbortSignal.timeout(downloadTimeoutMs);
  const compressionMethod = await cacheUtils.getCompressionMethod();
  const version = cacheUtils.getCacheVersion(paths, compressionMethod);
  let directory: string | undefined;
  let archive: string;
  let matchedKey: string;
  try {
    const result = await house.lookup({ key, version, restoreKeys }, signal);
    if (!result.ok) return undefined;
    if (!result.matchedKey) throw new Error("House cache lookup omitted the matched key");
    if (options.lookupOnly) return result.matchedKey;

    const blob = new URL(result.signedDownloadUrl);
    if (blob.protocol !== "https:") throw new Error("House cache returned a non-HTTPS blob URL");
    directory = await cacheUtils.createTempDirectory();
    archive = path.join(directory, cacheUtils.getCacheFileName(compressionMethod));
    const response = await fetch(blob, { redirect: "error", signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new HouseCacheHttpError(response.status, "blob download");
    }
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(archive), { signal });
    matchedKey = result.matchedKey;
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof HouseCacheHttpError && !error.retryable) return undefined;
    core.warning("solo-toolchain-cache: house restore transport failed, retrying with GitHub Actions cache");
    return github(paths, key, restoreKeys, { timeoutInMs: rpcTimeoutMs, segmentTimeoutInMs: downloadTimeoutMs, ...options });
  }

  try {
    await extractTar(archive, compressionMethod);
    return matchedKey;
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
