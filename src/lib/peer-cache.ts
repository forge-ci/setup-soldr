/**
 * Blockchain peer cache discovery, OIDC nonce-leased transfer orchestration,
 * and fail-safe fallback tier (forge-ci/soldr#5036, part of #5030).
 *
 * Invariants:
 * - Fail-safe: no tracker outage, OIDC absence, peer timeout, or pull failure
 *   may ever fail a CI job; every error resolves to `peer-fallback` with a
 *   structured reason so the caller falls through to the Actions/S3 cache tier.
 * - Fork-PR isolation: fork PRs and `pull_request_target` runs may query and
 *   restore `fleet-attested` read-only seed blocks, and NEVER announce/publish.
 * - Zero secret leakage: OIDC JWTs, nonces, and transfer codes are masked and
 *   scrubbed from logs and telemetry records.
 */

import type { LedgerLayer } from "./cache-ledger.js";

export type PeerCacheMode = "auto" | "true" | "false";
export type PeerCacheTrust = "fleet-attested" | "developer-signed";
export type PeerTransferPathKind = "direct" | "relay";

export const DEFAULT_PEER_CACHE_SIGNAL_URL = "https://signal.forge-ci.com";
export const DEFAULT_PEER_CACHE_BUDGET_MS = 5000;
export const PEER_CACHE_OIDC_AUDIENCE = "signal.forge-ci.com";

export interface PeerCacheConfig {
  mode: PeerCacheMode;
  enabled: boolean;
  signalUrl: string;
  trust: PeerCacheTrust;
  budgetMs: number;
}

export interface PeerCacheRawInputs {
  peerCache?: string;
  peerCacheSignalUrl?: string;
  peerCacheTrust?: string;
  peerCacheBudgetMs?: string;
  cache?: string;
}

export interface PeerHint {
  peer_id: string;
  direct_addrs: string[];
  relay_url?: string | null;
  expires_at?: number;
}

export interface QueriedCacheBlock {
  block_id: string;
  trust_tier: string;
  distance: number;
  peers: PeerHint[];
}

export interface QueryTrackerResponse {
  blocks: QueriedCacheBlock[];
}

export interface CargoStateAuditSummary {
  forwardFindings: number;
  reverseAnomalies: number;
}

export interface PeerPullResult {
  ok: boolean;
  pathKind: PeerTransferPathKind;
  bytesTransferred: number;
  dedupSavedBytes: number;
  durationMs: number;
  auditSummary?: CargoStateAuditSummary;
  reason?: string;
}

export interface PeerCacheRestoreOutcome {
  status: "peer-hit" | "peer-partial" | "peer-fallback";
  hit: boolean;
  skipActionsCache: boolean;
  blockId: string | null;
  ancestorDistance: number | null;
  pathKind: PeerTransferPathKind | null;
  bytesTransferred: number | null;
  dedupSavedBytes: number | null;
  durationMs: number;
  fallbackReason: string | null;
  auditSummary: CargoStateAuditSummary | null;
}

export interface PeerCachePublishOutcome {
  published: boolean;
  reason: string;
  blockId?: string;
}

export type PeerFetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type OidcTokenProvider = (audience: string) => Promise<string | null>;

export type PeerPullRunner = (args: {
  block: QueriedCacheBlock;
  signalUrl: string;
  oidcToken: string;
  targetDir: string;
  budgetMs: number;
  signal: AbortSignal;
}) => Promise<PeerPullResult>;

export interface PeerCacheRestoreOptions {
  config: PeerCacheConfig;
  repository: string;
  compatKey: string;
  gitAncestors: readonly string[];
  targetDir: string;
  eventName: string;
  isForkPr: boolean;
  getOidcToken: OidcTokenProvider;
  pullBlock: PeerPullRunner;
  fetchImpl?: PeerFetchLike;
  maskSecret?: (value: string) => void;
  log?: (message: string) => void;
}

export interface PeerCachePublishOptions {
  config: PeerCacheConfig;
  repository: string;
  blockId: string;
  compatKey: string;
  gitCommit: string;
  attestationSha256: string;
  eventName: string;
  isForkPr: boolean;
  saveAllowed: boolean;
  getOidcToken: OidcTokenProvider;
  fetchImpl?: PeerFetchLike;
  maskSecret?: (value: string) => void;
  log?: (message: string) => void;
}

