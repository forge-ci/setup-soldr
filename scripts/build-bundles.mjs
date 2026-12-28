#!/usr/bin/env node
// Build the ncc action bundles concurrently, then normalize entrypoints
// sequentially so shared output directories (`dist/`, `cook/dist/`) never race
// on side-chunk copies.
//
// Optional target subset via CLI args or `SETUP_SOLDR_BUILD_TARGETS=main,post,cleanup`.

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const nccPkgDir = dirname(require.resolve("@vercel/ncc/package.json"));
const nccCli = join(nccPkgDir, "dist", "ncc", "cli.js");

const ALL_TARGETS = [
  { name: "main", entry: "src/main.ts", outDir: "dist-main" },
  { name: "post", entry: "src/post.ts", outDir: "dist-post" },
  { name: "cleanup", entry: "src/cleanup.ts", outDir: "dist-cleanup" },
  { name: "cook", entry: "src/cook.ts", outDir: "dist-cook" },
  { name: "cook-post", entry: "src/cook-post.ts", outDir: "dist-cook-post" },
];

function parseRequestedTargets() {
  const cliArgs = process.argv.slice(2).filter(Boolean);
  const envRaw = (process.env.SETUP_SOLDR_BUILD_TARGETS || "").trim();
  const requested =
    cliArgs.length > 0
      ? cliArgs
      : envRaw.length > 0
        ? envRaw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : null;
  if (!requested) {
    return ALL_TARGETS;
  }
  const byName = new Map(ALL_TARGETS.map((t) => [t.name, t]));
  return requested.map((name) => {
    const target = byName.get(name);
    if (!target) {
      throw new Error(
        `build-bundles: unknown target '${name}' (valid: ${ALL_TARGETS.map((t) => t.name).join(", ")})`,
      );
    }
    return target;
  });
}

function runNode(args, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      output += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (output.length > 0) {
        process.stdout.write(`[${label}]\n${output}`);
      }
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `build-bundles: ${label} failed (${signal ? `signal ${signal}` : `exit ${code}`})`,
          ),
        );
      }
    });
  });
}

const targets = parseRequestedTargets();

await Promise.all(
  targets.map((target) =>
    runNode(
      [
        nccCli,
        "build",
        target.entry,
        "-o",
        target.outDir,
        "--license",
        "licenses.txt",
        "--no-source-map-register",
      ],
      `ncc:${target.name}`,
    ),
  ),
);

for (const target of targets) {
  await runNode(["scripts/bundle-entrypoint.mjs", target.name], `bundle:${target.name}`);
}
