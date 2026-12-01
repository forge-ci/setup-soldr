import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (command, args, cwd = root) => {
  execFileSync(command, args, { cwd, stdio: "inherit" });
};

if (process.argv[2] === "--release-readiness") {
  run("node", ["scripts/check-default-release-readiness.mjs"]);
  process.exit(0);
}

run("node", ["ci/select-tests.mjs", "check"]);
run("node", ["scripts/lint-vendor-prose.mjs"]);

// Rebuild the bundles in a throwaway copy so the check cannot change HEAD's
// worktree, including webpack side chunks whose bytes may vary per filesystem.
const build = mkdtempSync(join(tmpdir(), "setup-soldr-bundles-"));
try {
  const archive = join(build, "source.tar");
  run("git", ["archive", "--output", archive, "HEAD"]);
  run("tar", ["-xf", archive, "-C", build]);
  run(npm, ["ci"], build);
  run(npm, ["run", "lint"], build);
  run(npm, ["run", "typecheck"], build);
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
  rmSync(build, { recursive: true, force: true });
}
