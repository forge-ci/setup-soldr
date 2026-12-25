import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  checkToolchainReadyOnDisk,
  ensureRustToolchain,
  provisionForgePublicToolchain,
  rustupProfileMatches,
  shouldRefreshToolchain,
  shouldSkipRefreshForExactHit,
  tryDelegateToSoldrToolchainEnsure,
  type WarmToolchainIO,
} from "../src/lib/ensure-rust-toolchain.js";
import { resolveRustupStrategy } from "../src/lib/resolve-setup.js";
import type { ResolveResult } from "../src/lib/types.js";

test("rustup profile check recognizes the existing profile", async () => {
  const matches = await rustupProfileMatches("rustup", "minimal", async (command, args) => {
    assert.equal(command, "rustup");
    assert.deepEqual(args, ["show", "profile"]);
    return { code: 0, stdout: "minimal\r\n" };
  });
  assert.equal(matches, true);
});

test("rustup profile check requires a successful, exact match", async () => {
  assert.equal(await rustupProfileMatches("rustup", "minimal", async () => ({
    code: 0, stdout: "default\n",
  })), false);
  assert.equal(await rustupProfileMatches("rustup", "minimal", async () => ({
    code: 1, stdout: "minimal\n",
  })), false);
});

test("shouldRefreshToolchain recognizes rolling aliases", () => {
  assert.equal(shouldRefreshToolchain("stable"), true);
  assert.equal(shouldRefreshToolchain("beta"), true);
  assert.equal(shouldRefreshToolchain("nightly"), true);
});

test("shouldRefreshToolchain handles host-suffixed rolling channels", () => {
  assert.equal(shouldRefreshToolchain("stable-x86_64-unknown-linux-gnu"), true);
  assert.equal(shouldRefreshToolchain("nightly-aarch64-apple-darwin"), true);
});

test("shouldRefreshToolchain does not refresh pinned versions", () => {
  assert.equal(shouldRefreshToolchain("1.78.0"), false);
  assert.equal(shouldRefreshToolchain("nightly-2024-04-01"), false);
  assert.equal(shouldRefreshToolchain("beta-2024-05-15"), false);
});

test("shouldRefreshToolchain rejects empty/whitespace input", () => {
  assert.equal(shouldRefreshToolchain(""), false);
  assert.equal(shouldRefreshToolchain("   "), false);
});

test("shouldSkipRefreshForExactHit requires exact match", () => {
  assert.equal(
    shouldSkipRefreshForExactHit("stable", "1.78.0", true, "1.78.0"),
    true,
  );
});

test("shouldSkipRefreshForExactHit fails when releases differ", () => {
  assert.equal(
    shouldSkipRefreshForExactHit("stable", "1.78.0", true, "1.77.0"),
    false,
  );
  assert.equal(
    shouldSkipRefreshForExactHit("stable", "1.78.0", true, null),
    false,
  );
});

test("shouldSkipRefreshForExactHit requires setup-cache exact hit", () => {
  assert.equal(
    shouldSkipRefreshForExactHit("stable", "1.78.0", false, "1.78.0"),
    false,
  );
});

test("shouldSkipRefreshForExactHit requires expected release to be set", () => {
  assert.equal(
    shouldSkipRefreshForExactHit("stable", "", true, "1.78.0"),
    false,
  );
});

test("shouldSkipRefreshForExactHit returns false for non-rolling toolchains", () => {
  assert.equal(
    shouldSkipRefreshForExactHit("1.78.0", "1.78.0", true, "1.78.0"),
    false,
  );
});

// --- resolveRustupStrategy (setup-soldr#105) ---

