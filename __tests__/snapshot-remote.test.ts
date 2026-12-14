import { test } from "node:test";
import { OptionalAttemptBudget } from "../src/lib/optional-attempt.js";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { readRawInputs } from "../src/lib/raw-inputs.js";
import {
  SNAPSHOT_KEY_PREFIX,
  buildSnapshotCaptureArgv,
  buildSnapshotRestoreArgv,
  decideSnapshotCapture,
  isForgeNodeEnv,
  isSnapshotHit,
  parseSnapshotMode,
  planPostSnapshotLegacyLayers,
  redactSnapshotRemoteUrl,
  resolveSnapshotRemoteConfig,
  runSnapshotRemoteCapture,
  runSnapshotRemoteRestore,
  type SnapshotExecResult,
} from "../src/lib/snapshot-remote.js";

const REPO_ROOT = process.cwd();

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeEventPayload(dir: string, payload: unknown): string {
  const eventPath = path.join(dir, "event.json");
  fs.writeFileSync(eventPath, JSON.stringify(payload), "utf8");
  return eventPath;
}

// ---- 1. Forge-ci-first auto-enable vs hosted-runner fallback ----

test("forge-ci-first: auto-discovers FORGE_SNAPSHOT_REMOTE when FORGE_CACHE_MODE=node", () => {
  const cfg = resolveSnapshotRemoteConfig({
    snapshotRemote: "",
    snapshotRestore: "auto",
    snapshotCapture: "auto",
    cacheEnabled: true,
    soldrEnabled: true,
    env: {
      FORGE_CACHE_MODE: "node",
      FORGE_SNAPSHOT_REMOTE: "https://cache.forge-ci.internal/snapshots",
      SOLDR_SNAPSHOT_REMOTE_TOKEN: "tok-secret-123",
    },
  });
  assert.equal(isForgeNodeEnv({ FORGE_CACHE_MODE: "node" }), true);
  assert.equal(cfg.remoteUrl, "https://cache.forge-ci.internal/snapshots");
  assert.equal(cfg.source, "forge-env");
  assert.equal(cfg.restoreEnabled, true);
  assert.equal(cfg.captureMode, "auto");
  assert.equal(cfg.token, "tok-secret-123");
});

test("forge-ci-first: auto-discovers FORGE_SNAPSHOT_DIR as file:// when FORGE_CACHE_MODE=node", () => {
  const cfg = resolveSnapshotRemoteConfig({
    snapshotRemote: "",
    snapshotRestore: "auto",
    snapshotCapture: "auto",
    cacheEnabled: true,
    soldrEnabled: true,
    env: {
      FORGE_CACHE_MODE: "node",
      FORGE_SNAPSHOT_DIR: "/var/cache/forge/snapshots",
    },
  });
  assert.equal(cfg.remoteUrl, "file:///var/cache/forge/snapshots");
  assert.equal(cfg.source, "forge-env");
  assert.equal(cfg.restoreEnabled, true);
});

test("hosted-runner fallback: stays disabled when FORGE_CACHE_MODE is absent or hosted", () => {
  const plainHosted = resolveSnapshotRemoteConfig({
    snapshotRemote: "",
    snapshotRestore: "auto",
    snapshotCapture: "auto",
    cacheEnabled: true,
    soldrEnabled: true,
    env: {},
  });
  assert.equal(plainHosted.remoteUrl, "");
  assert.equal(plainHosted.restoreEnabled, false);
  assert.equal(plainHosted.source, "none");

  const hostedWithStaleEnv = resolveSnapshotRemoteConfig({
    snapshotRemote: "",
    snapshotRestore: "auto",
    snapshotCapture: "auto",
    cacheEnabled: true,
    soldrEnabled: true,
    env: {
      FORGE_CACHE_MODE: "hosted",
      FORGE_SNAPSHOT_REMOTE: "https://cache.forge-ci.internal/snapshots",
    },
  });
  assert.equal(hostedWithStaleEnv.remoteUrl, "");
  assert.equal(hostedWithStaleEnv.restoreEnabled, false);
  assert.match(hostedWithStaleEnv.disabledReason, /hosted|no snapshot remote/i);
});

