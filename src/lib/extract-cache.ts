// forge-ci/setup-soldr#720: reuse soldr's content-addressed extracted-tree
// cache (forge-ci/soldr#4322, on-disk layout `v1`) so a verified archive is
// decompressed once per host and never again.
//
//   <root>/v1/<key>/stamp.json   completion stamp, written last
//   <root>/v1/<key>/tree/...     uncompressed tree, regular files read-only
//   <root>/tmp/tree-<random>/    staging (same shape), never read
//   key = sha256("<archive_sha256>\n<extractor>\n<options>")
//
// Root: SOLDR_EXTRACT_CACHE_DIR ("off"/"0" disable), else
// <soldr root>/proxy/trees where <soldr root> is SOLDR_CACHE_DIR or ~/.soldr.
// Trees are published only by atomic rename after the completion stamp is
// written; callers must pass only archives whose sha256 they have verified.
// Unknown layout directories are ignored.

import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const EXTRACT_CACHE_ENV = "SOLDR_EXTRACT_CACHE_DIR";
export const LAYOUT = "v1";

type Env = Record<string, string | undefined>;
type Warn = (message: string) => void;

const LOCK_WAIT_MS = 10 * 60 * 1000;
const LOCK_POLL_MS = 100;

/** Cache root, or null when the cache is disabled. */
export function extractCacheRoot(env: Env): string | null {
  const explicit = (env[EXTRACT_CACHE_ENV] ?? "").trim();
  if (explicit === "off" || explicit === "0") return null;
  if (explicit) return explicit;
  const soldrRoot = (env["SOLDR_CACHE_DIR"] ?? "").trim()
    || path.join((env["HOME"] ?? env["USERPROFILE"] ?? "").trim() || os.homedir(), ".soldr");
  return path.join(soldrRoot, "proxy", "trees");
}

/** The root when the node provides it explicitly (shared between jobs); a job-private default is not. */
export function extractCacheReadOnlyPath(env: Env): string | null {
  const explicit = (env[EXTRACT_CACHE_ENV] ?? "").trim();
  if (!explicit || explicit === "off" || explicit === "0") return null;
  return explicit;
}

/** SETUP_SOLDR_READONLY_PATHS with the shared tree root appended; null when nothing changes. */
export function readOnlyPathsWithTrees(env: Env): string | null {
  const shared = extractCacheReadOnlyPath(env);
  if (!shared) return null;
  const current = (env["SETUP_SOLDR_READONLY_PATHS"] ?? "").split(path.delimiter).filter((p) => p.trim());
  if (current.map((p) => path.resolve(p)).includes(path.resolve(shared))) return null;
  return [...current, shared].join(path.delimiter);
}

export function treeKey(archiveSha256: string, extractor: string, options = ""): string {
  return createHash("sha256").update(`${archiveSha256}\n${extractor}\n${options}`, "utf8").digest("hex");
}

interface Stamp {
  archive_sha256: string;
  extractor: string;
  options: string;
  bytes: number;
  files: number;
  manifest: Array<[string, number, string]>;
  created_at: number;
  last_access: number;
}

interface TreeRequest {
  env: Env;
  sha256: string;
  extractor: string;
  options?: string;
  warn?: Warn;
}

function entryDir(root: string, req: TreeRequest): string {
  return path.join(root, LAYOUT, treeKey(req.sha256, req.extractor, req.options ?? ""));
}

function readValidStamp(entry: string, req: TreeRequest): Stamp {
  const stamp = JSON.parse(fs.readFileSync(path.join(entry, "stamp.json"), "utf8")) as Stamp;
  if (
    stamp.archive_sha256 !== req.sha256 ||
    stamp.extractor !== req.extractor ||
    stamp.options !== (req.options ?? "") ||
    !Array.isArray(stamp.manifest)
  ) {
    throw new Error("stamp does not match the tree key");
  }
  const tree = path.join(entry, "tree");
  if (!fs.statSync(tree).isDirectory()) throw new Error("tree directory is missing");
  for (const item of stamp.manifest) {
    const [rel, size] = item;
    if (typeof rel !== "string" || typeof size !== "number" || path.isAbsolute(rel) || rel.split("/").includes("..")) {
      throw new Error("malformed manifest entry");
    }
    const stat = fs.lstatSync(path.join(tree, ...rel.split("/")));
    if (!stat.isFile() || stat.size !== size) throw new Error(`${rel} is missing or has the wrong size`);
  }
  return stamp;
}

function quarantine(root: string, entry: string): void {
  try {
    const staging = path.join(root, "tmp");
    fs.mkdirSync(staging, { recursive: true });
    const moved = path.join(staging, `quarantine-${randomBytes(6).toString("hex")}`);
    fs.renameSync(entry, moved);
    fs.rmSync(moved, { recursive: true, force: true });
  } catch {
    // A tree that cannot be moved is still never used.
  }
}

