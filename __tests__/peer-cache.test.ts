import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatPeerCacheSummary,
  peerCacheLedgerLayer,
  publishPeerCache,
  resolvePeerCacheConfig,
  restorePeerCache,
  type PeerCacheConfig,
  type PeerFetchLike,
} from "../src/lib/peer-cache.js";
import { summarizeLedger } from "../src/lib/cache-ledger.js";
import { readRawInputs } from "../src/lib/raw-inputs.js";

const BASE_CONFIG: PeerCacheConfig = {
  mode: "true",
  enabled: true,
  signalUrl: "https://signal.forge-ci.com",
  trust: "fleet-attested",
  budgetMs: 500,
};

test("peer-cache inputs round-trip through readRawInputs and resolvePeerCacheConfig", () => {
  const raw = readRawInputs({
    "INPUT_PEER-CACHE": "auto",
    "INPUT_PEER-CACHE-SIGNAL-URL": "https://signal.forge-ci.com/",
    "INPUT_PEER-CACHE-TRUST": "fleet-attested",
    "INPUT_PEER-CACHE-BUDGET-MS": "4500",
  });
  assert.equal(raw.peerCache, "auto");
  assert.equal(raw.peerCacheSignalUrl, "https://signal.forge-ci.com/");
  assert.equal(raw.peerCacheTrust, "fleet-attested");
  assert.equal(raw.peerCacheBudgetMs, "4500");

  const withOidc = resolvePeerCacheConfig(raw, {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok",
  });
  assert.equal(withOidc.enabled, true);
  assert.equal(withOidc.signalUrl, "https://signal.forge-ci.com");
  assert.equal(withOidc.budgetMs, 4500);

  const withoutOidc = resolvePeerCacheConfig(raw, {});
  assert.equal(withoutOidc.enabled, false);
});

test("OIDC happy path restores fleet-attested block at distance 1 and records peer-hit in cache-ledger", async () => {
  const logs: string[] = [];
  const masked: string[] = [];
  const fakeJwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZXBvOmZvcmdlLWNpL3NvbGRyIn0.c2lnbmF0dXJlMTIzNDU";

  const fetchImpl: PeerFetchLike = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        blocks: [
          {
            block_id: "block-dist-3",
            trust_tier: "fleet_attested",
            distance: 3,
            peers: [{ peer_id: "dell-2", direct_addrs: ["100.64.0.2:7878"] }],
          },
          {
            block_id: "block-dist-1-winner",
            trust_tier: "fleet_attested",
            distance: 1,
            peers: [{ peer_id: "dell-1", direct_addrs: ["100.64.0.1:7878"] }],
          },
        ],
      };
    },
  });

  const outcome = await restorePeerCache({
    config: BASE_CONFIG,
    repository: "forge-ci/soldr",
    compatKey: "compat-linux-x64",
    gitAncestors: ["sha-head", "sha-parent"],
    targetDir: "/tmp/target",
    eventName: "push",
    isForkPr: false,
    getOidcToken: async () => fakeJwt,
    fetchImpl,
    maskSecret: (v) => masked.push(v),
    log: (m) => logs.push(m),
    pullBlock: async ({ block }) => {
      assert.equal(block.block_id, "block-dist-1-winner");
      return {
        ok: true,
        pathKind: "direct",
        bytesTransferred: 12_000_000,
        dedupSavedBytes: 4_000_000,
        durationMs: 42,
        auditSummary: { forwardFindings: 0, reverseAnomalies: 0 },
      };
    },
  });

  assert.equal(outcome.status, "peer-hit");
  assert.equal(outcome.hit, true);
  assert.equal(outcome.skipActionsCache, true);
  assert.equal(outcome.blockId, "block-dist-1-winner");
  assert.equal(outcome.ancestorDistance, 1);
  assert.equal(outcome.pathKind, "direct");
  assert.deepEqual(masked, [fakeJwt]);

  const ledger = summarizeLedger("hosted", null, null, [peerCacheLedgerLayer(outcome)]);
  assert.equal(ledger.totals.hits, 1);
  assert.equal(ledger.layers[0]?.status, "peer-hit");
  assert.equal(ledger.layers[0]?.blockId, "block-dist-1-winner");
  assert.equal(ledger.layers[0]?.ancestorDistance, 1);
  assert.equal(ledger.layers[0]?.pathKind, "direct");
  assert.equal(ledger.layers[0]?.dedupSavedBytes, 4_000_000);
  assert.match(formatPeerCacheSummary(outcome), /peer-cache: peer-hit/);
  assert.ok(!logs.join("\n").includes(fakeJwt));
});