test("explicit snapshot-remote input activates restore on hosted runner unless snapshot-restore=false", () => {
  const active = resolveSnapshotRemoteConfig({
    snapshotRemote: "https://mirror.example.com/snapshots",
    snapshotRestore: "auto",
    snapshotCapture: "auto",
    cacheEnabled: true,
    soldrEnabled: true,
    env: {},
  });
  assert.equal(active.remoteUrl, "https://mirror.example.com/snapshots");
  assert.equal(active.source, "input");
  assert.equal(active.restoreEnabled, true);

  const optedOut = resolveSnapshotRemoteConfig({
    snapshotRemote: "https://mirror.example.com/snapshots",
    snapshotRestore: "false",
    snapshotCapture: "auto",
    cacheEnabled: true,
    soldrEnabled: true,
    env: { FORGE_CACHE_MODE: "node" },
  });
  assert.equal(optedOut.restoreEnabled, false);
  assert.match(optedOut.disabledReason, /snapshot-restore=false/);
});

test("umbrella cache=false or enable=false disables snapshot remote completely", () => {
  const noCache = resolveSnapshotRemoteConfig({
    snapshotRemote: "https://mirror.example.com/snapshots",
    snapshotRestore: "true",
    snapshotCapture: "true",
    cacheEnabled: false,
    soldrEnabled: true,
    env: { FORGE_CACHE_MODE: "node" },
  });
  assert.equal(noCache.restoreEnabled, false);

  const noSoldr = resolveSnapshotRemoteConfig({
    snapshotRemote: "https://mirror.example.com/snapshots",
    snapshotRestore: "true",
    snapshotCapture: "true",
    cacheEnabled: true,
    soldrEnabled: false,
    env: { FORGE_CACHE_MODE: "node" },
  });
  assert.equal(noSoldr.restoreEnabled, false);
});

test("invalid remote URL scheme degrades cleanly without throwing and redacts embedded credentials", () => {
  const warnings: string[] = [];
  const invalid = resolveSnapshotRemoteConfig({
    snapshotRemote: "ftp://bad.example.com/snapshots",
    snapshotRestore: "auto",
    snapshotCapture: "auto",
    cacheEnabled: true,
    soldrEnabled: true,
    env: {},
    warn: (m) => warnings.push(m),
  });
  assert.equal(invalid.remoteUrl, "");
  assert.equal(invalid.restoreEnabled, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /unsupported/i);

  assert.equal(
    redactSnapshotRemoteUrl("https://ci-user:super-secret@mirror.example.com/snap"),
    "https://***@mirror.example.com/snap",
  );
  assert.equal(
    redactSnapshotRemoteUrl("file:///var/cache/snapshots"),
    "file:///var/cache/snapshots",
  );
});

test("parseSnapshotMode parses auto/true/false aliases and rejects garbage", () => {
  assert.equal(parseSnapshotMode("", "snapshot-restore"), "auto");
  assert.equal(parseSnapshotMode("auto", "snapshot-restore"), "auto");
  assert.equal(parseSnapshotMode("true", "snapshot-restore"), "true");
  assert.equal(parseSnapshotMode("yes", "snapshot-restore"), "true");
  assert.equal(parseSnapshotMode("false", "snapshot-restore"), "false");
  assert.equal(parseSnapshotMode("off", "snapshot-restore"), "false");
  assert.throws(() => parseSnapshotMode("bogus", "snapshot-restore"), /snapshot-restore must be one of/);
});

// ---- 2. Pre-build restore argv construction & graceful miss/error handling ----

