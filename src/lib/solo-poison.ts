// Poisoned solo-toolchain entries (talos-hq/clud#2342).
//
// A key promised `rustc1.95.0` while its archive shipped 1.98.0-nightly.
// Restore detected it, but deletion needs `actions: write` and there was no
// fallback, so every job failed. This module holds the pure decisions:
// validate before save, cold-install after a failed repair, and the one
// diagnostic for an entry the token cannot delete.

import * as fsp from "node:fs/promises";
import * as path from "node:path";

import type { DeleteCorruptSoloCacheResult } from "./solo-toolchain-cache.js";
import { resolveDylintNightly, type FetchBytes } from "./dylint-nightly.js";
import { coldPath } from "./cold-path.js";

/**
 * Release segment of a solo key: `...-rustc<release>-c<hash>-t<hash>`, with
 * the `-soldr<version>` tail of schema v3 keys or a `-repaired` suffix (#633).
 */
export function releaseFromSoloKey(key: string): string | null {
  const match = key.match(/^solo-toolchain-v\d+-.*?-rustc(.+?)-c[^-]*-t[^-]*(?:-soldr.*|-repaired)?$/);
  return match ? (match[1] ?? null) : null;
}

/**
 * setup-soldr#794: a dated channel (`nightly-2026-11-13`, `beta-2026-11-01`)
 * never equals the `release:` rustc reports (`1.102.0-nightly`), so it has to
 * be validated by identity instead of by string.
 */
export function datedChannel(channel: string): { kind: "nightly" | "beta"; date: string } | null {
  const match = channel.trim().match(/^(nightly|beta)-(\d{4}-\d{2}-\d{2})$/);
  return match ? { kind: match[1] as "nightly" | "beta", date: match[2]! } : null;
}

/** What a dated channel resolves to, from soldr-toolchain's nightly map. */
export interface ChannelIdentity {
  rustcRelease: string;
  rustcCommitHash: string;
}

export type ChannelIdentityResolver = (channel: string) => Promise<ChannelIdentity | null>;

/** `commit-date:` from `rustc --version --verbose`, or null. */
export function parseRustcCommitDate(stdout: string): string | null {
  return stdout.match(/^commit-date:\s*(\d{4}-\d{2}-\d{2})\s*$/m)?.[1] ?? null;
}

/** A nightly is cut from master at 00:00 UTC; a quiet master can lag a few days. */
const NIGHTLY_COMMIT_LAG_DAYS = 7;