test("resolveRustupStrategy forces managed on darwin when system requested", () => {
  const warnings: string[] = [];
  const result = resolveRustupStrategy({
    requested: "system",
    platform: "darwin",
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(result, "managed");
  assert.equal(warnings.length, 1);
  const warning = warnings[0] ?? "";
  // Warning must explain WHY so users debugging cache-hit changes get a hint.
  assert.match(warning, /macOS/);
  assert.match(warning, /managed/);
  assert.match(warning, /conflict/i);
  assert.match(warning, /105/);
});

test("resolveRustupStrategy leaves managed alone on darwin", () => {
  const warnings: string[] = [];
  const result = resolveRustupStrategy({
    requested: "managed",
    platform: "darwin",
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(result, "managed");
  assert.equal(warnings.length, 0);
});

test("resolveRustupStrategy leaves explicit alone on darwin", () => {
  // Explicit means the caller set RUSTUP_HOME — respect that choice.
  const warnings: string[] = [];
  const result = resolveRustupStrategy({
    requested: "explicit",
    platform: "darwin",
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(result, "explicit");
  assert.equal(warnings.length, 0);
});

test("resolveRustupStrategy does not fire on linux", () => {
  const warnings: string[] = [];
  const result = resolveRustupStrategy({
    requested: "system",
    platform: "linux",
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(result, "system");
  assert.equal(warnings.length, 0);
});

test("resolveRustupStrategy does not fire on win32", () => {
  const warnings: string[] = [];
  const result = resolveRustupStrategy({
    requested: "system",
    platform: "win32",
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(result, "system");
  assert.equal(warnings.length, 0);
});

test("resolveRustupStrategy works without a warn callback", () => {
  // The override on darwin must not throw when no warn callback is provided.
  const result = resolveRustupStrategy({
    requested: "system",
    platform: "darwin",
  });
  assert.equal(result, "managed");
});

// --- Delegation to `soldr toolchain ensure --json` (Wave 3.4 / setup-soldr#133) ---

type ExecResult = { code: number; stdout: string; stderr: string };
type ExecFn = (cmd: string, args: string[]) => Promise<ExecResult>;

function mkExec(map: Record<string, ExecResult>): ExecFn {
  return async (_cmd, args) => {
    const key = args.join(" ");
    return map[key] ?? { code: 127, stdout: "", stderr: `mock: no entry for ${key}` };
  };
}

test("tryDelegateToSoldrToolchainEnsure delegates when soldr 0.7.35 is installed", async () => {
  const ensurePayload = {
    schema_version: 1,
    channel: "1.94.1",
    rustup_bootstrapped: false,
    components_added: ["rustfmt", "clippy"],
    targets_added: ["x86_64-pc-windows-gnu"],
    plugins_installed: [],
    smoke_verify: { cargo_version: "cargo 1.94.1", rustc_version: "rustc 1.94.1", ok: true },
    elapsed_ms: 100,
  };
  const exec = mkExec({
    "version --json": { code: 0, stdout: JSON.stringify({ soldr_version: "0.7.35" }), stderr: "" },
    "toolchain ensure --json --channel 1.94.1 --profile minimal --component rustfmt --component clippy --target x86_64-pc-windows-gnu": {
      code: 0,
      stdout: JSON.stringify(ensurePayload),
      stderr: "",
    },
  });
  const result = await tryDelegateToSoldrToolchainEnsure({
    soldrPath: "/fake/soldr",
    channel: "1.94.1",
    profile: "minimal",
    components: ["rustfmt", "clippy"],
    targets: ["x86_64-pc-windows-gnu"],
    exec,
  });
  assert.notEqual(result, null);
  assert.equal(result!.channel, "1.94.1");
  assert.deepEqual(result!.componentsAdded, ["rustfmt", "clippy"]);
});

test("tryDelegateToSoldrToolchainEnsure returns null for soldr 0.7.34 (fallback path)", async () => {
  const exec = mkExec({
    "version --json": { code: 0, stdout: JSON.stringify({ soldr_version: "0.7.34" }), stderr: "" },
  });
  const result = await tryDelegateToSoldrToolchainEnsure({
    soldrPath: "/fake/soldr",
    channel: "1.94.1",
    profile: "minimal",
    components: [],
    targets: [],
    exec,
  });
  assert.equal(result, null);
});

test("tryDelegateToSoldrToolchainEnsure returns null when soldr binary missing", async () => {
  const exec: ExecFn = async () => ({ code: 127, stdout: "", stderr: "ENOENT" });
  const result = await tryDelegateToSoldrToolchainEnsure({
    soldrPath: "/no/such/path",
    channel: "1.94.1",
    profile: "minimal",
    components: [],
    targets: [],
    exec,
  });
  assert.equal(result, null);
});

test("tryDelegateToSoldrToolchainEnsure returns null for passthrough stub", async () => {
  const exec = mkExec({
    "version --json": {
      code: 0,
      stdout: JSON.stringify({ soldr_version: "passthrough", setup_soldr_passthrough: true }),
      stderr: "",
    },
  });
  const result = await tryDelegateToSoldrToolchainEnsure({
    soldrPath: "/fake/soldr",
    channel: "1.94.1",
    profile: "minimal",
    components: [],
    targets: [],
    exec,
  });
  assert.equal(result, null);
});

test("tryDelegateToSoldrToolchainEnsure returns null on schema_version mismatch", async () => {
  const exec = mkExec({
    "version --json": { code: 0, stdout: JSON.stringify({ soldr_version: "0.7.35" }), stderr: "" },
    "toolchain ensure --json --channel 1.94.1 --profile minimal": {
      code: 0,
      stdout: JSON.stringify({ schema_version: 99, channel: "1.94.1" }),
      stderr: "",
    },
  });
  const warnings: string[] = [];
  const result = await tryDelegateToSoldrToolchainEnsure({
    soldrPath: "/fake/soldr",
    channel: "1.94.1",
    profile: "minimal",
    components: [],
    targets: [],
    exec,
    warn: (msg) => warnings.push(msg),
  });
  assert.equal(result, null);
  // The schema_version warning must surface.
  assert.ok(warnings.some((w) => /schema_version/.test(w)));
});

test("tryDelegateToSoldrToolchainEnsure returns null when subcommand fails", async () => {
  const exec = mkExec({
    "version --json": { code: 0, stdout: JSON.stringify({ soldr_version: "0.7.35" }), stderr: "" },
    "toolchain ensure --json --channel 1.94.1 --profile minimal": {
      code: 1,
      stdout: "",
      stderr: "rustup install failed",
    },
  });
  const result = await tryDelegateToSoldrToolchainEnsure({
    soldrPath: "/fake/soldr",
    channel: "1.94.1",
    profile: "minimal",
    components: [],
    targets: [],
    exec,
  });
  assert.equal(result, null);
});


const publicTree = `/opt/forge-cache/public/rustup/${"a".repeat(64)}`;

for (const scenario of [
  { name: "uses a complete public toolchain without rustup", hit: true },
  { name: "keeps the named toolchain for later rustup component add", mutable: true },
  { name: "falls back when the rustfmt package is missing from the tree", missingPackage: "rustfmt-preview" },
  { name: "falls back when the requested target is missing from the tree", missingPackage: "rust-std-wasm32-unknown-unknown" },
  { name: "falls back when an installed package is missing its files", missingPayload: true },
  { name: "falls back when the helper fails", fail: true },
  { name: "falls back when the helper reports an error with exit zero", helperError: true },
  { name: "falls back when an action component is missing from the helper request", addComponent: true, mismatch: true },
  { name: "falls back when the action selects a different date", channel: "nightly-2026-11-02", mismatch: true },
  { name: "falls back when the action adds a target", addTarget: true, mismatch: true },
  { name: "leaves hosted runners unchanged", hosted: true },
  { name: "leaves runners without the opt-in unchanged", unset: true },
  { name: "finds the runtime helper when only the public mount is visible", mounted: true, hit: true },
  { name: "uses public RO mount when FORGE_NODE_CACHE is unset (#752)", unset: true, mounted: true, hit: true },
  { name: "stays off when FORGE_NODE_CACHE and SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY are both unset (#752)", unset: true, mutable: true, mounted: true },
  { name: "leaves hosted runners unchanged even when public mount is present (#752)", unset: true, mounted: true, hosted: true },
]) {
  test(`Forge public cache ${scenario.name}`, async () => {
    const helper = "/var/lib/forge-rollout/runtime/current/bin/forge-public-cache";
    const calls: string[] = [];
    const helperToolchains: Array<string | undefined> = [];
    const exported: Record<string, string> = {};
    const paths: string[] = [];
    const hit = await provisionForgePublicToolchain({
      workspace: "/checkout",
      toolchain: {
        channel: scenario.channel ?? "nightly-2026-11-01",
        profile: "minimal",
        components: ["clippy", "rust-src", "rustfmt", ...(scenario.addComponent ? ["llvm-tools-preview"] : [])],
        targets: ["wasm32-unknown-unknown", ...(scenario.addTarget ? ["aarch64-unknown-linux-gnu"] : [])],
      },
    }, {
      platform: "linux",
      arch: "x64",
      env: {
        FORGE_NODE_CACHE: scenario.unset ? undefined : "1",
        SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY: scenario.mutable ? undefined : "1",
        RUNNER_ENVIRONMENT: scenario.hosted ? "github-hosted" : "self-hosted",
      },
      which: async (name) => name === (scenario.mounted ? helper : "forge-public-cache") ? helper : null,
      exists: (name) => name === "/checkout/rust-toolchain.toml" ||
        (scenario.mounted === true && name === "/opt/forge-cache/public") ||
        (name === publicTree + "/bin/rustfmt" && !scenario.missingPayload),
      read: (name) => {
        const rustlib = publicTree + "/lib/rustlib/";
        if (name === rustlib + "components") {
          return [
            "cargo", "rustc", "rust-std-x86_64-unknown-linux-gnu",
            "clippy-preview", "rust-src", "rustfmt-preview", "rust-std-wasm32-unknown-unknown",
          ].filter((component) => component !== scenario.missingPackage).join("\n");
        }
        if (name.startsWith(rustlib + "manifest-")) {
          return "file:/var/lib/forge-cache/.public-staging/tmp42/payload/bin/rustfmt\n";
        }
        assert.equal(name, "/checkout/rust-toolchain.toml");
        return `[toolchain]
channel = "nightly-2026-11-01"
profile = "minimal"
components = ["rust-src", "clippy", "rustfmt"]
targets = ["wasm32-unknown-unknown"]
`;
      },
      exec: async (command, cwd, env) => {
        calls.push(command);
        assert.equal(cwd, "/checkout");
        if (scenario.fail) throw new Error("publisher unavailable");
        helperToolchains.push(env.RUSTUP_TOOLCHAIN);
        return { stdout: `export RUSTUP_TOOLCHAIN=${publicTree}\n`, stderr: scenario.helperError ? "forge-public-cache: failed" : "" };
      },
      checkExecutable: (name) => assert.ok([publicTree + "/bin/cargo", publicTree + "/bin/rustc"].includes(name)),
      addPath: (p) => { paths.push(p); },
      exportVariable: (name, value) => { exported[name] = value; },
      log: () => {},
    });
    const skipped = scenario.hosted || (scenario.unset && !(scenario.mounted && !scenario.mutable));
    assert.equal(hit, scenario.hit === true);
    assert.deepEqual(calls, skipped ? [] : [helper]);
    assert.deepEqual(helperToolchains, skipped || scenario.fail ? []
      : [scenario.mismatch || scenario.mutable ? scenario.channel ?? "nightly-2026-11-01" : undefined]);
    assert.deepEqual(exported, scenario.hit ? { RUSTUP_TOOLCHAIN: publicTree } : {});
    assert.deepEqual(paths, scenario.hit ? [publicTree + "/bin"] : []);
  });
}

test("#765 Forge public cache hits when rust-toolchain.toml omits profile (default satisfies minimal)", async () => {
  const helper = "/var/lib/forge-rollout/runtime/current/bin/forge-public-cache";
  const helperToolchains: Array<string | undefined> = [];
  const exported: Record<string, string> = {};
  const paths: string[] = [];
  const hit = await provisionForgePublicToolchain({
    workspace: "/checkout",
    toolchain: {
      channel: "1.95.0",
      profile: "minimal",
      components: [],
      targets: [],
    },
  }, {
    platform: "linux",
    arch: "x64",
    env: {
      FORGE_NODE_CACHE: "1",
      SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY: "1",
      RUNNER_ENVIRONMENT: "self-hosted",
    },
    which: async (name) => name === "forge-public-cache" ? helper : null,
    exists: (name) => name === "/checkout/rust-toolchain.toml" ||
      name === "/opt/forge-cache/public" ||
      String(name).startsWith(publicTree + "/"),
    read: (name) => {
      const rustlib = publicTree + "/lib/rustlib/";
      if (name === rustlib + "components") {
        return [
          "cargo", "rustc", "rust-std-x86_64-unknown-linux-gnu",
          "clippy-preview", "rustfmt-preview", "rust-docs",
        ].join("\n");
      }
      if (name.startsWith(rustlib + "manifest-")) {
        return "file:/var/lib/forge-cache/.public-staging/tmp42/payload/bin/rustc\n";
      }
      assert.equal(name, "/checkout/rust-toolchain.toml");
      return `[toolchain]\nchannel = "1.95.0"\n`;
    },
    exec: async (_command, _cwd, env) => {
      helperToolchains.push(env.RUSTUP_TOOLCHAIN);
      return { stdout: `export RUSTUP_TOOLCHAIN=${publicTree}\n`, stderr: "" };
    },
    checkExecutable: (name) => assert.ok([publicTree + "/bin/cargo", publicTree + "/bin/rustc"].includes(name)),
    addPath: (p) => { paths.push(p); },
    exportVariable: (name, value) => { exported[name] = value; },
    log: () => {},
  });
  assert.equal(hit, true, "default profile in rust-toolchain.toml satisfies minimal request");
  assert.deepEqual(helperToolchains, [undefined], "must not suppress rustup publishing via RUSTUP_TOOLCHAIN");
  assert.deepEqual(exported, { RUSTUP_TOOLCHAIN: publicTree });
  assert.deepEqual(paths, [publicTree + "/bin"]);
});

test("#765 provisionForgePublicDylintToolchain links public RO nightly into RUSTUP_HOME/toolchains", async () => {
  const { provisionForgePublicDylintToolchain } = await import("../src/lib/ensure-rust-toolchain.js");
  const tmpRustup = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-dylint-ro-"));
  const helper = "/var/lib/forge-rollout/runtime/current/bin/forge-public-cache";
  const requests: string[] = [];
  try {
    const hit = await provisionForgePublicDylintToolchain({
      workspace: "/checkout",
      rustupHome: tmpRustup,
      dylintToolchain: "nightly-2026-08-15",
      crossTargets: ["x86_64-pc-windows-msvc"],
    }, {
      platform: "linux",
      arch: "x64",
      env: {
        FORGE_NODE_CACHE: "1",
        SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY: "1",
        RUNNER_ENVIRONMENT: "self-hosted",
      },
      which: async (name) => name === "forge-public-cache" ? helper : null,
      exists: (name) => name === "/opt/forge-cache/public" || String(name).startsWith(publicTree + "/"),
      read: (name) => {
        const rustlib = publicTree + "/lib/rustlib/";
        if (name === rustlib + "components") {
          return [
            "cargo", "rustc", "rust-std-x86_64-unknown-linux-gnu",
            "rust-std-x86_64-pc-windows-msvc",
            "rustc-dev-x86_64-unknown-linux-gnu",
            "rust-src",
            "llvm-tools-preview-x86_64-unknown-linux-gnu",
          ].join("\n");
        }
        if (name.startsWith(rustlib + "manifest-")) {
          return "file:/var/lib/forge-cache/.public-staging/tmp42/payload/bin/rustc\n";
        }
        throw new Error(`unexpected read: ${name}`);
      },
      exec: async (_command, _cwd, env, args) => {
        assert.deepEqual(args, ["--rustup-only"]);
        requests.push(String(env["FORGE_PUBLIC_RUSTUP_REQUEST"] ?? ""));
        return { stdout: `export RUSTUP_TOOLCHAIN=${publicTree}\n`, stderr: "" };
      },
      checkExecutable: (name) => assert.ok([publicTree + "/bin/cargo", publicTree + "/bin/rustc"].includes(name)),
      addPath: () => {},
      exportVariable: () => {},
      log: () => {},
    });
    assert.equal(hit, true);
    assert.equal(requests.length, 1);
    const parsedReq = JSON.parse(requests[0]!) as Record<string, unknown>;
    assert.equal(parsedReq["channel"], "nightly-2026-08-15");
    assert.deepEqual(parsedReq["components"], ["rustc-dev", "rust-src", "llvm-tools-preview"]);
    assert.deepEqual(parsedReq["targets"], ["x86_64-pc-windows-msvc"]);
    const linkPath = path.join(tmpRustup, "toolchains", "nightly-2026-08-15-x86_64-unknown-linux-gnu");
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(linkPath), publicTree);
  } finally {
    fs.rmSync(tmpRustup, { recursive: true, force: true });
  }
});

// --- Warm filesystem readiness fast-path (forge-ci/soldr#4519) ---

function makeWarmToolchainFixture(overrides?: {
  settingsProfile?: string;
  defaultHostTriple?: string;
  toolchainDirName?: string;
  components?: string[];
  missingFiles?: string[];
  nonExecutable?: string[];
  targetLibs?: Record<string, string[]>;
  pathTools?: Record<string, string | null>;
  platform?: NodeJS.Platform;
  arch?: string;
}): { rustupHome: string; io: WarmToolchainIO } {
  const platform = overrides?.platform ?? "linux";
  const arch = overrides?.arch ?? "x64";
  const exe = platform === "win32" ? ".exe" : "";
  const host = overrides?.defaultHostTriple ?? (platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-gnu");
  const rustupHome = "/opt/forge/soldr/linux-x64-u1001/rustup";
  const tcDir = path.join(rustupHome, "toolchains", overrides?.toolchainDirName ?? `1.95.0-${host}`);
  const rustlib = path.join(tcDir, "lib", "rustlib");
  const missing = new Set(overrides?.missingFiles ?? []);
  const nonExec = new Set(overrides?.nonExecutable ?? []);

  const registeredComponents = overrides?.components ?? [
    `cargo-${host}`,
    `rustc-${host}`,
    `rust-std-${host}`,
    `rustfmt-preview-${host}`,
    `clippy-preview-${host}`,
    `llvm-tools-preview-${host}`,
    "rust-src",
    "rust-std-wasm32-unknown-unknown",
  ];
  const files = new Map<string, string>([
    [
      path.join(rustupHome, "settings.toml"),
      [
        'version = "12"',
        ...(overrides?.settingsProfile !== undefined ? [`profile = "${overrides.settingsProfile}"`] : ['profile = "minimal"']),
        ...(overrides?.defaultHostTriple ? [`default_host_triple = "${overrides.defaultHostTriple}"`] : []),
      ].join("\n") + "\n",
    ],
    [path.join(rustlib, "components"), registeredComponents.join("\n") + "\n"],
    [path.join(tcDir, "bin", `rustc${exe}`), "elf"],
    [path.join(tcDir, "bin", `cargo${exe}`), "elf"],
    [path.join(tcDir, "bin", `rustfmt${exe}`), "elf"],
    [path.join(tcDir, "bin", `clippy-driver${exe}`), "elf"],
    [path.join(tcDir, "bin", `cargo-clippy${exe}`), "elf"],
    [path.join(rustlib, "src", "rust", "library", "Cargo.toml"), "[package]\n"],
  ]);
  for (const pkg of registeredComponents) {
    files.set(path.join(rustlib, `manifest-${pkg}`), "file:bin/placeholder\n");
  }
  const targetLibs: Record<string, string[]> = overrides?.targetLibs ?? {
    [host]: ["libcore-abc123.rlib", "libstd-def456.rlib"],
    "wasm32-unknown-unknown": ["libcore-7890ab.rlib"],
  };
  const pathTools: Record<string, string | null> = overrides?.pathTools ?? {
    cargo: "/home/runner/.cargo/bin/cargo",
    rustc: "/home/runner/.cargo/bin/rustc",
  };
  const norm = (p: string): string => path.normalize(p);
  const fileMap = new Map([...files.entries()].map(([k, v]) => [norm(k), v]));
  const missingNorm = new Set([...missing].map(norm));
  const nonExecNorm = new Set([...nonExec].map(norm));

  const warmIO: WarmToolchainIO = {
    platform,
    arch,
    which: async (cmd) => pathTools[cmd] ?? null,
    isDir: (p) => norm(p) === norm(tcDir) && !missingNorm.has(norm(tcDir)),
    isFile: (p) => fileMap.has(norm(p)) && !missingNorm.has(norm(p)),
    isExecutable: (p) => fileMap.has(norm(p)) && !missingNorm.has(norm(p)) && !nonExecNorm.has(norm(p)),
    readFile: (p) => {
      const content = fileMap.get(norm(p));
      if (content === undefined || missingNorm.has(norm(p))) throw new Error(`ENOENT: ${p}`);
      return content;
    },
    readdir: (p) => {
      for (const [target, libs] of Object.entries(targetLibs)) {
        if (norm(p) === norm(path.join(rustlib, target, "lib"))) {
          return libs;
        }
      }
      throw new Error(`ENOENT: ${p}`);
    },
    fileSize: (p) => {
      const content = fileMap.get(norm(p));
      if (content === undefined || missingNorm.has(norm(p))) return 0;
      return Buffer.byteLength(content);
    },
  };
  return { rustupHome, io: warmIO };
}

test("checkToolchainReadyOnDisk hits for a complete warm pinned toolchain", async () => {
  const { rustupHome, io } = makeWarmToolchainFixture();
  const res = await checkToolchainReadyOnDisk(
    {
      rustupHome,
      channel: "1.95.0",
      profile: "minimal",
      components: ["rustfmt", "clippy", "rust-src", "llvm-tools-preview"],
      targets: ["wasm32-unknown-unknown"],
    },
    io,
  );
  assert.equal(res.ready, true);
  assert.equal(res.toolchainDir, path.join(rustupHome, "toolchains", "1.95.0-x86_64-unknown-linux-gnu"));
});

test("checkToolchainReadyOnDisk rejects rolling channels", async () => {
  const { rustupHome, io } = makeWarmToolchainFixture();
  for (const channel of ["stable", "nightly", "beta", "stable-x86_64-unknown-linux-gnu"]) {
    const res = await checkToolchainReadyOnDisk(
      { rustupHome, channel, profile: "minimal", components: [], targets: [] },
      io,
    );
    assert.equal(res.ready, false);
    assert.equal(res.reason, "rolling-channel");
  }
});

test("checkToolchainReadyOnDisk rejects profile mismatch or missing settings.toml", async () => {
  const mismatched = makeWarmToolchainFixture({ settingsProfile: "default" });
  assert.deepEqual(
    await checkToolchainReadyOnDisk(
      { rustupHome: mismatched.rustupHome, channel: "1.95.0", profile: "minimal", components: [], targets: [] },
      mismatched.io,
    ),
    { ready: false, reason: "profile-mismatch" },
  );

  const missingSettings = makeWarmToolchainFixture({
    missingFiles: ["/opt/forge/soldr/linux-x64-u1001/rustup/settings.toml"],
  });
  assert.deepEqual(
    await checkToolchainReadyOnDisk(
      { rustupHome: missingSettings.rustupHome, channel: "1.95.0", profile: "minimal", components: [], targets: [] },
      missingSettings.io,
    ),
    { ready: false, reason: "settings-missing" },
  );
});

test("checkToolchainReadyOnDisk rejects missing components, binaries, targets, libcore, or PATH proxies", async () => {
  const host = "x86_64-unknown-linux-gnu";
  const tcDir = `/opt/forge/soldr/linux-x64-u1001/rustup/toolchains/1.95.0-${host}`;

  const missingComp = makeWarmToolchainFixture({
    components: [`cargo-${host}`, `rustc-${host}`, `rust-std-${host}`],
  });
  assert.equal(
    (await checkToolchainReadyOnDisk(
      { rustupHome: missingComp.rustupHome, channel: "1.95.0", profile: "minimal", components: ["rustfmt"], targets: [] },
      missingComp.io,
    )).reason,
    "component-missing:rustfmt",
  );

  const missingBin = makeWarmToolchainFixture({
    nonExecutable: [path.join(tcDir, "bin", "rustfmt")],
  });
  assert.equal(
    (await checkToolchainReadyOnDisk(
      { rustupHome: missingBin.rustupHome, channel: "1.95.0", profile: "minimal", components: ["rustfmt"], targets: [] },
      missingBin.io,
    )).reason,
    "component-payload-missing:rustfmt",
  );

  const missingTarget = makeWarmToolchainFixture({
    components: [`cargo-${host}`, `rustc-${host}`, `rust-std-${host}`],
  });
  assert.equal(
    (await checkToolchainReadyOnDisk(
      { rustupHome: missingTarget.rustupHome, channel: "1.95.0", profile: "minimal", components: [], targets: ["wasm32-unknown-unknown"] },
      missingTarget.io,
    )).reason,
    "target-missing:wasm32-unknown-unknown",
  );

  const missingLibcore = makeWarmToolchainFixture({
    targetLibs: {
      [host]: ["libcore-abc123.rlib"],
      "wasm32-unknown-unknown": ["liballoc-123.rlib"],
    },
  });
  assert.equal(
    (await checkToolchainReadyOnDisk(
      { rustupHome: missingLibcore.rustupHome, channel: "1.95.0", profile: "minimal", components: [], targets: ["wasm32-unknown-unknown"] },
      missingLibcore.io,
    )).reason,
    "target-libcore-missing:wasm32-unknown-unknown",
  );

  const missingProxy = makeWarmToolchainFixture({
    pathTools: { cargo: "/home/runner/.cargo/bin/cargo", rustc: null },
  });
  assert.equal(
    (await checkToolchainReadyOnDisk(
      { rustupHome: missingProxy.rustupHome, channel: "1.95.0", profile: "minimal", components: [], targets: [] },
      missingProxy.io,
    )).reason,
    "path-proxies-missing",
  );
});

test("checkToolchainReadyOnDisk supports host-suffixed channel and default_host_triple", async () => {
  const musl = makeWarmToolchainFixture({
    defaultHostTriple: "x86_64-unknown-linux-musl",
    toolchainDirName: "1.95.0-x86_64-unknown-linux-musl",
  });
  const res = await checkToolchainReadyOnDisk(
    {
      rustupHome: musl.rustupHome,
      channel: "1.95.0-x86_64-unknown-linux-musl",
      profile: "minimal",
      components: ["rustfmt"],
      targets: [],
    },
    musl.io,
  );
  assert.equal(res.ready, true);
});

test("ensureRustToolchain warm fast-path skips rustup and lazy bootstrapSoldr on a ready persistent root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-warm-fastpath-"));
  const cargoHome = path.join(root, "cargo");
  const rustupHome = path.join(root, "rustup");
  const soldrRoot = path.join(root, "soldr");
  const host = process.platform === "win32"
    ? "x86_64-pc-windows-msvc"
    : process.platform === "darwin"
      ? `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`
      : `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-gnu`;
  const exe = process.platform === "win32" ? ".exe" : "";
  const tcDir = path.join(rustupHome, "toolchains", `1.95.0-${host}`);
  const rustlib = path.join(tcDir, "lib", "rustlib");

  fs.mkdirSync(path.join(cargoHome, "bin"), { recursive: true });
  fs.mkdirSync(path.join(tcDir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(rustlib, host, "lib"), { recursive: true });
  fs.writeFileSync(path.join(rustupHome, "settings.toml"), `version = "12"\nprofile = "minimal"\ndefault_host_triple = "${host}"\n`);
  const pkgs = [`cargo-${host}`, `rustc-${host}`, `rust-std-${host}`, `rustfmt-preview-${host}`];
  fs.writeFileSync(path.join(rustlib, "components"), pkgs.join("\n") + "\n");
  for (const pkg of pkgs) {
    fs.writeFileSync(path.join(rustlib, `manifest-${pkg}`), "file:bin/rustc\n");
  }
  fs.writeFileSync(path.join(rustlib, host, "lib", "libcore-deadbeef.rlib"), "rlib");
  for (const bin of [
    path.join(tcDir, "bin", `rustc${exe}`),
    path.join(tcDir, "bin", `cargo${exe}`),
    path.join(tcDir, "bin", `rustfmt${exe}`),
    path.join(cargoHome, "bin", `rustc${exe}`),
    path.join(cargoHome, "bin", `cargo${exe}`),
  ]) {
    fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }

  let bootstrapCalled = false;
  const prevEnv = {
    CARGO_HOME: process.env["CARGO_HOME"],
    RUSTUP_HOME: process.env["RUSTUP_HOME"],
    RUSTUP_TOOLCHAIN: process.env["RUSTUP_TOOLCHAIN"],
    PATH: process.env["PATH"],
  };
  try {
    const resolveResult = {
      enabled: true,
      persistentRoot: root,
      cargoHome,
      rustupHome,
      soldrRoot,
      soldrPath: path.join(soldrRoot, "bin", `soldr${exe}`),
      toolchain: {
        channel: "1.95.0",
        cacheChannel: "1.95.0",
        profile: "minimal",
        components: ["rustfmt"],
        targets: [],
        source: "input",
        fileHash: "none",
      },
    } as unknown as ResolveResult;

    await ensureRustToolchain({
      resolveResult,
      setupCacheExactHit: false,
      getBootstrapSoldr: async () => {
        bootstrapCalled = true;
        throw new Error("bootstrapSoldr must not be fetched on warm fast-path hit");
      },
      skipVersionSmokeProbe: true,
    });
    assert.equal(bootstrapCalled, false);
    assert.equal(process.env["RUSTUP_TOOLCHAIN"], "1.95.0");
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#799 a skipped Forge public Rust toolchain is a workflow notice", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cold-rust-"));
  const previous = process.env["RUNNER_TEMP"];
  process.env["RUNNER_TEMP"] = temp;
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (String(chunk).startsWith("::notice")) {
      lines.push(String(chunk).trim());
      return true;
    }
    return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    await provisionForgePublicToolchain(
      { workspace: "/checkout", toolchain: { channel: "1.95.0", profile: "minimal", components: [], targets: [] } },
      {
        platform: "linux", arch: "x64",
        env: { SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY: "1", RUNNER_ENVIRONMENT: "self-hosted", FORGE_NODE_CACHE: "1" },
        which: async () => "/bin/forge-public-cache", exists: () => false, read: () => "",
        exec: async () => ({ stdout: "", stderr: "" }), checkExecutable: () => {}, addPath: () => {},
        exportVariable: () => {}, log: () => {},
      },
    );
  } finally {
    process.stdout.write = write;
    if (previous === undefined) delete process.env["RUNNER_TEMP"];
    else process.env["RUNNER_TEMP"] = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /rust-toolchain/);
});
