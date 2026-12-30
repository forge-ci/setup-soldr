// setup-soldr#847: verdicts must travel between runner slots and runner kinds,
// and only trusted runs may publish them.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import githubUtils from "@actions/github/lib/utils.js";
import * as cacheUtils from "@actions/cache/lib/internal/cacheUtils.js";
import { CompressionMethod } from "@actions/cache/lib/internal/constants.js";
import { createTar, extractTar } from "@actions/cache/lib/internal/tar.js";

import { manifestScope, VERDICT_DIR_ENV, jobVerdictDir } from "../src/lib/verdict-cache.js";
import { verdictAfterInstall, verdictPost, verdictPreflight } from "../src/lib/verdict-setup.js";
import { allowVerdictSave, resetSavePolicyLogForTest, setSaveCacheBackendForTest } from "../src/lib/save-policy.js";

const originalCwd = process.cwd();
const originalEnv = { ...process.env };
afterEach(() => {
  process.chdir(originalCwd);
  for (const name of Object.keys(process.env)) if (!(name in originalEnv)) delete process.env[name];
  Object.assign(process.env, originalEnv);
  setSaveCacheBackendForTest(null);
  resetSavePolicyLogForTest();
});

const KEY = "soldr-verdict-v1-clippy-ws-abc";

/** An Actions cache: entries match on key prefix AND version; archives are real tars. */
class FakeCache {
  entries: { key: string; version: string; dir: string }[] = [];
  async save(paths: string[], key: string): Promise<number> {
    const files = await cacheUtils.resolvePaths(paths);
    assert.ok(files.length > 0, `nothing to save for ${key}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verdict-blob-"));
    await createTar(dir, files, CompressionMethod.Gzip);
    this.entries.unshift({ key, version: cacheUtils.getCacheVersion(paths, CompressionMethod.Gzip), dir });
    return this.entries.length;
  }
  async restore(paths: string[], key: string, restoreKeys: string[] = []): Promise<string | undefined> {
    const version = cacheUtils.getCacheVersion(paths, CompressionMethod.Gzip);
    for (const wanted of [key, ...restoreKeys]) {
      const entry = this.entries.find((e) => e.version === version && e.key.startsWith(wanted));
      if (!entry) continue;
      await extractTar(path.join(entry.dir, cacheUtils.getCacheFileName(CompressionMethod.Gzip)), CompressionMethod.Gzip);
      return entry.key;
    }
    return undefined;
  }
}

interface Runner {
  temp: string;
  envFile: string;
  workspace: string;
  soldr: string;
  paths: { root: string; records: string; spool: string; seen: string };
  enter: () => void;
}

/** One runner: its own temp, soldr root and checkout, at a depth of its own. */
function runner(name: string, depth: string, environment: string, sharedSoldrRoot?: string): Runner {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `runner-${name}-`)));
  const temp = path.join(base, depth, "_temp");
  const workspace = path.join(base, depth, "repo", "repo");
  const root = sharedSoldrRoot ? path.join(sharedSoldrRoot, "verdicts") : path.join(temp, "setup-soldr-soldr", "verdicts");
  const paths = {
    root,
    records: path.join(root, "records"),
    spool: path.join(root, "spool"),
    seen: path.join(root, "seen.jsonl"),
  };
  for (const dir of [workspace, paths.records, paths.spool]) fs.mkdirSync(dir, { recursive: true });
  const soldr = path.join(base, "soldr");
  fs.writeFileSync(
    soldr,
    `#!/bin/sh\n` +
      `vroot="\${SOLDR_VERDICT_DIR:-${root}}"\n` +
      `if [ "$2" = paths ]; then ` +
      `printf '{"root":"%s","records":"%s/records","spool":"%s/spool","seen":"%s/seen.jsonl"}\\n' "$vroot" "$vroot" "$vroot" "$vroot"; ` +
      `else [ -s "$4" ] && echo '{"tool":"clippy","key":"${KEY}"}'; fi\n`,
    { mode: 0o755 },
  );
  const state = path.join(base, "state");
  fs.writeFileSync(state, "");
  const envFile = path.join(base, "env");
  fs.writeFileSync(envFile, "");
  const event = path.join(base, "event.json");
  fs.writeFileSync(event, JSON.stringify({ repository: { default_branch: "main" } }));
  const enter = (): void => {
    process.chdir(workspace);
    Object.assign(process.env, {
      GITHUB_WORKSPACE: workspace,
      RUNNER_TEMP: temp,
      RUNNER_ENVIRONMENT: environment,
      GITHUB_STATE: state,
      GITHUB_ENV: envFile,
      GITHUB_EVENT_PATH: event,
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_RUN_ID: "7",
      GITHUB_RUN_ATTEMPT: "1",
    });
    for (const n of ["ACT", "GITHUB_TOKEN", "INPUT_TOKEN", "INPUT_SAVE-CACHE", "INPUT_SAVE-CACHE-REMOTE", "INPUT_JOB-STATUS", "INPUT_SAVE-ON-FAILURE", "SOLDR_VERDICT_DIR"]) {
      delete process.env[n];
    }
  };
  return { temp, envFile, workspace, soldr, paths, enter };
}

async function publishFrom(cache: FakeCache, from: Runner): Promise<void> {
  from.enter();
  setSaveCacheBackendForTest((p, k) => cache.save(p, k));
  fs.writeFileSync(path.join(from.paths.records, `${KEY}.json`), '{"v":1}');
  fs.writeFileSync(path.join(from.paths.spool, `${KEY}.json`), '{"v":1}');
  fs.writeFileSync(from.paths.seen, '{"tool":"clippy"}\n');
  process.env["STATE_verdictMode"] = "auto";
  process.env["STATE_verdictPaths"] = JSON.stringify(from.paths);
  await verdictPost({ log: () => undefined });
}

async function readAt(
  cache: FakeCache,
  at: Runner,
): Promise<{ lazy: boolean; log: string; paths: { root: string; records: string; spool: string; seen: string } | null }> {
  at.enter();
  const lines: string[] = [];
  const result = await verdictPreflight({
    mode: "auto",
    enabled: true,
    shimsEnabled: true,
    workspace: at.workspace,
    soldrPath: at.soldr,
    runnerTemp: at.temp,
    installSoldr: async () => undefined,
    log: (m) => lines.push(m),
    restore: (p, k, r) => cache.restore(p, k, r),
  });
  return { lazy: result.lazy, log: lines.join("\n"), paths: result.paths };
}

const posix = { skip: process.platform === "win32" ? "uses a shell script as soldr" : false };

for (const [name, depth, environment] of [
  ["another Dell slot", "slots/s3/_work", "self-hosted"],
  ["a hosted runner", "home/runner/work/deeper/_work", "github-hosted"],
] as const) {
  test(`#847 a verdict published on one slot is restored on ${name}`, posix, async () => {
    const cache = new FakeCache();
    const publisher = runner("s2", "slots/s2/_work", "self-hosted");
    await publishFrom(cache, publisher);
    assert.equal(cache.entries.length, 2, "one record and one manifest");
    assert.deepEqual(fs.readdirSync(publisher.workspace), [], "the checkout is left clean");

    const reader = runner("reader", depth, environment);
    const { lazy, log, paths } = await readAt(cache, reader);
    assert.equal(lazy, true, log);
    assert.ok(paths, "preflight returned verdict paths");
    assert.equal(fs.readFileSync(path.join(paths.records, `${KEY}.json`), "utf8"), '{"v":1}');
    assert.deepEqual(fs.readdirSync(reader.workspace), [], "the checkout is left clean");
  });
}

test("#847 a checkout behind a symlink still shares verdicts (#826)", posix, async () => {
  const cache = new FakeCache();
  const publisher = runner("link", "slots/s2/_work", "self-hosted");
  const target = path.join(path.dirname(publisher.temp), "elsewhere", "very", "deep", "tree");
  fs.mkdirSync(target, { recursive: true });
  fs.rmdirSync(publisher.workspace);
  fs.symlinkSync(target, publisher.workspace);
  await publishFrom(cache, publisher);
  assert.equal(process.env["GITHUB_WORKSPACE"], publisher.workspace, "the workspace variable is put back");
  assert.equal((await readAt(cache, runner("plain", "work", "self-hosted"))).lazy, true);
  const again = await readAt(cache, publisher);
  assert.equal(again.lazy, true, again.log);
  assert.deepEqual(fs.readdirSync(target), []);
});

test("#847 a failing cache costs the verdicts, not the job", posix, async () => {
  const reader = runner("blocked", "work", "self-hosted");
  const { lazy, log } = await readAt(
    { restore: async () => { throw new Error("no space left"); } } as unknown as FakeCache,
    reader,
  );
  assert.equal(lazy, false);
  assert.match(log, /manifest restore failed: no space left/);
  assert.deepEqual(fs.readdirSync(reader.workspace), []);
});

const JOB = {
  GITHUB_WORKFLOW_REF: "o/r/.github/workflows/ci.yml@refs/heads/main",
  GITHUB_JOB: "lint",
  RUNNER_OS: "Linux",
  RUNNER_ARCH: "X64",
};

test("#847 cache tuning does not change the job scope", () => {
  const scope = manifestScope(JOB);
  for (const [name, value] of [
    ["INPUT_BUILD-CACHE-MODE", "full"],
    ["INPUT_CACHE-PAYLOAD-MAX-BYTES", "50GiB"],
    ["INPUT_PERSISTENT-COOK-PEER-ROOT", "/peer"],
    ["INPUT_PERSISTENT-ROOT", "/opt/x"],
    ["INPUT_ZSTD-LEVEL", "9"],
  ] as const) {
    assert.equal(manifestScope({ ...JOB, [name]: value }), scope, name);
  }
});

test("#847 every other input, known or not, still changes the scope", () => {
  const scope = manifestScope(JOB);
  for (const name of [
    "TOOLCHAIN",
    "TOOLCHAIN-FILE",
    "VERSION",
    "LINKER",
    "CROSS-TARGETS",
    "DYLINT",
    "DYLINT-TOOLCHAIN",
    "DYLINT-TARGETS",
    "CARGO-DYLINT-VERSION",
    "PREBUILD-DEPS-FLAGS",
    "CACHE-KEY-SUFFIX",
    "KEY",
    "LANE-MATRIX",
    "CI-DEBUGINFO",
    "TRUST-MODE",
    "SOME-INPUT-ADDED-LATER",
  ]) {
    assert.notEqual(manifestScope({ ...JOB, [`INPUT_${name}`]: "x" }), scope, name);
  }
});

/** Whether a run with this trigger may publish, given the event payload's default branch. */
function mayPublish(env: Record<string, string>, defaultBranch: string | null = "main"): boolean {
  resetSavePolicyLogForTest();
  const event = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "verdict-event-")), "event.json");
  fs.writeFileSync(event, JSON.stringify(defaultBranch ? { repository: { default_branch: defaultBranch } } : {}));
  for (const n of ["ACT", "GITHUB_REF", "INPUT_SAVE-CACHE", "INPUT_SAVE-CACHE-REMOTE"]) delete process.env[n];
  Object.assign(process.env, { GITHUB_EVENT_PATH: event }, env);
  return allowVerdictSave(() => undefined);
}

