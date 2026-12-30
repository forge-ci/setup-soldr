import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

process.env["SETUP_SOLDR_TEST_IMPORT"] = "1";

test("post payload fail policy marks failure and cache reservation races require proof", async () => {
  const mod = (await import("../src/post.js")) as {
    applyCachePayloadOversizeAction: (
      action: "skip" | "fail",
      message: string,
      setFailed: (message: string) => void,
    ) => "oversize-skip" | "failed";
    classifyCacheSaveReservation: (
      id: number,
      key: string,
      probe: () => Promise<string | undefined>,
    ) => Promise<"saved" | "race-skip" | "failed">;
  };
  const failures: string[] = [];
  assert.equal(
    mod.applyCachePayloadOversizeAction("fail", "payload too large", (message) => failures.push(message)),
    "failed",
  );
  assert.deepEqual(failures, ["payload too large"]);
  assert.equal(
    mod.applyCachePayloadOversizeAction("skip", "payload too large", (message) => failures.push(message)),
    "oversize-skip",
  );
  assert.deepEqual(failures, ["payload too large"]);
  assert.equal(await mod.classifyCacheSaveReservation(42, "key", async () => undefined), "saved");
  assert.equal(await mod.classifyCacheSaveReservation(-1, "key", async () => "key"), "race-skip");
  assert.equal(await mod.classifyCacheSaveReservation(-1, "key", async () => undefined), "failed");
  assert.equal(
    await mod.classifyCacheSaveReservation(-1, "key", async () => {
      throw new Error("probe failed");
    }),
    "failed",
  );
});

test("#538 dylintMarkerIdentityMatches accepts the host-qualified channel Soldr actually writes", async () => {
  const mod = (await import("../src/post.js")) as {
    dylintMarkerIdentityMatches: (
      markerContent: string,
      cacheIdentity: string,
      hostTriple: string,
    ) => boolean;
  };
  const release = "1.98.0-nightly";
  const commit = "57d06900fd7d9ee06d3a7f323bb77f17ab3cfaf8";
  const cacheIdentity = `nightly-2026-05-28|${release}|${commit}`;
  const hostTriple = "x86_64-unknown-linux-gnu";
  // What `soldr dylint`/`soldr cargo dylint` actually writes to the marker
  // (crates/soldr-cli/src/dylint_toolchain.rs `qualify_toolchain_name`),
  // captured verbatim from zackees/template-python-rust-cmd run 36496358860,
  // job 109176814466.
  const markerContent = `nightly-2026-05-28-x86_64-unknown-linux-gnu|${release}|${commit}\n`;
  assert.equal(mod.dylintMarkerIdentityMatches(markerContent, cacheIdentity, hostTriple), true);
});

test("#538 dylintMarkerIdentityMatches still matches an exact (unqualified) marker", async () => {
  const mod = (await import("../src/post.js")) as {
    dylintMarkerIdentityMatches: (
      markerContent: string,
      cacheIdentity: string,
      hostTriple: string,
    ) => boolean;
  };
  const identity = "nightly-2026-05-28|1.98.0-nightly|57d06900fd7d9ee06d3a7f323bb77f17ab3cfaf8";
  assert.equal(
    mod.dylintMarkerIdentityMatches(`${identity}\n`, identity, "x86_64-unknown-linux-gnu"),
    true,
  );
});

test("#538 dylintMarkerIdentityMatches rejects a genuinely different compiler identity", async () => {
  const mod = (await import("../src/post.js")) as {
    dylintMarkerIdentityMatches: (
      markerContent: string,
      cacheIdentity: string,
      hostTriple: string,
    ) => boolean;
  };
  const cacheIdentity = "nightly-2026-05-28|1.98.0-nightly|57d06900fd7d9ee06d3a7f323bb77f17ab3cfaf8";
  const hostTriple = "x86_64-unknown-linux-gnu";
  // Different commit hash: must NOT match even with host-qualification.
  assert.equal(
    mod.dylintMarkerIdentityMatches(
      "nightly-2026-05-28-x86_64-unknown-linux-gnu|1.98.0-nightly|deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      cacheIdentity,
      hostTriple,
    ),
    false,
  );
  // Different host triple qualifying the channel: must NOT match.
  assert.equal(
    mod.dylintMarkerIdentityMatches(
      "nightly-2026-05-28-aarch64-apple-darwin|1.98.0-nightly|57d06900fd7d9ee06d3a7f323bb77f17ab3cfaf8",
      cacheIdentity,
      hostTriple,
    ),
    false,
  );
  // Empty marker/identity: must NOT match.
  assert.equal(mod.dylintMarkerIdentityMatches("", cacheIdentity, hostTriple), false);
  assert.equal(mod.dylintMarkerIdentityMatches("garbage", cacheIdentity, hostTriple), false);
});

const tmpDirs: string[] = [];

