// Rustup / toolchain installer. Owned by Agent 2.
//
// Port of .github/actions/setup-soldr/ensure_rust_toolchain.py.
// Bootstraps rustup if missing, installs the requested channel + components
// + targets, and ensures the toolchain is ready for downstream cargo calls.

import { makeWritableDirs, readOnlyPaths } from "./scope-lower.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as core from "@actions/core";
import * as exec from "@actions/exec";
import { ToolRunner } from "@actions/exec/lib/toolrunner.js";
import * as io from "@actions/io";
import * as tc from "@actions/tool-cache";
import * as toml from "@iarna/toml";
import { createLogger, streamExec } from "./log-utils.js";
import { resolveDylintNightly } from "./dylint-nightly.js";
import { verifyRestoredToolchain } from "./solo-toolchain-cache.js";
import type { ResolveResult, ToolchainSpec } from "./types.js";
import {
  detectSoldrSupportsToolchainSubcommands,
  soldrToolchainEnsure,
  type SoldrExecFn,
  type ToolchainEnsureResult,
} from "./soldr-toolchain-client.js";
import { coldPath } from "./cold-path.js";

const execFileAsync = promisify(execFile);
const publicCacheIO = {
  env: process.env,
  platform: process.platform,
  arch: process.arch,
  which: whichOrNull,
  exists: fs.existsSync,
  read: (file: string) => fs.readFileSync(file, "utf8"),
  async exec(
    helper: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    args: string[] = [],
  ): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync(helper, args, { cwd, env, timeout: 120_000, maxBuffer: 64 * 1024 });
  },
  checkExecutable: (file: string) => fs.accessSync(file, fs.constants.X_OK),
  addPath: core.addPath,
  exportVariable: core.exportVariable,
  log: (msg: string) => createLogger(process.env).log(msg),
};

const PUBLIC_PROFILE_RANK: Record<string, number> = {
  minimal: 1,
  default: 2,
  complete: 3,
};

function profileSatisfies(provided: unknown, requested: string): boolean {
  const providedName = typeof provided === "string" && provided.trim() ? provided.trim() : "default";
  const requestedName = requested.trim() || "minimal";
  if (providedName === requestedName) return true;
  const providedRank = PUBLIC_PROFILE_RANK[providedName];
  const requestedRank = PUBLIC_PROFILE_RANK[requestedName];
  return providedRank !== undefined && requestedRank !== undefined && providedRank >= requestedRank;
}

function matchesPublicRequest(values: unknown, requested: string[]): boolean {
  const names = values ?? [];
  if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) return false;
  const unique = new Set(names);
  return requested.every((name) => unique.has(name));
}

