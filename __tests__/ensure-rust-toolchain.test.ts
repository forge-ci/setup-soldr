import { test } from "node:test";
import assert from "node:assert/strict";
import {
  provisionForgePublicToolchain,
  rustupProfileMatches,
  shouldRefreshToolchain,
  shouldSkipRefreshForExactHit,
  tryDelegateToSoldrToolchainEnsure,
} from "../src/lib/ensure-rust-toolchain.js";
import { resolveRustupStrategy } from "../src/lib/resolve-setup.js";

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
    assert.equal(hit, scenario.hit === true);
    assert.deepEqual(calls, scenario.hosted || scenario.unset ? [] : [helper]);
    assert.deepEqual(helperToolchains, scenario.hosted || scenario.unset || scenario.fail ? []
      : [scenario.mismatch || scenario.mutable ? scenario.channel ?? "nightly-2026-11-01" : undefined]);
    assert.deepEqual(exported, scenario.hit ? { RUSTUP_TOOLCHAIN: publicTree } : {});
    assert.deepEqual(paths, scenario.hit ? [publicTree + "/bin"] : []);
  });
}
