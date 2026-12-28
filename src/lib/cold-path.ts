// setup-soldr#799: a cache tier that silently stops working is a defect even
// when the job passes. Every cold path goes through coldPath(): a log line, a
// workflow annotation and one row in the "Cold paths" job summary. Nothing here
// can fail a job.
//
// A skip stays a plain log line only when the caller names a QuietSkip. A new
// skip reason is therefore a warning until someone classifies it.

import * as fs from "node:fs";
import * as path from "node:path";
import * as core from "@actions/core";
import { EnvKey, getEnv, getEnvTrimmed } from "./env.js";

export const QuietSkip = {
  /** The layer was turned off by an input (`cache`, `enable`, a layer input). */
  DisabledByInput: "disabled-by-input",
  /** `ref` is set: the binary depends on a commit, not a version. */
  SourceBuild: "source-build",
  /** Fork or Dependabot pull request: GitHub withholds the secrets. */
  ForkReadOnly: "fork-read-only",
  /** This job is a reader: `save-cache`, `save-cache-remote`, pull request or non-default ref. */
  SavePolicy: "save-policy",
  ExactHit: "exact-hit",
  /** A local runner (act/bosn) does not use the shared remote tiers, by design. */
  LocalRunner: "local-runner",
  /** The persistent root keeps the files itself. */
  PersistentRoot: "persistent-root",
  /** The job already failed or was cancelled; that is its own signal. */
  JobNotSuccessful: "job-not-successful",
} as const;
export type QuietSkip = (typeof QuietSkip)[keyof typeof QuietSkip];

export type ColdPathLevel = "warning" | "notice";

export interface ColdPathOptions {
  level?: ColdPathLevel;
  /** Set only for a legitimate skip: log it, do not annotate. */
  quiet?: QuietSkip | undefined;
  /** Log line, when the existing wording should be kept. */
  line?: string;
  log?: (message: string) => void;
}

const ROWS_FILE = "setup-soldr-cold-paths.jsonl";
const FLUSHED_FILE = "setup-soldr-cold-paths.flushed";
const MAX_REASON = 1000;

interface Row { layer: string; level: ColdPathLevel; reason: string }

// Fallback when there is no RUNNER_TEMP to share between steps.
let memoryRows: Row[] = [];
let memoryFlushed = 0;

/** Strip credentials from text bound for an annotation or the job summary. */
export function redactColdPathText(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 8 && /TOKEN|SECRET|PASSWORD|ACCESS_KEY|ENCRYPT_KEY|CREDENTIAL/i.test(name)) {
      out = out.split(value).join("***");
    }
  }
  return out
    // userinfo, then query and fragment (signed URLs)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)[?#][^\s)'"]*/gi, "$1?***")
    .replace(/\b(gh[pousr]_|github_pat_|fgop_)[A-Za-z0-9_]+/g, "***")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 ***")
    .replace(/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "***")
    .replace(/\s+/g, " ")
    .slice(0, MAX_REASON);
}

function rowsPath(name: string): string | null {
  const temp = getEnvTrimmed(EnvKey.RUNNER_TEMP);
  return temp ? path.join(temp, name) : null;
}

/** Every annotated cold path of this job so far, across steps. */
export function coldPathRows(): Row[] {
  const file = rowsPath(ROWS_FILE);
  if (!file) return [...memoryRows];
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  } catch {
    return [];
  }
}

function addRow(row: Row): void {
  const file = rowsPath(ROWS_FILE);
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
      return;
    } catch {
      // fall back to this process only
    }
  }
  memoryRows.push(row);
}

/** Report one cold path. At most one annotation per layer per job. */
export function coldPath(layer: string, reason: string, opts: ColdPathOptions = {}): void {
  const log = opts.log ?? ((message: string) => console.log(message));
  log(opts.line ?? `${layer}: ${reason}`);
  if (opts.quiet !== undefined && Object.values(QuietSkip).includes(opts.quiet)) return;
  if (coldPathRows().some((row) => row.layer === layer)) return;
  const level = opts.level ?? "warning";
  const safe = redactColdPathText(reason);
  addRow({ layer, level, reason: safe });
  const emit = level === "notice" ? core.notice : core.warning;
  emit(`${layer}: ${safe}`, { title: `setup-soldr cold path: ${layer}` });
}

/** Append the rows this step has not yet written to the job summary. */
export async function writeColdPathSummary(log: (message: string) => void = console.log): Promise<void> {
  const rows = coldPathRows();
  const marker = rowsPath(FLUSHED_FILE);
  let flushed = memoryFlushed;
  if (marker) {
    try {
      flushed = Number(fs.readFileSync(marker, "utf8")) || 0;
    } catch {
      flushed = 0;
    }
  }
  const pending = rows.slice(flushed);
  if (pending.length === 0 || !getEnv(EnvKey.GITHUB_STEP_SUMMARY)) return;
  try {
    const escape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    await core.summary
      .addHeading("Cold paths", 3)
      .addTable([
        [{ data: "Layer", header: true }, { data: "Level", header: true }, { data: "Reason", header: true }],
        ...pending.map((row) => [escape(row.layer), row.level, escape(row.reason)]),
      ])
      .write();
    if (marker) fs.writeFileSync(marker, String(rows.length));
    else memoryFlushed = rows.length;
  } catch (err) {
    log(`setup-soldr: could not write the cold-path summary: ${String(err)}`);
  }
}

/** Test hook. */
export function resetColdPathsForTest(): void {
  memoryRows = [];
  memoryFlushed = 0;
  for (const name of [ROWS_FILE, FLUSHED_FILE]) {
    const file = rowsPath(name);
    if (file) fs.rmSync(file, { force: true });
  }
}

/** The quiet class of a save-policy skip reason, or undefined (warn). */
export function quietSaveSkip(reason: string): QuietSkip | undefined {
  if (/^(save-cache=false$|save-cache-remote=|pull_request event |ref .+ is not the default branch |Forge node cache persists)/.test(reason)) {
    return QuietSkip.SavePolicy;
  }
  if (reason.startsWith("persistent-root ")) return QuietSkip.PersistentRoot;
  return undefined;
}