const JWT_LIKE_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const SECRET_KV_RE = /\b(nonce_b64|transfer_code|authorization|bearer|token)\s*[:=]\s*[^\s,"'&}]+/gi;

/** Scrub OIDC JWTs, nonces, transfer codes, and bearer tokens from logs or telemetry. */
export function redactPeerSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let out = text.replace(JWT_LIKE_RE, "[REDACTED_JWT]");
  out = out.replace(SECRET_KV_RE, "$1=[REDACTED]");
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

/** True for fork PRs and `pull_request_target` workflows (read-only seed only). */
export function isReadOnlyPeerEvent(eventName: string, isForkPr: boolean): boolean {
  return isForkPr || eventName === "pull_request_target";
}

export function resolvePeerCacheConfig(
  raw: PeerCacheRawInputs,
  env: Record<string, string | undefined>,
): PeerCacheConfig {
  const modeRaw = (raw.peerCache ?? "").trim().toLowerCase();
  const mode: PeerCacheMode =
    modeRaw === "true" || modeRaw === "false" || modeRaw === "auto" ? modeRaw : "auto";
  const cacheDisabled = (raw.cache ?? "").trim().toLowerCase() === "false";
  const oidcAvailable = Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);
  const enabled = !cacheDisabled && (mode === "true" || (mode === "auto" && oidcAvailable));

  const signalUrl = (raw.peerCacheSignalUrl ?? "").trim() || DEFAULT_PEER_CACHE_SIGNAL_URL;
  const trustRaw = (raw.peerCacheTrust ?? "").trim().toLowerCase();
  const trust: PeerCacheTrust =
    trustRaw === "developer-signed" ? "developer-signed" : "fleet-attested";
  const parsedBudget = Number.parseInt((raw.peerCacheBudgetMs ?? "").trim(), 10);
  const budgetMs = Number.isFinite(parsedBudget) && parsedBudget > 0
    ? parsedBudget
    : DEFAULT_PEER_CACHE_BUDGET_MS;

  return { mode, enabled, signalUrl: signalUrl.replace(/\/+$/, ""), trust, budgetMs };
}

function makeFallback(durationMs: number, reason: string, secrets: readonly string[] = []): PeerCacheRestoreOutcome {
  return {
    status: "peer-fallback",
    hit: false,
    skipActionsCache: false,
    blockId: null,
    ancestorDistance: null,
    pathKind: null,
    bytesTransferred: null,
    dedupSavedBytes: null,
    durationMs,
    fallbackReason: redactPeerSecrets(reason, secrets),
    auditSummary: null,
  };
}

function trustSatisfied(blockTrust: string, required: PeerCacheTrust, readOnly: boolean): boolean {
  const normalized = blockTrust.trim().toLowerCase().replace(/_/g, "-");
  if (readOnly || required === "fleet-attested") {
    return normalized === "fleet-attested" || normalized === "ci-attested";
  }
  return (
    normalized === "fleet-attested" ||
    normalized === "ci-attested" ||
    normalized === "developer-signed" ||
    normalized === "peer-attested"
  );
}

/**
 * Attempt to discover and materialize a warm cache block from the blockchain
 * peer cache network. Always resolves cleanly (never throws into CI).
 */
