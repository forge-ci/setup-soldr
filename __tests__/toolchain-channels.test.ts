import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

import { resolveDylintPins } from "../src/lib/dylint-pins.js";
import { readRawInputs, resolveSetup } from "../src/lib/resolve-setup.js";
import { resetToolchainRedirectCache } from "../src/lib/soldr-toolchain-origins.cjs";
import { loadToolchainSpec } from "../src/lib/toolchain.js";
import {
  fetchToolchainChannelsManifest,
  OFFLINE_TOOLCHAIN_CHANNELS_SHA256,
  parseCargoToolchainPolicy,
  SOLDR_TOOLCHAIN_CHANNEL_SHA256_ENV,
} from "../src/lib/toolchain-channels.js";
import { createLogger } from "../src/lib/log-utils.js";
import type { RawInputs } from "../src/lib/types.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SAMPLE_MANIFEST_OBJ = {
  schema_version: 1,
  default_channel: "latest",
  channels: {
    latest: {
      rust: { channel: "1.101.0", msrv_train: "1.101" },
      dylint_bundle: "6.7.0-nightly-2026-12-20",
      status: "active",
    },
    floating: {
      rust: { channel: "1.101.0", msrv_train: "1.101" },
      dylint_bundle: "6.7.0-nightly-2026-12-20",
      status: "active",
    },
    canary: {
      rust: { channel: "1.102.0", msrv_train: "1.102" },
      dylint_bundle: "6.7.0-nightly-2026-12-20",
      status: "canary",
    },
  },
  dylint_bundles: {
    "6.7.0-nightly-2026-12-20": {
      cargo_dylint_version: "6.7.0",
      dylint_link_version: "6.7.0",
      nightly: "nightly-2026-12-20",
      rustc_release: "1.103.0-nightly",
      rustc_commit_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      status: "active",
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
};

const SAMPLE_MANIFEST_BYTES = Buffer.from(JSON.stringify(SAMPLE_MANIFEST_OBJ, null, 2), "utf8");
const SAMPLE_MANIFEST_SHA256 = createHash("sha256").update(SAMPLE_MANIFEST_BYTES).digest("hex");

function makeStubFetch(
  responses: Record<string, { status: number; body: Buffer | string }>,
): typeof fetch {
  return (async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const match = responses[url];
    if (!match) return new Response("not found", { status: 404 });
    return new Response(new Uint8Array(Buffer.isBuffer(match.body) ? match.body : Buffer.from(match.body, "utf8")), {
      status: match.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

function minimalRawInputs(overrides: Partial<RawInputs> = {}): RawInputs {
  return {
    ...readRawInputs({
      INPUT_ENABLE: "true",
      INPUT_VERSION: "0.9.69",
      INPUT_REPO: "forge-ci/soldr",
      INPUT_CACHE: "false",
      INPUT_TIMESTAMPS: "false",
      INPUT_DYLINT: "true",
      INPUT_DYLINT_FOUNDATION_CACHE: "false",
      INPUT_DYLINT_OUTPUT_CACHE: "false",
      INPUT_PERSISTENT_ROOT: "off",
    }),
    ...overrides,
  };
}

test("parseCargoToolchainPolicy reads workspace.metadata.soldr.toolchain", () => {
  const ws = mkTmp("tc-policy-");
  fs.writeFileSync(
    path.join(ws, "Cargo.toml"),
    '[workspace]\nmembers = []\n\n[workspace.metadata.soldr.toolchain]\nchannel = "floating"\ndylint = "floating"\n',
    "utf8",
  );
  const policy = parseCargoToolchainPolicy(ws);
  assert.ok(policy);
  assert.equal(policy.source, "workspace.metadata.soldr.toolchain");
  assert.equal(policy.channel, "floating");
  assert.equal(policy.dylint, "floating");
});

test("fetchToolchainChannelsManifest fails over across origins and verifies SHA-256", async () => {
  resetToolchainRedirectCache();
  const stubFetch = makeStubFetch({
    "https://forge-ci.github.io/soldr-toolchain/toolchain-channels.v1.json": { status: 503, body: "down" },
    "https://zackees.github.io/soldr-toolchain/toolchain-channels.v1.json": {
      status: 200,
      body: SAMPLE_MANIFEST_BYTES,
    },
  });

  const loaded = await fetchToolchainChannelsManifest({
    env: {
      SOLDR_TOOLCHAIN_REDIRECT: "0",
      [SOLDR_TOOLCHAIN_CHANNEL_SHA256_ENV]: SAMPLE_MANIFEST_SHA256,
    },
    fetch: stubFetch,
  });

  assert.equal(loaded.source, "fetched");
  assert.equal(loaded.sha256, SAMPLE_MANIFEST_SHA256);
  assert.equal(loaded.url, "https://zackees.github.io/soldr-toolchain/toolchain-channels.v1.json");
  assert.equal(loaded.manifest.channels["floating"]?.rust.channel, "1.101.0");
});

test("fetchToolchainChannelsManifest fails closed on SOLDR_TOOLCHAIN_CHANNEL_SHA256 mismatch", async () => {
  resetToolchainRedirectCache();
  const stubFetch = makeStubFetch({
    "https://forge-ci.github.io/soldr-toolchain/toolchain-channels.v1.json": {
      status: 200,
      body: SAMPLE_MANIFEST_BYTES,
    },
  });

  await assert.rejects(
    fetchToolchainChannelsManifest({
      env: {
        SOLDR_TOOLCHAIN_REDIRECT: "0",
        [SOLDR_TOOLCHAIN_CHANNEL_SHA256_ENV]: "0".repeat(64),
      },
      fetch: stubFetch,
    }),
    /SHA-256 mismatch/,
  );
});

test("fetchToolchainChannelsManifest uses embedded offline fallback when origins fail", async () => {
  resetToolchainRedirectCache();
  const logs: string[] = [];
  const loaded = await fetchToolchainChannelsManifest({
    env: { SOLDR_TOOLCHAIN_REDIRECT: "0" },
    fetch: makeStubFetch({}),
    log: (msg) => logs.push(msg),
  });

  assert.equal(loaded.source, "offline-fallback");
  assert.equal(loaded.sha256, OFFLINE_TOOLCHAIN_CHANNELS_SHA256);
  assert.equal(loaded.manifest.channels["floating"]?.rust.channel, "1.100.1");
  assert.ok(logs.some((m) => m.includes("offline fallback")));
});

test("loadToolchainSpec resolves [workspace.metadata.soldr.toolchain] floating channel over MSRV floor", async () => {
  resetToolchainRedirectCache();
  const ws = mkTmp("tc-float-");
  fs.writeFileSync(path.join(ws, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.100.1"\n', "utf8");
  fs.writeFileSync(
    path.join(ws, "Cargo.toml"),
    '[workspace]\nmembers = []\n\n[workspace.metadata.soldr.toolchain]\nchannel = "floating"\n',
    "utf8",
  );
  const stubFetch = makeStubFetch({
    "https://forge-ci.github.io/soldr-toolchain/toolchain-channels.v1.json": {
      status: 200,
      body: SAMPLE_MANIFEST_BYTES,
    },
  });

  const spec = await loadToolchainSpec({
    workspace: ws,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: "",
    env: { SOLDR_TOOLCHAIN_REDIRECT: "0" },
    fetch: stubFetch,
  });

  assert.equal(spec.channel, "1.101.0");
  assert.equal(spec.cacheChannel, "1.101.0");
  assert.equal(spec.source, "workspace.metadata.soldr.toolchain");
  assert.equal(spec.requestedChannel, "floating");
  assert.equal(spec.channelManifestSha256, SAMPLE_MANIFEST_SHA256);
  assert.equal(spec.dylintBundle?.bundleId, "6.7.0-nightly-2026-12-20");
  assert.equal(spec.dylintBundle?.cargoDylintVersion, "6.7.0");
});

test("resolveDylintPins prefers dylint_bundles over static SOLDR_DYLINT_PINS fallback", () => {
  const fromBundle = resolveDylintPins({
    soldrVersion: "0.9.67",
    manifest: SAMPLE_MANIFEST_OBJ as unknown as import("../src/lib/toolchain-channels.js").ToolchainChannelsManifest,
    channelName: "floating",
  });
  assert.equal(fromBundle.source, "dylint-bundles");
  assert.equal(fromBundle.cargoDylintVersion, "6.7.0");
  assert.equal(fromBundle.dylintLinkVersion, "6.7.0");
  assert.equal(fromBundle.nightly, "nightly-2026-12-20");

  const offline = resolveDylintPins({ soldrVersion: "0.9.67" });
  assert.equal(offline.source, "static-fallback");
  assert.equal(offline.cargoDylintVersion, "6.2.0");
  assert.equal(offline.dylintLinkVersion, "6.2.0");
});

test("resolveSetup exports SOLDR_TOOLCHAIN_CHANNEL_SHA256, RUSTUP_TOOLCHAIN, and dylint_bundles pins", async () => {
  resetToolchainRedirectCache();
  const ws = mkTmp("tc-resolve-");
  const tempDir = mkTmp("tc-temp-");
  fs.writeFileSync(path.join(ws, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.100.1"\n', "utf8");
  fs.writeFileSync(
    path.join(ws, "Cargo.toml"),
    '[workspace]\nmembers = []\n\n[workspace.metadata.soldr.toolchain]\nchannel = "floating"\n',
    "utf8",
  );
  fs.writeFileSync(path.join(ws, "Cargo.lock"), "version = 3\n", "utf8");

  const stubFetch = makeStubFetch({
    "https://forge-ci.github.io/soldr-toolchain/toolchain-channels.v1.json": {
      status: 200,
      body: SAMPLE_MANIFEST_BYTES,
    },
  });

  const env: Record<string, string | undefined> = {
    SOLDR_TOOLCHAIN_REDIRECT: "0",
    HOME: tempDir,
    RUNNER_TEMP: tempDir,
  };

  const resolved = await resolveSetup(
    {
      workspace: ws,
      runnerTemp: tempDir,
      runnerOs: "Linux",
      runnerArch: "X64",
      githubSha: "1".repeat(40),
      parentSha: "2".repeat(40),
      githubToken: "",
      env,
      logger: createLogger({ INPUT_TIMESTAMPS: "false" }),
    },
    minimalRawInputs(),
    {
      fetch: stubFetch,
      systemRustupOverride: () => false,
    },
  );

  assert.equal(resolved.toolchain.channel, "1.101.0");
  assert.equal(resolved.envExports[SOLDR_TOOLCHAIN_CHANNEL_SHA256_ENV], SAMPLE_MANIFEST_SHA256);
  assert.equal(resolved.envExports["RUSTUP_TOOLCHAIN"], "1.101.0");
  assert.equal(resolved.envExports["SETUP_SOLDR_TOOLCHAIN_CHANNEL"], "1.101.0");
  assert.equal(resolved.dylintCache.cargoDylintVersion, "6.7.0");
  assert.equal(resolved.dylintCache.dylintLinkVersion, "6.7.0");
  assert.equal(resolved.dylintCache.toolchain, "nightly-2026-12-20");
});
