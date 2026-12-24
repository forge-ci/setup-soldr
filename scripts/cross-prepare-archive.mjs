// Cold and warm `soldr prepare` for cross-prepare.yml (setup-soldr#833).
// Usage: node scripts/cross-prepare-archive.mjs cold|warm  (env: TARGET, ARCHIVE)
//
// An SDK served from the read-only lower cache leaves soldr nothing to archive
// (forge-ci/soldr#5157, #5189). That is accepted only when a lower cache exists,
// and the warm pass then has to link the smoke fixture with that SDK.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const NOTHING_TO_SAVE = "soldr prepare: nothing to save";

function runSoldr(args, env) {
  const result = spawnSync("soldr", args, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  process.stdout.write(output);
  return { status: result.status ?? 1, output };
}

function soldr(run, args, env) {
  const result = run(args, env);
  if (result.status !== 0) throw new Error(`soldr ${args[0]} exited ${result.status}`);
  return result.output;
}

const nonEmpty = (file) => existsSync(file) && statSync(file).size > 0;

function lowerRoot(env) {
  const root = (env["SOLDR_TOOLCHAIN_LOWER"] ?? "").trim();
  return root && existsSync(root) && statSync(root).isDirectory() ? resolve(root) : "";
}

/** `NAME=value` and `NAME<<DELIMITER` entries of a GitHub env file. */
function parseEnvFile(text) {
  const out = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^([^=<]+)(=|<<)(.*)$/.exec(lines[i]);
    if (!match) continue;
    if (match[2] === "=") {
      out[match[1]] = match[3];
      continue;
    }
    const value = [];
    for (i += 1; i < lines.length && lines[i] !== match[3]; i += 1) value.push(lines[i]);
    out[match[1]] = value.join("\n");
  }
  return out;
}

/** Returns the saved archive, or "" when the lower cache serves the whole SDK. */
export function coldPrepare({ target, archive, githubEnv, env = process.env, run = runSoldr }) {
  mkdirSync(dirname(archive), { recursive: true });
  const output = soldr(run, ["prepare", "--target", target, "--github-env", githubEnv, "--save", archive], env);
  if (nonEmpty(archive)) return archive;
  if (existsSync(archive)) throw new Error(`soldr prepare wrote an empty archive at ${archive}`);
  if (!output.includes(NOTHING_TO_SAVE)) throw new Error(`soldr prepare saved no archive at ${archive} and did not say why`);
  if (!lowerRoot(env)) {
    throw new Error("soldr prepare had nothing to save, but SOLDR_TOOLCHAIN_LOWER names no lower cache");
  }
  return "";
}

export function warmPrepare({ target, archive, githubEnv, env = process.env, run = runSoldr }) {
  if (archive) {
    soldr(run, ["prepare", "--target", target, "--github-env", githubEnv, "--restore", archive], env);
    if (!nonEmpty(archive)) throw new Error(`the restored archive ${archive} is missing or empty`);
    return;
  }
  const lower = lowerRoot(env);
  if (!lower) throw new Error("no archive and no lower cache to prepare from");
  const work = mkdtempSync(join(env["RUNNER_TEMP"] || tmpdir(), "cross-prepare-warm-"));
  const warmEnvFile = join(work, "github-env");
  soldr(run, ["prepare", "--target", target, "--github-env", warmEnvFile], env);
  const exported = existsSync(warmEnvFile) ? parseEnvFile(readFileSync(warmEnvFile, "utf8")) : {};
  if (!Object.values(exported).some((value) => value.includes(lower))) {
    throw new Error(`warm prepare exported no path under the lower cache ${lower}`);
  }
  const buildEnv = { ...env, ...exported, CARGO_TARGET_DIR: join(work, "target") };
  // A unique metadata value forces a real link against the SDK: a compile
  // cache hit would prove nothing about it.
  const flags = `CARGO_TARGET_${target.toUpperCase().replaceAll("-", "_")}_RUSTFLAGS`;
  const nonce = `${env["GITHUB_RUN_ID"] ?? "local"}-${env["GITHUB_RUN_ATTEMPT"] ?? "0"}-${work.slice(-6)}`;
  buildEnv[flags] = `${buildEnv[flags] ?? ""} -C metadata=warm-${nonce}`.trim();
  soldr(run, ["build", "--locked", "--release", "--manifest-path", "tests/fixtures/target-smoke/Cargo.toml", "--target", target], buildEnv);
  const suffix = target.endsWith("-windows-msvc") ? ".exe" : "";
  const artifact = join(buildEnv.CARGO_TARGET_DIR, target, "release", `target-smoke${suffix}`);
  if (!nonEmpty(artifact)) throw new Error(`the warm SDK built no ${artifact}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const phase = process.argv[2];
  const target = process.env["TARGET"];
  const githubEnv = process.env["GITHUB_ENV"];
  if (!target || !githubEnv || (phase !== "cold" && phase !== "warm")) {
    throw new Error("usage: TARGET=<triple> GITHUB_ENV=<file> cross-prepare-archive.mjs cold|warm");
  }
  if (phase === "cold") {
    const archive = join(process.env["RUNNER_TEMP"] || tmpdir(), "setup-soldr-integration", target, "prepared.tar.zst");
    const saved = coldPrepare({ target, archive, githubEnv });
    appendFileSync(process.env["GITHUB_OUTPUT"], `archive=${saved}\n`);
  } else {
    warmPrepare({ target, archive: process.env["ARCHIVE"] ?? "", githubEnv });
  }
}
