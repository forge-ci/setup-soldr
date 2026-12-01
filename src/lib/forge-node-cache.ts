import * as core from "@actions/core";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const MARKER = ".forge-node-cache-warm";

interface Marker {
  version: 1;
  key: string;
  matchedKey: string;
  bytes: number;
}

interface PendingLayer {
  directory: string;
  warm: boolean;
  live?: boolean;
  marker?: Marker;
}

interface RestoreOptions {
  layer: string;
  paths: string[];
  key: string;
  restoreKeys?: string[];
  immutable?: boolean;
  liveReady?: () => boolean;
  restore: (paths: string[], key: string, restoreKeys?: string[]) => Promise<string | undefined>;
  log?: (message: string) => void;
}

function writableMount(value: string | undefined): string | undefined {
  if (!value || !path.isAbsolute(value)) return undefined;
  try {
    if (!fs.statSync(value).isDirectory()) return undefined;
    fs.accessSync(value, fs.constants.W_OK | fs.constants.X_OK);
    return fs.realpathSync(value);
  } catch {
    return undefined;
  }
}

const NODE_MOUNT_SUBDIR: Readonly<Record<string, string>> = {
  SOLDR_CACHE_DIR: "soldr",
  ZCCACHE_CACHE_DIR: "zccache",
  CARGO_HOME: "cargo",
  RUSTUP_HOME: "rustup",
};

export function forgeNodeMount(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env["FORGE_NODE_CACHE"] !== "1") return undefined;
  const direct = env[name]?.trim();
  if (direct) return writableMount(direct);
  const root = env["FORGE_NODE_CACHE_ROOT"]?.trim();
  const subdir = NODE_MOUNT_SUBDIR[name];
  if (root && path.isAbsolute(root) && subdir) {
    return writableMount(path.join(root, subdir));
  }
  return undefined;
}

function exists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function size(file: string): number {
  const stat = fs.lstatSync(file);
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(file).reduce((bytes, entry) => bytes + size(path.join(file, entry)), 0);
}

function copy(from: string, to: string): void {
  if (from === to || !exists(from)) return;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    mode: fs.constants.COPYFILE_FICLONE,
  });
}