test("buildSnapshotRestoreArgv builds exact soldr cache snapshot restore --remote <url> --json argv", () => {
  assert.deepEqual(
    buildSnapshotRestoreArgv("https://cache.forge-ci.internal/snapshots"),
    ["cache", "snapshot", "restore", "--remote", "https://cache.forge-ci.internal/snapshots", "--json"],
  );
});

test("runSnapshotRemoteRestore: hit passes token env, masks secret, returns structured telemetry, short-circuits legacy build cache", async () => {
  const seenCalls: Array<{ bin: string; argv: string[]; env: NodeJS.ProcessEnv; cwd: string }> = [];
  const secrets: string[] = [];
  const logs: string[] = [];

  const result = await runSnapshotRemoteRestore({
    soldrPath: "/usr/local/bin/soldr",
    remoteUrl: "https://cache.forge-ci.internal/snapshots",
    workspace: "/work/repo",
    env: {
      PATH: "/usr/bin",
      SOLDR_SNAPSHOT_REMOTE_TOKEN: "ghs_secret_snapshot_token",
    },
    setSecret: (s) => secrets.push(s),
    log: (m) => logs.push(m),
    execSoldr: async (bin, argv, opts): Promise<SnapshotExecResult> => {
      seenCalls.push({ bin, argv, env: opts.env, cwd: opts.cwd });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          schema_version: 1,
          action: "restore",
          key_id: "snap-abc123def456",
          compat_key: "x86_64-linux-rustc-1.98.1",
          match_kind: "remote_dep",
          ancestor_distance: 2,
          zccache_seed: "imported",
          files_materialized: 420,
          files_reflinked: 418,
          files_copied: 2,
          elapsed_ms: 87,
        }),
        stderr: "",
      };
    },
  });

  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0]!.bin, "/usr/local/bin/soldr");
  assert.deepEqual(seenCalls[0]!.argv, [
    "cache",
    "snapshot",
    "restore",
    "--remote",
    "https://cache.forge-ci.internal/snapshots",
    "--json",
  ]);
  assert.equal(seenCalls[0]!.cwd, "/work/repo");
  assert.equal(seenCalls[0]!.env["SOLDR_SNAPSHOT_REMOTE_TOKEN"], "ghs_secret_snapshot_token");
  assert.deepEqual(secrets, ["ghs_secret_snapshot_token"]);
  assert.equal(logs.some((l) => l.includes("ghs_secret_snapshot_token")), false);

  assert.equal(result.attempted, true);
  assert.equal(result.hit, true);
  assert.equal(result.status, "hit");
  assert.equal(result.keyId, "snap-abc123def456");
  assert.equal(result.matchedKey, `${SNAPSHOT_KEY_PREFIX}snap-abc123def456`);
  assert.equal(isSnapshotHit(result.matchedKey), true);
  assert.equal(result.matchKind, "remote_dep");
  assert.equal(result.ancestorDistance, 2);
  assert.equal(result.filesMaterialized, 420);
  assert.equal(result.filesReflinked, 418);
  assert.equal(result.filesCopied, 2);
  assert.equal(result.degraded, false);

  const plan = planPostSnapshotLegacyLayers(result.hit, {
    fleetCache: true,
    s3Cache: true,
    actionsBuildCache: true,
  });
  assert.equal(plan.shortCircuited, true);
  assert.equal(plan.runFleetBuildCache, false);
  assert.equal(plan.runS3BuildCache, false);
  assert.equal(plan.runActionsBuildCache, false);
});

