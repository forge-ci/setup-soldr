// Versioned `toolchain-channels.v1.json` resolver + `[workspace.metadata.soldr.toolchain]`
// parser for floating Rust and Dylint channels (forge-ci/soldr#5423).

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as toml from "@iarna/toml";
import { dylintPinForSoldr, type ResolvedDylintPins } from "./dylint-pins.js";
import { fetchToolchainFile, type ToolchainFileOptions } from "./soldr-toolchain-origins.cjs";
import type { DylintBundleInfo } from "./types.js";

export type { ResolvedDylintPins };

export const TOOLCHAIN_CHANNELS_FILENAME = "toolchain-channels.v1.json";
export const SOLDR_TOOLCHAIN_CHANNEL_ENV = "SOLDR_TOOLCHAIN_CHANNEL";
export const SOLDR_TOOLCHAIN_CHANNEL_SHA256_ENV = "SOLDR_TOOLCHAIN_CHANNEL_SHA256";

export interface CargoToolchainPolicy {
  source: "workspace.metadata.soldr.toolchain" | "package.metadata.soldr.toolchain";
  channel?: string;
  pin?: string;
  stable?: string;
  nightly?: string;
  dylint?: string;
  dylintBundles?: string[];
}

export interface ChannelRustSpec {
  channel: string;
  msrv_train?: string;
  manifest_date?: string;
  manifest_sha256?: string;
  manifest_url?: string;
}

export interface ChannelEntry {
  rust: ChannelRustSpec;
  dylint_bundle?: string;
  status?: string;
  description?: string;
}

export interface DylintBundleEntry {
  cargo_dylint_version: string;
  dylint_link_version: string;
  dylint_linting_version?: string;
  dylint_testing_version?: string;
  nightly: string;
  rustc_release: string;
  rustc_commit_hash: string;
  min_supported_rust_train?: string;
  max_supported_rust_train?: string;
  status?: string;
}

export interface ToolchainChannelsManifest {
  schema_version: 1;
  default_channel: string;
  channels: Record<string, ChannelEntry>;
  dylint_bundles: Record<string, DylintBundleEntry>;
}

export interface LoadedToolchainChannels {
  manifest: ToolchainChannelsManifest;
  sha256: string;
  url: string;
  source: "fetched" | "offline-fallback";
}

export interface ResolvedChannelSelection {
  requestedChannel: string;
  rustChannel: string;
  dylintBundle?: DylintBundleInfo;
}

const CONCRETE_PIN_RE = /^(?:\d+\.\d+\.\d+|(?:stable|beta|nightly)-\d{4}-\d{2}-\d{2})$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * Compiled-in offline fallback matching `zackees/soldr-toolchain`
 * `toolchain-channels.v1.json` (used only when all origins are unreachable
 * and no mismatched `SOLDR_TOOLCHAIN_CHANNEL_SHA256` pin is active).
 */
export const OFFLINE_TOOLCHAIN_CHANNELS_MANIFEST: Readonly<ToolchainChannelsManifest> = Object.freeze({
  schema_version: 1,
  default_channel: "latest",
  channels: {
    latest: {
      rust: { channel: "1.101.0", msrv_train: "1.101" },
      dylint_bundle: "6.6.0-nightly-2026-11-13",
      status: "active",
    },
    floating: {
      rust: { channel: "1.100.1", msrv_train: "1.100" },
      dylint_bundle: "6.6.0-nightly-2026-11-13",
      status: "active",
    },
    canary: {
      rust: { channel: "1.101.0", msrv_train: "1.101" },
      dylint_bundle: "6.6.0-nightly-2026-11-13",
      status: "canary",
    },
    "1.101": {
      rust: { channel: "1.101.0", msrv_train: "1.101" },
      dylint_bundle: "6.6.0-nightly-2026-11-13",
      status: "active",
    },
    "1.98": {
      rust: { channel: "1.98.1", msrv_train: "1.98" },
      dylint_bundle: "6.0.3-nightly-2026-05-28",
      status: "compatibility",
    },
  },
  dylint_bundles: {
    "6.6.0-nightly-2026-11-13": {
      cargo_dylint_version: "6.6.0",
      dylint_link_version: "6.6.0",
      nightly: "nightly-2026-11-13",
      rustc_release: "1.102.0-nightly",
      rustc_commit_hash: "8eb778d04094d3af4b26580cab327e0413eb1e02",
      status: "active",
    },
    "6.2.0-nightly-2026-08-15": {
      cargo_dylint_version: "6.2.0",
      dylint_link_version: "6.2.0",
      nightly: "nightly-2026-08-15",
      rustc_release: "1.99.0-nightly",
      rustc_commit_hash: "d453bdd8f092d099bc336f0bda4163f809ad18e0",
      status: "supported",
    },
    "6.0.3-nightly-2026-05-28": {
      cargo_dylint_version: "6.0.3",
      dylint_link_version: "6.0.3",
      nightly: "nightly-2026-05-28",
      rustc_release: "1.98.0-nightly",
      rustc_commit_hash: "57d06900fd7d9ee06d3a7f323bb77f17ab3cfaf8",
      status: "legacy",
    },
  },
});