function publicToolchainComplete(
  tree: string,
  toolchain: Pick<ToolchainSpec, "profile" | "components" | "targets">,
  client: typeof publicCacheIO,
): boolean {
  // The public publisher installs verified rust-installer archives for this host.
  const host = "x86_64-unknown-linux-gnu";
  const rustlib = path.join(tree, "lib", "rustlib");
  const installed = new Set(client.read(path.join(rustlib, "components")).split(/\s+/));
  const profile = toolchain.profile.trim() || "minimal";
  const components = new Set(["cargo", "rustc", ...toolchain.components]);
  if (profile === "default") {
    for (const component of ["clippy", "rustfmt", "rust-docs"]) components.add(component);
  }
  const targets = new Set([host, ...toolchain.targets]);
  const packages = new Set<string>();
  for (const name of components) {
    const aliases = [name, `${name}-${host}`, `${name}-preview`, `${name}-preview-${host}`];
    const installedName = aliases.find((alias) => installed.has(alias));
    if (!installedName || !/^[a-zA-Z0-9_-]+$/.test(installedName)) return false;
    packages.add(installedName);
  }
  for (const target of targets) {
    const name = `rust-std-${target}`;
    if (!installed.has(name) || !/^[a-zA-Z0-9_-]+$/.test(name)) return false;
    packages.add(name);
  }
  for (const name of packages) {
    const manifest = client.read(path.join(rustlib, `manifest-${name}`)).trim();
    if (!manifest) return false;
    for (const entry of manifest.split("\n")) {
      const installedPath = /^(?:file|dir):(.+)$/.exec(entry)?.[1];
      if (!installedPath) return false;
      // The publisher renames its staging payload into the public bucket.
      const relative = installedPath.replace(/^.+\/\.public-staging\/[^/]+\/payload\//, "");
      if (path.isAbsolute(relative)) return false;
      const file = path.resolve(tree, relative);
      if (!file.startsWith(tree + path.sep) || !client.exists(file)) return false;
    }
  }
  return true;
}

export async function provisionForgePublicToolchain(result: {
  workspace: string;
  providedToolchain?: ResolveResult["providedToolchain"];
  toolchain: Pick<ToolchainSpec, "channel" | "profile" | "components" | "targets" | "channelManifestSha256">;
}, client = publicCacheIO): Promise<boolean> {
  const { env } = client;
  if (env["RUNNER_ENVIRONMENT"] === "github-hosted" ||
      client.platform !== "linux" || client.arch !== "x64") return false;

  try {
    const root = env["FORGE_NODE_CACHE_ROOT"] || "/opt/forge-cache";
    if (!path.isAbsolute(root)) return false;
    const bucket = path.join(root, "public");
    const publicReadOnly = env["SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY"] === "1";
    // #752: allow RO public rustup provisioning when /opt/forge-cache/public is
    // present and SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY=1 even if FORGE_NODE_CACHE
    // is unset (e.g. internal/PR jobs with read-only tenant mounts).
    if (env["FORGE_NODE_CACHE"] !== "1" && !(publicReadOnly && client.exists(bucket))) return false;
    let helper = await client.which("forge-public-cache");
    if (!helper && client.exists(bucket)) {
      const runtime = env["FORGE_RUNTIME_DIR"] || "/var/lib/forge-rollout/runtime/current";
      if (path.isAbsolute(runtime)) {
        helper = await client.which(path.join(runtime, "bin", "forge-public-cache"));
      }
    }
    if (!helper) return false;

    // The client reads this exact checkout file and uses rustup's default
    // profile. Compare against the final request, including action inputs.
    const file = path.join(result.workspace, "rust-toolchain.toml");
    const data = client.exists(file) ? toml.parse(client.read(file))["toolchain"] : undefined;
    const spec = data && typeof data === "object" && !Array.isArray(data)
      ? data as Record<string, unknown>
      : undefined;
    const { toolchain } = result;
    const channel = toolchain.channel.trim() || "stable";
    // Rustup treats an absolute toolchain as custom and rejects component
    // or target operations even when the requested package is already present.
    // #765: an omitted `profile` in rust-toolchain.toml means "default", which
    // is a strict superset of setup-soldr's default "minimal" profile.
    const floatingExportedRustup =
      Boolean(toolchain.channelManifestSha256) && env["RUSTUP_TOOLCHAIN"] === channel;
    const explicitUserRustup = Boolean(env["RUSTUP_TOOLCHAIN"]) && !floatingExportedRustup;
    const matches = publicReadOnly &&
      !result.providedToolchain && !explicitUserRustup &&
      spec && !("path" in spec) &&
      spec["channel"] === channel &&
      profileSatisfies(spec["profile"], toolchain.profile) &&
      matchesPublicRequest(spec["components"], toolchain.components) &&
      matchesPublicRequest(spec["targets"], toolchain.targets);

    if (publicReadOnly && !matches && !result.providedToolchain && !explicitUserRustup) {
      const reason = !spec
        ? "missing rust-toolchain.toml"
        : "path" in spec
          ? "rust-toolchain.toml uses path"
          : spec["channel"] !== channel
            ? `channel mismatch (file=${String(spec["channel"])} requested=${channel})`
            : !profileSatisfies(spec["profile"], toolchain.profile)
              ? `profile mismatch (file=${String(spec["profile"] ?? "default")} requested=${toolchain.profile.trim() || "minimal"})`
              : !matchesPublicRequest(spec["components"], toolchain.components)
                ? "requested components not covered by rust-toolchain.toml"
                : "requested targets not covered by rust-toolchain.toml";
      coldPath("rust-toolchain", `Forge public Rust toolchain skipped (${reason}); seeding Cargo only`, {
        level: "notice", line: `Forge public Rust toolchain skipped (${reason}); seeding Cargo only`, log: client.log,
      });
    }

    // An existing RUSTUP_TOOLCHAIN tells the client to seed only Cargo's cache.
    let helperEnv: NodeJS.ProcessEnv;
    if (matches) {
      if (floatingExportedRustup) {
        helperEnv = { ...env };
        delete helperEnv["RUSTUP_TOOLCHAIN"];
      } else {
        helperEnv = env;
      }
    } else {
      helperEnv = { ...env, RUSTUP_TOOLCHAIN: env["RUSTUP_TOOLCHAIN"] || channel };
    }
    const { stdout, stderr } = await client.exec(path.resolve(helper), result.workspace, helperEnv, []);
    if (!matches || stderr.trim()) return false;
    const line = stdout.trim();
    const key = /([0-9a-f]{64})'?$/.exec(line)?.[1];
    if (!key) return false;
    const tree = path.join(bucket, "rustup", key);
    // Accept only the client's single shlex-quoted export for this bucket.
    const quoted = /^[\w@%+=:,./-]+$/u.test(tree) ? tree : "'" + tree.replaceAll("'", "'\"'\"'") + "'";
    if (line !== `export RUSTUP_TOOLCHAIN=${quoted}`) return false;
    const bin = path.join(tree, "bin");
    client.checkExecutable(path.join(bin, "rustc"));
    client.checkExecutable(path.join(bin, "cargo"));
    if (!publicToolchainComplete(tree, toolchain, client)) {
      client.log("Forge public Rust toolchain is incomplete; continuing with normal Rust setup");
      return false;
    }
    client.addPath(bin);
    client.exportVariable("RUSTUP_TOOLCHAIN", tree);
    client.log(`Forge public cache hit: Rust toolchain ${channel}`);
    return true;
  } catch {
    client.log("Forge public cache unavailable; continuing with normal Rust setup");
    return false;
  }
}

const DYLINT_REQUIRED_COMPONENTS = ["rustc-dev", "rust-src", "llvm-tools-preview"];

/**
 * #765: Provision the pinned Dylint nightly toolchain + compiler components
 * from the host's read-only Forge public rustup cache and symlink it into
 * `$RUSTUP_HOME/toolchains/<channel>-x86_64-unknown-linux-gnu` so
 * `soldr dylint prepare` starts warm with zero per-slot download/decompression.
 * Fails open to the normal `soldr dylint prepare` path on older hosts or misses.
 */
export async function provisionForgePublicDylintToolchain(opts: {
  workspace: string;
  rustupHome: string;
  dylintToolchain: string;
  crossTargets?: string[];
}, client = publicCacheIO): Promise<boolean> {
  const { env } = client;
  const channel = opts.dylintToolchain.trim();
  if (!channel || env["RUNNER_ENVIRONMENT"] === "github-hosted" ||
      client.platform !== "linux" || client.arch !== "x64") return false;

  try {
    const root = env["FORGE_NODE_CACHE_ROOT"] || "/opt/forge-cache";
    if (!path.isAbsolute(root)) return false;
    const bucket = path.join(root, "public");
    const publicReadOnly = env["SETUP_SOLDR_PUBLIC_RUSTUP_READ_ONLY"] === "1";
    if (!publicReadOnly) return false;
    if (env["FORGE_NODE_CACHE"] !== "1" && !client.exists(bucket)) return false;

    const host = "x86_64-unknown-linux-gnu";
    const toolchainsDir = path.join(opts.rustupHome, "toolchains");
    const linkName = channel.endsWith(`-${host}`) ? channel : `${channel}-${host}`;
    const linkPath = path.join(toolchainsDir, linkName);
    // If a non-symlink directory already exists in the slot's RUSTUP_HOME, leave it intact.
    try {
      const st = fs.lstatSync(linkPath);
      if (st.isDirectory()) return false;
    } catch {
      // Not present yet — continue.
    }

    let helper = await client.which("forge-public-cache");
    if (!helper && client.exists(bucket)) {
      const runtime = env["FORGE_RUNTIME_DIR"] || "/var/lib/forge-rollout/runtime/current";
      if (path.isAbsolute(runtime)) {
        helper = await client.which(path.join(runtime, "bin", "forge-public-cache"));
      }
    }
    if (!helper) return false;

    const crossTargets = Array.from(
      new Set((opts.crossTargets ?? []).map((t) => t.trim()).filter(Boolean)),
    );
    const requestPayload = JSON.stringify({
      kind: "rustup",
      channel,
      profile: "minimal",
      components: DYLINT_REQUIRED_COMPONENTS,
      targets: crossTargets,
    });
    const reqEnv: NodeJS.ProcessEnv = {
      ...env,
      FORGE_PUBLIC_RUSTUP_REQUEST: requestPayload,
    };
    delete reqEnv["RUSTUP_TOOLCHAIN"];

    const { stdout, stderr } = await client.exec(
      path.resolve(helper),
      opts.workspace,
      reqEnv,
      ["--rustup-only"],
    );
    if (stderr.trim()) return false;
    const line = stdout.trim();
    const key = /([0-9a-f]{64})'?$/.exec(line)?.[1];
    if (!key) return false;
    const tree = path.join(bucket, "rustup", key);
    const quoted = /^[\w@%+=:,./-]+$/u.test(tree) ? tree : "'" + tree.replaceAll("'", "'\"'\"'") + "'";
    if (line !== `export RUSTUP_TOOLCHAIN=${quoted}`) return false;
    const bin = path.join(tree, "bin");
    client.checkExecutable(path.join(bin, "rustc"));
    client.checkExecutable(path.join(bin, "cargo"));
    if (!publicToolchainComplete(tree, {
      profile: "minimal",
      components: DYLINT_REQUIRED_COMPONENTS,
      targets: crossTargets,
    }, client)) {
      client.log(`Forge public Dylint toolchain ${channel} is incomplete; falling back to rustup`);
      return false;
    }
    fs.mkdirSync(toolchainsDir, { recursive: true });
    try {
      const existing = fs.lstatSync(linkPath);
      if (existing.isSymbolicLink()) fs.unlinkSync(linkPath);
      else return false;
    } catch {
      // absent
    }
    fs.symlinkSync(tree, linkPath);
    client.log(`Forge public cache hit: linked Dylint toolchain ${channel} -> ${tree}`);
    return true;
  } catch {
    return false;
  }
}

function rustupInitTargetTriple(
  system: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (system === "win32") {
    if (arch === "x64") return "x86_64-pc-windows-msvc";
    if (arch === "arm64") return "aarch64-pc-windows-msvc";
    if (arch === "ia32") return "i686-pc-windows-msvc";
  } else if (system === "darwin") {
    if (arch === "arm64") return "aarch64-apple-darwin";
    if (arch === "x64") return "x86_64-apple-darwin";
  } else if (system === "linux") {
    if (arch === "x64") return "x86_64-unknown-linux-gnu";
    if (arch === "arm64") return "aarch64-unknown-linux-gnu";
    if (arch === "ia32") return "i686-unknown-linux-gnu";
  }
  throw new Error(`unsupported platform for rustup bootstrap: ${system}/${arch}`);
}

export interface WarmToolchainIO {
  platform: NodeJS.Platform;
  arch: string;
  which: (cmd: string) => Promise<string | null>;
  isDir: (p: string) => boolean;
  isFile: (p: string) => boolean;
  isExecutable: (p: string) => boolean;
  readFile: (p: string) => string;
  readdir: (p: string) => string[];
  fileSize: (p: string) => number;
}

export interface WarmToolchainCheckResult {
  ready: boolean;
  toolchainDir?: string;
  reason?: string;
}

const defaultWarmToolchainIO: WarmToolchainIO = {
  platform: process.platform,
  arch: process.arch,
  which: whichOrNull,
  isDir: (p: string): boolean => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
  isFile: (p: string): boolean => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
  isExecutable: (p: string): boolean => {
    try {
      if (!fs.statSync(p).isFile()) return false;
      if (process.platform !== "win32") fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  readFile: (p: string): string => fs.readFileSync(p, "utf8"),
  readdir: (p: string): string[] => fs.readdirSync(p),
  fileSize: (p: string): number => {
    try {
      const st = fs.statSync(p);
      return st.isFile() ? st.size : 0;
    } catch {
      return 0;
    }
  },
};

function findRegisteredComponent(installed: Set<string>, requested: string, host: string): string | null {
  const base = requested.endsWith("-preview") ? requested.slice(0, -"-preview".length) : requested;
  const aliases = [
    requested,
    `${requested}-${host}`,
    base,
    `${base}-${host}`,
    `${base}-preview`,
    `${base}-preview-${host}`,
  ];
  return aliases.find((alias) => installed.has(alias)) ?? null;
}

function componentPayloadReady(
  toolchainDir: string,
  rustlibDir: string,
  requested: string,
  exe: string,
  ioClient: WarmToolchainIO,
): boolean {
  const base = requested.endsWith("-preview") ? requested.slice(0, -"-preview".length) : requested;
  if (base === "rustfmt") {
    return ioClient.isExecutable(path.join(toolchainDir, "bin", `rustfmt${exe}`));
  }
  if (base === "clippy") {
    return (
      ioClient.isExecutable(path.join(toolchainDir, "bin", `clippy-driver${exe}`)) &&
      ioClient.isExecutable(path.join(toolchainDir, "bin", `cargo-clippy${exe}`))
    );
  }
  if (base === "miri") {
    return ioClient.isExecutable(path.join(toolchainDir, "bin", `cargo-miri${exe}`));
  }
  if (base === "rust-analyzer") {
    return ioClient.isExecutable(path.join(toolchainDir, "bin", `rust-analyzer${exe}`));
  }
  if (base === "rust-src") {
    return ioClient.isFile(path.join(rustlibDir, "src", "rust", "library", "Cargo.toml"));
  }
  return true;
}

/**
 * Check whether a pinned Rust toolchain, its configured rustup profile, and
 * every requested component and target are already installed and executable on
 * disk under `rustupHome`.
 *
 * When this returns `{ ready: true }`, `ensureRustToolchain` can export
 * `RUSTUP_TOOLCHAIN` directly without spawning `rustup` or downloading the
 * bootstrap Soldr archive (forge-ci/soldr#4519). Any missing or mismatched
 * file returns `{ ready: false, reason }` so the full rustup path runs.
 */
export async function checkToolchainReadyOnDisk(
  opts: {
    rustupHome: string;
    channel: string;
    profile: string;
    components: readonly string[];
    targets: readonly string[];
  },
  ioClient: WarmToolchainIO = defaultWarmToolchainIO,
): Promise<WarmToolchainCheckResult> {
  const channel = opts.channel.trim();
  const profile = opts.profile.trim() || "minimal";
  if (!channel || shouldRefreshToolchain(channel)) {
    return { ready: false, reason: "rolling-channel" };
  }
  if (channel.includes("/") || channel.includes("\\") || channel.includes("..")) {
    return { ready: false, reason: "unsafe-channel" };
  }

  const settingsPath = path.join(opts.rustupHome, "settings.toml");
  if (!ioClient.isFile(settingsPath)) {
    return { ready: false, reason: "settings-missing" };
  }
  let settings: Record<string, unknown>;
  try {
    settings = toml.parse(ioClient.readFile(settingsPath)) as Record<string, unknown>;
  } catch {
    return { ready: false, reason: "settings-unparseable" };
  }
  const configuredProfile = typeof settings["profile"] === "string" ? settings["profile"].trim() : "";
  if (configuredProfile !== profile) {
    return { ready: false, reason: "profile-mismatch" };
  }

  let defaultHost = typeof settings["default_host_triple"] === "string"
    ? settings["default_host_triple"].trim()
    : "";
  if (!defaultHost) {
    try {
      defaultHost = rustupInitTargetTriple(ioClient.platform, ioClient.arch);
    } catch {
      return { ready: false, reason: "unsupported-host" };
    }
  }

  const toolchainsDir = path.join(opts.rustupHome, "toolchains");
  const exactDir = path.join(toolchainsDir, channel);
  const hostDir = path.join(toolchainsDir, `${channel}-${defaultHost}`);
  const toolchainDir = ioClient.isDir(exactDir)
    ? exactDir
    : ioClient.isDir(hostDir)
      ? hostDir
      : null;
  if (!toolchainDir) {
    return { ready: false, reason: "toolchain-dir-missing" };
  }

  const exe = ioClient.platform === "win32" ? ".exe" : "";
  if (
    !ioClient.isExecutable(path.join(toolchainDir, "bin", `rustc${exe}`)) ||
    !ioClient.isExecutable(path.join(toolchainDir, "bin", `cargo${exe}`))
  ) {
    return { ready: false, reason: "core-binary-missing" };
  }

  const rustlibDir = path.join(toolchainDir, "lib", "rustlib");
  const componentsFile = path.join(rustlibDir, "components");
  if (!ioClient.isFile(componentsFile)) {
    return { ready: false, reason: "components-manifest-missing" };
  }
  let componentsText: string;
  try {
    componentsText = ioClient.readFile(componentsFile);
  } catch {
    return { ready: false, reason: "components-manifest-unreadable" };
  }
  const installed = new Set(
    componentsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
  );
  const rustcEntry = [...installed].find((name) => name.startsWith("rustc-"));
  const toolchainHost = rustcEntry ? rustcEntry.slice("rustc-".length) : defaultHost;
  if (
    !(installed.has("rustc") || installed.has(`rustc-${toolchainHost}`)) ||
    !(installed.has("cargo") || installed.has(`cargo-${toolchainHost}`))
  ) {
    return { ready: false, reason: "core-component-unregistered" };
  }

  for (const rawComponent of opts.components) {
    const component = rawComponent.trim();
    if (!component) continue;
    const registered = findRegisteredComponent(installed, component, toolchainHost);
    if (!registered || !/^[a-zA-Z0-9_-]+$/.test(registered)) {
      return { ready: false, reason: `component-missing:${component}` };
    }
    if (ioClient.fileSize(path.join(rustlibDir, `manifest-${registered}`)) <= 0) {
      return { ready: false, reason: `component-manifest-missing:${component}` };
    }
    if (!componentPayloadReady(toolchainDir, rustlibDir, component, exe, ioClient)) {
      return { ready: false, reason: `component-payload-missing:${component}` };
    }
  }

  const requiredTargets = new Set<string>([toolchainHost]);
  for (const rawTarget of opts.targets) {
    const target = rawTarget.trim();
    if (target) requiredTargets.add(target);
  }
  for (const target of requiredTargets) {
    if (!/^[a-zA-Z0-9_-]+$/.test(target)) {
      return { ready: false, reason: `target-invalid:${target}` };
    }
    const pkg = `rust-std-${target}`;
    if (!installed.has(pkg)) {
      return { ready: false, reason: `target-missing:${target}` };
    }
    if (ioClient.fileSize(path.join(rustlibDir, `manifest-${pkg}`)) <= 0) {
      return { ready: false, reason: `target-manifest-missing:${target}` };
    }
    let hasLibcore = false;
    try {
      const entries = ioClient.readdir(path.join(rustlibDir, target, "lib"));
      hasLibcore = entries.some((entry) => entry.startsWith("libcore-") && entry.endsWith(".rlib"));
    } catch {
      hasLibcore = false;
    }
    if (!hasLibcore) {
      return { ready: false, reason: `target-libcore-missing:${target}` };
    }
  }

  const [cargoOnPath, rustcOnPath] = await Promise.all([
    ioClient.which("cargo"),
    ioClient.which("rustc"),
  ]);
  if (!cargoOnPath || !rustcOnPath) {
    return { ready: false, reason: "path-proxies-missing" };
  }

  return { ready: true, toolchainDir };
}

function rustupInitUrl(): string {
  const target = rustupInitTargetTriple();
  const suffix = target.endsWith("windows-msvc") ? ".exe" : "";
  return `https://static.rust-lang.org/rustup/dist/${target}/rustup-init${suffix}`;
}

async function whichOrNull(cmd: string): Promise<string | null> {
  try {
    return await io.which(cmd, true);
  } catch {
    return null;
  }
}

async function ensureRustupAvailable(soldrRoot: string, log: (msg: string) => void): Promise<string> {
  const existing = await whichOrNull("rustup");
  if (existing) {
    log(`Using rustup at ${existing}`);
    return existing;
  }
  const installerDir = path.join(soldrRoot, "cache");
  fs.mkdirSync(installerDir, { recursive: true });
  const url = rustupInitUrl();
  log(`Downloading rustup-init from ${url}`);
  const targetName = process.platform === "win32" ? "rustup-init.exe" : "rustup-init";
  const downloaded = await tc.downloadTool(url, path.join(installerDir, targetName));
  if (process.platform !== "win32") {
    fs.chmodSync(downloaded, 0o755);
  }
  // #389: streamExec prefixes the rustup-init download/install progress lines.
  await streamExec(downloaded, ["-y", "--no-modify-path", "--default-toolchain", "none"]);
  const after = await whichOrNull("rustup");
  if (!after) {
    throw new Error("setup-soldr failed to bootstrap rustup on the runner");
  }
  return after;
}

async function captureText(
  command: string,
  args: string[],
): Promise<{ code: number; stdout: string }> {
  let stdout = "";
  const code = await exec.exec(command, args, {
    silent: true,
    ignoreReturnCode: true,
    listeners: {
      stdout: (data: Buffer) => {
        stdout += data.toString("utf8");
      },
    },
  });
  return { code, stdout };
}

export async function rustupProfileMatches(
  rustup: string,
  profile: string,
  capture: typeof captureText = captureText,
): Promise<boolean> {
  const current = await capture(rustup, ["show", "profile"]);
  return current.code === 0 && current.stdout.trim() === profile;
}

async function captureAll(
  command: string,
  args: string[],
): Promise<{ code: number; stdout: string; combined: string }> {
  let stdout = "";
  let combined = "";
  const code = await exec.exec(command, args, {
    silent: true,
    ignoreReturnCode: true,
    listeners: {
      stdout: (data: Buffer) => {
        const s = data.toString("utf8");
        stdout += s;
        combined += s;
      },
      stderr: (data: Buffer) => {
        combined += data.toString("utf8");
      },
    },
  });
  return { code, stdout, combined };
}

async function rustupInstalledNames(rustup: string, args: string[]): Promise<Set<string>> {
  const { code, stdout } = await captureText(rustup, args);
  if (code !== 0) return new Set();
  const out = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const first = t.split(/\s+/, 1)[0];
    if (first) out.add(first);
  }
  return out;
}

async function toolchainAvailable(rustup: string, channel: string): Promise<boolean> {
  const installed = await rustupInstalledNames(rustup, ["toolchain", "list"]);
  for (const name of installed) {
    if (name === channel || name.startsWith(`${channel}-`)) return true;
  }
  return false;
}

async function installedToolchainRelease(rustup: string, channel: string, bootstrapSoldr?: string): Promise<string | null> {
  let code: number;
  let stdout = "";
  if (bootstrapSoldr) {
    code = await new ToolRunner(bootstrapSoldr, ["--no-cache", "rustc", "--version"], {
      env: { ...process.env, RUSTUP_TOOLCHAIN: channel, SOLDR_NO_GLOBAL_DELEGATION: "1", SOLDR_BROKER_AUTOSPAWN: "0", SOLDR_AS: "" } as Record<string, string>,
      silent: true, ignoreReturnCode: true,
      listeners: { stdout: (data: Buffer) => { stdout += data.toString("utf8"); } },
    }).exec();
  } else {
    ({ code, stdout } = await captureText(rustup, ["run", channel, "rustc", "--version"]));
  }
  if (code !== 0) return null;
  const match = stdout.trim().match(/^rustc\s+(\S+)/);
  return match ? (match[1] ?? null) : null;
}

export function shouldRefreshToolchain(channel: string): boolean {
  const n = (channel ?? "").trim().toLowerCase();
  if (!n) return false;
  for (const alias of ["stable", "beta", "nightly"]) {
    if (n === alias) return true;
    if (n.startsWith(`${alias}-`)) {
      const re = new RegExp(`^${alias}-\\d`);
      if (!re.test(n)) return true;
    }
  }
  return false;
}

export function shouldSkipRefreshForExactHit(
  channel: string,
  expectedRelease: string,
  setupCacheExactHit: boolean,
  installedRelease: string | null,
): boolean {
  if (!shouldRefreshToolchain(channel)) return false;
  if (!setupCacheExactHit) return false;
  if (!expectedRelease.trim()) return false;
  return installedRelease === expectedRelease;
}

function componentInstalled(installed: Set<string>, component: string): boolean {
  for (const name of installed) {
    if (name === component || name.startsWith(`${component}-`)) return true;
  }
  return false;
}

async function missingComponents(rustup: string, channel: string, components: string[]): Promise<string[]> {
  const installed = await rustupInstalledNames(
    rustup,
    ["component", "list", "--toolchain", channel, "--installed"],
  );
  return components.filter((c) => !componentInstalled(installed, c));
}

async function missingTargets(rustup: string, channel: string, targets: string[]): Promise<string[]> {
  const installed = await rustupInstalledNames(
    rustup,
    ["target", "list", "--toolchain", channel, "--installed"],
  );
  return targets.filter((t) => !installed.has(t));
}

async function addComponents(
  rustup: string,
  channel: string,
  components: string[],
  log: (msg: string) => void,
): Promise<void> {
  if (components.length === 0) return;
  const missing = await missingComponents(rustup, channel, components);
  if (missing.length === 0) {
    log(`Rust components already installed for ${channel}: ${components.join(", ")}`);
    return;
  }
  log(`Installing Rust components for ${channel}: ${missing.join(", ")}`);
  const command = ["component", "add", "--toolchain", channel, ...missing];
  const first = await captureAll(rustup, command);
  if (first.code !== 0) {
    const combinedLower = first.combined.toLowerCase();
    const conflict =
      combinedLower.includes("failed to install component") && combinedLower.includes("detected conflict");
    if (!conflict) {
      throw new Error(`rustup component add failed (code ${first.code}):\n${first.combined}`);
    }
    log("Rust component install hit a rustup conflict; removing requested components and retrying");
    for (const c of missing) {
      await streamExec(rustup, ["component", "remove", "--toolchain", channel, c], {
        ignoreReturnCode: true,
      });
    }
    await streamExec(rustup, command);
  }
  const stillMissing = await missingComponents(rustup, channel, components);
  if (stillMissing.length > 0) {
    throw new Error(
      `rustup did not install requested components for ${channel}: ${stillMissing.join(", ")}`,
    );
  }
}

async function addTargets(
  rustup: string,
  channel: string,
  targets: string[],
  log: (msg: string) => void,
): Promise<void> {
  if (targets.length === 0) return;
  const missing = await missingTargets(rustup, channel, targets);
  if (missing.length === 0) {
    log(`Rust targets already installed for ${channel}: ${targets.join(", ")}`);
    return;
  }
  log(`Installing Rust targets for ${channel}: ${missing.join(", ")}`);
  await streamExec(rustup, ["target", "add", "--toolchain", channel, ...missing]);
  const stillMissing = await missingTargets(rustup, channel, targets);
  if (stillMissing.length > 0) {
    throw new Error(
      `rustup did not install requested targets for ${channel}: ${stillMissing.join(", ")}`,
    );
  }
}

/**
 * Try delegating toolchain provisioning to `soldr toolchain ensure --json`.
 *
 * Wave 3.4 of zackees/soldr#514 (setup-soldr#133): if the soldr binary at
 * `soldrPath` is >= 0.7.35 and the subcommand returns a schema-version-1
 * payload, the legacy in-TS rustup driver is bypassed entirely. On any
 * failure (missing binary, older version, schema mismatch, non-zero exit,
 * malformed JSON) this returns `null` and the caller must run the legacy
 * code path.
 *
 * Exported for unit tests. Callers in production should use
 * `ensureRustToolchain`, which threads through `ensure-rust-toolchain`'s
 * existing public API.
 */
export async function tryDelegateToSoldrToolchainEnsure(opts: {
  soldrPath: string;
  channel: string;
  profile: string;
  components: string[];
  targets: string[];
  exec?: SoldrExecFn;
  warn?: (msg: string) => void;
}): Promise<ToolchainEnsureResult | null> {
  const detected = await detectSoldrSupportsToolchainSubcommands(opts.soldrPath, {
    exec: opts.exec,
    warn: opts.warn,
  });
  if (!detected.supported) return null;
  return soldrToolchainEnsure(opts.soldrPath, {
    exec: opts.exec,
    warn: opts.warn,
    channel: opts.channel,
    profile: opts.profile,
    components: opts.components,
    targets: opts.targets,
  });
}

export async function ensureRustToolchain(opts: {
  resolveResult: ResolveResult;
  setupCacheExactHit: boolean;
  bootstrapSoldr?: string;
  getBootstrapSoldr?: () => Promise<string>;
  /** Reinstall after a restored cache entry fails a post-restore probe. */
  forceRepair?: boolean;
  reuseNodeToolchain?: boolean;
  /**
   * Skip the post-install `cargo --version` / `rustc --version` smoke probe
   * when a subsequent phase (e.g. `verifySoldr`) already verifies the
   * installed toolchain through the requested Soldr binary.
   */
  skipVersionSmokeProbe?: boolean;
  /** Test seam for overriding filesystem readiness checks. */
  warmToolchainIO?: WarmToolchainIO;
}): Promise<void> {
  const logger = createLogger(process.env);
  const log = (msg: string): void => logger.log(msg);

  const { resolveResult, setupCacheExactHit } = opts;
  let forceRepair = opts.forceRepair ?? false;
  let refreshNodeToolchain = false;
  let resolvedBootstrapSoldr: string | undefined = opts.bootstrapSoldr;
  const resolveBootstrapSoldr = async (reason: string): Promise<string> => {
    if (resolvedBootstrapSoldr) return resolvedBootstrapSoldr;
    if (opts.getBootstrapSoldr) {
      resolvedBootstrapSoldr = await opts.getBootstrapSoldr();
      return resolvedBootstrapSoldr;
    }
    throw new Error(`verified Soldr bootstrap required for ${reason}`);
  };
  if (resolveResult.enabled && !opts.bootstrapSoldr && !opts.getBootstrapSoldr) {
    throw new Error("verified Soldr bootstrap required for toolchain setup");
  }
  const cargoHome = resolveResult.cargoHome;
  const rustupHome = resolveResult.rustupHome;
  const soldrRoot = resolveResult.soldrRoot;
  const binDir = path.join(cargoHome, "bin");

  makeWritableDirs([cargoHome, rustupHome, soldrRoot, path.join(soldrRoot, "cache"), path.join(soldrRoot, "bin"), binDir], readOnlyPaths(process.env));

  // rustup respects $CARGO_HOME / $RUSTUP_HOME from process.env; make sure
  // they're set for child processes. (Main step exports them via resolve.)
  process.env["CARGO_HOME"] = cargoHome;
  process.env["RUSTUP_HOME"] = rustupHome;
  // Ensure cargo bin dir is on PATH for `cargo`/`rustc` lookups in this proc.
  const sep = process.platform === "win32" ? ";" : ":";
  if (!(process.env["PATH"] ?? "").split(sep).includes(binDir)) {
    process.env["PATH"] = `${binDir}${sep}${process.env["PATH"] ?? ""}`;
  }

  const channel = resolveResult.toolchain.channel.trim() || "stable";
  const profile = resolveResult.toolchain.profile.trim() || "minimal";
  const components = [...resolveResult.toolchain.components];
  const targets = [...resolveResult.toolchain.targets];
  const cacheChannel = resolveResult.toolchain.cacheChannel.trim();

  if (opts.reuseNodeToolchain && !forceRepair) {
    const rustup = await whichOrNull(process.platform === "win32" ? "rustup.exe" : "rustup");
    if (rustup && await toolchainAvailable(rustup, channel) && await rustupProfileMatches(rustup, profile)) {
      const dated = /^nightly-\d{4}-\d{2}-\d{2}(?:-|$)/.test(channel)
        ? await resolveDylintNightly(channel.slice(0, 18), process.env).catch(() => null)
        : null;
      const expectedRelease = dated?.rustcRelease ??
        /^\d+\.\d+\.\d+(?:-(?:nightly|beta)(?:\.\d+)?)?/.exec(cacheChannel)?.[0];
      if (expectedRelease) {
        const bootstrapSoldr = resolveResult.enabled
          ? await resolveBootstrapSoldr("toolchain setup")
          : undefined;
        const verified = await verifyRestoredToolchain({
          channel,
          expectedRelease,
          expectedComponents: components,
          expectedTargets: targets,
          checkRegisteredComponents: true,
          checkRegisteredTargets: true,
          rustupCommand: rustup,
          bootstrapSoldr,
          allowUnmanagedProbe: !resolveResult.enabled,
          log,
        });
        if (verified.match && (!dated || verified.observedCommit === dated.rustcCommitHash)) {
          log(`Forge node cache hit: Rust toolchain ${channel}`);
          core.exportVariable("RUSTUP_TOOLCHAIN", channel);
          process.env["RUSTUP_TOOLCHAIN"] = channel;
          core.setOutput("toolchain", channel);
          return;
        }
        const wrongVersion = verified.observedRelease !== expectedRelease ||
          Boolean(dated && verified.observedCommit !== dated.rustcCommitHash);
        // A rolling alias can point to yesterday's valid toolchain. Let Rustup
        // update it in place so concurrent jobs can keep using the shared tree.
        refreshNodeToolchain = wrongVersion && verified.observedRelease !== null && shouldRefreshToolchain(channel);
        forceRepair = wrongVersion && !refreshNodeToolchain;
      }
    }
  }

  // Warm filesystem readiness fast-path (forge-ci/soldr#4519): when a pinned
  // toolchain, its configured profile, and every requested component/target
  // are already present and executable under RUSTUP_HOME, skip spawning rustup
  // and downloading the bootstrap Soldr binary altogether.
  if (!forceRepair && !refreshNodeToolchain && !opts.reuseNodeToolchain) {
    const warmCheck = await checkToolchainReadyOnDisk(
      { rustupHome, channel, profile, components, targets },
      opts.warmToolchainIO,
    );
    if (warmCheck.ready) {
      log(
        `Rust toolchain ${channel} already ready on disk at ${warmCheck.toolchainDir} ` +
          `(profile=${profile}, components=${components.length > 0 ? components.join(", ") : "none"}, ` +
          `targets=${targets.length > 0 ? targets.join(", ") : "none"}); skipping rustup`,
      );
      core.exportVariable("RUSTUP_TOOLCHAIN", channel);
      process.env["RUSTUP_TOOLCHAIN"] = channel;
      core.setOutput("toolchain", channel);
      void os.EOL;
      return;
    }
  }

  // Wave 3.4 (setup-soldr#133): try delegating to `soldr toolchain ensure --json`.
  // Returns null when the binary is missing, < 0.7.35, the schema mismatches,
  // or the subcommand exits non-zero — every such case falls through to the
  // legacy in-TS rustup driver below. The delegation is *optional*: the action
  // continues to work end-to-end when pinned to an older soldr release.
  const delegated = forceRepair || refreshNodeToolchain || !fs.existsSync(resolveResult.soldrPath)
    ? null
    : await tryDelegateToSoldrToolchainEnsure({
        soldrPath: resolveResult.soldrPath,
        channel,
        profile,
        components,
        targets,
        warn: (msg) => core.warning(msg),
      });
  if (delegated) {
    log(
      `Delegated Rust toolchain provisioning to soldr toolchain ensure --json ` +
        `(channel=${delegated.channel}, elapsed_ms=${delegated.elapsedMs})`,
    );
    if (delegated.componentsAdded.length > 0) {
      log(`soldr installed Rust components: ${delegated.componentsAdded.join(", ")}`);
    }
    if (delegated.targetsAdded.length > 0) {
      log(`soldr installed Rust targets: ${delegated.targetsAdded.join(", ")}`);
    }
    core.exportVariable("RUSTUP_TOOLCHAIN", channel);
    process.env["RUSTUP_TOOLCHAIN"] = channel;
    core.setOutput("toolchain", channel);
    void os.EOL;
    return;
  }

  const rustup = await ensureRustupAvailable(soldrRoot, log);

  log(`Resolved Rust toolchain channel=${channel} profile=${profile}`);
  log(`Requested Rust components: ${components.length > 0 ? components.join(", ") : "none"}`);
  log(`Requested Rust targets: ${targets.length > 0 ? targets.join(", ") : "none"}`);

  // Persistent roots and shared node toolchains commonly already use this
  // profile. Avoid rewriting the Rustup settings on every job, while still
  // setting missing/different values.
  if ((resolveResult.persistentRoot || opts.reuseNodeToolchain) && await rustupProfileMatches(rustup, profile)) {
    log(`Using existing Rustup profile ${profile}`);
  } else {
    await exec.exec(rustup, ["set", "profile", profile]);
  }

  if (forceRepair) {
    log(`Cached Rust toolchain failed validation; reinstalling ${channel} before adding components/targets`);
    await exec.exec(rustup, ["toolchain", "uninstall", channel], {
      ignoreReturnCode: true,
      silent: true,
    });
    await streamExec(rustup, ["toolchain", "install", channel, "--profile", profile]);
  }

  if (!forceRepair && shouldRefreshToolchain(channel)) {
    let installedRelease: string | null = null;
    if (await toolchainAvailable(rustup, channel)) {
      const bootstrapSoldr = resolveResult.enabled
        ? await resolveBootstrapSoldr("toolchain setup")
        : undefined;
      installedRelease = await installedToolchainRelease(rustup, channel, bootstrapSoldr);
    }
    if (shouldSkipRefreshForExactHit(channel, cacheChannel, setupCacheExactHit, installedRelease)) {
      log(
        `Using installed rolling Rust toolchain ${channel} without refresh because the setup cache exact-hit matches release ${cacheChannel}`,
      );
    } else {
      if (setupCacheExactHit && cacheChannel) {
        log(
          `Rolling Rust toolchain ${channel} exact-hit expected release ${cacheChannel}; installed release is ${
            installedRelease ?? "missing"
          }, refreshing`,
        );
      } else {
        log(`Refreshing rolling Rust toolchain ${channel} with profile ${profile}`);
      }
      await streamExec(rustup, ["toolchain", "install", channel, "--profile", profile]);
    }
  } else if (!(await toolchainAvailable(rustup, channel))) {
    log(`Installing Rust toolchain ${channel} with profile ${profile}`);
    await exec.exec(rustup, ["toolchain", "install", channel, "--profile", profile]);
  } else {
    log(`Using installed Rust toolchain ${channel}`);
  }

  await addComponents(rustup, channel, components, log);
  await addTargets(rustup, channel, targets, log);

  core.exportVariable("RUSTUP_TOOLCHAIN", channel);
  process.env["RUSTUP_TOOLCHAIN"] = channel;

  const cargo = await whichOrNull("cargo");
  const rustc = await whichOrNull("rustc");
  if (!cargo || !rustc) {
    throw new Error("setup-soldr failed to expose cargo/rustc after rustup configured the toolchain");
  }
  if (!opts.skipVersionSmokeProbe) {
    if (resolveResult.enabled) {
      const bootstrapSoldr = await resolveBootstrapSoldr("toolchain verification");
      const env = { ...process.env, SOLDR_NO_GLOBAL_DELEGATION: "1", SOLDR_BROKER_AUTOSPAWN: "0", SOLDR_AS: "" } as Record<string, string>;
      await new ToolRunner(bootstrapSoldr, ["--no-cache", "cargo", "--version"], { env }).exec();
      await new ToolRunner(bootstrapSoldr, ["--no-cache", "rustc", "--version"], { env }).exec();
    } else {
      await exec.exec(cargo, ["--version"]);
      await exec.exec(rustc, ["--version"]);
    }
  }

  core.setOutput("toolchain", channel);
  // Touch os.EOL once to avoid unused-import complaints when running on some
  // platforms; ensures fs+os are both legitimately referenced.
  void os.EOL;
}
