// setup-soldr#847: verdicts must travel between runner slots and runner kinds,
// and only trusted runs may publish them.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as cacheUtils from "@actions/cache/lib/internal/cacheUtils.js";
import { CompressionMethod } from "@actions/cache/lib/internal/constants.js";
import { createTar, extractTar } from "@actions/cache/lib/internal/tar.js";

import { manifestScope } from "../src/lib/verdict-cache.js";
import { verdictPost, verdictPreflight } from "../src/lib/verdict-setup.js";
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
  workspace: string;
  soldr: string;
  paths: { root: string; records: string; spool: string; seen: string };
  enter: () => void;
}

/** One runner: its own temp, soldr root and checkout, at a depth of its own. */
function runner(name: string, depth: string, environment: string): Runner {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `runner-${name}-`)));
  const temp = path.join(base, depth, "_temp");
  const workspace = path.join(base, depth, "repo", "repo");
  const root = path.join(temp, "setup-soldr-soldr", "verdicts");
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
    `#!/bin/sh\nif [ "$2" = paths ]; then echo '${JSON.stringify(paths)}'; ` +
      `else [ -s "$4" ] && echo '{"tool":"clippy","key":"${KEY}"}'; fi\n`,
    { mode: 0o755 },
  );
  const state = path.join(base, "state");
  fs.writeFileSync(state, "");
  const event = path.join(base, "event.json");
  fs.writeFileSync(event, JSON.stringify({ repository: { default_branch: "main" } }));
  const enter = (): void => {
    process.chdir(workspace);
    Object.assign(process.env, {
      GITHUB_WORKSPACE: workspace,
      RUNNER_TEMP: temp,
      RUNNER_ENVIRONMENT: environment,
      GITHUB_STATE: state,
      GITHUB_EVENT_PATH: event,
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_RUN_ID: "7",
      GITHUB_RUN_ATTEMPT: "1",
    });
    for (const n of ["ACT", "GITHUB_TOKEN", "INPUT_TOKEN", "INPUT_SAVE-CACHE", "INPUT_SAVE-CACHE-REMOTE"]) {
      delete process.env[n];
    }
  };
  return { temp, workspace, soldr, paths, enter };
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

async function readAt(cache: FakeCache, at: Runner): Promise<{ lazy: boolean; log: string }> {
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
  return { lazy: result.lazy, log: lines.join("\n") };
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
    const { lazy, log } = await readAt(cache, reader);
    assert.equal(lazy, true, log);
    assert.equal(fs.readFileSync(path.join(reader.paths.records, `${KEY}.json`), "utf8"), '{"v":1}');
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
