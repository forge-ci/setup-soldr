import * as fs from "node:fs";
import * as path from "node:path";
import * as toml from "@iarna/toml";

export const YANK_AUDIT_WORKER_ARG = "--setup-soldr-yank-audit-worker";

export interface YankAuditDependency {
  name: string;
  version: string;
  source: string;
}

export interface YankedDependency {
  name: string;
  version: string;
}

export interface YankAuditResult {
  status: "pending" | "clean" | "yanked" | "not-checked";
  checkedAt?: string;
  dependencyCount?: number;
  checkedCount?: number;
  yanked?: YankedDependency[];
  errors?: string[];
  joinTimedOut?: boolean;
  auditTimedOut?: boolean;
  workerPid?: number;
}

export interface YankAuditWorkerConfig {
  dependencies: YankAuditDependency[];
  requestTimeoutMs: number;
  overallTimeoutMs: number;
}

type FetchLike = typeof fetch;

/** Attempts per crate for a reply that may succeed on the next request. */
const REQUEST_ATTEMPTS = 3;

/**
 * The worker needs no event payload, and `@actions/github` parses
 * GITHUB_EVENT_PATH as soon as the bundle loads: an empty or partial file
 * killed the worker with an uncaught SyntaxError (setup-soldr#547).
 */
export function yankAuditWorkerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, GITHUB_EVENT_PATH: "" };
}

interface CargoLockPackage {
  name?: unknown;
  version?: unknown;
  source?: unknown;
}

const CRATES_IO_GIT_INDEX = "registry+https://github.com/rust-lang/crates.io-index";
const CRATES_IO_SPARSE_INDEX = "sparse+https://index.crates.io/";

function isCratesIoSource(source: string): boolean {
  return source === CRATES_IO_GIT_INDEX || source === CRATES_IO_SPARSE_INDEX;
}

export function readRegistryDependencies(lockfilePath: string): YankAuditDependency[] {
  const parsed = toml.parse(fs.readFileSync(lockfilePath, "utf8")) as {
    package?: CargoLockPackage[];
  };
  const seen = new Set<string>();
  const dependencies: YankAuditDependency[] = [];
  for (const pkg of Array.isArray(parsed.package) ? parsed.package : []) {
    if (typeof pkg.name !== "string" || typeof pkg.version !== "string") continue;
    if (
      typeof pkg.source !== "string" ||
      (!pkg.source.startsWith("registry+") && !pkg.source.startsWith("sparse+"))
    ) continue;
    const key = `${pkg.source}\0${pkg.name}\0${pkg.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dependencies.push({ name: pkg.name, version: pkg.version, source: pkg.source });
  }
  return dependencies;
}

export function cratesIoSparsePath(crateName: string): string {
  const name = crateName.toLowerCase();
  if (name.length === 1) return `1/${name}`;
  if (name.length === 2) return `2/${name}`;
  if (name.length === 3) return `3/${name[0]}/${name}`;
  return `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

class PermanentRegistryError extends Error {}

function parseSparseIndex(body: string): Map<string, boolean> {
  if (!body.trim()) throw new Error("empty response");
  const records = new Map<string, boolean>();
  for (const line of body.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record: { vers?: unknown; yanked?: unknown } | null;
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      throw new Error("truncated or non-JSON response");
    }
    if (typeof record?.vers === "string" && typeof record.yanked === "boolean") {
      records.set(record.vers, record.yanked);
    }
  }
  return records;
}

async function requestCrateYanks(
  crateName: string,
  versions: readonly string[],
  fetchImpl: FetchLike,
  timeoutMs: number,
  overallSignal: AbortSignal,
): Promise<{ checked: YankedDependency[]; yanked: YankedDependency[] }> {
  const controller = new AbortController();
  const abortForOverallDeadline = (): void => controller.abort();
  overallSignal.addEventListener("abort", abortForOverallDeadline, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`https://index.crates.io/${cratesIoSparsePath(crateName)}`, {
      headers: {
        "Accept": "text/plain",
        "User-Agent": "setup-soldr-yank-audit/1",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new (retryable ? Error : PermanentRegistryError)(`HTTP ${response.status}`);
    }
    const records = parseSparseIndex(await response.text());
    const checked: YankedDependency[] = [];
    const yanked: YankedDependency[] = [];
    for (const version of versions) {
      // Retried: a body cut at a line boundary parses but lacks versions.
      if (!records.has(version)) {
        throw new Error(`version ${crateName} ${version} absent from sparse index`);
      }
      const dependency = { name: crateName, version };
      checked.push(dependency);
      if (records.get(version)) yanked.push(dependency);
    }
    return { checked, yanked };
  } finally {
    clearTimeout(timeout);
    overallSignal.removeEventListener("abort", abortForOverallDeadline);
  }
}

async function fetchCrateYanks(
  crateName: string,
  versions: readonly string[],
  fetchImpl: FetchLike,
  timeoutMs: number,
  overallSignal: AbortSignal,
  retryDelayMs: number,
): Promise<{ checked: YankedDependency[]; yanked: YankedDependency[] }> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await requestCrateYanks(crateName, versions, fetchImpl, timeoutMs, overallSignal);
    } catch (error) {
      if (attempt >= REQUEST_ATTEMPTS || error instanceof PermanentRegistryError || overallSignal.aborted) {
        throw error;
      }
      // Jittered exponential backoff; the global deadline cuts it short.
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          overallSignal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, retryDelayMs * 2 ** (attempt - 1) * (0.5 + Math.random() / 2));
        overallSignal.addEventListener("abort", done, { once: true });
      });
      if (overallSignal.aborted) throw error;
    }
  }
}