export async function restorePeerCache(
  opts: PeerCacheRestoreOptions,
): Promise<PeerCacheRestoreOutcome> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const mask = opts.maskSecret ?? (() => {});
  const secrets: string[] = [];

  if (!opts.config.enabled) {
    return makeFallback(Date.now() - started, "peer-cache-disabled");
  }

  let oidcToken: string | null = null;
  try {
    oidcToken = await opts.getOidcToken(PEER_CACHE_OIDC_AUDIENCE);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`peer-cache: fallback (oidc error: ${redactPeerSecrets(msg)})`);
    return makeFallback(Date.now() - started, "oidc-unavailable");
  }
  if (!oidcToken) {
    log("peer-cache: fallback (oidc token unavailable)");
    return makeFallback(Date.now() - started, "oidc-unavailable");
  }
  mask(oidcToken);
  secrets.push(oidcToken);

  const readOnly = isReadOnlyPeerEvent(opts.eventName, opts.isForkPr);
  const effectiveTrust: PeerCacheTrust = readOnly ? "fleet-attested" : opts.config.trust;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("peer-cache budget exceeded")), opts.config.budgetMs);

  try {
    const fetchFn: PeerFetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as PeerFetchLike);
    const resp = await fetchFn(`${opts.config.signalUrl}/v1/cache/query`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oidcToken}`,
      },
      body: JSON.stringify({
        repo: opts.repository,
        compat_key: opts.compatKey,
        git_ancestors: opts.gitAncestors,
        min_trust_tier: effectiveTrust,
        read_only_seed: readOnly,
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const reason = `tracker-http-${resp.status}`;
      log(`peer-cache: fallback (${reason})`);
      return makeFallback(Date.now() - started, reason, secrets);
    }
    const payload = (await resp.json()) as Partial<QueryTrackerResponse>;
    const blocks = Array.isArray(payload.blocks) ? payload.blocks : [];
    const candidate = blocks
      .filter((b) => Array.isArray(b.peers) && b.peers.length > 0 && trustSatisfied(b.trust_tier, effectiveTrust, readOnly))
      .sort((a, b) => a.distance - b.distance)[0];

    if (!candidate) {
      log("peer-cache: fallback (no-eligible-peers)");
      return makeFallback(Date.now() - started, "zero-peers-online", secrets);
    }

    const pullPromise = opts.pullBlock({
      block: candidate,
      signalUrl: opts.config.signalUrl,
      oidcToken,
      targetDir: opts.targetDir,
      budgetMs: opts.config.budgetMs,
      signal: controller.signal,
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("first-chunk-timeout")), { once: true });
    });

    const pull = await Promise.race([pullPromise, timeoutPromise]);
    if (!pull.ok) {
      const reason = pull.reason ?? "peer-pull-failed";
      log(`peer-cache: fallback (${redactPeerSecrets(reason, secrets)})`);
      return makeFallback(Date.now() - started, reason, secrets);
    }

    const durationMs = Date.now() - started;
    log(
      `peer-cache: hit block=${candidate.block_id.slice(0, 12)} distance=${candidate.distance} path=${pull.pathKind} bytes=${pull.bytesTransferred}`,
    );
    return {
      status: "peer-hit",
      hit: true,
      skipActionsCache: true,
      blockId: candidate.block_id,
      ancestorDistance: candidate.distance,
      pathKind: pull.pathKind,
      bytesTransferred: pull.bytesTransferred,
      dedupSavedBytes: pull.dedupSavedBytes,
      durationMs,
      fallbackReason: null,
      auditSummary: pull.auditSummary ?? null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const reason = msg.includes("timeout") || msg.includes("abort") ? "first-chunk-timeout" : `tracker-error: ${msg}`;
    log(`peer-cache: fallback (${redactPeerSecrets(reason, secrets)})`);
    return makeFallback(Date.now() - started, reason, secrets);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Post-job block announcement to `signal.forge-ci.com`. Strictly disabled on
 * fork PRs and `pull_request_target` (read-only isolation invariant).
 */
export async function publishPeerCache(
  opts: PeerCachePublishOptions,
): Promise<PeerCachePublishOutcome> {
  const log = opts.log ?? (() => {});
  const mask = opts.maskSecret ?? (() => {});
  const secrets: string[] = [];

  if (!opts.config.enabled) {
    return { published: false, reason: "peer-cache-disabled" };
  }
  if (isReadOnlyPeerEvent(opts.eventName, opts.isForkPr)) {
    log("peer-cache: post announce skipped (fork/untrusted read-only event)");
    return { published: false, reason: "fork-pr-read-only" };
  }
  if (!opts.saveAllowed) {
    return { published: false, reason: "save-cache-disallowed" };
  }

  let oidcToken: string | null = null;
  try {
    oidcToken = await opts.getOidcToken(PEER_CACHE_OIDC_AUDIENCE);
  } catch {
    return { published: false, reason: "oidc-unavailable" };
  }
  if (!oidcToken) {
    return { published: false, reason: "oidc-unavailable" };
  }
  mask(oidcToken);
  secrets.push(oidcToken);

  try {
    const fetchFn: PeerFetchLike = opts.fetchImpl ?? (globalThis.fetch as unknown as PeerFetchLike);
    const resp = await fetchFn(`${opts.config.signalUrl}/v1/cache/announce`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oidcToken}`,
      },
      body: JSON.stringify({
        repo: opts.repository,
        block_id: opts.blockId,
        compat_key: opts.compatKey,
        git_commit: opts.gitCommit,
        attestation_v2_sha256: opts.attestationSha256,
      }),
    });
    if (!resp.ok) {
      return { published: false, reason: `tracker-http-${resp.status}` };
    }
    log(`peer-cache: announced block=${opts.blockId.slice(0, 12)}`);
    return { published: true, reason: "announced", blockId: opts.blockId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { published: false, reason: redactPeerSecrets(msg, secrets) };
  }
}

/** Convert a peer-cache restore outcome into a `CacheLedger` layer record. */
export function peerCacheLedgerLayer(outcome: PeerCacheRestoreOutcome): LedgerLayer {
  return {
    layer: "peer-cache",
    status: outcome.status,
    bytes: outcome.bytesTransferred,
    durationMs: outcome.durationMs,
    savedMs: null,
    blockId: outcome.blockId ?? undefined,
    ancestorDistance: outcome.ancestorDistance ?? undefined,
    pathKind: outcome.pathKind ?? undefined,
    bytesTransferred: outcome.bytesTransferred ?? undefined,
    dedupSavedBytes: outcome.dedupSavedBytes ?? undefined,
    fallbackReason: outcome.fallbackReason ?? undefined,
    auditSummary: outcome.auditSummary ?? undefined,
  };
}

/** Concise step-summary telemetry line for post-job reporting. */
export function formatPeerCacheSummary(outcome: PeerCacheRestoreOutcome): string {
  if (outcome.hit) {
    const audit = outcome.auditSummary
      ? ` audit(forward=${outcome.auditSummary.forwardFindings},reverse=${outcome.auditSummary.reverseAnomalies})`
      : "";
    return `peer-cache: ${outcome.status} block=${outcome.blockId ?? "unknown"} distance=${outcome.ancestorDistance ?? 0} path=${outcome.pathKind ?? "unknown"} bytes=${outcome.bytesTransferred ?? 0} dedupSaved=${outcome.dedupSavedBytes ?? 0} time=${outcome.durationMs}ms${audit}`;
  }
  return `peer-cache: ${outcome.status} reason=${outcome.fallbackReason ?? "unknown"} time=${outcome.durationMs}ms`;
}
