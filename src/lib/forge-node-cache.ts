import * as core from "@actions/core";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Shared node-local cache contract (forge-ci/setup-soldr#733, forge-ci/gh-runner#427).
 *
 * setup-soldr and the soldr workflow (forge-ci/soldr#4436-#4441) follow one written
 * manifest and restore-record specification rather than coupling Python workflow
 * scripts to the bundled Node action:
 *
 * - Per-layer marker (`.forge-node-cache-warm`, version 2, schema 1) is published
 *   atomically (temp file + rename) as soon as the layer's bytes are verified good,
 *   never deferred to overall job success.
 * - Mutable layers (`build-cache`, `target-cache`) keep a `.dirty` marker while the
 *   job writes into them and rename back to clean only when the producing stage or
 *   job succeeds. A dirty entry found on acquire is reused locally only for
 *   self-validating layers (`build-cache`).
 * - Version 1 markers, mismatched epochs, untrusted writers, missing manifests over
 *   present payloads, and file-count/byte-total mismatches are treated as `local-stale`.
 * - Every restore emits one JSON restore record (matching soldr#4441) and, when
 *   `FORGE_NODE_CACHE_RESTORE_LOG` is set, appends a gh-runner#429-compatible JSONL
 *   record for host-side counters.
 */
export const MARKER = ".forge-node-cache-warm";
export const DIRTY_MARKER = `${MARKER}.dirty`;
export const MARKER_VERSION = 2;
export const MARKER_SCHEMA = 1;

export type NodeCacheTrust = "trusted" | "internal" | "fork";
export type NodeCacheSource = "actions" | "built" | "host";
export type RestoreDecision =
  | "local-hit"
  | "local-stale"
  | "local-dirty"
  | "waited-for-fill"
  | "remote-hit"
  | "remote-miss"
  | "cold"
  | "disabled";

export interface MarkerWriter {
  repo_id: number;
  ref: string;
  trust: NodeCacheTrust;
  run_id: number;
}

export interface Marker {
  version: typeof MARKER_VERSION;
  schema: typeof MARKER_SCHEMA;
  layer: string;
  key: string;
  matchedKey: string;
  matched_key: string;
  source: NodeCacheSource;
  files: number;
  bytes: number;
  epoch: number;
  writer: MarkerWriter;
  created_at: number;
  last_used_at: number;
}

export interface RestoreRecord {
  layer: string;
  decision: RestoreDecision;
  key: string;
  bytes: number;
  downloaded_bytes: number;
  seconds: number;
  host: string;
  slot: string;
  trust: NodeCacheTrust;
}

export interface LayerPolicy {
  mutable: boolean;
  selfValidating: boolean;
}

export const DEFAULT_LAYER_POLICIES: Readonly<Record<string, LayerPolicy>> = {
  "build-cache": { mutable: true, selfValidating: true },
  "target-cache": { mutable: true, selfValidating: false },
};

interface PendingLayer {
  directory: string;
  warm: boolean;
  live?: boolean;
  mutable?: boolean;
  dirty?: boolean;
  published?: boolean;
  marker?: Marker;
}

export interface RestoreOptions {
  layer: string;
  paths: string[];
  key: string;
  restoreKeys?: string[];
  immutable?: boolean;
  mutable?: boolean;
  selfValidating?: boolean;
  deferPublish?: boolean;
  liveReady?: () => boolean;
  restore: (paths: string[], key: string, restoreKeys?: string[]) => Promise<string | undefined>;
  log?: (message: string) => void;
}

export interface PublishOptions {
  dirty?: boolean;
  source?: NodeCacheSource;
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

function parseNonNegativeInt(value: string | undefined): number {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export function resolveNodeCacheTrust(env: NodeJS.ProcessEnv): NodeCacheTrust {
  const explicit = env["FORGE_NODE_CACHE_TRUST"]?.trim().toLowerCase();
  if (explicit === "trusted" || explicit === "internal" || explicit === "fork") {
    return explicit;
  }
  const eventName = env["GITHUB_EVENT_NAME"]?.trim().toLowerCase();
  if (eventName === "pull_request" || eventName === "pull_request_target") {
    const eventPath = env["GITHUB_EVENT_PATH"]?.trim();
    const repo = env["GITHUB_REPOSITORY"]?.trim().toLowerCase();
    if (eventPath && repo) {
      try {
        const event = JSON.parse(fs.readFileSync(eventPath, "utf8")) as {
          pull_request?: { head?: { repo?: { full_name?: string; fork?: boolean } | null } };
        };
        const headRepo = event.pull_request?.head?.repo;
        const headFullName = headRepo?.full_name?.trim().toLowerCase();
        if (headRepo === null || (headFullName && headFullName !== repo)) {
          return "fork";
        }
      } catch {
        // Keep conservative non-trusted internal classification if event payload is unreadable.
      }
    }
    return "internal";
  }
  return "trusted";
}

function readStoreEpoch(mount: string, env: NodeJS.ProcessEnv): number {
  const explicit = env["FORGE_NODE_CACHE_EPOCH"]?.trim();
  if (explicit && /^\d+$/.test(explicit)) {
    return parseNonNegativeInt(explicit);
  }
  const candidates = [path.join(mount, "EPOCH")];
  const root = env["FORGE_NODE_CACHE_ROOT"]?.trim();
  if (root && path.isAbsolute(root)) {
    candidates.push(path.join(root, "EPOCH"));
  }
  for (const candidate of candidates) {
    try {
      const content = fs.readFileSync(candidate, "utf8").trim();
      if (/^\d+$/.test(content)) return parseNonNegativeInt(content);
    } catch {
      // Missing or unreadable EPOCH file defaults to 0.
    }
  }
  return 0;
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

function measure(file: string): { files: number; bytes: number } {
  const stat = fs.lstatSync(file);
  if (!stat.isDirectory()) return { files: 1, bytes: stat.size };
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(file)) {
    const child = measure(path.join(file, entry));
    files += child.files;
    bytes += child.bytes;
  }
  return { files, bytes };
}

function measurePaths(nodePaths: string[]): { present: boolean; files: number; bytes: number } {
  let present = false;
  let files = 0;
  let bytes = 0;
  for (const file of nodePaths) {
    if (!exists(file)) continue;
    present = true;
    const stats = measure(file);
    files += stats.files;
    bytes += stats.bytes;
  }
  return { present, files, bytes };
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

function readMarkerFile(filePath: string): { exists: boolean; raw?: unknown } {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    try {
      return { exists: true, raw: JSON.parse(text) as unknown };
    } catch (error) {
      if (error instanceof SyntaxError) return { exists: true, raw: undefined };
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    throw error;
  }
}

function isValidV2Marker(
  raw: unknown,
  expected: {
    layer: string;
    key: string;
    epoch: number;
    immutable?: boolean;
    restoreKeys?: string[];
    exactOnly?: boolean;
  },
): raw is Marker {
  if (!raw || typeof raw !== "object") return false;
  const m = raw as Partial<Marker> & { writer?: Partial<MarkerWriter> };
  if (m.version !== MARKER_VERSION) return false;
  if (m.schema !== MARKER_SCHEMA) return false;
  if (m.layer !== expected.layer) return false;
  if (m.key !== expected.key) return false;
  if (typeof m.matchedKey !== "string" || m.matchedKey.length === 0) return false;
  if (m.matched_key !== undefined && m.matched_key !== m.matchedKey) return false;
  if (typeof m.files !== "number" || !Number.isInteger(m.files) || m.files <= 0) return false;
  if (typeof m.bytes !== "number" || !Number.isInteger(m.bytes) || m.bytes <= 0) return false;
  if (m.epoch !== expected.epoch) return false;
  if (!m.writer || typeof m.writer !== "object" || m.writer.trust !== "trusted") return false;
  if (expected.exactOnly) {
    return m.matchedKey === expected.key;
  }
  const usableKey = m.matchedKey === expected.key ||
    (!expected.immutable && Boolean(expected.restoreKeys?.some((prefix) => m.matchedKey!.startsWith(prefix))));
  return usableKey;
}

function hasSiblingGeneration(directory: string): boolean {
  try {
    const family = path.dirname(directory);
    const selfName = path.basename(directory);
    return fs.readdirSync(family).some((name) => /^[a-f0-9]{24}$/.test(name) && name !== selfName);
  } catch {
    return false;
  }
}

function writeMarkerAtomic(targetPath: string, marker: Marker): void {
  const pending = `${targetPath}.${randomUUID()}`;
  try {
    fs.writeFileSync(pending, JSON.stringify(marker), { flag: "wx" });
    fs.renameSync(pending, targetPath);
  } catch (error) {
    try {
      fs.rmSync(pending, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

function pruneSiblingGenerations(directory: string): void {
  const family = path.dirname(directory);
  const selfName = path.basename(directory);
  for (const name of fs.readdirSync(family)) {
    if (/^[a-f0-9]{24}$/.test(name) && name !== selfName) {
      fs.rmSync(path.join(family, name), { recursive: true, force: true });
    }
  }
}

function roundSeconds(elapsedMs: number): number {
  return Math.max(0, Math.round(elapsedMs) / 1000);
}

function resolveHost(env: NodeJS.ProcessEnv): string {
  const explicit = env["FORGE_RUNNER_HOST"]?.trim() || env["HOSTNAME"]?.trim();
  if (explicit) return explicit;
  try {
    return os.hostname();
  } catch {
    return "";
  }
}

function appendRestoreLog(
  env: NodeJS.ProcessEnv,
  record: RestoreRecord,
  localReused: boolean,
): void {
  const logPath = env["FORGE_NODE_CACHE_RESTORE_LOG"]?.trim();
  if (!logPath || !path.isAbsolute(logPath)) return;
  try {
    try {
      const stat = fs.lstatSync(logPath);
      if (stat.isSymbolicLink() || !stat.isFile()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    const payload = {
      ...record,
      outcome: record.decision,
      hit:
        record.decision === "local-hit" ||
        record.decision === "waited-for-fill" ||
        (record.decision === "local-dirty" && localReused),
      bytes_downloaded: record.downloaded_bytes,
      restore_seconds: record.seconds,
      dirty_entries: record.decision === "local-dirty" ? 1 : 0,
    };
    fs.appendFileSync(logPath, `${JSON.stringify(payload)}\n`, "utf8");
  } catch {
    // Telemetry is strictly best-effort and must never affect cache restores.
  }
}

export class ForgeNodeCache {
  private readonly layers = new Map<string, PendingLayer | null>();
  private readonly records: RestoreRecord[] = [];

  private readonly env: NodeJS.ProcessEnv;
  private mountEnv: NodeJS.ProcessEnv | undefined;
  private readonly state: { get: (key: string) => string; set: (key: string, value: string) => void };
  private readonly now: () => number;

  constructor(
    env: NodeJS.ProcessEnv,
    state: { get: (key: string) => string; set: (key: string, value: string) => void },
    now: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.env = env;
    this.state = state;
    this.now = now;
  }

  getRestoreRecords(): readonly RestoreRecord[] {
    return this.records;
  }

  private layerNames(): string[] {
    const names = new Set<string>(JSON.parse(this.state.get("forgeNodeLayers") || "[]") as string[]);
    for (const key of this.layers.keys()) names.add(key);
    return [...names];
  }

  private read(layer: string): PendingLayer | null {
    const local = this.layers.get(layer);
    if (local !== undefined) return local;
    return JSON.parse(this.state.get(`forgeNode-${layer}`) || "null") as PendingLayer | null;
  }

  private record(layer: string, value: PendingLayer | null): void {
    this.layers.set(layer, value);
    this.state.set(`forgeNode-${layer}`, JSON.stringify(value));
    this.state.set("forgeNodeLayers", JSON.stringify(this.layerNames()));
  }

  private emitRecord(
    record: RestoreRecord,
    localReused: boolean,
    log?: (message: string) => void,
  ): void {
    this.records.push(record);
    log?.(`node-cache-restore: ${JSON.stringify(record)}`);
    appendRestoreLog(this.env, record, localReused);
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

  private location(
    layer: string,
    paths: string[],
    key: string,
  ): { mount: string; directory: string; nodePaths: string[] } | undefined {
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
    return { mount, directory, nodePaths };
  }

  private policyFor(layer: string, opts?: Pick<RestoreOptions, "mutable" | "selfValidating">): LayerPolicy {
    const defaults = DEFAULT_LAYER_POLICIES[layer];
    return {
      mutable: opts?.mutable ?? defaults?.mutable ?? false,
      selfValidating: opts?.selfValidating ?? defaults?.selfValidating ?? false,
    };
  }

  hasExactMarker(layer: string, paths: string[], key: string): boolean {
    try {
      if (resolveNodeCacheTrust(this.env) === "fork") return false;
      const location = this.location(layer, paths, key);
      if (!location) return false;
      const epoch = readStoreEpoch(location.mount, this.mountEnv ?? this.env);
      const probe = readMarkerFile(path.join(location.directory, MARKER));
      if (!probe.exists || !isValidV2Marker(probe.raw, { layer, key, epoch, exactOnly: true })) {
        return false;
      }
      const measured = measurePaths(location.nodePaths);
      return measured.present && measured.files === probe.raw.files && measured.bytes === probe.raw.bytes;
    } catch {
      return false;
    }
  }

  async restore(opts: RestoreOptions): Promise<string | undefined> {
    const { layer, paths, key, restoreKeys, restore, log } = opts;
    const original = () => restoreKeys === undefined ? restore(paths, key) : restore(paths, key, restoreKeys);
    if (this.env["FORGE_NODE_CACHE"] !== "1") return original();

    const startedMs = Date.now();
    const trust = resolveNodeCacheTrust(this.env);
    const host = resolveHost(this.env);
    const slot = this.env["RUNNER_NAME"]?.trim() ?? "";

    const makeRecord = (
      decision: RestoreDecision,
      bytes: number,
      downloadedBytes: number,
    ): RestoreRecord => ({
      layer,
      decision,
      key,
      bytes,
      downloaded_bytes: downloadedBytes,
      seconds: roundSeconds(Date.now() - startedMs),
      host,
      slot,
      trust,
    });

    if (trust === "fork") {
      const matched = await original();
      this.emitRecord(makeRecord("disabled", 0, 0), false, log);
      return matched;
    }

    const location = this.location(layer, paths, key);
    if (!location) {
      const matched = await original();
      this.emitRecord(makeRecord("disabled", 0, 0), false, log);
      return matched;
    }

    const { mount, directory, nodePaths } = location;
    const policy = this.policyFor(layer, opts);
    const epoch = readStoreEpoch(mount, this.mountEnv ?? this.env);
    const markerPath = path.join(directory, MARKER);
    const dirtyMarkerPath = path.join(directory, DIRTY_MARKER);
    let triedOriginal = false;
    let originalMatch: string | undefined;

    try {
      fs.mkdirSync(directory, { recursive: true });
      fs.accessSync(directory, fs.constants.W_OK | fs.constants.X_OK);

      const cleanProbe = readMarkerFile(markerPath);
      const dirtyProbe = readMarkerFile(dirtyMarkerPath);
      const existingMeasured = measurePaths(nodePaths);

      if (
        cleanProbe.exists &&
        isValidV2Marker(cleanProbe.raw, { layer, key, epoch, immutable: opts.immutable, restoreKeys }) &&
        existingMeasured.present &&
        existingMeasured.files === cleanProbe.raw.files &&
        existingMeasured.bytes === cleanProbe.raw.bytes
      ) {
        const marker = cleanProbe.raw;
        const live = opts.liveReady?.() ?? false;
        if (!live) nodePaths.forEach((file, index) => copy(file, paths[index]!));
        const updated: Marker = {
          ...marker,
          matched_key: marker.matchedKey,
          last_used_at: this.now(),
        };
        if (policy.mutable) {
          try {
            fs.renameSync(markerPath, dirtyMarkerPath);
            writeMarkerAtomic(dirtyMarkerPath, updated);
          } catch {
            // Best-effort dirty transition; never break a verified local hit.
          }
          this.record(layer, {
            directory,
            warm: true,
            live,
            mutable: true,
            dirty: true,
            published: true,
            marker: updated,
          });
        } else {
          try {
            writeMarkerAtomic(markerPath, updated);
          } catch {
            // Best-effort last_used_at update; never break a verified local hit.
          }
          this.record(layer, {
            directory,
            warm: true,
            live,
            mutable: false,
            dirty: false,
            published: true,
            marker: updated,
          });
        }
        log?.(`node cache warm: skipped Actions restore of ${key} (${marker.bytes} B)`);
        this.emitRecord(makeRecord("local-hit", marker.bytes, 0), true, log);
        return marker.matchedKey;
      }

      const validDirty =
        !cleanProbe.exists &&
        dirtyProbe.exists &&
        isValidV2Marker(dirtyProbe.raw, { layer, key, epoch, immutable: opts.immutable, restoreKeys }) &&
        existingMeasured.present &&
        existingMeasured.files === dirtyProbe.raw.files &&
        existingMeasured.bytes === dirtyProbe.raw.bytes;

      if (validDirty && policy.selfValidating) {
        const marker = dirtyProbe.raw as Marker;
        const live = opts.liveReady?.() ?? false;
        if (!live) nodePaths.forEach((file, index) => copy(file, paths[index]!));
        const updated: Marker = {
          ...marker,
          matched_key: marker.matchedKey,
          last_used_at: this.now(),
        };
        try {
          writeMarkerAtomic(dirtyMarkerPath, updated);
        } catch {
          // Best-effort last_used_at update.
        }
        this.record(layer, {
          directory,
          warm: true,
          live,
          mutable: true,
          dirty: true,
          published: true,
          marker: updated,
        });
        log?.(`node cache warm (dirty): skipped Actions restore of ${key} (${marker.bytes} B)`);
        this.emitRecord(makeRecord("local-dirty", marker.bytes, 0), true, log);
        return marker.matchedKey;
      }

      let localReason: "local-dirty" | "local-stale" | undefined;
      if (validDirty) {
        localReason = "local-dirty";
      } else if (cleanProbe.exists || dirtyProbe.exists || existingMeasured.present || hasSiblingGeneration(directory)) {
        localReason = "local-stale";
      }

      fs.rmSync(markerPath, { force: true });
      fs.rmSync(dirtyMarkerPath, { force: true });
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

      const measured = measurePaths(nodePaths);
      if (!matched) fs.rmSync(directory, { recursive: true, force: true });

      const now = this.now();
      const candidate: Marker | undefined =
        matched && measured.bytes > 0 && measured.files > 0 && (!opts.immutable || matched === key)
          ? {
            version: MARKER_VERSION,
            schema: MARKER_SCHEMA,
            layer,
            key,
            matchedKey: matched,
            matched_key: matched,
            source: "actions",
            files: measured.files,
            bytes: measured.bytes,
            epoch,
            writer: {
              repo_id: parseNonNegativeInt(this.env["GITHUB_REPOSITORY_ID"]),
              ref: this.env["GITHUB_REF"] ?? "",
              trust,
              run_id: parseNonNegativeInt(this.env["GITHUB_RUN_ID"]),
            },
            created_at: now,
            last_used_at: now,
          }
          : undefined;

      this.record(layer, {
        directory,
        warm: false,
        mutable: policy.mutable,
        dirty: false,
        published: false,
        marker: candidate,
      });

      if (candidate && !opts.deferPublish) {
        this.publish(layer, { dirty: policy.mutable }, log);
      }

      const decision: RestoreDecision = localReason ?? (matched ? "remote-hit" : "cold");
      this.emitRecord(
        makeRecord(decision, measured.bytes, matched ? measured.bytes : 0),
        false,
        log,
      );
      return matched;
    } catch (error) {
      fs.rmSync(markerPath, { force: true });
      fs.rmSync(dirtyMarkerPath, { force: true });
      this.record(layer, null);
      log?.(`node cache ${layer}: ${error instanceof Error ? error.message : String(error)}; using original cache paths`);
      if (triedOriginal) {
        if (originalMatch) return originalMatch;
        throw error;
      }
      return original();
    }
  }

  publish(
    layer: string,
    optsOrLog?: PublishOptions | ((message: string) => void),
    logArg?: (message: string) => void,
  ): boolean {
    if (this.env["FORGE_NODE_CACHE"] !== "1") return false;
    const opts = typeof optsOrLog === "function" ? undefined : optsOrLog;
    const log = typeof optsOrLog === "function" ? optsOrLog : (logArg ?? (() => {}));
    const entry = this.read(layer);
    if (!entry?.marker) return false;

    const asDirty = opts?.dirty ?? Boolean(entry.mutable);
    const now = this.now();
    const marker: Marker = {
      ...entry.marker,
      source: opts?.source ?? entry.marker.source,
      last_used_at: now,
    };
    const cleanPath = path.join(entry.directory, MARKER);
    const dirtyPath = path.join(entry.directory, DIRTY_MARKER);
    try {
      if (asDirty) {
        writeMarkerAtomic(dirtyPath, marker);
        fs.rmSync(cleanPath, { force: true });
      } else {
        writeMarkerAtomic(cleanPath, marker);
        fs.rmSync(dirtyPath, { force: true });
      }
      pruneSiblingGenerations(entry.directory);
      this.record(layer, {
        ...entry,
        dirty: asDirty,
        published: true,
        marker,
      });
      return true;
    } catch (error) {
      log(`node cache ${layer}: could not publish marker: ${String(error)}`);
      return false;
    }
  }

  markDirty(layer: string, log: (message: string) => void = () => {}): boolean {
    if (this.env["FORGE_NODE_CACHE"] !== "1") return false;
    const entry = this.read(layer);
    if (!entry) return false;
    const cleanPath = path.join(entry.directory, MARKER);
    const dirtyPath = path.join(entry.directory, DIRTY_MARKER);
    try {
      if (exists(cleanPath)) {
        fs.renameSync(cleanPath, dirtyPath);
      } else if (!exists(dirtyPath) && entry.marker) {
        writeMarkerAtomic(dirtyPath, { ...entry.marker, last_used_at: this.now() });
      } else if (!exists(dirtyPath)) {
        return false;
      }
      this.record(layer, { ...entry, mutable: true, dirty: true, published: true });
      return true;
    } catch (error) {
      log(`node cache ${layer}: could not mark dirty: ${String(error)}`);
      return false;
    }
  }

  markClean(layer: string, log: (message: string) => void = () => {}): boolean {
    if (this.env["FORGE_NODE_CACHE"] !== "1") return false;
    const entry = this.read(layer);
    if (!entry) return false;
    const cleanPath = path.join(entry.directory, MARKER);
    const dirtyPath = path.join(entry.directory, DIRTY_MARKER);
    try {
      const dirtyProbe = readMarkerFile(dirtyPath);
      const baseMarker =
        dirtyProbe.exists && dirtyProbe.raw && typeof dirtyProbe.raw === "object"
          ? (dirtyProbe.raw as Marker)
          : entry.marker;
      if (!dirtyProbe.exists || !baseMarker) return false;
      const updated: Marker = {
        ...baseMarker,
        last_used_at: this.now(),
      };
      writeMarkerAtomic(dirtyPath, updated);
      fs.renameSync(dirtyPath, cleanPath);
      pruneSiblingGenerations(entry.directory);
      this.record(layer, { ...entry, dirty: false, published: true, marker: updated });
      return true;
    } catch (error) {
      log(`node cache ${layer}: could not seal clean marker: ${String(error)}`);
      return false;
    }
  }

  reject(layer: string): void {
    if (this.env["FORGE_NODE_CACHE"] !== "1") return;
    const entry = this.read(layer);
    if (!entry) return;
    try {
      fs.rmSync(path.join(entry.directory, MARKER), { force: true });
      fs.rmSync(path.join(entry.directory, DIRTY_MARKER), { force: true });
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
    for (const layer of this.layerNames()) {
      const entry = this.read(layer);
      if (!entry) continue;
      if (entry.dirty) {
        this.markClean(layer, log);
      }
    }
  }
}

export const forgeNodeCache = new ForgeNodeCache(process.env, { get: core.getState, set: core.saveState });