export async function auditDependencyYanks(
  dependencies: readonly YankAuditDependency[],
  options: {
    fetchImpl?: FetchLike;
    requestTimeoutMs?: number;
    overallTimeoutMs?: number;
    concurrency?: number;
    retryDelayMs?: number;
  } = {},
): Promise<YankAuditResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.requestTimeoutMs ?? 30_000;
  const concurrency = Math.max(1, options.concurrency ?? 12);
  const overallTimeoutMs = Math.max(1, options.overallTimeoutMs ?? 45_000);
  const overallController = new AbortController();
  let overallTimeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    overallTimeout = setTimeout(() => {
      overallController.abort();
      resolve("deadline");
    }, overallTimeoutMs);
  });
  const errors: string[] = [];
  const yanked: YankedDependency[] = [];
  let checkedCount = 0;

  const byCrate = new Map<string, Set<string>>();
  for (const dependency of dependencies) {
    if (!isCratesIoSource(dependency.source)) {
      errors.push(
        `${dependency.name} ${dependency.version}: registry ${dependency.source} is not supported`,
      );
      continue;
    }
    const versions = byCrate.get(dependency.name) ?? new Set<string>();
    versions.add(dependency.version);
    byCrate.set(dependency.name, versions);
  }

  const work = [...byCrate.entries()];
  let index = 0;
  let omittedErrors = 0;
  const recordError = (message: string): void => {
    if (errors.length < 20) errors.push(message);
    else omittedErrors += 1;
  };
  const worker = async (): Promise<void> => {
    while (true) {
      const item = work[index++];
      if (!item) return;
      const [crateName, versions] = item;
      try {
        if (overallController.signal.aborted) {
          throw new Error(`audit deadline exceeded after ${overallTimeoutMs}ms`);
        }
        const result = await fetchCrateYanks(
          crateName,
          [...versions],
          fetchImpl,
          timeoutMs,
          overallController.signal,
          options.retryDelayMs ?? 500,
        );
        checkedCount += result.checked.length;
        yanked.push(...result.yanked);
      } catch (err) {
        recordError(`${crateName}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  let outcome: "complete" | "deadline";
  try {
    const completed = Promise.all(
      Array.from({ length: Math.min(concurrency, work.length) }, () => worker()),
    ).then(() => "complete" as const);
    outcome = await Promise.race([completed, deadline]);
  } finally {
    clearTimeout(overallTimeout);
  }
  if (outcome === "deadline") {
    return {
      status: yanked.length > 0 ? "yanked" : "not-checked",
      checkedAt: new Date().toISOString(),
      dependencyCount: dependencies.length,
      checkedCount,
      yanked: [...yanked],
      errors: [`audit deadline exceeded after ${overallTimeoutMs}ms`],
      auditTimedOut: true,
    };
  }
  if (omittedErrors > 0) errors.push(`${omittedErrors} additional registry errors omitted`);

  const base = {
    checkedAt: new Date().toISOString(),
    dependencyCount: dependencies.length,
    checkedCount,
  };
  if (yanked.length > 0) {
    return { ...base, status: "yanked", yanked, errors };
  }
  if (errors.length > 0) {
    return { ...base, status: "not-checked", yanked: [], errors };
  }
  return { ...base, status: "clean", yanked: [], errors: [] };
}

export function writeYankAuditResult(resultPath: string, result: YankAuditResult): void {
  fs.mkdirSync(path.dirname(resultPath), { recursive: true });
  const temporaryPath = `${resultPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(result)}\n`, "utf8");
  fs.renameSync(temporaryPath, resultPath);
}

export function readYankAuditResult(resultPath: string): YankAuditResult | null {
  try {
    const result = JSON.parse(fs.readFileSync(resultPath, "utf8")) as YankAuditResult;
    if (!["pending", "clean", "yanked", "not-checked"].includes(result.status)) return null;
    return result;
  } catch {
    return null;
  }
}

export async function waitForYankAuditResult(
  resultPath: string,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<YankAuditResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollMs = options.pollMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = readYankAuditResult(resultPath);
    if (result && result.status !== "pending") return result;
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
  return {
    status: "not-checked",
    checkedAt: new Date().toISOString(),
    errors: [`audit did not finish within ${timeoutMs}ms`],
    joinTimedOut: true,
  };
}

/** Join an overlapped audit only until its own deadline, then recheck locally. */
export async function resolveYankAuditResult(
  resultPath: string,
  recheck: () => Promise<YankAuditResult>,
  options: { startedAtMs?: number; backgroundDeadlineMs?: number; fallbackDeadlineMs?: number } = {},
): Promise<YankAuditResult> {
  const backgroundDeadlineMs = options.backgroundDeadlineMs ?? 50_000;
  const fallbackDeadlineMs = options.fallbackDeadlineMs ?? 45_000;
  const remaining = Math.max(0, backgroundDeadlineMs - (Date.now() - (options.startedAtMs ?? Date.now())));
  const existing = readYankAuditResult(resultPath);
  if (existing?.yanked?.length) return { ...existing, status: "yanked" };
  if (existing && (existing.status === "clean" || existing.status === "yanked")) return existing;
  if ((!existing || existing.status === "pending") && remaining > 0) {
    const joined = await waitForYankAuditResult(resultPath, { timeoutMs: remaining });
    if (joined.yanked?.length) return { ...joined, status: "yanked" };
    if (joined.status === "clean" || joined.status === "yanked") return joined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      recheck(),
      new Promise<YankAuditResult>((resolve) => {
        timer = setTimeout(() => resolve({ status: "not-checked", errors: ["foreground recheck deadline exceeded"] }), fallbackDeadlineMs);
      }),
    ]);
  } catch (error) {
    return { status: "not-checked", errors: [error instanceof Error ? error.message : String(error)] };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runYankAuditWorker(configPath: string, resultPath: string): Promise<void> {
  try {
    writeYankAuditResult(resultPath, { status: "pending", workerPid: process.pid });
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as YankAuditWorkerConfig;
    const result = await auditDependencyYanks(config.dependencies, {
      requestTimeoutMs: config.requestTimeoutMs,
      overallTimeoutMs: config.overallTimeoutMs,
    });
    writeYankAuditResult(resultPath, result);
  } catch (err) {
    writeYankAuditResult(resultPath, {
      status: "not-checked",
      checkedAt: new Date().toISOString(),
      errors: [err instanceof Error ? err.message : String(err)],
    });
  }
}