for (const [event, ref] of [
  ["pull_request", "refs/pull/9/merge"],
  // These run on the default branch's ref, so the default branch can read what they save.
  ["pull_request_target", "refs/heads/main"],
  ["workflow_run", "refs/heads/main"],
  ["issue_comment", "refs/heads/main"],
  // Not on the default branch yet, and invisible to it.
  ["merge_group", "refs/heads/gh-readonly-queue/main/pr-9-abc"],
  ["push", "refs/heads/feature"],
] as const) {
  test(`#847 ${event} on ${ref} never publishes a verdict, whatever the inputs`, () => {
    for (const remote of ["auto", "true"]) {
      for (const save of ["auto", "true"]) {
        const inputs = { "INPUT_SAVE-CACHE": save, "INPUT_SAVE-CACHE-REMOTE": remote };
        assert.equal(mayPublish({ ...inputs, GITHUB_EVENT_NAME: event, GITHUB_REF: ref }), false, JSON.stringify(inputs));
      }
    }
  });
}

test("#847 a run whose default branch is unknown does not publish", () => {
  assert.equal(mayPublish({ GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" }, null), false);
});

test("#847 default-branch runs still publish", () => {
  const main = { GITHUB_REF: "refs/heads/main" };
  assert.equal(mayPublish({ ...main, GITHUB_EVENT_NAME: "push" }), true);
  assert.equal(mayPublish({ ...main, GITHUB_EVENT_NAME: "schedule", "INPUT_SAVE-CACHE": "false" }), true);
  assert.equal(mayPublish({ ...main, GITHUB_EVENT_NAME: "push", "INPUT_SAVE-CACHE-REMOTE": "false" }), false);
});

test("#847 persistent root: PR local verdicts cannot leak to a later main job", posix, async () => {
  const sharedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "persistent-soldr-root-")));
  const cache = new FakeCache();

  // Earlier PR leaves a verdict in the persistent soldr root's default store.
  const pr = runner("pr-slot", "slots/s7/_work", "self-hosted", sharedRoot);
  fs.writeFileSync(path.join(pr.paths.records, `${KEY}.json`), '{"v":1,"from":"pr"}');

  // Later main push on the same persistent root starts with an empty Actions cache.
  const mainRun = runner("main-slot", "slots/s7/_work", "self-hosted", sharedRoot);
  mainRun.enter();
  const preflight = await verdictPreflight({
    mode: "auto",
    enabled: true,
    soldrEnabled: true,
    shimsEnabled: true,
    workspace: mainRun.workspace,
    soldrPath: mainRun.soldr,
    runnerTemp: mainRun.temp,
    installSoldr: async () => undefined,
    log: () => undefined,
    restore: (p, k, r) => cache.restore(p, k, r),
  });
  await verdictAfterInstall(preflight, { soldrPath: mainRun.soldr, workspace: mainRun.workspace });

  const expectedDir = jobVerdictDir(mainRun.temp);
  assert.equal(process.env[VERDICT_DIR_ENV], expectedDir, "SOLDR_VERDICT_DIR points inside runnerTemp");
  const exportedEnv = fs.readFileSync(mainRun.envFile, "utf8");
  assert.match(exportedEnv, new RegExp(`${VERDICT_DIR_ENV}(?:=|<<[^\\n]+\\n)${expectedDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(
    fs.existsSync(path.join(expectedDir, "records", `${KEY}.json`)),
    false,
    "main job must not see the PR verdict left in the persistent soldr root",
  );
  // The persistent root itself was not read; main runs its check and publishes cleanly.
  fs.mkdirSync(path.join(expectedDir, "records"), { recursive: true });
  fs.mkdirSync(path.join(expectedDir, "spool"), { recursive: true });
  fs.writeFileSync(path.join(expectedDir, "records", `${KEY}.json`), '{"v":1,"from":"main"}');
  fs.writeFileSync(path.join(expectedDir, "spool", `${KEY}.json`), '{"v":1,"from":"main"}');
  fs.writeFileSync(path.join(expectedDir, "seen.jsonl"), '{"tool":"clippy"}\n');
  setSaveCacheBackendForTest((p, k) => cache.save(p, k));
  process.env["STATE_verdictMode"] = "auto";
  process.env["STATE_verdictPaths"] = JSON.stringify({
    root: expectedDir,
    records: path.join(expectedDir, "records"),
    spool: path.join(expectedDir, "spool"),
    seen: path.join(expectedDir, "seen.jsonl"),
  });
  await verdictPost({ log: () => undefined });
  assert.equal(cache.entries.length, 2, "main published its own verdict and manifest");
});

test("#847 host-shared SOLDR_CACHE_DIR: concurrent slots do not share seen.jsonl or spool", posix, async () => {
  const sharedRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-shared-soldr-")));
  const cache = new FakeCache();
  const mainKey = `${KEY}-main`;
  const prKey = `${KEY}-pr`;

  const slotA = runner("slot-a", "slots/s3/_work", "self-hosted", sharedRoot);
  slotA.enter();
  const prefA = await verdictPreflight({
    mode: "auto",
    enabled: true,
    soldrEnabled: true,
    shimsEnabled: true,
    workspace: slotA.workspace,
    soldrPath: slotA.soldr,
    runnerTemp: slotA.temp,
    installSoldr: async () => undefined,
    log: () => undefined,
    restore: (p, k, r) => cache.restore(p, k, r),
  });
  await verdictAfterInstall(prefA, { soldrPath: slotA.soldr, workspace: slotA.workspace });
  const dirA = process.env[VERDICT_DIR_ENV]!;
  fs.mkdirSync(path.join(dirA, "records"), { recursive: true });
  fs.mkdirSync(path.join(dirA, "spool"), { recursive: true });
  fs.writeFileSync(path.join(dirA, "records", `${mainKey}.json`), '{"v":1,"slot":"A"}');
  fs.writeFileSync(path.join(dirA, "spool", `${mainKey}.json`), '{"v":1,"slot":"A"}');
  fs.writeFileSync(path.join(dirA, "seen.jsonl"), '{"tool":"clippy","key":"main"}\n');

  // Sibling slot runs a PR concurrently on the same shared SOLDR_CACHE_DIR.
  const slotB = runner("slot-b", "slots/s7/_work", "self-hosted", sharedRoot);
  slotB.enter();
  process.env["GITHUB_EVENT_NAME"] = "pull_request";
  process.env["GITHUB_REF"] = "refs/pull/42/merge";
  const prefB = await verdictPreflight({
    mode: "auto",
    enabled: true,
    soldrEnabled: true,
    shimsEnabled: true,
    workspace: slotB.workspace,
    soldrPath: slotB.soldr,
    runnerTemp: slotB.temp,
    installSoldr: async () => undefined,
    log: () => undefined,
    restore: (p, k, r) => cache.restore(p, k, r),
  });
  await verdictAfterInstall(prefB, { soldrPath: slotB.soldr, workspace: slotB.workspace });
  const dirB = process.env[VERDICT_DIR_ENV]!;
  assert.notEqual(dirA, dirB, "sibling slots get distinct per-job verdict directories");
  fs.mkdirSync(path.join(dirB, "records"), { recursive: true });
  fs.mkdirSync(path.join(dirB, "spool"), { recursive: true });
  fs.writeFileSync(path.join(dirB, "records", `${prKey}.json`), '{"v":1,"slot":"B"}');
  fs.writeFileSync(path.join(dirB, "spool", `${prKey}.json`), '{"v":1,"slot":"B"}');
  fs.writeFileSync(path.join(dirB, "seen.jsonl"), '{"tool":"clippy","key":"pr"}\n');

  // Slot A finishes and publishes: slot B's resetSeen and PR spool never affected slot A.
  slotA.enter();
  setSaveCacheBackendForTest((p, k) => cache.save(p, k));
  process.env["STATE_verdictMode"] = "auto";
  process.env["STATE_verdictPaths"] = JSON.stringify({
    root: dirA,
    records: path.join(dirA, "records"),
    spool: path.join(dirA, "spool"),
    seen: path.join(dirA, "seen.jsonl"),
  });
  await verdictPost({ log: () => undefined });
  assert.deepEqual(
    cache.entries.map((e) => e.key).filter((k) => k.startsWith("soldr-verdict-v1-")),
    [mainKey],
    "only slot A's verdict is published",
  );
});

test("#847 reused runnerTemp is wiped clean before restoring trusted verdicts", posix, async () => {
  const cache = new FakeCache();
  const run = runner("reused", "slots/s2/_work", "self-hosted");
  const staleDir = jobVerdictDir(run.temp);
  fs.mkdirSync(path.join(staleDir, "records"), { recursive: true });
  fs.writeFileSync(path.join(staleDir, "records", `${KEY}.json`), '{"v":1,"stale":true}');

  run.enter();
  await verdictPreflight({
    mode: "auto",
    enabled: true,
    soldrEnabled: true,
    shimsEnabled: true,
    workspace: run.workspace,
    soldrPath: run.soldr,
    runnerTemp: run.temp,
    installSoldr: async () => undefined,
    log: () => undefined,
    restore: (p, k, r) => cache.restore(p, k, r),
  });
  assert.equal(fs.existsSync(path.join(staleDir, "records", `${KEY}.json`)), false);
});

test("#847 cache:false still isolates SOLDR_VERDICT_DIR while verdicts:off stays machine-local", posix, async () => {
  const run = runner("modes", "slots/s2/_work", "self-hosted");
  run.enter();
  await verdictPreflight({
    mode: "auto",
    enabled: false,
    soldrEnabled: true,
    shimsEnabled: true,
    workspace: run.workspace,
    soldrPath: run.soldr,
    runnerTemp: run.temp,
    installSoldr: async () => undefined,
    log: () => undefined,
  });
  assert.equal(process.env[VERDICT_DIR_ENV], jobVerdictDir(run.temp), "cache:false still isolates per-job store");

  run.enter();
  await verdictPreflight({
    mode: "off",
    enabled: true,
    soldrEnabled: true,
    shimsEnabled: true,
    workspace: run.workspace,
    soldrPath: run.soldr,
    runnerTemp: run.temp,
    installSoldr: async () => undefined,
    log: () => undefined,
  });
  assert.equal(process.env[VERDICT_DIR_ENV], undefined, "verdicts:off leaves ledger machine-local");
});

test("#847 explicit caller SOLDR_VERDICT_DIR is preserved without wiping records", posix, async () => {
  const cache = new FakeCache();
  const run = runner("explicit", "slots/s2/_work", "self-hosted");
  const custom = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "custom-verdicts-")));
  fs.mkdirSync(path.join(custom, "records"), { recursive: true });
  fs.writeFileSync(path.join(custom, "records", `${KEY}.json`), '{"v":1,"custom":true}');

  run.enter();
  process.env[VERDICT_DIR_ENV] = custom;
  await verdictPreflight({
    mode: "auto",
    enabled: true,
    soldrEnabled: true,
    shimsEnabled: true,
    workspace: run.workspace,
    soldrPath: run.soldr,
    runnerTemp: run.temp,
    installSoldr: async () => undefined,
    log: () => undefined,
    restore: (p, k, r) => cache.restore(p, k, r),
  });
  assert.equal(process.env[VERDICT_DIR_ENV], custom);
  assert.equal(fs.readFileSync(path.join(custom, "records", `${KEY}.json`), "utf8"), '{"v":1,"custom":true}');
});

for (const lazy of [false, true]) {
  for (const status of ["failure", "cancelled", "success"]) {
    test(`verdict post on ${status} (lazy=${lazy}) gates both writes and still closes the session`, posix, async (t) => {
      const requests: string[] = [];
      t.mock.method(githubUtils, "getOctokitOptions", () => ({
        request: {
          fetch: async (url: string) => {
            requests.push(url);
            return Response.json({ actions_caches: [] });
          },
        },
      }));
      process.env["SETUP_SOLDR_TEST_IMPORT"] = "1";
      const { run } = await import("../src/post.js");
      const { CLEAN_MARKER } = await import("../src/lib/persistent-root.js");
      const job = runner("post", "slot", "self-hosted");
      job.enter();
      const root = path.join(job.temp, "persistent");
      fs.mkdirSync(root);
      const saved: string[] = [];
      setSaveCacheBackendForTest(async (_paths, key) => { saved.push(key); return 1; });
      fs.writeFileSync(path.join(job.paths.records, `${KEY}.json`), '{"v":1}');
      fs.writeFileSync(path.join(job.paths.spool, `${KEY}.json`), '{"v":1}');
      fs.writeFileSync(job.paths.seen, '{"tool":"clippy"}\n');
      Object.assign(process.env, {
        SOLDR_BINARY: job.soldr,
        GITHUB_REPOSITORY: "example/fixture",
        GITHUB_TOKEN: "fixture",
        STATE_resolveResult: JSON.stringify({
          enabled: true, cargoHome: job.temp, setupCache: { key: "s" },
          cargoRegistryCache: { enabled: false, key: "r", path: job.temp },
          buildCache: { key: "b", path: path.join(job.temp, "build") },
          targetCache: { key: "t", targetPath: path.join(job.temp, "target") },
          blessedPrepareCache: {},
        }),
        STATE_persistentRoot: root,
        STATE_persistentMainComplete: "true",
        STATE_verdictMode: "auto",
        STATE_verdictPaths: JSON.stringify(job.paths),
        STATE_verdictLazy: String(lazy),
        "INPUT_JOB-STATUS": status,
        "INPUT_SAVE-CACHE": "false",
      });
      await run();
      assert.ok(fs.existsSync(path.join(root, CLEAN_MARKER)), "post cleanup ran");
      if (status === "success") {
        assert.equal(saved[0], KEY);
        assert.match(saved[1]!, /manifest/);
        assert.ok(requests.some((url) => url.includes("soldr-verdict-")), "janitor listed verdicts");
      } else {
        assert.deepEqual(saved, []);
        assert.deepEqual(requests, [], "janitor skipped");
      }
    });
  }
}

test("failure override still requires a trusted verdict publisher", () => {
  for (const status of ["failure", "cancelled"]) {
    const env = {
      GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
      "INPUT_JOB-STATUS": status, "INPUT_SAVE-ON-FAILURE": "true",
    };
    assert.equal(mayPublish(env), true);
    assert.equal(mayPublish({ ...env, "INPUT_JOB-STATUS": "", "INPUT_SAVE-ON-FAILURE": "false" }), true);
    assert.equal(mayPublish({ ...env, GITHUB_EVENT_NAME: "pull_request_target" }), false);
    assert.equal(mayPublish({ ...env, "INPUT_SAVE-CACHE-REMOTE": "false" }), false);
    assert.equal(mayPublish({ ...env, "INPUT_SAVE-ON-FAILURE": "invalid" }), false);
  }
});
