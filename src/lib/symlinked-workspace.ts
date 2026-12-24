// setup-soldr#826: restoring into a job whose GITHUB_WORKSPACE is a symlink.
//
// @actions/cache archives name files relative to GITHUB_WORKSPACE and extract
// with `tar -P -C $GITHUB_WORKSPACE`. When a step before this action has
// replaced the checkout with a symlink to a directory elsewhere
// (obs-rust/obs-studio moves it to /opt/...), the kernel resolves `../..` from
// the link's target, so an entry such as `../../_temp/.../plan.json` lands in
// the wrong tree (or fails on a permission) while the restore reports success.
// Entries outside the workspace are therefore extracted from an empty sibling
// of the link, which has the same parents the saving job had.

import * as cache from "@actions/cache";
import * as fs from "node:fs";
import * as path from "node:path";

type Restore = typeof cache.restoreCache;

// GITHUB_WORKSPACE is process-wide, so restores take turns while it is moved.
let turn: Promise<unknown> = Promise.resolve();

function isSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function outside(workspace: string, p: string): boolean {
  const rel = path.relative(workspace, p);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/** `restore`, safe for paths outside a symlinked workspace. */
export function workspaceSafeRestore(restore: Restore): Restore {
  return (...args) => {
    const workspace = process.env["GITHUB_WORKSPACE"];
    if (!workspace || !isSymlink(workspace)) return restore(...args);
    const run = turn.then(async () => {
      if (!args[0].every((p) => outside(workspace, p))) return restore(...args);
      const sibling = fs.mkdtempSync(path.join(path.dirname(workspace), ".setup-soldr-cwd-"));
      process.env["GITHUB_WORKSPACE"] = sibling;
      try {
        return await restore(...args);
      } finally {
        process.env["GITHUB_WORKSPACE"] = workspace;
        try {
          fs.rmdirSync(sibling);
        } catch {
          // Not empty: something was extracted relative to it; leave it.
        }
      }
    });
    turn = run.catch(() => undefined);
    return run;
  };
}

/** `@actions/cache.restoreCache` for every restore in this action. */
export const restoreCache: Restore = workspaceSafeRestore((...args) => cache.restoreCache(...args));