test("runSnapshotRemoteRestore: cache miss (key_id=null) returns non-fatal miss and preserves legacy fallback", async () => {
  const result = await runSnapshotRemoteRestore({
    soldrPath: "/usr/local/bin/soldr",
    remoteUrl: "https://cache.forge-ci.internal/snapshots",
    workspace: "/work/repo",
    env: {},
    log: () => {},
    execSoldr: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        schema_version: 1,
        action: "restore",
        key_id: null,
        compat_key: "x86_64-linux-rustc-1.98.1",
        match_kind: null,
        ancestor_distance: null,
        zccache_seed: "miss",
        files_materialized: 0,
        files_reflinked: 0,
        files_copied: 0,
        elapsed_ms: 14,
      }),
      stderr: "",
    }),
  });

  assert.equal(result.attempted, true);
  assert.equal(result.hit, false);
  assert.equal(result.status, "miss");
  assert.equal(result.matchedKey, "");
  assert.equal(result.degraded, false);

  const plan = planPostSnapshotLegacyLayers(result.hit, {
    fleetCache: true,
    s3Cache: true,
    actionsBuildCache: true,
  });
  assert.equal(plan.shortCircuited, false);
  assert.equal(plan.runFleetBuildCache, true);
  assert.equal(plan.runS3BuildCache, true);
  assert.equal(plan.runActionsBuildCache, true);
});

test("runSnapshotRemoteRestore: unreachable remote or non-zero exit degrades gracefully without throwing", async () => {
  const warnings: string[] = [];
  const netFail = await runSnapshotRemoteRestore({
    soldrPath: "/usr/local/bin/soldr",
    remoteUrl: "https://unreachable.forge-ci.internal/snapshots",
    workspace: "/work/repo",
    env: {},
    log: () => {},
    warn: (m) => warnings.push(m),
    execSoldr: async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "error: GET https://unreachable.forge-ci.internal/snapshots/latest/abc.json failed: ECONNREFUSED",
    }),
  });
  assert.equal(netFail.attempted, true);
  assert.equal(netFail.hit, false);
  assert.equal(netFail.status, "error");
  assert.equal(netFail.degraded, true);
  assert.match(netFail.reason, /ECONNREFUSED|exit 1/i);
  assert.ok(warnings.length >= 1);

  const thrown = await runSnapshotRemoteRestore({
    soldrPath: "/usr/local/bin/soldr",
    remoteUrl: "https://unreachable.forge-ci.internal/snapshots",
    workspace: "/work/repo",
    env: {},
    log: () => {},
    warn: () => {},
    execSoldr: async () => {
      throw new Error("spawn ENOENT");
    },
  });
  assert.equal(thrown.attempted, true);
  assert.equal(thrown.hit, false);
  assert.equal(thrown.status, "error");
  assert.equal(thrown.degraded, true);
  assert.match(thrown.reason, /spawn ENOENT/);
});

// ---- 3. Post-build capture argv construction, gating (main/canary only, skipped on fork/PR), & non-fatal fallback ----

test("buildSnapshotCaptureArgv builds exact soldr cache snapshot capture --remote <url> --json argv", () => {
  assert.deepEqual(
    buildSnapshotCaptureArgv("https://cache.forge-ci.internal/snapshots"),
    ["cache", "snapshot", "capture", "--remote", "https://cache.forge-ci.internal/snapshots", "--json"],
  );
});