after(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

test("#543 computeJobNewCompiles sums misses across every archived session, not just the newest", async () => {
  const mod = (await import("../src/post.js")) as {
    computeJobNewCompiles: (buildCachePath: string) => number | null;
  };
  const root = mkTmp("job-new-compiles-");
  try {
    const cache = path.join(root, "zccache");
    const archiveDir = path.join(cache, "logs", "archive");
    // Reproduces setup-soldr#543 / zackees/template-python-rust-cmd run
    // 36514690030: a job that ran multiple cargo invocations (e.g. build
    // then test), each its own zccache session archived by
    // `shutdownCacheDaemons`'s `--archive-logs`. The first session did a
    // heavy, genuinely-new compile (130 misses); the LAST session (the one
    // a single most-recent-mtime lookup would pick) compiled almost
    // nothing (1 miss) because it reused what the first session just
    // built. The job-wide new-compile count must be the sum, not the last
    // session alone.
    const session1 = path.join(archiveDir, "session-1");
    fs.mkdirSync(session1, { recursive: true });
    fs.writeFileSync(
      path.join(session1, "last-session-stats.json"),
      JSON.stringify({ status: "ok", session_id: "session-1", hits: 5, misses: 130 }),
    );
    // Second session written slightly later so a naive mtime-based
    // "most recent session" pick lands here.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const session2 = path.join(archiveDir, "session-2");
    fs.mkdirSync(session2, { recursive: true });
    fs.writeFileSync(
      path.join(session2, "last-session-stats.json"),
      JSON.stringify({ status: "ok", session_id: "session-2", hits: 40, misses: 1 }),
    );

    const total = mod.computeJobNewCompiles(cache);
    // Before the fix this returned 1 (the last session's misses alone),
    // which is `< build-cache-save-min-compiles=1`'s complement — actually
    // NOT below the default threshold of 1, so assert the real regression
    // shape: threshold 2 would wrongly skip on "1" but must not skip once
    // the true 131-compile delta is counted.
    assert.equal(total, 131, "must sum misses across all archived sessions for this job");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#573 computeJobNewCompiles counts nested front-door builds filed only in history", async () => {
  const mod = (await import("../src/post.js")) as {
    computeJobNewCompiles: (buildCachePath: string, sinceMs?: number) => number | null;
  };
  const root = mkTmp("job-new-compiles-history-");
  try {
    const cache = path.join(root, "zccache");
    const writeStats = (dir: string, body: Record<string, unknown>, mtimeMs?: number): void => {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "last-session-stats.json");
      fs.writeFileSync(file, JSON.stringify(body));
      if (mtimeMs !== undefined) fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    };
    // History restored with the cache keeps its old mtime and must not count.
    writeStats(path.join(cache, "history", "1"), { status: "ok", session_id: "old", misses: 900 }, 1_000_000);
    const baseline = Date.now() - 1_000;
    // zackees/bosn#503: `./install` ran `soldr cargo build` under uv's PEP 517
    // backend (6 misses); post's archive held only the final 0-miss session.
    writeStats(path.join(cache, "history", "2"), { status: "ok", session_id: "nested", hits: 356, misses: 6 });
    writeStats(path.join(cache, "history", "3"), { status: "ok", session_id: "last", hits: 3, misses: 0 });
    writeStats(path.join(cache, "logs", "archive", "s-last"), { status: "ok", session_id: "last", hits: 3, misses: 0 });

    assert.equal(mod.computeJobNewCompiles(cache, baseline), 6);
    // No baseline: restored history is never mistaken for new work.
    assert.equal(mod.computeJobNewCompiles(cache), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#816 computeJobNewCompiles counts a history build whose only record is its compile journal", async () => {
  const mod = (await import("../src/post.js")) as {
    computeJobNewCompiles: (buildCachePath: string, sinceMs?: number) => number | null;
  };
  const root = mkTmp("job-new-compiles-journal-");
  try {
    const cache = path.join(root, "zccache");
    const baseline = Date.now() - 1_000;
    const journalLine = (outcome: string, crate: string): string =>
      JSON.stringify({ outcome, crate_name: crate, session_id: "zc" });
    // obs-rust/obs-studio run 50501660638 (soldr 0.9.69): `soldr cargo nextest
    // run` printed "last-session-stats.json not written for session …:
    // BuildSessionEnd returned no compile stats", so soldr filed its history
    // with only the build-scoped `compile_journal.jsonl` tail (1,163 misses).
    const big = path.join(cache, "history", "11");
    fs.mkdirSync(big, { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 1_160; i += 1) lines.push(journalLine("miss", `c${i}`));
    for (let i = 0; i < 3; i += 1) lines.push(journalLine("link_miss", `bin${i}`));
    for (let i = 0; i < 8; i += 1) lines.push(journalLine("hit", `h${i}`));
    lines.push(journalLine("passthrough", "build_script"));
    fs.writeFileSync(path.join(big, "compile_journal.jsonl"), `${lines.join("\n")}\nnot json\n`);
    // A later `soldr cargo fmt` did get stats, and compiled nothing.
    const fmt = path.join(cache, "history", "12");
    fs.mkdirSync(fmt, { recursive: true });
    fs.writeFileSync(
      path.join(fmt, "last-session-stats.json"),
      JSON.stringify({ status: "ok", session_id: "fmt", hits: 0, misses: 0 }),
    );
    // A journal restored with the cache keeps its old mtime and must not count.
    const old = path.join(cache, "history", "1");
    fs.mkdirSync(old, { recursive: true });
    const oldJournal = path.join(old, "compile_journal.jsonl");
    fs.writeFileSync(oldJournal, `${journalLine("miss", "stale")}\n`);
    fs.utimesSync(oldJournal, 1_000, 1_000);

    // Before the fix: the fmt stats were the only history session, so this
    // was 0 and the S3 save was skipped ("0 new compile(s) < 1").
    assert.equal(mod.computeJobNewCompiles(cache, baseline), 1_163);
    // No baseline: restored history is never mistaken for new work.
    assert.equal(mod.computeJobNewCompiles(cache), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#543 computeJobNewCompiles falls back to the single-session summary when no sessions were archived", async () => {
  const mod = (await import("../src/post.js")) as {
    computeJobNewCompiles: (buildCachePath: string) => number | null;
  };
  const root = mkTmp("job-new-compiles-fallback-");
  try {
    const cache = path.join(root, "zccache");
    const logs = path.join(cache, "logs");
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(
      path.join(logs, "last-session-stats.json"),
      JSON.stringify({ status: "ok", hits: 2, misses: 7 }),
    );
    // No logs/archive dir at all — older soldr, or archiving unavailable.
    assert.equal(mod.computeJobNewCompiles(cache), 7);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("src/post.ts imports cleanly and exposes `run`", async () => {
  const mod = (await import("../src/post.js")) as { run?: () => Promise<void> };
  assert.equal(typeof mod.run, "function");
});

test("#247 resolveZccacheSessionJournalPath finds the journal under the private-daemon layout", async () => {
  const mod = (await import("../src/post.js")) as {
    resolveZccacheSessionJournalPath: (cacheDir: string) => string;
  };
  const root = mkTmp("journal-private-");
  try {
    const cache = path.join(root, "zccache");
    // soldr's private daemon session layout: NOT <cache>/logs/, but
    // <cache>/private/<id>/logs/last-session.jsonl
    const sessLogs = path.join(cache, "private", "soldr-dev-abc123", "logs");
    fs.mkdirSync(sessLogs, { recursive: true });
    const journal = path.join(sessLogs, "last-session.jsonl");
    fs.writeFileSync(journal, '{"outcome":"miss"}\n');

    const resolved = mod.resolveZccacheSessionJournalPath(cache);
    assert.equal(resolved, journal);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#247 resolveZccacheSessionJournalPath falls back to the bare logs path when nothing exists", async () => {
  const mod = (await import("../src/post.js")) as {
    resolveZccacheSessionJournalPath: (cacheDir: string) => string;
  };
  const root = mkTmp("journal-empty-");
  try {
    const cache = path.join(root, "zccache");
    fs.mkdirSync(cache, { recursive: true });
    const resolved = mod.resolveZccacheSessionJournalPath(cache);
    assert.equal(resolved, path.join(cache, "logs", "last-session.jsonl"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#247 resolveZccacheSessionJournalPath prefers the bare logs path when present (legacy layout)", async () => {
  const mod = (await import("../src/post.js")) as {
    resolveZccacheSessionJournalPath: (cacheDir: string) => string;
  };
  const root = mkTmp("journal-legacy-");
  try {
    const cache = path.join(root, "zccache");
    fs.mkdirSync(path.join(cache, "logs"), { recursive: true });
    const bare = path.join(cache, "logs", "last-session.jsonl");
    fs.writeFileSync(bare, '{"outcome":"hit"}\n');
    const resolved = mod.resolveZccacheSessionJournalPath(cache);
    assert.equal(resolved, bare);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("post.run no-ops when no resolveResult state present", async () => {
  const mod = (await import("../src/post.js")) as { run: () => Promise<void> };
  // Make sure GITHUB_STATE points at a temp file with no key set.
  const root = mkTmp("post-empty-state-");
  try {
    const statePath = path.join(root, "state");
    fs.writeFileSync(statePath, "", "utf8");
    const previousState = process.env["GITHUB_STATE"];
    process.env["GITHUB_STATE"] = statePath;
    try {
      await mod.run();
    } finally {
      if (previousState === undefined) delete process.env["GITHUB_STATE"];
      else process.env["GITHUB_STATE"] = previousState;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  // No assertion beyond "did not throw" — the function should silently exit
  // when there's nothing to save.
});

test("post.run parses bad state gracefully", async () => {
  const mod = (await import("../src/post.js")) as { run: () => Promise<void> };
  // Inject malformed JSON via STATE_resolveResult (the @actions/core
  // toolkit env-var naming convention for getState/saveState).
  const prev = process.env["STATE_resolveResult"];
  process.env["STATE_resolveResult"] = "{not valid json";
  try {
    await mod.run();
  } finally {
    if (prev === undefined) delete process.env["STATE_resolveResult"];
    else process.env["STATE_resolveResult"] = prev;
  }
});

test("final cache summary includes zccache stats and cache layer outcomes", async () => {
  const mod = (await import("../src/post.js")) as {
    buildFinalCacheSummary: (result: any, state: any, saves: any) => any;
    formatFinalCacheSummaryMarkdown: (summary: any) => string;
  };
  const root = mkTmp("post-final-summary-");
  try {
    const buildCachePath = path.join(root, "cache", "zccache");
    const statsPath = path.join(buildCachePath, "logs", "last-session-stats.json");
    fs.mkdirSync(path.dirname(statsPath), { recursive: true });
    fs.writeFileSync(
      statsPath,
      JSON.stringify({
        status: "ok",
        session_id: "session-1",
        compilations: 10,
        hits: 7,
        misses: 3,
        non_cacheable: 2,
        errors: 1,
        hit_rate: 0.7,
      }),
      "utf8",
    );

    const result = {
      setupCache: { key: "setup-key" },
      targetCache: { key: "target-key" },
      buildCache: { key: "build-key", path: buildCachePath },
      cargoRegistryCache: { key: "registry-key" },
    };
    const summary = mod.buildFinalCacheSummary(
      result,
      {
        setupCacheEnabled: true,
        setupCacheExactHit: true,
        setupCacheMatchedKey: "setup-key",
        targetCacheEnabled: true,
        targetCacheExactHit: false,
        targetCacheMatchedKey: "target-restore-key",
        buildCacheEnabled: true,
        buildCacheExactHit: false,
        buildCacheMatchedKey: "",
        cargoRegistryCacheEnabled: false,
        cargoRegistryCacheExactHit: false,
        cargoRegistryCacheMatchedKey: "",
      },
      {
        buildCache: { status: "saved", cache_id: 42 },
        cargoRegistryCache: { status: "disabled" },
        targetCache: { status: "disabled" },
      },
    );

    assert.equal(summary.zccache_session.status, "ok");
    assert.equal(summary.zccache_session.stats.hits, 7);
    assert.equal(summary.build_cache.save.cache_id, 42);
    assert.equal(summary.target_cache.restore_status, "restore-key-hit");
    assert.equal(summary.cargo_registry_cache.restore_status, "disabled");

    const markdown = mod.formatFinalCacheSummaryMarkdown(summary);
    assert.match(markdown, /hits=7 misses=3/);
    assert.match(markdown, /saved id=42/);
    assert.match(markdown, /restore-key hit/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("final cache summary resolves private zccache session stats", async () => {
  const mod = (await import("../src/post.js")) as {
    buildFinalCacheSummary: (result: any, state: any, saves: any) => any;
    formatFinalCacheSummaryMarkdown: (summary: any) => string;
  };
  const root = mkTmp("post-private-session-summary-");
  try {
    const buildCachePath = path.join(root, "cache", "zccache");
    const statsPath = path.join(
      buildCachePath,
      "private",
      "soldr-dev-session",
      "logs",
      "last-session-stats.json",
    );
    fs.mkdirSync(path.dirname(statsPath), { recursive: true });
    fs.writeFileSync(
      statsPath,
      JSON.stringify({
        status: "ok",
        session_id: "soldr-dev-session",
        compilations: 12,
        hits: 5,
        misses: 7,
        hit_rate: 5 / 12,
      }),
      "utf8",
    );

    const summary = mod.buildFinalCacheSummary(
      {
        setupCache: { key: "setup-key" },
        targetCache: { key: "target-key" },
        buildCache: { key: "build-key", path: buildCachePath },
        cargoRegistryCache: { key: "registry-key" },
      },
      {
        setupCacheEnabled: false,
        setupCacheExactHit: false,
        setupCacheMatchedKey: "",
        targetCacheEnabled: false,
        targetCacheExactHit: false,
        targetCacheMatchedKey: "",
        buildCacheEnabled: true,
        buildCacheExactHit: false,
        buildCacheMatchedKey: "",
        cargoRegistryCacheEnabled: false,
        cargoRegistryCacheExactHit: false,
        cargoRegistryCacheMatchedKey: "",
      },
      {
        buildCache: { status: "disabled" },
        cargoRegistryCache: { status: "disabled" },
        targetCache: { status: "disabled" },
      },
    );

    assert.equal(summary.zccache_session.status, "ok");
    assert.equal(summary.zccache_session.stats_path, statsPath);
    assert.equal(summary.zccache_session.stats.hits, 5);
    const markdown = mod.formatFinalCacheSummaryMarkdown(summary);
    assert.match(markdown, /hits=5 misses=7/);
    assert.ok(markdown.includes(statsPath));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("final cache summary resolves archived private zccache stats after shutdown", async () => {
  const mod = (await import("../src/post.js")) as {
    buildFinalCacheSummary: (result: any, state: any, saves: any) => any;
  };
  const root = mkTmp("post-archived-session-summary-");
  try {
    const buildCachePath = path.join(root, "cache", "zccache");
    const statsPath = path.join(
      buildCachePath,
      "logs",
      "archive",
      "soldr-dev-session",
      "last-session-stats.json",
    );
    fs.mkdirSync(path.dirname(statsPath), { recursive: true });
    fs.writeFileSync(
      statsPath,
      JSON.stringify({
        status: "ok",
        session_id: "soldr-dev-session",
        compilations: 20,
        hits: 9,
        misses: 11,
        hit_rate: 0.45,
      }),
      "utf8",
    );

    const summary = mod.buildFinalCacheSummary(
      {
        setupCache: { key: "setup-key" },
        targetCache: { key: "target-key" },
        buildCache: { key: "build-key", path: buildCachePath },
        cargoRegistryCache: { key: "registry-key" },
      },
      {
        setupCacheEnabled: false,
        setupCacheExactHit: false,
        setupCacheMatchedKey: "",
        targetCacheEnabled: false,
        targetCacheExactHit: false,
        targetCacheMatchedKey: "",
        buildCacheEnabled: true,
        buildCacheExactHit: false,
        buildCacheMatchedKey: "",
        cargoRegistryCacheEnabled: false,
        cargoRegistryCacheExactHit: false,
        cargoRegistryCacheMatchedKey: "",
      },
      {
        buildCache: { status: "disabled" },
        cargoRegistryCache: { status: "disabled" },
        targetCache: { status: "disabled" },
      },
    );

    assert.equal(summary.zccache_session.status, "ok");
    assert.equal(summary.zccache_session.stats_path, statsPath);
    assert.equal(summary.zccache_session.stats.misses, 11);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("compile_cache_report reports missing-binary when SOLDR_BINARY is unset", async () => {
  const mod = (await import("../src/post.js")) as {
    buildFinalCacheSummary: (result: any, state: any, saves: any) => any;
    formatFinalCacheSummaryMarkdown: (summary: any) => string;
  };
  const root = mkTmp("post-compile-cache-missing-");
  const previousBinary = process.env["SOLDR_BINARY"];
  delete process.env["SOLDR_BINARY"];
  try {
    const result = {
      setupCache: { key: "setup-key" },
      targetCache: { key: "target-key" },
      buildCache: { key: "build-key", path: path.join(root, "cache", "zccache") },
      cargoRegistryCache: { key: "registry-key" },
    };
    const summary = mod.buildFinalCacheSummary(
      result,
      {
        setupCacheEnabled: false,
        setupCacheExactHit: false,
        setupCacheMatchedKey: "",
        targetCacheEnabled: false,
        targetCacheExactHit: false,
        targetCacheMatchedKey: "",
        buildCacheEnabled: false,
        buildCacheExactHit: false,
        buildCacheMatchedKey: "",
        cargoRegistryCacheEnabled: false,
        cargoRegistryCacheExactHit: false,
        cargoRegistryCacheMatchedKey: "",
      },
      {
        buildCache: { status: "disabled" },
        cargoRegistryCache: { status: "disabled" },
        targetCache: { status: "disabled" },
      },
    );
    assert.equal(summary.compile_cache_report.status, "missing-binary");
    assert.ok(summary.compile_cache_report.error?.includes("SOLDR_BINARY"));
    const md = mod.formatFinalCacheSummaryMarkdown(summary);
    assert.match(md, /Compile cache/);
    assert.match(md, /missing-binary/);
  } finally {
    if (previousBinary === undefined) delete process.env["SOLDR_BINARY"];
    else process.env["SOLDR_BINARY"] = previousBinary;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("compile_cache_report parses a fake soldr cache report --json output", { skip: process.platform === "win32" ? "spawnSync cannot exec a .cmd shim without shell:true; real soldr is a .exe so this only matters for the test contrivance" : false }, async () => {
  const mod = (await import("../src/post.js")) as {
    buildFinalCacheSummary: (result: any, state: any, saves: any) => any;
    formatFinalCacheSummaryMarkdown: (summary: any, mode?: string) => string;
  };
  const root = mkTmp("post-compile-cache-fake-");
  const previousBinary = process.env["SOLDR_BINARY"];
  try {
    // Write a tiny fake-soldr that prints a canned cache report JSON when
    // invoked with `cache report --json`. Unix-only test (sh hashbang
    // script). Real soldr is a .exe on Windows so production spawnSync
    // works without shell:true; the test contrivance does not.
    const fakeJson = JSON.stringify({
      schema_version: 1,
      command: "cache report",
      soldr_version: "0.7.22",
      managed_zccache_version: "1.5.0",
      session_stats_present: true,
      journal_present: true,
      last_session: { status: "ok", hits: 11, misses: 4, hit_rate: 11 / 15 },
      rollups: {
        by_extension: { rlib: { hits: 8, misses: 2, total_ms: 1200 } },
        by_tool_total_ms: { rustc: 2500, "clippy-driver": 400 },
      },
      diagnoses: [],
      notes: [],
    });
    const helperPath = path.join(root, "fake-soldr-helper.cjs");
    fs.writeFileSync(
      helperPath,
      `process.stdout.write(${JSON.stringify(fakeJson)} + '\\n');\n`,
      "utf8",
    );
    const isWindows = process.platform === "win32";
    const fakeBinary = path.join(root, isWindows ? "soldr.cmd" : "soldr");
    if (isWindows) {
      fs.writeFileSync(
        fakeBinary,
        `@echo off\r\nnode "${helperPath}"\r\n`,
        "utf8",
      );
    } else {
      fs.writeFileSync(
        fakeBinary,
        `#!/bin/sh\nexec node "${helperPath}"\n`,
        "utf8",
      );
      fs.chmodSync(fakeBinary, 0o755);
    }
    process.env["SOLDR_BINARY"] = fakeBinary;
    const result = {
      setupCache: { key: "k" },
      targetCache: { key: "k" },
      buildCache: { key: "k", path: path.join(root, "cache", "zccache") },
      cargoRegistryCache: { key: "k" },
    };
    const summary = mod.buildFinalCacheSummary(
      result,
      {
        setupCacheEnabled: false,
        setupCacheExactHit: false,
        setupCacheMatchedKey: "",
        targetCacheEnabled: false,
        targetCacheExactHit: false,
        targetCacheMatchedKey: "",
        buildCacheEnabled: false,
        buildCacheExactHit: false,
        buildCacheMatchedKey: "",
        cargoRegistryCacheEnabled: false,
        cargoRegistryCacheExactHit: false,
        cargoRegistryCacheMatchedKey: "",
      },
      {
        buildCache: { status: "disabled" },
        cargoRegistryCache: { status: "disabled" },
        targetCache: { status: "disabled" },
      },
    );
    assert.equal(summary.compile_cache_report.status, "ok");
    assert.equal(summary.compile_cache_report.soldr_version, "0.7.22");
    assert.equal(summary.compile_cache_report.managed_zccache_version, "1.5.0");
    assert.equal((summary.compile_cache_report.report as any).last_session.hits, 11);
    const md = mod.formatFinalCacheSummaryMarkdown(summary, "detailed");
    assert.match(md, /\| Hits \| 11 \|/);
    assert.match(md, /\| Misses \| 4 \|/);
    assert.match(md, /By output extension/);
    assert.match(md, /\| rlib \| 8 \| 2 \| 1200 \|/);
    assert.match(md, /By tool \(wall-clock\)/);
    assert.match(md, /\| rustc \| 2500 \|/);
  } finally {
    if (previousBinary === undefined) delete process.env["SOLDR_BINARY"];
    else process.env["SOLDR_BINARY"] = previousBinary;
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test("resolveJournalPrintRaw: default (empty) mirrors debugMode", async () => {
  const mod = (await import("../src/post.js")) as {
    resolveJournalPrintRaw: (raw: string, debug: boolean) => boolean;
  };
  assert.equal(mod.resolveJournalPrintRaw("", true), true);
  assert.equal(mod.resolveJournalPrintRaw("", false), false);
  assert.equal(mod.resolveJournalPrintRaw("   ", true), true);
});

test("resolveJournalPrintRaw: explicit true overrides debug=false", async () => {
  const mod = (await import("../src/post.js")) as {
    resolveJournalPrintRaw: (raw: string, debug: boolean) => boolean;
  };
  for (const v of ["true", "1", "on", "yes", "TRUE", "On", " Yes "]) {
    assert.equal(mod.resolveJournalPrintRaw(v, false), true, `truthy "${v}" should enable`);
  }
});

test("resolveJournalPrintRaw: explicit false overrides debug=true", async () => {
  const mod = (await import("../src/post.js")) as {
    resolveJournalPrintRaw: (raw: string, debug: boolean) => boolean;
  };
  for (const v of ["false", "0", "off", "no", "FALSE", "Off", " No "]) {
    assert.equal(mod.resolveJournalPrintRaw(v, true), false, `falsy "${v}" should disable`);
  }
});

test("resolveJournalPrintRaw: unrecognized falls back to debugMode", async () => {
  const mod = (await import("../src/post.js")) as {
    resolveJournalPrintRaw: (raw: string, debug: boolean) => boolean;
  };
  assert.equal(mod.resolveJournalPrintRaw("maybe", true), true);
  assert.equal(mod.resolveJournalPrintRaw("???", false), false);
});

test("#752 shouldSnapshotSourceMtimes skips on persistentRoot and runs on hosted build-cache", async () => {
  const mod = (await import("../src/post.js")) as {
    shouldSnapshotSourceMtimes: (opts: {
      preserveSourceMtimes: boolean;
      buildCacheEnabled: boolean;
      env?: Record<string, string | undefined>;
    }) => boolean;
  };
  assert.equal(mod.shouldSnapshotSourceMtimes({ preserveSourceMtimes: true, buildCacheEnabled: true, env: {} }), true);
  assert.equal(
    mod.shouldSnapshotSourceMtimes({
      preserveSourceMtimes: true,
      buildCacheEnabled: true,
      env: { SETUP_SOLDR_PERSISTENT_ROOT: "/opt/forge/soldr/linux-x64-u1001" },
    }),
    false,
  );
  assert.equal(mod.shouldSnapshotSourceMtimes({ preserveSourceMtimes: false, buildCacheEnabled: true, env: {} }), false);
  assert.equal(mod.shouldSnapshotSourceMtimes({ preserveSourceMtimes: true, buildCacheEnabled: false, env: {} }), false);
});

// setup-soldr#797: the remote build-cache tiers (fleet, S3) are planned by
// planBuildCacheTiers, so build-cache=false no longer skips them. main.ts
// cannot be driven through a restore in a test, so pin the wiring here.
test("#797: main and post gate the remote tiers on the tier plan, not on the Actions input", () => {
  const root = process.cwd();
  const main = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
  const post = fs.readFileSync(path.join(root, "src/post.ts"), "utf8");
  assert.ok(!/if \(!buildCacheEnabled\) return;/.test(main), "main.ts must not skip every tier on build-cache=false");
  assert.ok(/planBuildCacheTiers\(/.test(main), "main.ts must plan the tiers");
  assert.ok(!/fleetStateRaw && restoreState\.buildCacheEnabled/.test(post), "fleet publish must not need the Actions family");
  assert.ok(!/s3StateRaw && restoreState\.buildCacheEnabled/.test(post), "S3 publish must not need the Actions family");
});

// setup-soldr#796 item 1 / #819: the catalogue layer must save what it
// restores. @actions/cache hashes the path list into the entry version, so a
// bundle's paths must be a pure function of the digests its key names (the
// #316 permanent-miss bug), and a job restores its plan before its bundle.
test("#819: catalogue-cache restores plan then bundle in main and saves both in post", () => {
  const root = process.cwd();
  const main = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
  const post = fs.readFileSync(path.join(root, "src/post.ts"), "utf8");
  assert.ok(/restoreCacheSafe\(\[planFile\], planLookup\.key, planLookup\.restoreKeys/.test(main), "main.ts must restore the job's plan pointer");
  assert.ok(/restoreCacheSafe\(catalogueBundlePaths\(result\.soldrRoot, planned\), bundleKey, \[\]/.test(main), "main.ts must restore the planned bundle by its exact key");
  assert.ok(/gatedSaveCache\("catalogue-cache", catalogueBundlePaths\(soldrRoot, saveSet\), bundleKey/.test(post), "post.ts must save the bundle with the paths its digests name");
  assert.ok(/gatedSaveCache\("catalogue-cache", \[planFile\], planKey/.test(post), "post.ts must save the plan pointer");
  assert.ok(!/catalogue-v2", "parts"|shared-tools"\)\s*;?\s*paths\.push/.test(main + post), "parts and shared trees are not cached");
});

// setup-soldr#820: an exact S3 hit must reach the generation plan instead of
// skipping the archive (the old `s3State.exact ? ""` short-circuit).
test("#820: post plans S3 generations and never drops the archive on an exact hit", () => {
  const post = fs.readFileSync(path.join(process.cwd(), "src/post.ts"), "utf8");
  assert.ok(!/s3State\.exact \? ""/.test(post), "an exact S3 hit must still build an archive for a generation");
  assert.ok(/planS3BuildSave\(/.test(post), "post.ts must plan the S3 save key");
  assert.ok(/\bgenerationKey[,:]/.test(post), "post.ts must hand the generation key to the S3 save");
});

test("#547 an unfinished yank audit warns and lets the post step save caches", async () => {
  const mod = (await import("../src/post.js")) as {
    joinYankAudit: (log: (message: string) => void) => Promise<"none" | "clean" | "unknown" | "abort">;
  };
  const root = mkTmp("post-yank-unknown-");
  const resultPath = path.join(root, "result.json");
  fs.writeFileSync(resultPath, JSON.stringify({ status: "not-checked", errors: ["worker failed"] }));
  // The foreground recheck cannot finish either: no index request is made.
  const configPath = path.join(root, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    dependencies: [{ name: "private", version: "1.0.0", source: "registry+https://registry.invalid/index" }],
    requestTimeoutMs: 100, overallTimeoutMs: 100,
  }));
  const state: Record<string, string> = {
    yankAuditStarted: "true", yankAuditResultPath: resultPath, yankAuditConfigPath: configPath,
  };
  const previousExitCode = process.exitCode;
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  for (const [name, value] of Object.entries(state)) process.env[`STATE_${name}`] = value;
  try {
    // Binary chunks are the test runner's own report and must pass through.
    process.stdout.write = ((chunk: string | Uint8Array) => {
      if (typeof chunk !== "string") return write(chunk);
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    let verdict: string;
    try {
      verdict = await mod.joinYankAudit(() => undefined);
    } finally {
      process.stdout.write = write;
    }
    assert.equal(verdict, "unknown");
    assert.equal(process.exitCode, previousExitCode, "an unknown audit must not fail the job");
    assert.match(written.join(""), /::warning::yank-audit: unknown .*private 1\.0\.0: registry/);
  } finally {
    for (const name of Object.keys(state)) delete process.env[`STATE_${name}`];
    process.exitCode = previousExitCode;
  }
});

// An empty registry saved under the shared key made every later job restore
// nothing, and the key is immutable (obs-studio run 51700566673: 22 bytes).
async function runRegistryPost(
  files: string[],
  options: { unusableKey?: string; event?: string } = {},
): Promise<{ events: string[]; output: string; failed: boolean }> {
  const { run } = (await import("../src/post.js")) as { run: () => Promise<void> };
  const { setSaveCacheBackendForTest, resetSavePolicyLogForTest } = await import("../src/lib/save-policy.js");
  const { setRegistryEntryDeleterForTest } = await import("../src/lib/cargo-registry-content.js");
  const root = mkTmp("post-registry-");
  const cargoHome = path.join(root, "cargo");
  fs.mkdirSync(path.join(cargoHome, "registry"), { recursive: true });
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(cargoHome, file)), { recursive: true });
    fs.writeFileSync(path.join(cargoHome, file), "x".repeat(64));
  }
  const events: string[] = [];
  setSaveCacheBackendForTest(async (_paths, key) => { events.push(`save ${key}`); return 1; });
  setRegistryEntryDeleterForTest(async ({ keys }) => {
    events.push(`delete ${keys.join(",")}`);
    return { found: 1, deleted: 1, failed: 0 };
  });
  const env: Record<string, string> = {
    STATE_resolveResult: JSON.stringify({
      enabled: true, cargoHome,
      cargoRegistryCache: {
        enabled: true, key: "reg-key", path: path.join(cargoHome, "registry"), extraBasenames: [],
        archive: { format: "legacy-v1" },
      },
      buildCache: { path: path.join(root, "bc"), key: "b" },
      targetCache: { targetPath: path.join(root, "target"), key: "t" },
      blessedPrepareCache: {}, targetCacheCompress: "zstd", targetCacheCompressLevel: "3",
    }),
    STATE_cargoRegistryCacheEnabled: "true",
    STATE_cargoRegistryCacheUnusableKey: options.unusableKey ?? "",
    "INPUT_SAVE-CACHE": "true",
    "INPUT_JOB-STATUS": "success",
    GITHUB_EVENT_NAME: options.event ?? "push",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_TOKEN: "t",
  };
  const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  const previousExitCode = process.exitCode;
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  resetSavePolicyLogForTest();
  Object.assign(process.env, env);
  try {
    // Binary chunks are the test runner's own report and must pass through.
    process.stdout.write = ((chunk: string | Uint8Array) => {
      if (typeof chunk !== "string") return write(chunk);
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    // The minimal state stops the post step in its final summary, after every save.
    await run().catch(() => undefined);
  } finally {
    process.stdout.write = write;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    setSaveCacheBackendForTest(null);
    setRegistryEntryDeleterForTest(null);
    resetSavePolicyLogForTest();
  }
  const failed = process.exitCode !== previousExitCode;
  process.exitCode = previousExitCode;
  return { events, output: written.join(""), failed };
}

const CRATE = "registry/cache/index.crates.io-1/serde-1.0.0.crate";

test("an empty cargo registry is never saved under the shared key", async () => {
  for (const files of [[], ["registry/CACHEDIR.TAG"], ["registry/index/index.crates.io-1/config.json"]]) {
    const { events, output } = await runRegistryPost(files);
    assert.deepEqual(events, [], `${files.join()}\n${output}`);
  }
});

test("a project with no registry dependencies neither fails nor warns", async () => {
  const { output, failed } = await runRegistryPost([]);
  assert.equal(failed, false, output);
  assert.match(output, /cargo-registry-cache: save skipped: no crate or git source/);
  assert.doesNotMatch(output, /::(warning|error)[^\n]*cargo-registry/);
});

test("a trusted run replaces an entry that restored nothing", async () => {
  const trusted = await runRegistryPost([CRATE], { unusableKey: "reg-key" });
  assert.deepEqual(trusted.events, ["delete reg-key", "save reg-key"], trusted.output);
  // Only the exact key blocks a save, and a pull request run deletes nothing.
  assert.deepEqual((await runRegistryPost([CRATE], { unusableKey: "older-key" })).events, ["save reg-key"]);
  assert.deepEqual((await runRegistryPost([CRATE], { unusableKey: "reg-key", event: "pull_request" })).events, ["save reg-key"]);
  assert.deepEqual((await runRegistryPost([], { unusableKey: "reg-key" })).events, [], "nothing to replace it with");
});

test("a restored entry holding no crate source is recognised", async () => {
  const { cargoRegistryHasContent } = await import("../src/lib/cargo-registry-content.js");
  const home = mkTmp("registry-content-");
  assert.equal(await cargoRegistryHasContent(home), false);
  fs.mkdirSync(path.join(home, "registry", "cache", "index.crates.io-1"), { recursive: true });
  assert.equal(await cargoRegistryHasContent(home), false);
  for (const file of [CRATE, "registry/src/i/serde-1.0.0/Cargo.toml", "git/db/dep-1/HEAD"]) {
    const only = mkTmp("registry-content-one-");
    fs.mkdirSync(path.dirname(path.join(only, file)), { recursive: true });
    fs.writeFileSync(path.join(only, file), "x");
    assert.equal(await cargoRegistryHasContent(only), true, file);
  }
});

test("main records a restored empty registry entry for replacement", async () => {
  const { restoreCargoRegistryArchive, planCargoRegistryArchive } = await import("../src/lib/cargo-registry-archive.js");
  const { cargoRegistryHasContent } = await import("../src/lib/cargo-registry-content.js");
  const { compressCache } = await import("../src/lib/cache-compress.js");
  // Build the entry the old code saved: an archive of a registry with no files.
  const root = mkTmp("registry-empty-restore-");
  const cargoHome = path.join(root, "cargo");
  fs.mkdirSync(path.join(cargoHome, "registry"), { recursive: true });
  const plan = planCargoRegistryArchive({ format: "legacy-v1", cargoHome, runnerTemp: root });
  await compressCache({ cacheDir: path.join(cargoHome, "registry"), codec: "zstd", level: "3", log: () => undefined });
  assert.ok(fs.statSync(plan.registryArchivePath).size < 64);
  const restored = await restoreCargoRegistryArchive({
    plan, cargoHome, soldrPath: "", soldrVersion: "0.0.0", cacheKey: "reg-key", env: {},
  });
  assert.equal(restored.restoredFiles, 0);
  assert.equal(await cargoRegistryHasContent(cargoHome), false);
  const main = fs.readFileSync(path.join(process.cwd(), "src", "main.ts"), "utf8");
  assert.ok(main.includes("core.saveState(UNUSABLE_REGISTRY_STATE, matched);"));
});

test("post excludes stale workspace reports and archived sessions on a persistent runner (soldr#5892)", async () => {
  const { buildFinalCacheSummary, selectJobCacheReport } = await import("../src/post.js");
  const root = mkTmp("post-stale-cache-");
  const original = process.env["STATE_buildCacheBaselineMs"];
  try {
    process.env["STATE_buildCacheBaselineMs"] = String(Date.now() - 10000);
    const stats = { status: "ok", hits: 0, misses: 795, hit_rate: 0 };
    const write = (dir: string, misses: number, stale = false): void => {
      const file = path.join(root, "logs", dir, "last-session-stats.json");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ ...stats, misses }));
      if (stale) fs.utimesSync(file, 1000, 1000);
    };
    write("archive/restored", 6, true);
    write("archive/build", 255);
    write("archive/test", 795);
    write("", 795);
    const layer = { key: "k" };
    const summary = buildFinalCacheSummary(
      { setupCache: layer, targetCache: layer, cargoRegistryCache: layer, buildCache: { ...layer, path: root } } as Parameters<typeof buildFinalCacheSummary>[0],
      { setupCacheMatchedKey: "", targetCacheMatchedKey: "", cargoRegistryCacheMatchedKey: "", buildCacheMatchedKey: "" } as Parameters<typeof buildFinalCacheSummary>[1],
      { buildCache: { status: "disabled" }, cargoRegistryCache: { status: "disabled" }, targetCache: { status: "disabled" } },
    );
    const baseline = Number(process.env["STATE_buildCacheBaselineMs"]);
    const stale = {
      status: "ok" as const,
      report: {
        stats_written_at: baseline - 1,
        last_session: { hits: 268, misses: 6, hit_rate: 268 / 274 },
        diagnoses: ["obsolete"],
      },
    };
    const direct = summary.zccache_session;
    const selected = selectJobCacheReport(stale, direct, baseline);
    assert.deepEqual(selected.report?.last_session, stats);
    assert.deepEqual(selected.report?.diagnoses, []);
    assert.equal(selected.report?.session_source, "job-stats");
    assert.equal(selectJobCacheReport(stale, direct, undefined), stale);
    assert.equal(selectJobCacheReport(stale, direct, baseline - 1), stale);
    fs.utimesSync(direct.stats_path, 1000, 1000);
    assert.equal(selectJobCacheReport(stale, direct, baseline).report?.last_session, null);
    assert.equal(summary.multi_session_rollup.totalMisses, 1050);
    assert.equal(summary.multi_session_rollup.sessionCount, 2);
    assert.equal(summary.multi_session_rollup.overallHitRate, 0);
  } finally {
    if (original === undefined) delete process.env["STATE_buildCacheBaselineMs"];
    else process.env["STATE_buildCacheBaselineMs"] = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
