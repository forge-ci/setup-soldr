// setup-soldr#799: the cold paths decided in the action's main step, kept out
// of main.ts so each one is testable.

import { coldPath, QuietSkip } from "./cold-path.js";

type Log = (message: string) => void;

export function reportMiniSkip(skip: { reason: string; quiet?: QuietSkip }, log: Log): void {
  coldPath("soldr-mini-cache", `skipped: ${skip.reason}`, {
    quiet: skip.quiet, line: `soldr-mini-cache: skipped \u2014 ${skip.reason}`, log,
  });
}

/** #796 item 1: a layer that is looked up must be one that can be written. */
export function reportSetupCacheMiss(matchedKey: string, log: Log): void {
  if (matchedKey) return;
  coldPath("setup-cache", "looked up and missed, and no step ever saves it (restore-only layer, setup-soldr#796)", { log });
}

export function reportTierSkips(
  skips: readonly { layer: string; reason: string; quiet?: QuietSkip }[],
  log: Log,
): void {
  for (const skip of skips) {
    coldPath(skip.layer, `configured but skipped: ${skip.reason}`, {
      quiet: skip.quiet, line: `${skip.layer}: skipped (${skip.reason})`, log,
    });
  }
}

interface RestoreOp { label: string; operation: string; hit: boolean; key: string }

/** Restore layers that can be saved; setup-cache never is and reports itself. */
function writableRestores(ops: readonly RestoreOp[]): RestoreOp[] {
  return ops.filter((op) => op.operation === "restore" && op.label !== "setup-cache" && op.key);
}

/** Marker scope of a run with no exact hit at all, or "" when something hit. */
export function zeroExactHitScope(ops: readonly RestoreOp[]): string {
  const restores = writableRestores(ops);
  if (restores.length === 0 || restores.some((op) => op.hit)) return "";
  return `restores:${restores.map((op) => op.key).sort().join(",")}`;
}

export function reportExactHits(ops: readonly RestoreOp[], missedBefore: boolean, log: Log): void {
  if (!missedBefore || !zeroExactHitScope(ops)) return;
  const restores = writableRestores(ops);
  coldPath(
    "cache-restore",
    `0/${restores.length} exact-hit (${restores.map((op) => op.label).join(", ")}), and an earlier run with these keys should have saved them`,
    { log },
  );
}