test("decideSnapshotCapture: allows main/default branch and canary branches on writable runner when build succeeded", () => {
  const tmp = mkTmp("snap-gate-");
  try {
    const eventPath = writeEventPayload(tmp, { repository: { default_branch: "main" } });

    const onMain = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.forge-ci.internal/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: true,
      env: {
        FORGE_CACHE_MODE: "node",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_PATH: eventPath,
      },
    });
    assert.equal(onMain.capture, true, onMain.reason);

    const onCanary = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.forge-ci.internal/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: true,
      env: {
        FORGE_CACHE_MODE: "node",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/canary",
        GITHUB_EVENT_PATH: eventPath,
      },
    });
    assert.equal(onCanary.capture, true, onCanary.reason);

    const onCanarySub = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.forge-ci.internal/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: true,
      env: {
        FORGE_CACHE_MODE: "node",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/canary/nightly-2026",
        GITHUB_EVENT_PATH: eventPath,
      },
    });
    assert.equal(onCanarySub.capture, true, onCanarySub.reason);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("decideSnapshotCapture: skips on pull_request, fork PR, feature branch, failed build, and read-only runners", () => {
  const tmp = mkTmp("snap-gate-skip-");
  try {
    const forkEventPath = writeEventPayload(tmp, {
      repository: { default_branch: "main", full_name: "forge-ci/soldr" },
      pull_request: {
        head: { repo: { fork: true, full_name: "contributor/soldr" } },
        base: { repo: { full_name: "forge-ci/soldr" } },
      },
    });
    const mainEventPath = writeEventPayload(tmp, { repository: { default_branch: "main" } });

    const onPr = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.forge-ci.internal/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: true,
      env: {
        FORGE_CACHE_MODE: "node",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REF: "refs/pull/42/merge",
        GITHUB_EVENT_PATH: forkEventPath,
      },
    });
    assert.equal(onPr.capture, false);
    assert.match(onPr.reason, /pull_request|fork/i);

    const onForkPrTarget = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.forge-ci.internal/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: true,
      env: {
        FORGE_CACHE_MODE: "node",
        GITHUB_EVENT_NAME: "pull_request_target",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_PATH: forkEventPath,
      },
    });
    assert.equal(onForkPrTarget.capture, false);
    assert.match(onForkPrTarget.reason, /fork|pull_request/i);

    const onFeatureBranch = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.forge-ci.internal/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: true,
      env: {
        FORGE_CACHE_MODE: "node",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/feat/my-branch",
        GITHUB_EVENT_PATH: mainEventPath,
      },
    });
    assert.equal(onFeatureBranch.capture, false);
    assert.match(onFeatureBranch.reason, /not main|canary|default/i);

    const onFailedJob = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.forge-ci.internal/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: false,
      env: {
        FORGE_CACHE_MODE: "node",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_PATH: mainEventPath,
      },
    });
    assert.equal(onFailedJob.capture, false);
    assert.match(onFailedJob.reason, /succeed|failed/i);

    const onReadOnlyRunner = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.forge-ci.internal/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: true,
      env: {
        FORGE_CACHE_MODE: "node",
        FORGE_SNAPSHOT_READONLY: "1",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_PATH: mainEventPath,
      },
    });
    assert.equal(onReadOnlyRunner.capture, false);
    assert.match(onReadOnlyRunner.reason, /read-only/i);

    const hostedNoToken = decideSnapshotCapture({
      mode: "auto",
      remoteUrl: "https://cache.example.com/snapshots",
      cacheEnabled: true,
      soldrEnabled: true,
      jobSucceeded: true,
      env: {
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_PATH: mainEventPath,
      },
    });
    assert.equal(hostedNoToken.capture, false);
    assert.match(hostedNoToken.reason, /write access|token/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("runSnapshotRemoteCapture: invokes soldr cache snapshot capture --remote <url> --json and degrades cleanly on error", async () => {
  const seen: Array<{ argv: string[]; token: string | undefined }> = [];
  const ok = await runSnapshotRemoteCapture({
    soldrPath: "/usr/local/bin/soldr",
    remoteUrl: "https://cache.forge-ci.internal/snapshots",
    workspace: "/work/repo",
    env: { SOLDR_SNAPSHOT_REMOTE_TOKEN: "tok-write-999" },
    log: () => {},
    execSoldr: async (_bin, argv, opts) => {
      seen.push({ argv, token: opts.env["SOLDR_SNAPSHOT_REMOTE_TOKEN"] });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          schema_version: 1,
          action: "capture",
          key_id: "snap-new-999",
          compat_key: "x86_64-linux-rustc-1.98.1",
          remote_url: "https://cache.forge-ci.internal/snapshots/archives/snap-new-999.tar.zst",
          archive_bytes: 12_345_678,
          base_bytes: 45_000_000,
          zccache_entries: 312,
          zccache_outputs: 624,
          elapsed_ms: 215,
        }),
        stderr: "",
      };
    },
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.argv, [
    "cache",
    "snapshot",
    "capture",
    "--remote",
    "https://cache.forge-ci.internal/snapshots",
    "--json",
  ]);
  assert.equal(seen[0]!.token, "tok-write-999");
  assert.equal(ok.captured, true);
  assert.equal(ok.status, "captured");
  assert.equal(ok.keyId, "snap-new-999");
  assert.equal(ok.archiveBytes, 12_345_678);

  const fail = await runSnapshotRemoteCapture({
    soldrPath: "/usr/local/bin/soldr",
    remoteUrl: "https://cache.forge-ci.internal/snapshots",
    workspace: "/work/repo",
    env: {},
    log: () => {},
    warn: () => {},
    execSoldr: async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "POST returned HTTP 403 Forbidden",
    }),
  });
  assert.equal(fail.captured, false);
  assert.equal(fail.status, "error");
  assert.equal(fail.degraded, true);
  assert.match(fail.reason, /403|exit 1/);
});