function daysBetween(earlier: string, later: string): number {
  return (Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000;
}

/**
 * Does the rustc that answered `observed` (and `commitDate`) satisfy `expected`?
 *
 * - An exact release (`1.98.1`) compares as a string, as before.
 * - A dated channel with a resolved identity compares the commit hash and the
 *   release: the commit is what makes two builds the same compiler.
 * - A dated channel the map has no row for falls back to the release suffix
 *   (`-nightly` / `-beta`) plus a commit date no later than the channel date
 *   (and, for a nightly, at most a week earlier).
 */
export function toolchainIdentityMatches(
  expected: string,
  observed: RustcVersionInfo,
  commitDate: string | null,
  resolved: ChannelIdentity | null,
): { match: boolean; basis: string } {
  const dated = datedChannel(expected);
  if (!dated) return { match: observed.release === expected, basis: "release" };
  if (resolved) {
    const match = observed.commitHash === resolved.rustcCommitHash && observed.release === resolved.rustcRelease;
    return { match, basis: `commit ${resolved.rustcCommitHash.slice(0, 12)} (${resolved.rustcRelease})` };
  }
  if (!observed.release.endsWith(`-${dated.kind}`) || !commitDate) {
    return { match: false, basis: `date (no ${dated.kind} release or commit-date)` };
  }
  const lag = daysBetween(commitDate, dated.date);
  const match = lag >= 0 && (dated.kind === "beta" || lag <= NIGHTLY_COMMIT_LAG_DAYS);
  return { match, basis: `commit-date ${commitDate} vs ${dated.date}` };
}

/**
 * Resolve dated nightlies through the soldr-toolchain nightly map (the same
 * one Dylint reads). Memoised per channel; any failure is a null, which the
 * caller turns into the commit-date fallback.
 */
export function channelIdentityResolver(
  env: Record<string, string | undefined>,
  log: (msg: string) => void,
  fetchBytes?: FetchBytes,
): ChannelIdentityResolver {
  const memo = new Map<string, Promise<ChannelIdentity | null>>();
  return (channel: string) => {
    const dated = datedChannel(channel);
    if (dated?.kind !== "nightly") return Promise.resolve(null);
    let pending = memo.get(channel);
    if (!pending) {
      pending = resolveDylintNightly(channel, env, fetchBytes).then(
        (id) => ({ rustcRelease: id.rustcRelease, rustcCommitHash: id.rustcCommitHash }),
        (err: unknown) => {
          log(`solo-toolchain-cache: nightly map has no identity for ${channel} (${err instanceof Error ? err.message : String(err)}); validating by commit date`);
          return null;
        },
      );
      memo.set(channel, pending);
    }
    return pending;
  };
}

export interface RustcVersionInfo {
  release: string;
  commitHash: string | null;
}

/** Parse `rustc --version --verbose` (or plain `--version`) output. */
export function parseRustcVersionVerbose(stdout: string): RustcVersionInfo | null {
  const text = stdout.trim();
  const release = text.match(/^release:\s*(\S+)/m)?.[1] ?? text.match(/^rustc\s+(\S+)/)?.[1];
  if (!release) return null;
  return { release, commitHash: text.match(/^commit-hash:\s*(\S+)/m)?.[1] ?? null };
}

export type RustcProbe = () => Promise<{ code: number; stdout: string; stderr: string }>;

/**
 * Confirm the live toolchain matches the release named in `key` before it is
 * archived under that key. Returns the observed identity on a match and null
 * otherwise; any failure to prove a match refuses the save.
 */
export async function toolchainMatchesKey(opts: {
  key: string;
  probe: RustcProbe;
  log: (msg: string) => void;
  /** #794: resolves a dated channel to the commit it must be. */
  resolveChannel?: ChannelIdentityResolver;
}): Promise<RustcVersionInfo | null> {
  const expected = releaseFromSoloKey(opts.key);
  let observed: RustcVersionInfo | null = null;
  let commitDate: string | null = null;
  let detail = "";
  try {
    const out = await opts.probe();
    if (out.code === 0) {
      observed = parseRustcVersionVerbose(out.stdout);
      commitDate = parseRustcCommitDate(out.stdout);
    } else detail = ` exit=${out.code} ${out.stderr.trim()}`.trimEnd();
  } catch (err) {
    detail = ` error=${err instanceof Error ? err.message : String(err)}`;
  }
  const resolved = expected !== null && datedChannel(expected) && opts.resolveChannel
    ? await opts.resolveChannel(expected)
    : null;
  const verdict = expected !== null && observed !== null
    ? toolchainIdentityMatches(expected, observed, commitDate, resolved)
    : { match: false, basis: "unverifiable" };
  const match = verdict.match;
  const summary =
    `key=${opts.key} expected=${expected ?? "unparseable"} observed=${observed?.release ?? "unknown"} ` +
    `commit=${observed?.commitHash ?? "unknown"} basis=${verdict.basis} match=${match}${detail}`;
  if (match) opts.log(`solo-toolchain-cache: pre-save verify ${summary}`);
  else {
    // #794 refused every nightly save for days with only a log line.
    const line = `solo-toolchain-cache: refusing save; toolchain does not match its key (#2342): ${summary}`;
    coldPath("solo-toolchain-cache", `save refused, so later jobs reinstall the toolchain: ${summary}`, { line, log: opts.log });
  }
  return match ? observed : null;
}

export interface PoisonRecoveryPlan {
  /** True only when the poisoned key is gone and a replacement can be saved. */
  publishReplacement: boolean;
  /** Never true: the job already cold-installed a verified toolchain. */
  failJob: false;
  /** One diagnostic for the undeletable case; null otherwise. */
  message: string | null;
}

export function planPoisonedEntryRecovery(opts: {
  key: string;
  deletion: DeleteCorruptSoloCacheResult;
}): PoisonRecoveryPlan {
  const { found, deleted, failed } = opts.deletion;
  if (failed === 0 && deleted === found) return { publishReplacement: true, failJob: false, message: null };
  return {
    publishReplacement: false,
    failJob: false,
    message:
      `solo-toolchain-cache: poisoned cache entry key=${opts.key} cannot be deleted: the workflow token lacks ` +
      `the actions: write permission (found=${found} deleted=${deleted} failed=${failed}). This job used a ` +
      `fresh toolchain install instead; grant actions: write or delete that exact key to stop the repeat restore.`,
  };
}

/**
 * Discard every restored copy of `channel` under `$RUSTUP_HOME`, reinstall it
 * from scratch and re-verify. Throws only if the fresh install is also wrong.
 */
export async function coldInstallAfterFailedRepair(opts: {
  rustupHome: string;
  channel: string;
  key: string;
  warn: (msg: string) => void;
  reinstall: () => Promise<void>;
  verify: () => Promise<{ match: boolean; observedRelease: string | null }>;
}): Promise<void> {
  const { rustupHome, channel, key } = opts;
  opts.warn(
    `solo-toolchain-cache: restored entry key=${key} is still invalid after repair; discarding the cached ` +
      `toolchain and falling back to a cold install of ${channel} (#2342).`,
  );
  const owned = (name: string) => name === channel || name.startsWith(`${channel}-`);
  for (const sub of ["toolchains", "update-hashes"]) {
    const dir = path.join(rustupHome, sub);
    const names = await fsp.readdir(dir).catch(() => [] as string[]);
    for (const name of names.filter(owned)) {
      await fsp.rm(path.join(dir, name), { recursive: true, force: true });
    }
  }
  await opts.reinstall();
  const verified = await opts.verify();
  if (!verified.match) {
    throw new Error(
      `solo-toolchain-cache: cold install of ${channel} did not produce the requested toolchain ` +
        `(observed=${verified.observedRelease ?? "unknown"}); key=${key}`,
    );
  }
}

/**
 * #634: the rustc binary inside the toolchain directory that will be archived.
 * Probing it directly needs no rustup on PATH and checks exactly what is saved.
 * Returns null when no toolchain dir for `channel` holds a rustc.
 */
export async function resolveArchivedRustc(opts: {
  rustupHome: string;
  channel: string;
  /** Executable suffix: ".exe" on Windows, "" elsewhere. */
  exe: string;
}): Promise<{ command: string; args: string[] } | null> {
  const dir = path.join(opts.rustupHome, "toolchains");
  const names = (await fsp.readdir(dir).catch(() => [] as string[]))
    .filter((name) => name === opts.channel || name.startsWith(`${opts.channel}-`))
    .sort();
  for (const name of names) {
    const rustc = path.join(dir, name, "bin", `rustc${opts.exe}`);
    if (await fsp.access(rustc).then(() => true, () => false)) {
      return { command: rustc, args: ["--version", "--verbose"] };
    }
  }
  return null;
}

/**
 * #633: marker entry recording that `key` is poisoned but could not be
 * deleted. Its prefix differs from every solo-toolchain restore key, so a
 * prefix match can never hand it back as a toolchain.
 */
export function soloTombstoneKey(key: string): string {
  return `solo-tombstone-v1-${key}`;
}

/** Canonical path for the tombstone marker; save and lookup must agree (#316). */
export function soloTombstonePath(runnerTemp: string): string {
  return path.join(runnerTemp, "setup-soldr-solo-tombstone");
}

/**
 * #633: once the exact key is tombstoned, restore and save the repaired key
 * only. Fallbacks are dropped because they prefix-match the poisoned entry.
 */
export function planSoloRestoreKeys<T extends { exact: string; fallbacks: string[] }>(opts: {
  keys: T;
  tombstoned: boolean;
}): { exact: string; fallbacks: string[] } {
  if (!opts.tombstoned) return opts.keys;
  return { exact: `${opts.keys.exact}-repaired`, fallbacks: [] };
}

/** #636: companion entry recording the identity a solo key was saved with. */
export function soloIdentityKey(key: string): string {
  return `solo-identity-v1-${key}`;
}

/** Canonical path for the identity record; save and restore must agree (#316). */
export function soloIdentityPath(runnerTemp: string): string {
  return path.join(runnerTemp, "setup-soldr-solo-identity.json");
}

export function formatSoloIdentity(identity: RustcVersionInfo): string {
  return `${JSON.stringify({ release: identity.release, commitHash: identity.commitHash })}\n`;
}

export function parseSoloIdentity(text: string): RustcVersionInfo | null {
  try {
    const value = JSON.parse(text) as { release?: unknown; commitHash?: unknown };
    if (typeof value.release !== "string" || !value.release) return null;
    return { release: value.release, commitHash: typeof value.commitHash === "string" ? value.commitHash : null };
  } catch {
    return null;
  }
}

/**
 * #636: compare a restored toolchain with the identity recorded at save time.
 * Entries saved before identities existed are "unrecorded" and judged by
 * release alone, as before.
 */
export function compareSoloIdentity(
  recorded: RustcVersionInfo | null,
  observed: RustcVersionInfo | null,
): "match" | "mismatch" | "unrecorded" {
  if (!recorded) return "unrecorded";
  if (!observed || observed.release !== recorded.release) return "mismatch";
  if (recorded.commitHash && observed.commitHash && recorded.commitHash !== observed.commitHash) return "mismatch";
  return "match";
}

export type SoloSavePlan =
  | { kind: "save" }
  /** `reason` is logged when set; `fail` fails the job when set. */
  | { kind: "skip"; reason: string | null; fail: string | null };

/** #638: the post step's solo-cache save decision, in branch order. */
export function planSoloSave(opts: {
  raceSkipped: boolean;
  undeletablePoison: boolean;
  exactHit: boolean;
  incrementalEmpty: boolean;
  manifestPresent: boolean;
  restoreInvalid: boolean;
}): SoloSavePlan {
  if (opts.raceSkipped) return { kind: "skip", reason: null, fail: null };
  if (opts.undeletablePoison) {
    return { kind: "skip", reason: "skipping save; the poisoned key could not be deleted (#2342)", fail: null };
  }
  if (opts.exactHit && opts.incrementalEmpty) {
    return { kind: "skip", reason: "exact hit and no install delta — skipping save", fail: null };
  }
  if (!opts.manifestPresent) {
    return {
      kind: "skip",
      reason: "no save-diff manifest available, skipping save",
      fail: opts.restoreInvalid
        ? "solo-toolchain-cache: repaired a poisoned restore but has no replacement manifest (#473)"
        : null,
    };
  }
  return { kind: "save" };
}
