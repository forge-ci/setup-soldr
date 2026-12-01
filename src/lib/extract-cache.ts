import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { forgeNodeMount } from "./forge-node-cache.js";

const DIGEST = /^[0-9a-f]{64}$/;

export function extractCacheRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  // Forge nodes are Linux and provide the same flock primitive as soldr.
  if (process.platform !== "linux") return;
  const explicit = env["SOLDR_EXTRACT_CACHE_DIR"];
  if (explicit === "off" || explicit === "0") return;
  if (explicit) return explicit;
  if (env["FORGE_NODE_CACHE"] === "1") {
    const soldrDir = env["SOLDR_CACHE_DIR"] || forgeNodeMount("SOLDR_CACHE_DIR", env);
    return path.join(soldrDir || path.join(os.homedir(), ".soldr"), "proxy", "trees");
  }
}

export function sharedExtractCachePath(env: NodeJS.ProcessEnv): string | undefined {
  if (
    env["SOLDR_EXTRACT_CACHE_DIR"] ||
    (env["FORGE_NODE_CACHE"] === "1" && (env["SOLDR_CACHE_DIR"] || forgeNodeMount("SOLDR_CACHE_DIR", env)))
  ) {
    return extractCacheRoot(env);
  }
}

export async function archiveSha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export function parseAssetDigest(value: unknown): string | undefined {
  return typeof value === "string" ? /^sha256:([a-f0-9]{64})$/i.exec(value)?.[1]?.toLowerCase() : undefined;
}

interface Profile {
  archive_sha256: string;
  extractor: string;
  options: string;
}

interface Stamp extends Profile {
  bytes: number;
  files: number;
  manifest: [string, number, string][];
  created_at: number;
  last_access: number;
}

function* regularFiles(root: string, relative = ""): Generator<[string, string, fs.Stats]> {
  for (const name of fs.readdirSync(path.join(root, relative))) {
    const key = relative ? `${relative}/${name}` : name;
    const file = path.join(root, key);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) yield* regularFiles(root, key);
    else if (stat.isFile()) yield [key, file, stat];
    else if (!stat.isSymbolicLink()) throw new Error(`unsupported archive member: ${key}`);
  }
}

/** Registry jobs need their own writable files, independent of the shared tree. */
export function copyWritableTree(source: string, destination: string): void {
  fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  for (const [relative, , stat] of regularFiles(source)) {
    fs.chmodSync(path.join(destination, relative), stat.mode | 0o200);
  }
}

