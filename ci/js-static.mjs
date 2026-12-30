import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (command, args, cwd = root) => {
  execFileSync(command, args, { cwd, stdio: "inherit" });
};

// Match the hosted Python job. This lane does not invoke the local gate
// again and covers shell scripts and CI policy changes as well as Python.
if (process.argv[2] === "--python") {
  run("soldr", ["lint", "--check"]);
  process.exit(0);
}

if (process.argv[2] === "--release-readiness") {
  run("node", ["scripts/check-default-release-readiness.mjs"]);
  process.exit(0);
}

run("node", ["ci/select-tests.mjs", "check"]);
run("node", ["scripts/lint-vendor-prose.mjs"]);

// Rebuild the bundles in a throwaway copy so the check cannot change HEAD's
// worktree, including webpack side chunks whose bytes may vary per filesystem.
const build = mkdtempSync(join(tmpdir(), "setup-soldr-bundles-"));
const prevBuildTargets = process.env.SETUP_SOLDR_BUILD_TARGETS;
try {
  const archive = join(build, "source.tar");
  run("git", ["archive", "--output", archive, "HEAD"]);
  run("tar", ["-xf", archive, "-C", build]);

  // Reuse an already-installed root node_modules (as a real directory copy so
  // webpack module resolution stays identical to a fresh install) when
  // package-lock.json matches HEAD, avoiding a redundant cold `npm ci`.
  const rootNodeModules = join(root, "node_modules");
  const rootLock = join(root, "package-lock.json");
  const buildLock = join(build, "package-lock.json");
  if (
    existsSync(rootNodeModules) &&
    existsSync(rootLock) &&
    existsSync(buildLock) &&
    readFileSync(rootLock).equals(readFileSync(buildLock))
  ) {
    cpSync(rootNodeModules, join(build, "node_modules"), {
      recursive: true,
      verbatimSymlinks: true,
    });
  } else {
    run(npm, ["ci", "--prefer-offline", "--no-audit", "--no-fund"], build);
  }

  run(npm, ["run", "lint"], build);
  run(npm, ["run", "typecheck"], build);
  // Only build the three entrypoints verified below (skips unused cook bundles).
  process.env.SETUP_SOLDR_BUILD_TARGETS = "main,post,cleanup";
  run(npm, ["run", "build"], build);
  // Side chunks can vary across filesystems. Compare the normalized
  // entrypoints and verify the committed chunks they actually load.
  const entrypoints = ["dist/main.js", "dist/post.js", "cleanup/dist/index.js"];
  for (const entrypoint of entrypoints) {
    const committed = readFileSync(entrypoint);
    if (!committed.equals(readFileSync(join(build, entrypoint)))) {
      throw new Error(`${entrypoint} is out of date; run npm run build and commit the bundles`);
    }
    if (!entrypoint.startsWith("dist/")) continue;
    for (const [, chunk] of committed.toString().matchAll(/require\("\.\/([0-9]+\.index\.js)"\)/g)) {
      if (!existsSync(join("dist", chunk))) {
        throw new Error(`${entrypoint} references missing dist/${chunk}`);
      }
    }
  }
} finally {
  if (prevBuildTargets === undefined) {
    delete process.env.SETUP_SOLDR_BUILD_TARGETS;
  } else {
    process.env.SETUP_SOLDR_BUILD_TARGETS = prevBuildTargets;
  }
  rmSync(build, { recursive: true, force: true });
}