const OFFLINE_FALLBACK_BYTES = Buffer.from(JSON.stringify(OFFLINE_TOOLCHAIN_CHANNELS_MANIFEST), "utf8");
export const OFFLINE_TOOLCHAIN_CHANNELS_SHA256 = createHash("sha256")
  .update(OFFLINE_FALLBACK_BYTES)
  .digest("hex");

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function optionalTrimmedString(table: Record<string, unknown>, key: string): string | undefined {
  const raw = table[key];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** True when `value` is an explicit concrete Rust pin (`1.100.1`, `nightly-2026-11-13`). */
export function isConcreteToolchainPin(value: string): boolean {
  return CONCRETE_PIN_RE.test(value.trim());
}

/**
 * Read `[workspace.metadata.soldr.toolchain]` (preferred) or
 * `[package.metadata.soldr.toolchain]` from `<workspace>/Cargo.toml`.
 */
export function parseCargoToolchainPolicy(workspace: string): CargoToolchainPolicy | null {
  const manifestPath = path.join(workspace, "Cargo.toml");
  if (!fs.existsSync(manifestPath)) return null;
  let parsed: unknown;
  try {
    parsed = toml.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return null;
  }
  const doc = asRecord(parsed);
  if (!doc) return null;

  const candidates: Array<{
    rootKey: "workspace" | "package";
    source: CargoToolchainPolicy["source"];
  }> = [
    { rootKey: "workspace", source: "workspace.metadata.soldr.toolchain" },
    { rootKey: "package", source: "package.metadata.soldr.toolchain" },
  ];

  for (const { rootKey, source } of candidates) {
    const rootTbl = asRecord(doc[rootKey]);
    const meta = asRecord(rootTbl?.["metadata"]);
    const soldr = asRecord(meta?.["soldr"]);
    const toolchain = asRecord(soldr?.["toolchain"]);
    if (!toolchain) continue;

    const rawBundles = toolchain["dylint_bundles"];
    const dylintBundles = Array.isArray(rawBundles)
      ? rawBundles
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : undefined;

    return {
      source,
      channel: optionalTrimmedString(toolchain, "channel"),
      pin: optionalTrimmedString(toolchain, "pin"),
      stable: optionalTrimmedString(toolchain, "stable"),
      nightly: optionalTrimmedString(toolchain, "nightly"),
      dylint: optionalTrimmedString(toolchain, "dylint"),
      ...(dylintBundles && dylintBundles.length > 0 ? { dylintBundles } : {}),
    };
  }
  return null;
}

/** Parse and validate raw `toolchain-channels.v1.json` bytes. */
export function parseToolchainChannelsManifest(bytes: Buffer): ToolchainChannelsManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(
      `toolchain-channels.v1.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const obj = asRecord(raw);
  if (!obj) throw new Error("toolchain-channels.v1.json must be a JSON object");
  if (obj["schema_version"] !== 1) {
    throw new Error(`toolchain-channels.v1.json schema_version ${String(obj["schema_version"])} is unsupported`);
  }
  const defaultChannel = optionalTrimmedString(obj, "default_channel");
  if (!defaultChannel) {
    throw new Error("toolchain-channels.v1.json is missing default_channel");
  }
  const rawChannels = asRecord(obj["channels"]);
  if (!rawChannels || Object.keys(rawChannels).length === 0) {
    throw new Error("toolchain-channels.v1.json has no channels");
  }
  const channels: Record<string, ChannelEntry> = {};
  for (const [name, entryRaw] of Object.entries(rawChannels)) {
    const entry = asRecord(entryRaw);
    const rust = asRecord(entry?.["rust"]);
    const rustChannel = rust ? optionalTrimmedString(rust, "channel") : undefined;
    if (!entry || !rust || !rustChannel) {
      throw new Error(`toolchain-channels.v1.json channel '${name}' is missing rust.channel`);
    }
    channels[name] = {
      rust: {
        channel: rustChannel,
        msrv_train: optionalTrimmedString(rust, "msrv_train"),
        manifest_date: optionalTrimmedString(rust, "manifest_date"),
        manifest_sha256: optionalTrimmedString(rust, "manifest_sha256"),
        manifest_url: optionalTrimmedString(rust, "manifest_url"),
      },
      dylint_bundle: optionalTrimmedString(entry, "dylint_bundle"),
      status: optionalTrimmedString(entry, "status"),
      description: optionalTrimmedString(entry, "description"),
    };
  }

  const rawBundles = asRecord(obj["dylint_bundles"]) ?? {};
  const dylintBundles: Record<string, DylintBundleEntry> = {};
  for (const [bundleId, bundleRaw] of Object.entries(rawBundles)) {
    const b = asRecord(bundleRaw);
    if (!b) continue;
    const cargoDylint = optionalTrimmedString(b, "cargo_dylint_version");
    const dylintLink = optionalTrimmedString(b, "dylint_link_version");
    const nightly = optionalTrimmedString(b, "nightly");
    const rustcRelease = optionalTrimmedString(b, "rustc_release");
    const rustcCommitHash = optionalTrimmedString(b, "rustc_commit_hash");
    if (!cargoDylint || !dylintLink || !nightly || !rustcRelease || !rustcCommitHash) {
      throw new Error(`toolchain-channels.v1.json dylint_bundles['${bundleId}'] is incomplete`);
    }
    dylintBundles[bundleId] = {
      cargo_dylint_version: cargoDylint,
      dylint_link_version: dylintLink,
      dylint_linting_version: optionalTrimmedString(b, "dylint_linting_version"),
      dylint_testing_version: optionalTrimmedString(b, "dylint_testing_version"),
      nightly,
      rustc_release: rustcRelease,
      rustc_commit_hash: rustcCommitHash,
      min_supported_rust_train: optionalTrimmedString(b, "min_supported_rust_train"),
      max_supported_rust_train: optionalTrimmedString(b, "max_supported_rust_train"),
      status: optionalTrimmedString(b, "status"),
    };
  }

  return {
    schema_version: 1,
    default_channel: defaultChannel,
    channels,
    dylint_bundles: dylintBundles,
  };
}

function validateExpectedSha256(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim().toLowerCase();
  if (!trimmed) return null;
  if (!SHA256_RE.test(trimmed)) {
    throw new Error(
      `${SOLDR_TOOLCHAIN_CHANNEL_SHA256_ENV} must be a 64-char hex SHA-256 digest (got '${raw}')`,
    );
  }
  return trimmed;
}

/**
 * Fetch and verify `toolchain-channels.v1.json` through the existing
 * `soldr-toolchain-origins.cjs` failover chain, with fail-closed
 * `SOLDR_TOOLCHAIN_CHANNEL_SHA256` verification and offline fallback when
 * origins are unreachable.
 */
export async function fetchToolchainChannelsManifest(
  options: ToolchainFileOptions = {},
): Promise<LoadedToolchainChannels> {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  const expectedSha256 = validateExpectedSha256(env[SOLDR_TOOLCHAIN_CHANNEL_SHA256_ENV]);

  try {
    const { url, body } = await fetchToolchainFile(TOOLCHAIN_CHANNELS_FILENAME, options);
    const actualSha256 = createHash("sha256").update(body).digest("hex");
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      throw new Error(
        `toolchain-channels.v1.json SHA-256 mismatch from ${url}: expected ${expectedSha256}, got ${actualSha256}`,
      );
    }
    const manifest = parseToolchainChannelsManifest(body);
    return { manifest, sha256: actualSha256, url, source: "fetched" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // SHA-256 verification failures and malformed JSON content errors are hard errors.
    if (
      message.includes("SHA-256 mismatch") ||
      message.includes("not valid JSON") ||
      message.includes("schema_version") ||
      message.includes("dylint_bundles") ||
      message.includes("missing rust.channel")
    ) {
      throw error;
    }
    if (expectedSha256 && expectedSha256 !== OFFLINE_TOOLCHAIN_CHANNELS_SHA256) {
      throw new Error(
        `toolchain-channels.v1.json unavailable (${message}) and offline fallback does not match pinned ${SOLDR_TOOLCHAIN_CHANNEL_SHA256_ENV}=${expectedSha256}`,
        { cause: error },
      );
    }
    log(`toolchain-channels.v1.json unavailable (${message}); using embedded offline fallback`);
    return {
      manifest: OFFLINE_TOOLCHAIN_CHANNELS_MANIFEST as ToolchainChannelsManifest,
      sha256: OFFLINE_TOOLCHAIN_CHANNELS_SHA256,
      url: "embedded://toolchain-channels.v1.json",
      source: "offline-fallback",
    };
  }
}

export function bundleEntryToInfo(bundleId: string, entry: DylintBundleEntry): DylintBundleInfo {
  return {
    bundleId,
    cargoDylintVersion: entry.cargo_dylint_version,
    dylintLinkVersion: entry.dylint_link_version,
    nightly: entry.nightly,
    rustcRelease: entry.rustc_release,
    rustcCommitHash: entry.rustc_commit_hash,
  };
}

/**
 * Look up a Dylint bundle inside `manifest.dylint_bundles` by bundle ID,
 * nightly toolchain string, or channel name.
 */
export function lookupDylintBundle(
  manifest: ToolchainChannelsManifest,
  selector?: { bundleId?: string; channelName?: string; nightly?: string },
): DylintBundleInfo | undefined {
  if (selector?.bundleId) {
    const direct = manifest.dylint_bundles[selector.bundleId];
    if (direct) return bundleEntryToInfo(selector.bundleId, direct);
  }
  if (selector?.nightly) {
    const targetNightly = selector.nightly.trim();
    for (const [id, entry] of Object.entries(manifest.dylint_bundles)) {
      if (entry.nightly === targetNightly) {
        return bundleEntryToInfo(id, entry);
      }
    }
  }
  const channelName = selector?.channelName?.trim() || manifest.default_channel;
  const channelEntry = manifest.channels[channelName] ?? manifest.channels[manifest.default_channel];
  const bundleId = channelEntry?.dylint_bundle;
  if (bundleId) {
    const entry = manifest.dylint_bundles[bundleId];
    if (entry) return bundleEntryToInfo(bundleId, entry);
  }
  return undefined;
}

/**
 * Resolve a requested floating channel name (e.g. `"floating"`, `"canary"`,
 * `"latest"`, `"1.101"`) against a loaded `toolchain-channels.v1.json`.
 */
export function resolveChannelFromManifest(
  manifest: ToolchainChannelsManifest,
  requestedChannel: string,
  explicitDylintPolicy?: string,
): ResolvedChannelSelection {
  const normalized = requestedChannel.trim() || "floating";
  const entry =
    manifest.channels[normalized] ??
    (normalized === "floating" ? manifest.channels[manifest.default_channel] : undefined);
  if (!entry) {
    const known = Object.keys(manifest.channels).sort().join(", ");
    throw new Error(
      `toolchain-channels.v1.json has no channel '${normalized}' (known channels: ${known})`,
    );
  }

  let dylintBundle: DylintBundleInfo | undefined;
  const trimmedDylint = (explicitDylintPolicy ?? "").trim();
  if (trimmedDylint && trimmedDylint !== "floating" && trimmedDylint !== "library-pin") {
    dylintBundle = lookupDylintBundle(manifest, { bundleId: trimmedDylint });
  }
  if (!dylintBundle && entry.dylint_bundle) {
    dylintBundle = lookupDylintBundle(manifest, { bundleId: entry.dylint_bundle });
  }

  return {
    requestedChannel: normalized,
    rustChannel: entry.rust.channel,
    ...(dylintBundle ? { dylintBundle } : {}),
  };
}

/**
 * Resolve `cargo-dylint` and `dylint-link` versions from `dylint_bundles` in
 * `toolchain-channels.v1.json`, falling back to the static `SOLDR_DYLINT_PINS`
 * table only when no manifest bundle is available (offline fallback).
 */
export function resolveDylintPins(opts: {
  soldrVersion: string;
  bundle?: DylintBundleInfo;
  manifest?: ToolchainChannelsManifest;
  bundleId?: string;
  channelName?: string;
  nightly?: string;
}): ResolvedDylintPins {
  const resolvedBundle =
    opts.bundle ??
    (opts.manifest
      ? lookupDylintBundle(opts.manifest, {
          bundleId: opts.bundleId,
          channelName: opts.channelName,
          nightly: opts.nightly,
        })
      : undefined);

  if (resolvedBundle) {
    return {
      cargoDylintVersion: resolvedBundle.cargoDylintVersion,
      dylintLinkVersion: resolvedBundle.dylintLinkVersion,
      bundleId: resolvedBundle.bundleId,
      nightly: resolvedBundle.nightly,
      rustcRelease: resolvedBundle.rustcRelease,
      rustcCommitHash: resolvedBundle.rustcCommitHash,
      source: "dylint-bundles",
    };
  }

  const fallback = dylintPinForSoldr(opts.soldrVersion);
  return {
    cargoDylintVersion: fallback,
    dylintLinkVersion: fallback,
    source: "static-fallback",
  };
}