function sortedRows(rows: Stamp["manifest"]): Stamp["manifest"] {
  return rows.sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

function readStamp(entry: string, profile: Profile): Stamp {
  const stampPath = path.join(entry, "stamp.json");
  const tree = path.join(entry, "tree");
  if (!fs.lstatSync(entry).isDirectory() || !fs.lstatSync(tree).isDirectory() || !fs.lstatSync(stampPath).isFile()) {
    throw new Error("invalid tree or stamp type");
  }
  const stamp = JSON.parse(fs.readFileSync(stampPath, "utf8")) as Stamp;
  if (stamp.archive_sha256 !== profile.archive_sha256 || stamp.extractor !== profile.extractor ||
      stamp.options !== profile.options || !Number.isSafeInteger(stamp.created_at) ||
      !Number.isSafeInteger(stamp.last_access) || !Array.isArray(stamp.manifest)) {
    throw new Error("stamp does not match the cache key");
  }
  const actual: Stamp["manifest"] = [];
  for (const [key, , stat] of regularFiles(tree)) {
    if (stat.mode & 0o222) throw new Error(`cache file is writable: ${key}`);
    actual.push([key, stat.size, ""]);
  }
  sortedRows(actual);
  if (stamp.files !== actual.length || stamp.bytes !== actual.reduce((total, [, size]) => total + size, 0) ||
      stamp.manifest.length !== actual.length || actual.some(([key, size], i) => {
        const row = stamp.manifest[i];
        return !Array.isArray(row) || row[0] !== key || row[1] !== size || typeof row[2] !== "string" || !DIGEST.test(row[2]);
      })) {
    throw new Error("cache manifest does not match the extracted tree");
  }
  return stamp;
}

/** Lock the same inode as soldr. The child locks our inherited file description. */
async function lock(file: string): Promise<() => void> {
  const fd = fs.openSync(file, "a+");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("flock", ["--exclusive", "--timeout", "600", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
      });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`flock exited with ${code}`)));
    });
    return () => fs.closeSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function writeJson(file: string, value: unknown): void {
  const temporary = path.join(path.dirname(file), `.stamp-${randomUUID()}`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o644 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function now(): number {
  return Math.floor(Date.now() / 1000);
}

async function stampTree(tree: string, profile: Profile): Promise<Stamp> {
  const manifest: Stamp["manifest"] = [];
  for (const [key, file, stat] of regularFiles(tree)) {
    manifest.push([key, stat.size, await archiveSha256(file)]);
    fs.chmodSync(file, stat.mode & ~0o222);
  }
  const time = now();
  return {
    ...profile, bytes: manifest.reduce((total, [, size]) => total + size, 0), files: manifest.length,
    manifest: sortedRows(manifest), created_at: time, last_access: time,
  };
}

async function recordStats(root: string, update: Record<string, number>): Promise<void> {
  try {
    const release = await lock(path.join(root, "locks", "stats.lock"));
    try {
      const file = path.join(root, "stats.json");
      let stats: Record<string, number> = {};
      try { stats = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, number>; } catch { /* missing stats */ }
      for (const [key, amount] of Object.entries(update)) stats[key] = (Number(stats[key]) || 0) + amount;
      writeJson(file, stats);
    } finally {
      release();
    }
  } catch {
    // Statistics are advisory.
  }
}

/** The caller verifies the archive inside extract. A hit never invokes extract. */
export async function withExtractedTree<T>(input: {
  root: string | undefined;
  sha256: string | undefined;
  extractor: string;
  options?: string;
  fallback: string;
  extract: (dir: string) => Promise<void>;
  use: (dir: string, stamp?: Stamp) => T | Promise<T>;
  warn: (message: string) => void;
}): Promise<T> {
  const { root, sha256, extractor, extract, use, warn } = input;
  const fallback = async (): Promise<T> => {
    await extract(input.fallback);
    return use(input.fallback);
  };
  if (!root || !sha256 || !DIGEST.test(sha256)) return fallback();
  const options = input.options ?? "";
  const profile = { archive_sha256: sha256, extractor, options };
  const key = createHash("sha256").update(`${sha256}\n${extractor}\n${options}`).digest("hex");
  const entry = path.join(root, "v1", key);
  const tmp = path.join(root, "tmp");
  let release: () => void;
  try {
    for (const directory of ["v1", "tmp", "locks"]) fs.mkdirSync(path.join(root, directory), { recursive: true });
    release = await lock(path.join(root, "locks", `${key}.lock`));
  } catch (error) {
    warn(`soldr: extracted-tree cache unavailable at ${root}: ${String(error)}`);
    return fallback();
  }
  try {
    if (fs.lstatSync(entry, { throwIfNoEntry: false })) {
      let stamp: Stamp | undefined;
      try {
        stamp = readStamp(entry, profile);
      } catch (error) {
        warn(`soldr: quarantining corrupt extracted tree ${entry}: ${String(error)}`);
        const quarantine = fs.mkdtempSync(path.join(tmp, "quarantine-"));
        try {
          fs.renameSync(entry, path.join(quarantine, "entry"));
        } finally {
          fs.rmSync(quarantine, { recursive: true, force: true });
        }
        await recordStats(root, { quarantined: 1 });
      }
      if (stamp) {
        const result = await use(path.join(entry, "tree"), stamp);
        stamp.last_access = Math.max(stamp.last_access, now());
        writeJson(path.join(entry, "stamp.json"), stamp);
        await recordStats(root, { extract_hits: 1, bytes_materialized: stamp.bytes });
        return result;
      }
    }
    let staging: string;
    try {
      staging = fs.mkdtempSync(path.join(tmp, "tree-"));
    } catch (error) {
      warn(`soldr: extracted-tree cache unavailable at ${tmp}: ${String(error)}`);
      return fallback();
    }
    try {
      const tree = path.join(staging, "tree");
      fs.mkdirSync(tree);
      await extract(tree);
      const stamp = await stampTree(tree, profile);
      writeJson(path.join(staging, "stamp.json"), stamp);
      fs.chmodSync(staging, 0o755);
      try {
        fs.renameSync(staging, entry);
      } catch (error) {
        warn(`soldr: could not publish extracted tree ${entry}: ${String(error)}`);
        return await use(tree, stamp);
      }
      const result = await use(path.join(entry, "tree"), stamp);
      await recordStats(root, { extract_misses: 1, bytes_materialized: stamp.bytes });
      return result;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    release();
  }
}

// Exact public releases need a digest before looking up their v1 entry.
export function releaseDigest(root: string, asset: string): string | undefined {
  const file = releaseDigestPath(root, asset);
  try {
    if (!fs.lstatSync(file).isFile()) return;
    const digest = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (typeof digest === "string" && DIGEST.test(digest)) return digest;
  } catch { /* no cached pin */ }
}

function releaseDigestPath(root: string, asset: string): string {
  return path.join(root, "setup-soldr-pins", createHash("sha256").update(asset).digest("hex"));
}

export function rememberReleaseDigest(root: string, asset: string, digest: string): void {
  try {
    const file = releaseDigestPath(root, asset);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJson(file, digest);
  } catch { /* The tree stays usable when release metadata is fetched again. */ }
}
