import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  loadToolchainSpec,
  resolveToolchainCacheChannel,
  rollingToolchainAlias,
  systemRustupSatisfiesRequest,
} from "../src/lib/toolchain.js";
import type { ToolchainSpec } from "../src/lib/types.js";

const tmpDirs: string[] = [];

after(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

test("rollingToolchainAlias recognizes plain stable/beta/nightly", () => {
  assert.equal(rollingToolchainAlias("stable"), "stable");
  assert.equal(rollingToolchainAlias("beta"), "beta");
  assert.equal(rollingToolchainAlias("nightly"), "nightly");
});

test("rollingToolchainAlias recognizes host-suffixed forms", () => {
  assert.equal(rollingToolchainAlias("stable-x86_64-unknown-linux-gnu"), "stable");
  assert.equal(rollingToolchainAlias("nightly-x86_64-pc-windows-msvc"), "nightly");
});

test("rollingToolchainAlias rejects dated nightly forms", () => {
  assert.equal(rollingToolchainAlias("nightly-2024-04-01"), null);
  assert.equal(rollingToolchainAlias("beta-2024-04-01"), null);
});

test("rollingToolchainAlias rejects pinned versions", () => {
  assert.equal(rollingToolchainAlias("1.95.0"), null);
  assert.equal(rollingToolchainAlias("1.78.0-x86_64-unknown-linux-gnu"), null);
});

test("rollingToolchainAlias is case insensitive", () => {
  assert.equal(rollingToolchainAlias("STABLE"), "stable");
  assert.equal(rollingToolchainAlias("  Nightly  "), "nightly");
});

// Provide a global.fetch stub via mocking through a wrapper.
async function withFetch<T>(handler: (input: string) => Response, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown): Promise<Response> => {
    const url = typeof input === "string" ? input : String(input);
    return handler(url);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test("resolveToolchainCacheChannel pinned passes through without fetch", async () => {
  let called = false;
  await withFetch(
    () => {
      called = true;
      return new Response("");
    },
    async () => {
      assert.equal(await resolveToolchainCacheChannel("1.95.0"), "1.95.0");
    },
  );
  assert.equal(called, false);
});

test("resolveToolchainCacheChannel rolling stable resolves to version", async () => {
  await withFetch(
    () => new Response('[pkg.rust]\nversion = "1.95.0 (59807616e 2026-04-14)"\n', { status: 200 }),
    async () => {
      assert.equal(await resolveToolchainCacheChannel("stable"), "1.95.0");
    },
  );
});

test("resolveToolchainCacheChannel rolling beta keeps beta suffix", async () => {
  await withFetch(
    () => new Response('[pkg.rust]\nversion = "1.96.0-beta.3 (deadbeef 2026-04-20)"\n', { status: 200 }),
    async () => {
      assert.equal(await resolveToolchainCacheChannel("beta"), "1.96.0-beta.3");
    },
  );
});

test("resolveToolchainCacheChannel host-suffixed alias uses manifest", async () => {
  await withFetch(
    () => new Response('[pkg.rust]\nversion = "1.95.0 (x 2026-04-14)"\n', { status: 200 }),
    async () => {
      assert.equal(
        await resolveToolchainCacheChannel("stable-x86_64-unknown-linux-gnu"),
        "1.95.0",
      );
    },
  );
});

test("resolveToolchainCacheChannel falls back when fetch fails", async () => {
  await withFetch(
    () => {
      throw new Error("offline");
    },
    async () => {
      assert.equal(await resolveToolchainCacheChannel("stable"), "stable");
    },
  );
});

test("resolveToolchainCacheChannel falls back when http status not ok", async () => {
  await withFetch(
    () => new Response("nope", { status: 503 }),
    async () => {
      assert.equal(await resolveToolchainCacheChannel("nightly"), "nightly");
    },
  );
});

test("resolveToolchainCacheChannel falls back when manifest missing pkg.rust", async () => {
  await withFetch(
    () => new Response("[other]\nname = 'no rust'\n", { status: 200 }),
    async () => {
      assert.equal(await resolveToolchainCacheChannel("stable"), "stable");
    },
  );
});

test("loadToolchainSpec default when toolchain file missing", async () => {
  const ws = mkTmp("ws-");
  const spec = await loadToolchainSpec({
    workspace: ws,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: "",
  });
  assert.equal(spec.channel, "stable");
  assert.equal(spec.profile, "minimal");
  assert.deepEqual(spec.components, []);
  assert.deepEqual(spec.targets, []);
  assert.equal(spec.source, "default");
  assert.equal(spec.fileHash, "none");
});

test("loadToolchainSpec reads channel from rust-toolchain.toml", async () => {
  const ws = mkTmp("ws-");
  fs.writeFileSync(
    path.join(ws, "rust-toolchain.toml"),
    '[toolchain]\nchannel = "1.78.0"\nprofile = "default"\ncomponents = ["clippy", "rustfmt"]\ntargets = ["wasm32-unknown-unknown"]\n',
    "utf8",
  );
  const spec = await loadToolchainSpec({
    workspace: ws,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: "",
  });
  assert.equal(spec.channel, "1.78.0");
  assert.equal(spec.profile, "default");
  assert.deepEqual(spec.components, ["clippy", "rustfmt"]);
  assert.deepEqual(spec.targets, ["wasm32-unknown-unknown"]);
  assert.equal(spec.source, "rust-toolchain.toml");
  assert.match(spec.fileHash, /^[0-9a-f]{16}$/);
});

test("loadToolchainSpec override beats file", async () => {
  const ws = mkTmp("ws-");
  fs.writeFileSync(
    path.join(ws, "rust-toolchain.toml"),
    '[toolchain]\nchannel = "1.78.0"\n',
    "utf8",
  );
  const spec = await loadToolchainSpec({
    workspace: ws,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: "1.95.0",
  });
  assert.equal(spec.channel, "1.95.0");
  assert.equal(spec.source, "input");
});

test("loadToolchainSpec warns when override disagrees with rust-toolchain.toml channel", async () => {
  const ws = mkTmp("ws-");
  fs.writeFileSync(
    path.join(ws, "rust-toolchain.toml"),
    '[toolchain]\nchannel = "1.98.1"\n',
    "utf8",
  );
  const warnings: string[] = [];
  const logs: string[] = [];
  const spec = await loadToolchainSpec({
    workspace: ws,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: "1.95.0",
    log: (msg) => logs.push(msg),
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(spec.channel, "1.95.0");
  assert.equal(spec.source, "input");
  assert.equal(warnings.length, 1, `expected 1 warning, got ${JSON.stringify(warnings)}`);
  assert.match(warnings[0]!, /1\.95\.0/);
  assert.match(warnings[0]!, /1\.98\.1/);
  assert.match(warnings[0]!, /rust-toolchain\.toml/);
  assert.match(warnings[0]!, /drift/i);
  assert.equal(logs.length, 0, "should not duplicate warning into log when warn callback is provided");

  // Fallback to log when warn callback is omitted.
  const fallbackLogs: string[] = [];
  await loadToolchainSpec({
    workspace: ws,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: "1.95.0",
    log: (msg) => fallbackLogs.push(msg),
  });
  assert.equal(fallbackLogs.length, 1, `expected 1 fallback log warning, got ${JSON.stringify(fallbackLogs)}`);
  assert.match(fallbackLogs[0]!, /1\.95\.0/);
  assert.match(fallbackLogs[0]!, /1\.98\.1/);
  assert.match(fallbackLogs[0]!, /rust-toolchain\.toml/);
});

test("loadToolchainSpec does not warn when override matches file or no file exists", async () => {
  const wsWithFile = mkTmp("ws-match-");
  fs.writeFileSync(
    path.join(wsWithFile, "rust-toolchain.toml"),
    '[toolchain]\nchannel = "1.98.1"\n',
    "utf8",
  );
  const matchWarnings: string[] = [];
  const matchLogs: string[] = [];
  const matched = await loadToolchainSpec({
    workspace: wsWithFile,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: " 1.98.1 ",
    log: (msg) => matchLogs.push(msg),
    warn: (msg) => matchWarnings.push(msg),
  });
  assert.equal(matched.channel, "1.98.1");
  assert.equal(matched.source, "input");
  assert.deepEqual(matchWarnings, []);
  assert.deepEqual(matchLogs, []);

  // No rust-toolchain.toml (default source): explicit input should not warn.
  const wsNoFile = mkTmp("ws-nofile-");
  const noFileWarnings: string[] = [];
  const noFileLogs: string[] = [];
  const noFile = await loadToolchainSpec({
    workspace: wsNoFile,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: "1.95.0",
    log: (msg) => noFileLogs.push(msg),
    warn: (msg) => noFileWarnings.push(msg),
  });
  assert.equal(noFile.channel, "1.95.0");
  assert.equal(noFile.source, "input");
  assert.deepEqual(noFileWarnings, []);
  assert.deepEqual(noFileLogs, []);

  // rust-toolchain.toml without a channel key: explicit input should not warn.
  const wsNoChannel = mkTmp("ws-nochannel-");
  fs.writeFileSync(
    path.join(wsNoChannel, "rust-toolchain.toml"),
    '[toolchain]\ncomponents = ["clippy"]\n',
    "utf8",
  );
  const noChannelWarnings: string[] = [];
  await loadToolchainSpec({
    workspace: wsNoChannel,
    toolchainFile: "rust-toolchain.toml",
    toolchainOverride: "1.95.0",
    warn: (msg) => noChannelWarnings.push(msg),
  });
  assert.deepEqual(noChannelWarnings, []);
});

test("systemRustupSatisfiesRequest returns false when rustup missing", async () => {
  const ts: ToolchainSpec = {
    channel: "stable",
    cacheChannel: "1.95.0",
    profile: "minimal",
    components: [],
    targets: [],
    source: "default",
    fileHash: "none",
  };
  const ok = await systemRustupSatisfiesRequest({
    cargoHome: "/fake/cargo",
    rustupHome: "/fake/rustup",
    toolchain: ts,
    env: {},
    deps: { which: async () => null },
  });
  assert.equal(ok, false);
});

test("systemRustupSatisfiesRequest matches when all installed", async () => {
  const ts: ToolchainSpec = {
    channel: "stable",
    cacheChannel: "1.95.0",
    profile: "minimal",
    components: ["clippy"],
    targets: ["wasm32-unknown-unknown"],
    source: "default",
    fileHash: "none",
  };
  let call = 0;
  const ok = await systemRustupSatisfiesRequest({
    cargoHome: "/fake/cargo",
    rustupHome: "/fake/rustup",
    toolchain: ts,
    env: {},
    deps: {
      which: async () => "/fake/rustup",
      rustupInstalledNames: async () => {
        call += 1;
        if (call === 1) return new Set(["stable-x86_64-unknown-linux-gnu"]);
        if (call === 2) return new Set(["clippy-x86_64-unknown-linux-gnu"]);
        return new Set(["wasm32-unknown-unknown"]);
      },
      installedToolchainRelease: async () => "1.95.0",
    },
  });
  assert.equal(ok, true);
});

test("systemRustupSatisfiesRequest fails when release mismatch on rolling channel", async () => {
  const ts: ToolchainSpec = {
    channel: "stable",
    cacheChannel: "1.95.0",
    profile: "minimal",
    components: [],
    targets: [],
    source: "default",
    fileHash: "none",
  };
  const ok = await systemRustupSatisfiesRequest({
    cargoHome: "/fake/cargo",
    rustupHome: "/fake/rustup",
    toolchain: ts,
    env: {},
    deps: {
      which: async () => "/fake/rustup",
      rustupInstalledNames: async () => new Set(["stable"]),
      installedToolchainRelease: async () => "1.94.1",
    },
  });
  assert.equal(ok, false);
});

test("systemRustupSatisfiesRequest fails when component missing", async () => {
  const ts: ToolchainSpec = {
    channel: "stable",
    cacheChannel: "1.95.0",
    profile: "minimal",
    components: ["miri"],
    targets: [],
    source: "default",
    fileHash: "none",
  };
  let call = 0;
  const ok = await systemRustupSatisfiesRequest({
    cargoHome: "/fake/cargo",
    rustupHome: "/fake/rustup",
    toolchain: ts,
    env: {},
    deps: {
      which: async () => "/fake/rustup",
      rustupInstalledNames: async () => {
        call += 1;
        if (call === 1) return new Set(["stable-x86_64-unknown-linux-gnu"]);
        return new Set(["clippy"]);
      },
      installedToolchainRelease: async () => "1.95.0",
    },
  });
  assert.equal(ok, false);
});

test("systemRustupSatisfiesRequest FS fast-path skips rustup spawn when channel absent on disk (#304)", async () => {
  const root = mkTmp("fs-probe-");
  const rustupHome = path.join(root, "rustup");
  fs.mkdirSync(path.join(rustupHome, "toolchains", "nightly-x86_64-unknown-linux-gnu"), {
    recursive: true,
  });
  const ts: ToolchainSpec = {
    channel: "1.94.1",
    cacheChannel: "1.94.1",
    profile: "minimal",
    components: [],
    targets: [],
    source: "default",
    fileHash: "none",
  };
  let rustupCalls = 0;
  try {
    const ok = await systemRustupSatisfiesRequest({
      cargoHome: "/fake/cargo",
      rustupHome,
      toolchain: ts,
      env: {},
      deps: {
        which: async () => {
          rustupCalls += 1;
          return "/fake/rustup";
        },
        rustupInstalledNames: async () => {
          rustupCalls += 1;
          return new Set();
        },
      },
    });
    assert.equal(ok, false);
    assert.equal(
      rustupCalls,
      0,
      "FS readdir should rule out before any which()/rustup spawn",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("systemRustupSatisfiesRequest FS fast-path matches channel from on-disk toolchain dir (#304)", async () => {
  const root = mkTmp("fs-probe-");
  const rustupHome = path.join(root, "rustup");
  fs.mkdirSync(path.join(rustupHome, "toolchains", "1.94.1-x86_64-unknown-linux-gnu"), {
    recursive: true,
  });
  const ts: ToolchainSpec = {
    channel: "1.94.1",
    cacheChannel: "1.94.1",
    profile: "minimal",
    components: [],
    targets: [],
    source: "default",
    fileHash: "none",
  };
  let installedNamesCalls = 0;
  try {
    const ok = await systemRustupSatisfiesRequest({
      cargoHome: "/fake/cargo",
      rustupHome,
      toolchain: ts,
      env: {},
      deps: {
        which: async () => "/fake/rustup",
        rustupInstalledNames: async () => {
          installedNamesCalls += 1;
          return new Set();
        },
      },
    });
    assert.equal(ok, true);
    assert.equal(
      installedNamesCalls,
      0,
      "FS-only path with no components/targets must not call rustup at all",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("system Rust release probe uses the selected Soldr and Rust homes", async () => {
  const root = mkTmp("managed rust probe ");
  const rustupHome = path.join(root, "rustup");
  const cargoHome = path.join(root, "cargo");
  fs.mkdirSync(path.join(rustupHome, "toolchains", "stable-x86_64-unknown-linux-gnu"), { recursive: true });
  const marker = path.join(root, "probe.txt");
  const win = process.platform === "win32";
  const fake = path.join(root, win ? "soldr.cmd" : "soldr");
  fs.writeFileSync(fake, win
    ? '@echo off\r\necho %*^|%RUSTUP_TOOLCHAIN%^|%CARGO_HOME%^|%RUSTUP_HOME%^|%SOLDR_AS%^|%SOLDR_BROKER_AUTOSPAWN% > "%PROBE_MARKER%"\r\necho rustc 1.95.0\r\n'
    : '#!/bin/sh\nprintf "%s|%s|%s|%s|%s|%s\\n" "$*" "$RUSTUP_TOOLCHAIN" "$CARGO_HOME" "$RUSTUP_HOME" "$SOLDR_AS" "$SOLDR_BROKER_AUTOSPAWN" > "$PROBE_MARKER"\necho "rustc 1.95.0"\n', { mode: 0o755 });
  const ok = await systemRustupSatisfiesRequest({
    cargoHome, rustupHome, bootstrapSoldr: fake,
    toolchain: { channel: "stable", cacheChannel: "1.95.0", profile: "minimal", components: [], targets: [], source: "default", fileHash: "none" },
    env: { ...process.env, PROBE_MARKER: marker, SOLDR_AS: "0.0.1" },
    deps: { which: async () => "/fake/rustup" },
  });
  assert.equal(ok, true);
  assert.equal(fs.readFileSync(marker, "utf8").trim(), `--no-cache rustc --version|stable|${cargoHome}|${rustupHome}||0`);
});

test("carriedRunnerComponents keeps tool components and drops profile basics and rust-docs", async () => {
  const { carriedRunnerComponents, runnerToolComponents } = await import("../src/lib/toolchain.js");
  const installed = new Set([
    "cargo-aarch64-apple-darwin",
    "clippy-aarch64-apple-darwin",
    "rust-docs-aarch64-apple-darwin",
    "rust-std-aarch64-apple-darwin",
    "rust-std-x86_64-apple-darwin",
    "rustc-aarch64-apple-darwin",
    "rustfmt-aarch64-apple-darwin",
    "rust-src",
  ]);
  assert.deepEqual(carriedRunnerComponents(installed), ["clippy", "rustfmt", "rust-src"]);
  const calls: string[][] = [];
  const carried = await runnerToolComponents({
    cargoHome: "/c", rustupHome: "/r", channel: "stable", env: {},
    deps: {
      which: async () => "/usr/bin/rustup",
      rustupInstalledNames: async (_rustup, args, env) => {
        calls.push([...args, env["RUSTUP_HOME"] ?? ""]);
        return installed;
      },
    },
  });
  assert.deepEqual(carried, ["clippy", "rustfmt", "rust-src"]);
  assert.deepEqual(calls, [["component", "list", "--toolchain", "stable", "--installed", "/r"]]);
  const noRustup = await runnerToolComponents({ cargoHome: "/c", rustupHome: "/r", channel: "stable", env: {}, deps: { which: async () => null } });
  assert.deepEqual(noRustup, []);
});