/** The tree directory for a published, valid entry, else null. Corrupt entries are reported and quarantined. */
export function lookupTree(req: TreeRequest): string | null {
  const root = extractCacheRoot(req.env);
  if (!root) return null;
  const entry = entryDir(root, req);
  if (!fs.existsSync(entry)) return null;
  let stamp: Stamp;
  try {
    stamp = readValidStamp(entry, req);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    (req.warn ?? (() => {}))(`extract-cache: ignoring corrupt tree ${entry} (${detail}); re-extracting`);
    quarantine(root, entry);
    return null;
  }
  try {
    // LRU hint for soldr's gc; best effort, replaced atomically.
    const next = path.join(entry, `stamp.json.${randomBytes(4).toString("hex")}.tmp`);
    fs.writeFileSync(next, JSON.stringify({ ...stamp, last_access: Math.floor(Date.now() / 1000) }));
    fs.renameSync(next, path.join(entry, "stamp.json"));
  } catch {
    // read-only cache dir: the hit still stands
  }
  return path.join(entry, "tree");
}

function listFiles(dir: string, base = ""): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, rel));
    else if (entry.isFile()) out.push([rel, full]);
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquireLock(lockPath: string, ready: () => boolean): Promise<(() => void) | null> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => fs.rmSync(lockPath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
    }
    if (ready()) return null;
    try {
      const holder = Number(fs.readFileSync(lockPath, "utf8"));
      // A lock left by a dead process is recovered.
      if (holder > 0 && !pidAlive(holder)) fs.rmSync(lockPath, { force: true });
    } catch {
      // lock vanished or is being written
    }
    await sleep(LOCK_POLL_MS);
  }
  return null;
}

const inFlight = new Map<string, Promise<string | null>>();

/**
 * The tree for a verified archive: a published hit, else extract into staging,
 * stamp, make files read-only and publish by atomic rename. Returns null when
 * the cache is disabled or unusable (callers then extract as before). The
 * `extract` callback receives an empty directory and fills it.
 */
export async function cachedExtract(req: TreeRequest & {
  extract: (dest: string) => Promise<void>;
  log?: (message: string) => void;
}): Promise<string | null> {
  const root = extractCacheRoot(req.env);
  if (!root) return null;
  const entry = entryDir(root, req);
  const pending = inFlight.get(entry);
  if (pending) return pending;
  const run = publishTree(root, entry, req).finally(() => inFlight.delete(entry));
  inFlight.set(entry, run);
  return run;
}

async function publishTree(root: string, entry: string, req: Parameters<typeof cachedExtract>[0]): Promise<string | null> {
  const warn = req.warn ?? (() => {});
  const hit = lookupTree(req);
  if (hit) {
    req.log?.(`extract-cache: reusing extracted tree ${entry}`);
    return hit;
  }
  let release: (() => void) | null = null;
  try {
    fs.mkdirSync(path.join(root, LAYOUT), { recursive: true });
    fs.mkdirSync(path.join(root, "tmp"), { recursive: true });
    fs.mkdirSync(path.join(root, "locks"), { recursive: true });
    release = await acquireLock(
      path.join(root, "locks", `${path.basename(entry)}.setup-soldr.lock`),
      () => lookupTree(req) !== null,
    );
  } catch (error) {
    warn(`extract-cache: ${root} is not usable (${error instanceof Error ? error.message : String(error)}); extracting without it`);
    return null;
  }
  const staging = path.join(root, "tmp", `tree-${randomBytes(6).toString("hex")}`);
  try {
    // Another process may have published while this one waited for the lock.
    const raced = lookupTree(req);
    if (raced) return raced;
    const tree = path.join(staging, "tree");
    fs.mkdirSync(tree, { recursive: true });
    await req.extract(tree);
    const manifest: Array<[string, number, string]> = [];
    let bytes = 0;
    for (const [rel, full] of listFiles(tree)) {
      const data = fs.readFileSync(full);
      manifest.push([rel, data.length, createHash("sha256").update(data).digest("hex")]);
      bytes += data.length;
      fs.chmodSync(full, fs.statSync(full).mode & 0o555);
    }
    const now = Math.floor(Date.now() / 1000);
    const stamp: Stamp = {
      archive_sha256: req.sha256,
      extractor: req.extractor,
      options: req.options ?? "",
      bytes,
      files: manifest.length,
      manifest,
      created_at: now,
      last_access: now,
    };
    fs.writeFileSync(path.join(staging, "stamp.json"), JSON.stringify(stamp));
    try {
      fs.renameSync(staging, entry);
    } catch (error) {
      const existing = lookupTree(req);
      if (existing) return existing;
      warn(`extract-cache: could not publish ${entry} (${error instanceof Error ? error.message : String(error)}); using the staged tree`);
      return tree;
    }
    return path.join(entry, "tree");
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  } finally {
    release?.();
  }
}

/** First file named `name` anywhere under `root`, or null. */
export function findInTree(root: string, name: string): string | null {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name === name) return p;
      if (e.isDirectory()) stack.push(p);
    }
  }
  return null;
}
