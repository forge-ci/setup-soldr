// setup-soldr#796 item 1: a cache layer for the soldr-toolchain catalogue.
export const SHARED_TOOLS_ENV = "SOLDR_SHARED_TOOLS_DIR";
export interface CatalogueCacheKeys { key: string; restoreKeys: string[] }
export function catalogueCacheKeys(_o: {
  runnerOs: string; runnerArch: string; libc: string; soldrVersion: string; generation: string | null; targets: readonly string[];
}): CatalogueCacheKeys { return { key: "", restoreKeys: [] }; }
export function catalogueGeneration(_body: string): string | null { return null; }
export function resolveSharedToolsDir(_env: Readonly<Record<string, string | undefined>>, _soldrRoot: string): { dir: string | null; exportValue: string | null } {
  return { dir: null, exportValue: null };
}
export function catalogueCachePaths(_soldrRoot: string, _sharedToolsDir: string | null): string[] { return []; }
export function storeFingerprint(_paths: readonly string[]): string { return ""; }
export function catalogueSaveDecision(_o: { exactHit: boolean; restoredFingerprint: string; currentFingerprint: string }): { save: boolean; reason: string } {
  return { save: false, reason: "" };
}
