// setup-soldr#796 item 1: a cache layer for the soldr-toolchain catalogue.
//
// soldr keeps what it fetches from the catalogue (the Forge codegen plugin,
// LLVM, xwin, the Apple SDK, helper tools) in two places:
//   - `$SOLDR_CACHE_DIR/cache/catalogue-v2/{assets,parts}/<sha256>`, the
//     content-addressed download store. soldr re-hashes every object it reads
//     from it and deletes a bad one (`catalogue_transport.rs` `cached_asset`).
//   - `$SOLDR_SHARED_TOOLS_DIR` (soldr#4744), the immutable fetched `bin/`,
//     `sdk/` and verified extracted trees. It defaults to `~/.soldr`, which
//     also holds the shared rustup home, so setup-soldr points it at a
//     dedicated directory under the soldr root.
//
// Option (a), decided on #796: key on soldr version + catalogue generation +
// target set, with prefix restore-keys. A coarse key is safe because soldr
// verifies every object, so a stale restore costs bytes, never correctness.
// Keying on the exact digests needs a soldr download plan (forge-ci/soldr#5187).

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const SHARED_TOOLS_ENV = "SOLDR_SHARED_TOOLS_DIR";
const KEY_PREFIX = "setup-soldr-catalogue-v1";

export interface CatalogueCacheKeys {
  key: string;
  restoreKeys: string[];
}

function sanitize(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9._+-]+/g, "_") || "unknown";
}

export function catalogueCacheKeys(o: {
  runnerOs: string;
  runnerArch: string;
  libc: string;
  soldrVersion: string;
  generation: string | null;
  targets: readonly string[];
}): CatalogueCacheKeys {
  const targets = [...new Set(o.targets.map((t) => t.trim()).filter(Boolean))].sort();
  const targetsHash = createHash("sha256").update(targets.join("\n")).digest("hex").slice(0, 16);
  const host = `${KEY_PREFIX}-${sanitize(o.runnerOs)}-${sanitize(o.runnerArch)}-${sanitize(o.libc)}-t${targetsHash}-`;
  const soldr = `${host}soldr${sanitize(o.soldrVersion)}-`;
  return { key: `${soldr}g${sanitize(o.generation ?? "")}`, restoreKeys: [soldr, host] };
}

/** `generation` from a catalogue.v2.json body, or null. */
export function catalogueGeneration(body: string): string | null {
  try {
    const generation = (JSON.parse(body) as { generation?: unknown }).generation;
    return typeof generation === "string" && generation.trim() ? generation.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The shared tools dir to cache, and the value to export (null when the job
 * already chose one). `off`/`0` collapses soldr's shared root into
 * SOLDR_CACHE_DIR; only the catalogue store is cached then.
 */
export function resolveSharedToolsDir(
  env: Readonly<Record<string, string | undefined>>,
  soldrRoot: string,
): { dir: string | null; exportValue: string | null } {
  const raw = (env[SHARED_TOOLS_ENV] ?? "").trim();
  if (raw === "off" || raw === "0") return { dir: null, exportValue: null };
  if (raw) return { dir: raw, exportValue: null };
  const dir = path.join(soldrRoot, "shared-tools");
  return { dir, exportValue: dir };
}

export function catalogueCachePaths(soldrRoot: string, sharedToolsDir: string | null): string[] {
  const store = path.join(soldrRoot, "cache", "catalogue-v2");
  const paths = [path.join(store, "assets"), path.join(store, "parts")];
  if (sharedToolsDir) paths.push(sharedToolsDir);
  return paths;
}

/** Hash of every file's relative path and size under `paths`; "" when empty. */
export function storeFingerprint(paths: readonly string[]): string {
  const lines: string[] = [];
  const walk = (root: number, dir: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const relative = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(root, full, relative);
      } else {
        let size = 0;
        try {
          size = fs.lstatSync(full).size;
        } catch {
          continue;
        }
        lines.push(`${root}\t${relative}\t${size}`);
      }
    }
  };
  paths.forEach((p, i) => walk(i, p, ""));
  if (lines.length === 0) return "";
  lines.sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function catalogueSaveDecision(o: {
  exactHit: boolean;
  restoredFingerprint: string;
  currentFingerprint: string;
}): { save: boolean; reason: string } {
  if (o.exactHit) return { save: false, reason: "exact hit" };
  if (!o.currentFingerprint) return { save: false, reason: "store is empty" };
  if (o.currentFingerprint === o.restoredFingerprint) return { save: false, reason: "soldr fetched nothing new" };
  return { save: true, reason: o.restoredFingerprint ? "soldr fetched new objects" : "cold store" };
}