function readMarker(directory: string): Marker | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(directory, MARKER), "utf8")) as Marker;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export class ForgeNodeCache {
  private readonly layers = new Map<string, PendingLayer | null>();

  private readonly env: NodeJS.ProcessEnv;
  private mountEnv: NodeJS.ProcessEnv | undefined;
  private readonly state: { get: (key: string) => string; set: (key: string, value: string) => void };

  constructor(env: NodeJS.ProcessEnv, state: { get: (key: string) => string; set: (key: string, value: string) => void }) {
    this.env = env;
    this.state = state;
  }

  private read(layer: string): PendingLayer | null {
    const local = this.layers.get(layer);
    if (local !== undefined) return local;
    return JSON.parse(this.state.get(`forgeNode-${layer}`) || "null") as PendingLayer | null;
  }

  private record(layer: string, value: PendingLayer | null): void {
    this.layers.set(layer, value);
    this.state.set(`forgeNode-${layer}`, JSON.stringify(value));
    this.state.set("forgeNodeLayers", JSON.stringify([...this.layers.keys()]));
  }

  captureMounts(env: NodeJS.ProcessEnv): void {
    this.mountEnv = env;
  }

  private mount(layer: string): string | undefined {
    const specific = layer === "cargo-registry-cache" ? "CARGO_HOME"
      : layer === "solo-toolchain-cache" ? "RUSTUP_HOME"
      : "SOLDR_CACHE_DIR";
    const env = this.mountEnv ?? this.env;
    if (layer === "build-cache" && !forgeNodeMount("ZCCACHE_CACHE_DIR", env)) return undefined;
    return forgeNodeMount(specific, env);
  }

  private location(layer: string, paths: string[], key: string): { directory: string; nodePaths: string[] } | undefined {
    const mount = this.mount(layer);
    // A wildcard has no single destination to relocate.
    if (!mount || !paths.length || paths.some((file) => !path.isAbsolute(file) || /[*?[\]]/.test(file))) {
      return undefined;
    }
    const family = createHash("sha256")
      .update(JSON.stringify([this.env["GITHUB_REPOSITORY"], this.env["GITHUB_JOB"], paths]))
      .digest("hex").slice(0, 24);
    const identity = createHash("sha256").update(key).digest("hex").slice(0, 24);
    const directory = path.join(mount, ".setup-soldr-actions", layer, family, identity);
    const nodePaths = paths.map((file, index) => path.join(directory, String(index), path.basename(file)));
    return { directory, nodePaths };
  }

  hasExactMarker(layer: string, paths: string[], key: string): boolean {
    try {
      const location = this.location(layer, paths, key);
      if (!location) return false;
      const marker = readMarker(location.directory);
      return marker?.version === 1 && marker.key === key && marker.matchedKey === key && location.nodePaths.some(exists);
    } catch {
      return false;
    }
  }

  async restore(opts: RestoreOptions): Promise<string | undefined> {
    const { layer, paths, key, restoreKeys, restore, log } = opts;
    const original = () => restoreKeys === undefined ? restore(paths, key) : restore(paths, key, restoreKeys);
    const location = this.location(layer, paths, key);
    if (!location) return original();
    const { directory, nodePaths } = location;
    const markerPath = path.join(directory, MARKER);
    let triedOriginal = false;
    let originalMatch: string | undefined;
    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);
      const marker = readMarker(directory);
      const usableKey = marker?.matchedKey === key ||
        (!opts.immutable && restoreKeys?.some((prefix) => marker?.matchedKey?.startsWith(prefix)));
      if (marker?.version === 1 && marker.key === key && usableKey && nodePaths.some(exists)) {
        const live = opts.liveReady?.() ?? false;
        if (!live) nodePaths.forEach((file, index) => copy(file, paths[index]!));
        this.record(layer, { directory, warm: true, live });
        log?.(`node cache warm: skipped Actions restore of ${key} (${marker.bytes} B)`);
        return marker.matchedKey;
      }
      fs.rmSync(markerPath, { force: true });
      for (const file of nodePaths) {
        fs.rmSync(file, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(file), { recursive: true });
      }
      let matched = await restore(nodePaths, key, restoreKeys);
      if (matched) {
        if (!nodePaths.some(exists)) throw new Error("restored payload is missing");
        nodePaths.forEach((file, index) => copy(file, paths[index]!));
      } else {
        // Actions includes literal archive paths in its cache version. Keep
        // reading entries written by hosted runners with the original paths.
        triedOriginal = true;
        originalMatch = await original();
        matched = originalMatch;
        if (matched) paths.forEach((file, index) => copy(file, nodePaths[index]!));
      }
      const bytes = nodePaths.reduce((total, file) => total + (exists(file) ? size(file) : 0), 0);
      if (!matched) fs.rmSync(directory, { recursive: true, force: true });
      this.record(layer, {
        directory,
        warm: false,
        marker: matched && bytes > 0 && (!opts.immutable || matched === key)
          ? { version: 1, key, matchedKey: matched, bytes }
          : undefined,
      });
      return matched;
    } catch (error) {
      this.record(layer, null);
      log?.(`node cache ${layer}: ${error instanceof Error ? error.message : String(error)}; using original cache paths`);
      if (triedOriginal) {
        if (originalMatch) return originalMatch;
        throw error;
      }
      return original();
    }
  }

  reject(layer: string): void {
    if (this.env["FORGE_NODE_CACHE"] !== "1") return;
    const entry = this.read(layer);
    if (!entry) return;
    try {
      fs.rmSync(path.join(entry.directory, MARKER), { force: true });
    } catch (error) {
      core.warning(`node cache ${layer}: could not clear rejected marker: ${String(error)}`);
    }
    this.record(layer, null);
  }

  isWarm(layer: string): boolean {
    return this.env["FORGE_NODE_CACHE"] === "1" && this.read(layer)?.warm === true;
  }

  reusesLiveData(layer: string): boolean {
    return this.env["FORGE_NODE_CACHE"] === "1" && this.read(layer)?.live === true;
  }

  blocksSave(layer: string, defaultBranch: boolean): boolean {
    if (this.env["FORGE_NODE_CACHE"] !== "1") return false;
    const entry = this.read(layer);
    return entry ? entry.warm || !defaultBranch : false;
  }

  finish(success: boolean, log: (message: string) => void = () => {}): void {
    if (!success || this.env["FORGE_NODE_CACHE"] !== "1") return;
    const layers = JSON.parse(this.state.get("forgeNodeLayers") || "[]") as string[];
    for (const layer of layers) {
      const entry = this.read(layer);
      if (!entry?.marker) continue;
      const marker = path.join(entry.directory, MARKER);
      const pending = `${marker}.${randomUUID()}`;
      try {
        fs.writeFileSync(pending, JSON.stringify(entry.marker), { flag: "wx" });
        fs.renameSync(pending, marker);
        // The runner assigns each mounted slot to a single job. Keep only
        // the latest successful generation for this repository/path layout.
        const family = path.dirname(entry.directory);
        for (const name of fs.readdirSync(family)) {
          if (/^[a-f0-9]{24}$/.test(name) && name !== path.basename(entry.directory)) {
            fs.rmSync(path.join(family, name), { recursive: true, force: true });
          }
        }
      } catch (error) {
        log(`node cache ${layer}: could not publish marker: ${String(error)}`);
      }
    }
  }
}

export const forgeNodeCache = new ForgeNodeCache(process.env, { get: core.getState, set: core.saveState });