test("fail-safe fallback handles 503, zero peers, missing OIDC, and first-chunk timeout", async () => {
  const cases: Array<{
    name: string;
    getOidcToken: () => Promise<string | null>;
    fetchImpl: PeerFetchLike;
    pullBlock: Parameters<typeof restorePeerCache>[0]["pullBlock"];
    expectedReason: RegExp;
  }> = [
    {
      name: "tracker HTTP 503",
      getOidcToken: async () => "jwt-token-503",
      fetchImpl: async () => ({ ok: false, status: 503, async json() { return {}; } }),
      pullBlock: async () => { throw new Error("must not run"); },
      expectedReason: /tracker-http-503/,
    },
    {
      name: "tracker connection refused",
      getOidcToken: async () => "jwt-token-conn",
      fetchImpl: async () => { throw new Error("ECONNREFUSED 127.0.0.1:8787"); },
      pullBlock: async () => { throw new Error("must not run"); },
      expectedReason: /tracker-error/,
    },
    {
      name: "zero peers online",
      getOidcToken: async () => "jwt-token-empty",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { blocks: [{ block_id: "b1", trust_tier: "fleet_attested", distance: 0, peers: [] }] };
        },
      }),
      pullBlock: async () => { throw new Error("must not run"); },
      expectedReason: /zero-peers-online/,
    },
    {
      name: "OIDC token unavailable",
      getOidcToken: async () => null,
      fetchImpl: async () => { throw new Error("must not run"); },
      pullBlock: async () => { throw new Error("must not run"); },
      expectedReason: /oidc-unavailable/,
    },
    {
      name: "first-chunk timeout",
      getOidcToken: async () => "jwt-token-timeout",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          return {
            blocks: [
              {
                block_id: "b-slow",
                trust_tier: "fleet_attested",
                distance: 0,
                peers: [{ peer_id: "p1", direct_addrs: ["100.64.0.1:7878"] }],
              },
            ],
          };
        },
      }),
      pullBlock: async () => new Promise(() => {}),
      expectedReason: /first-chunk-timeout/,
    },
  ];

  for (const c of cases) {
    const outcome = await restorePeerCache({
      config: { ...BASE_CONFIG, budgetMs: 40 },
      repository: "forge-ci/soldr",
      compatKey: "compat-1",
      gitAncestors: ["sha-1"],
      targetDir: "/tmp/target",
      eventName: "push",
      isForkPr: false,
      getOidcToken: c.getOidcToken,
      fetchImpl: c.fetchImpl,
      pullBlock: c.pullBlock,
    });
    assert.equal(outcome.status, "peer-fallback", c.name);
    assert.equal(outcome.hit, false, c.name);
    assert.equal(outcome.skipActionsCache, false, c.name);
    assert.match(outcome.fallbackReason ?? "", c.expectedReason, c.name);
  }
});

