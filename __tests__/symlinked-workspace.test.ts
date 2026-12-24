import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { parseCataloguePlan, serializeCataloguePlan } from "../src/lib/catalogue-cache.js";
import { workspaceSafeRestore } from "../src/lib/symlinked-workspace.js";

const DIGEST = "a".repeat(64);

// What @actions/cache does: names relative to GITHUB_WORKSPACE on save,
// `tar -P -C $GITHUB_WORKSPACE` on restore.
test("#826: a plan saved from a real workspace restores when the workspace is a symlink", { skip: process.platform === "win32" }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ss-symlink-ws-")));
  const previous = process.env["GITHUB_WORKSPACE"];
  try {
    const workspace = path.join(root, "work", "repo", "repo");
    const planFile = path.join(root, "work", "_temp", "catalogue-plan", "plan.json");
    const archive = path.join(root, "cache.tar");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    fs.writeFileSync(planFile, serializeCataloguePlan([DIGEST]));
    execFileSync("tar", ["-cf", archive, "-P", "-C", workspace, path.relative(workspace, planFile)]);
    fs.rmSync(planFile);
    // The job moves its checkout elsewhere and leaves a link behind.
    const moved = path.join(root, "opt", "ci", "src");
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    fs.renameSync(workspace, moved);
    fs.symlinkSync(moved, workspace);
    process.env["GITHUB_WORKSPACE"] = workspace;

    const restore = workspaceSafeRestore(async (_paths, key) => {
      execFileSync("tar", ["-xf", archive, "-P", "-C", process.env["GITHUB_WORKSPACE"]!]);
      return key;
    });
    assert.equal(await restore([planFile], "k", []), "k");

    assert.deepEqual(parseCataloguePlan(fs.readFileSync(planFile, "utf8")), [DIGEST]);
    assert.equal(process.env["GITHUB_WORKSPACE"], workspace);
    assert.deepEqual(fs.readdirSync(path.dirname(workspace)), ["repo"], "the temporary sibling is removed");
  } finally {
    if (previous === undefined) delete process.env["GITHUB_WORKSPACE"];
    else process.env["GITHUB_WORKSPACE"] = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