// ---- 4. action.yml & RawInputs input wiring ----

test("action.yml declares snapshot-remote, snapshot-restore, snapshot-capture inputs and snapshot outputs", () => {
  const yml = fs.readFileSync(path.join(REPO_ROOT, "action.yml"), "utf8");
  for (const inputName of ["snapshot-remote:", "snapshot-restore:", "snapshot-capture:"]) {
    assert.ok(yml.includes(`  ${inputName}`), `action.yml must declare input ${inputName}`);
  }
  for (const outputName of [
    "snapshot-remote:",
    "snapshot-restore-status:",
    "snapshot-restore-hit:",
    "snapshot-restore-key:",
    "snapshot-restore-json:",
  ]) {
    assert.ok(yml.includes(`  ${outputName}`), `action.yml must declare output ${outputName}`);
  }
});

test("readRawInputs round-trips snapshot-remote, snapshot-restore, and snapshot-capture", () => {
  const kebab = readRawInputs({
    "INPUT_SNAPSHOT-REMOTE": "https://cache.forge-ci.internal/snapshots",
    "INPUT_SNAPSHOT-RESTORE": "true",
    "INPUT_SNAPSHOT-CAPTURE": "false",
  });
  assert.equal(kebab.snapshotRemote, "https://cache.forge-ci.internal/snapshots");
  assert.equal(kebab.snapshotRestore, "true");
  assert.equal(kebab.snapshotCapture, "false");

  const snake = readRawInputs({
    INPUT_SNAPSHOT_REMOTE: "file:///var/cache/snapshots",
    INPUT_SNAPSHOT_RESTORE: "auto",
    INPUT_SNAPSHOT_CAPTURE: "auto",
  });
  assert.equal(snake.snapshotRemote, "file:///var/cache/snapshots");
  assert.equal(snake.snapshotRestore, "auto");
  assert.equal(snake.snapshotCapture, "auto");
});


test("snapshot restore uses the shared deadline and falls back when the process stalls", async () => {
  const budget = new OptionalAttemptBudget(200, 200);
  const result = await runSnapshotRemoteRestore({
    soldrPath: "unused",
    workspace: ".",
    remoteUrl: "https://cache.test/snapshot",
    budget,
    log: () => {},
    execSoldr: async (_exe, _args, { signal, timeoutMs }) => {
      assert.ok(timeoutMs > 0 && timeoutMs <= 200);
      assert.ok(signal);
      return new Promise((_, reject) => {
        const guard = setTimeout(() => reject(new Error("test guard reached")), 2000);
        signal.addEventListener("abort", () => {
          clearTimeout(guard);
          reject(signal.reason);
        }, { once: true });
      });
    },
  });
  assert.equal(result.status, "error");
  assert.equal(result.degraded, true);
  assert.match(result.reason, /optional backend timed out/);
});