test("fork PR and pull_request_target can restore fleet-attested seed but NEVER announce in post", async () => {
  let announceCalls = 0;
  const fetchImpl: PeerFetchLike = async (url) => {
    if (url.endsWith("/announce")) announceCalls += 1;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          blocks: [
            {
              block_id: "dev-untrusted",
              trust_tier: "developer_signed",
              distance: 0,
              peers: [{ peer_id: "dev1", direct_addrs: ["100.64.0.9:7878"] }],
            },
            {
              block_id: "fleet-seed-ok",
              trust_tier: "fleet_attested",
              distance: 2,
              peers: [{ peer_id: "dell1", direct_addrs: ["100.64.0.1:7878"] }],
            },
          ],
        };
      },
    };
  };

  for (const [eventName, isForkPr] of [
    ["pull_request", true],
    ["pull_request_target", false],
  ] as const) {
    const restored = await restorePeerCache({
      config: { ...BASE_CONFIG, trust: "developer-signed" },
      repository: "forge-ci/soldr",
      compatKey: "compat-1",
      gitAncestors: ["sha-1"],
      targetDir: "/tmp/target",
      eventName,
      isForkPr,
      getOidcToken: async () => "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmb3JrIn0.c2lnbmF0dXJlMTIzNDU",
      fetchImpl,
      pullBlock: async ({ block }) => {
        // Must skip developer_signed even though distance=0 and pick fleet_attested seed.
        assert.equal(block.block_id, "fleet-seed-ok");
        return {
          ok: true,
          pathKind: "relay",
          bytesTransferred: 1024,
          dedupSavedBytes: 512,
          durationMs: 12,
        };
      },
    });
    assert.equal(restored.status, "peer-hit");

    const pub = await publishPeerCache({
      config: BASE_CONFIG,
      repository: "forge-ci/soldr",
      blockId: "fork-block",
      compatKey: "compat-1",
      gitCommit: "deadbeef",
      attestationSha256: "abc",
      eventName,
      isForkPr,
      saveAllowed: true,
      getOidcToken: async () => "should-not-be-called",
      fetchImpl,
    });
    assert.equal(pub.published, false);
    assert.equal(pub.reason, "fork-pr-read-only");
  }
  assert.equal(announceCalls, 0);
});

test("OIDC JWTs, nonces, and transfer codes are masked and never leak into logs or cache-ledger JSON", async () => {
  const secretJwt = "eyJhbGciOiJSUzI1NiJ9.eyJzZWNyZXQiOiJ0b3AifQ.c2VjcmV0X3NpZ25hdHVyZQ";
  const secretNonce = "SUPERSECRETNONCE123456";
  const secretCode = "7-cobalt-guitar-secret";
  const logs: string[] = [];
  const masked: string[] = [];

  const outcome = await restorePeerCache({
    config: BASE_CONFIG,
    repository: "forge-ci/soldr",
    compatKey: "compat-1",
    gitAncestors: ["sha-1"],
    targetDir: "/tmp/target",
    eventName: "push",
    isForkPr: false,
    getOidcToken: async () => secretJwt,
    maskSecret: (v) => masked.push(v),
    log: (m) => logs.push(m),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          blocks: [
            {
              block_id: "b-sec",
              trust_tier: "fleet_attested",
              distance: 0,
              peers: [{ peer_id: "p1", direct_addrs: ["100.64.0.1:7878"] }],
            },
          ],
        };
      },
    }),
    pullBlock: async () => ({
      ok: false,
      pathKind: "relay",
      bytesTransferred: 0,
      dedupSavedBytes: 0,
      durationMs: 5,
      reason: `peer failed bearer=${secretJwt} nonce_b64=${secretNonce} transfer_code=${secretCode}`,
    }),
  });

  const ledgerJson = JSON.stringify(summarizeLedger("hosted", null, null, [peerCacheLedgerLayer(outcome)]));
  const allText = `${logs.join("\n")}\n${ledgerJson}`;

  assert.ok(masked.includes(secretJwt));
  assert.ok(!allText.includes(secretJwt), "JWT leaked");
  assert.ok(!allText.includes(secretNonce), "nonce leaked");
  assert.ok(!allText.includes(secretCode), "transfer_code leaked");
});
