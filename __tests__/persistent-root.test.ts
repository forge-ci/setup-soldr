// persistent-root (obs-rust/obs-studio#4954, proposal P4): on a self-hosted
// runner setup-soldr keeps its state on the runner and skips every GitHub
// Actions cache round trip, crash safely, and reports a per-job ledger.
//
// Every test passes its env explicitly or restores process.env, so the suite
// answers the same on a hosted runner, a self-hosted one and under act.

import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import {
  CLEAN_MARKER,
  PERSISTENT_FALLBACK_LOG_ENV,
  PERSISTENT_FAIL_CLOSED_ENV,
  PERSISTENT_ROOT_ENV,
  STATE_DIR,
  appendLedgerHistory,
  choosePersistentRoot,
  closePersistentSession,
  findAncestorWorker,
  hostedSeedPaths,
  isWorkerAlive,
  lastMissDurationMs,
  moveSeededArchive,
  openPersistentSession,
  parseDescriptor,
  parseMountInfo,
  parseProcStat,
  persistentLayout,
  preparePersistentRoot,
  probeHolderLock,
  readLedgerHistory,
  readReapedTombstone,
  remoteCacheBypassed,
  resetPersistentRootLogForTest,
  resolveSlotName,
  runnerSlot,
  sessionIdentity,
  slotRoot,
  storeFromDescriptor,
  withSessionLock,
  writeFileAtomic,
  zccacheStoreCold,
  type SessionRecord,
} from "../src/lib/persistent-root.js";
import {
  describeLedger,
  ledgerLayersFromRestores,
  persistentLayerStatus,
  probeDir,
  probeDirEntries,
  summarizeLedger,
} from "../src/lib/cache-ledger.js";
import { allowCacheSave, allowVerdictSave, resetSavePolicyLogForTest } from "../src/lib/save-policy.js";
import { restoreCookCache, restoreLayeredCookCacheArchives } from "../src/lib/cook-cache.js";
import { readRawInputs, resolveSetup } from "../src/lib/resolve-setup.js";
import { createLogger } from "../src/lib/log-utils.js";
import type { ActionContext } from "../src/lib/types.js";

process.env["SETUP_SOLDR_TEST_IMPORT"] = "1";

const SELF_HOSTED = { RUNNER_ENVIRONMENT: "self-hosted", RUNNER_NAME: "dell-1" };
const savedRootEnv = process.env[PERSISTENT_ROOT_ENV];
const savedEvent = process.env["GITHUB_EVENT_NAME"];
const tmpDirs: string[] = [];

afterEach(() => {
  if (savedRootEnv === undefined) delete process.env[PERSISTENT_ROOT_ENV];
  else process.env[PERSISTENT_ROOT_ENV] = savedRootEnv;
  if (savedEvent === undefined) delete process.env["GITHUB_EVENT_NAME"];
  else process.env["GITHUB_EVENT_NAME"] = savedEvent;
  resetPersistentRootLogForTest();
  resetSavePolicyLogForTest();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTmp(prefix = "persistent-root-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const files = (map: Record<string, string>) => (p: string): string | null => map[p] ?? null;
const identity = (runner: string, runId: string) => ({ runner, runId, runAttempt: "1", job: "build" });

// --- choosing the root --------------------------------------------------

test("auto on a GitHub-hosted runner stays on the Actions cache, even with a descriptor", () => {
  const choice = choosePersistentRoot({
    input: "",
    env: { RUNNER_ENVIRONMENT: "github-hosted", RUNNER_NAME: "GitHub Actions 1" },
    descriptorPaths: ["/d/.persistent-cache"],
    readFile: files({ "/d/.persistent-cache": "dell\n" }),
  });
  assert.equal(choice.root, null);
  assert.equal(choice.warning, undefined);
});

test("an explicit path on a GitHub-hosted runner is ignored with a warning", () => {
  const choice = choosePersistentRoot({ input: "/srv/cache", env: { RUNNER_ENVIRONMENT: "github-hosted" } });
  assert.equal(choice.root, null);
  assert.match(choice.warning ?? "", /not self-hosted/);
});

test("off and SETUP_SOLDR_PROFILE=hosted disable it on a self-hosted runner", () => {
  for (const input of ["off", "false", "none"]) {
    assert.equal(choosePersistentRoot({ input, env: SELF_HOSTED }).root, null, input);
  }
  const killed = choosePersistentRoot({ input: "/srv/cache", env: { ...SELF_HOSTED, SETUP_SOLDR_PROFILE: "hosted" } });
  assert.equal(killed.root, null);
  assert.equal(killed.reason, "SETUP_SOLDR_PROFILE=hosted");
});

test("an explicit absolute path is used as-is; a relative one is refused", () => {
  const ok = choosePersistentRoot({ input: "/srv/cache/", env: SELF_HOSTED });
  assert.equal(ok.root, path.resolve("/srv/cache"));
  assert.equal(ok.source, "input");
  const rel = choosePersistentRoot({ input: "cache", env: SELF_HOSTED });
  assert.equal(rel.root, null);
  assert.match(rel.warning ?? "", /absolute/);
});

test("auto detects obs-runner's .persistent-cache marker and picks the runner's slot", () => {
  const choice = choosePersistentRoot({
    input: "auto",
    env: SELF_HOSTED,
    platform: "linux",
    arch: "x64",
    uid: 0,
    descriptorPaths: ["/var/cache/soldr-store/descriptor.json", "/var/cache/obs-runner/.persistent-cache"],
    readFile: files({ "/var/cache/obs-runner/.persistent-cache": "dell-fsx3mn2\n" }),
  });
  assert.equal(choice.source, "descriptor");
  assert.equal(choice.root, path.join("/var/cache/obs-runner", "slots", "dell-1", "setup-soldr", "linux-x64-u0"));
});

test("a JSON host-store descriptor names the store; unknown schema degrades with a warning", () => {
  assert.equal(storeFromDescriptor("/x/descriptor.json", '{"schema":1,"store":"/var/cache/soldr-store"}'), "/var/cache/soldr-store");
  assert.equal(storeFromDescriptor("/x/descriptor.json", '{"schema":2,"store":"/s"}'), null);
  assert.equal(storeFromDescriptor("/x/descriptor.json", '{"schema":1,"store":"rel"}'), null);
  const bad = choosePersistentRoot({
    input: "",
    env: SELF_HOSTED,
    descriptorPaths: ["/d.json"],
    readFile: files({ "/d.json": '{"schema":9}' }),
  });
  assert.equal(bad.root, null);
  assert.match(bad.warning ?? "", /schema 1/);
});

test("a descriptor `root` gives a fixed, runner-independent root so cache keys match across runners", () => {
  const descriptor = '{"schema":1,"store":"/x","root":"/opt/forge/soldr"}';
  assert.deepEqual(parseDescriptor("/d.json", descriptor), { store: path.resolve("/x"), root: path.resolve("/opt/forge/soldr") });
  const pick = (env: Record<string, string>) =>
    choosePersistentRoot({
      input: "",
      env,
      platform: "linux",
      arch: "x64",
      uid: 0,
      descriptorPaths: ["/d.json"],
      readFile: files({ "/d.json": descriptor }),
    });
  const a = pick({ ...SELF_HOSTED, RUNNER_NAME: "dell-fsx3mn2-dyn-fastled-1" });
  const b = pick({ ...SELF_HOSTED, RUNNER_NAME: "dell-jw22zc3-dyn-fastled-2" });
  assert.equal(a.source, "descriptor");
  assert.equal(a.root, path.join(path.resolve("/opt/forge/soldr"), "linux-x64-u0"));
  assert.equal(b.root, a.root);
  // No RUNNER_NAME component, so none is required.
  assert.equal(pick({ RUNNER_ENVIRONMENT: "self-hosted" }).root, a.root);
  // The uid still separates container and host jobs.
  const host = choosePersistentRoot({
    input: "",
    env: SELF_HOSTED,
    platform: "linux",
    arch: "x64",
    uid: 1001,
    descriptorPaths: ["/d.json"],
    readFile: files({ "/d.json": descriptor }),
  });
  assert.equal(host.root, path.join(path.resolve("/opt/forge/soldr"), "linux-x64-u1001"));
});

test("a descriptor with a relative or non-string `root` is unusable and degrades with a warning", () => {
  for (const root of ['"rel/root"', "42", '""']) {
    const content = `{"schema":1,"store":"/x","root":${root}}`;
    assert.equal(parseDescriptor("/d.json", content), null, root);
    const bad = choosePersistentRoot({ input: "", env: SELF_HOSTED, descriptorPaths: ["/d.json"], readFile: files({ "/d.json": content }) });
    assert.equal(bad.root, null, root);
    assert.match(bad.warning ?? "", /root/, root);
  }
  // Without `root` the descriptor keeps the per-runner slot layout.
  assert.deepEqual(parseDescriptor("/d.json", '{"schema":1,"store":"/x"}'), { store: path.resolve("/x"), root: null });
});

test("a descriptor without RUNNER_NAME, or no descriptor, stays off silently", () => {
  const noRunner = choosePersistentRoot({
    input: "",
    env: { RUNNER_ENVIRONMENT: "self-hosted" },
    descriptorPaths: ["/m"],
    readFile: files({ "/m": "host" }),
  });
  assert.equal(noRunner.root, null);
  const none = choosePersistentRoot({ input: "", env: SELF_HOSTED, descriptorPaths: ["/nope"], readFile: files({}) });
  assert.equal(none.root, null);
  assert.equal(none.warning, undefined);
});

test("slot names are sanitized and separate container (uid 0) from host (uid 1001) jobs", () => {
  assert.notEqual(slotRoot("/s", "r", "linux", "x64", 0), slotRoot("/s", "r", "linux", "x64", 1001));
  assert.equal(slotRoot("/s", "a/b c", "linux", "x64", 0), path.join("/s", "slots", "a_b_c", "setup-soldr", "linux-x64-u0"));
});

// --- crash safety -------------------------------------------------------

test("a fresh root opens, loses no data and is unclean until closed", () => {
  const root = path.join(mkTmp(), "root");
  const open = openPersistentSession(root, identity("dell-1", "1"));
  assert.equal(open.outcome, "fresh");
  assert.equal(fs.existsSync(path.join(root, CLEAN_MARKER)), false);
  fs.mkdirSync(path.join(root, "rustup", "toolchains", "1.95.0"), { recursive: true });
  closePersistentSession(root, { sync: () => undefined });
  assert.equal(fs.existsSync(path.join(root, CLEAN_MARKER)), true);
  const again = openPersistentSession(root, identity("dell-1", "2"));
  assert.equal(again.outcome, "clean");
  assert.ok(fs.existsSync(path.join(root, "rustup", "toolchains", "1.95.0")), "a clean root is reused");
  assert.equal(fs.existsSync(path.join(root, CLEAN_MARKER)), false, "opening removes the marker before any work");
});

test("boot-scoped checkpoints reuse a clean cache only during the same boot", () => {
  const root = path.join(mkTmp(), "root");
  const boot = { bootId: () => "boot-a" };
  const source = path.join(root, "rustup");
  const sync = () => assert.fail("boot checkpoints must skip the filesystem flush");

  openPersistentSession(root, identity("dell-1", "1"), boot);
  fs.mkdirSync(source);
  closePersistentSession(root, { ...boot, sync });
  assert.equal(fs.existsSync(path.join(root, CLEAN_MARKER)), false);
  assert.equal(openPersistentSession(root, identity("dell-1", "2"), boot).outcome, "clean");
  assert.equal(fs.existsSync(source), true);

  closePersistentSession(root, { ...boot, sync });
  const reboot = openPersistentSession(root, identity("replacement-runner", "3"), { bootId: () => "boot-b" });
  assert.equal(reboot.outcome, "recovered");
  assert.deepEqual(reboot.quarantined, ["rustup"]);
});

test("switching to durable checkpoints recovers a boot-scoped cache", () => {
  const root = path.join(mkTmp(), "root");
  const boot = { bootId: () => "boot-a" };
  openPersistentSession(root, identity("dell-1", "1"), boot);
  fs.mkdirSync(path.join(root, "rustup"));
  closePersistentSession(root, boot);
  const durable = openPersistentSession(root, identity("replacement-runner", "2"), { bootId: () => "" });
  assert.equal(durable.outcome, "recovered");
});

test("a boot checkpoint cannot validate a later unclosed session", () => {
  const root = path.join(mkTmp(), "root");
  const boot = { bootId: () => "boot-a" };
  openPersistentSession(root, identity("dell-1", "1"), { ...boot, now: () => 1000 });
  const source = path.join(root, "rustup");
  fs.mkdirSync(source);
  closePersistentSession(root, boot);
  const checkpoint = path.join(root, ".setup-soldr", "clean-for-boot.json");
  const oldCheckpoint = fs.readFileSync(checkpoint);
  openPersistentSession(root, identity("dell-1", "2"), { ...boot, now: () => 2000 });
  fs.writeFileSync(checkpoint, oldCheckpoint);
  assert.equal(openPersistentSession(root, identity("dell-1", "3"), boot).outcome, "recovered");
});

test("a root whose session never closed is quarantined and rebuilt cold", () => {
  const root = path.join(mkTmp(), "root");
  openPersistentSession(root, identity("dell-1", "1"));
  fs.mkdirSync(path.join(root, "rustup", "toolchains"), { recursive: true });
  fs.writeFileSync(path.join(root, "rustup", "toolchains", "rustc"), ""); // truncated by a power loss
  // No close: the runner died. The next job on the same runner recovers.
  const next = openPersistentSession(root, identity("dell-1", "2"));
  assert.equal(next.outcome, "recovered");
  assert.deepEqual(next.quarantined, ["rustup"]);
  assert.equal(fs.existsSync(path.join(root, "rustup")), false);
  assert.deepEqual(fs.readdirSync(path.join(root, STATE_DIR)).filter((n) => n.startsWith("quarantine-")), []);
});

for (const code of ["EACCES", "EPERM"]) {
  test(`a discardable top-level .trash that fails quarantine with ${code} is retained`, () => {
    const root = path.join(mkTmp(), "root");
    openPersistentSession(root, identity("dell-1", "1"));
    const realRoot = fs.realpathSync(root);
    fs.mkdirSync(path.join(root, ".trash"));
    fs.writeFileSync(path.join(root, "stale-cache"), "stale");
    const rename = (from: string, to: string) => {
      if (from === path.join(realRoot, ".trash")) {
        throw Object.assign(new Error(`${code}: rename '${from}' -> '${to}'`), { code });
      }
      fs.renameSync(from, to);
    };

    const next = openPersistentSession(root, identity("dell-1", "2"), { rename });
    assert.equal(next.outcome, "recovered");
    assert.match(next.detail, /retained discardable \.trash/);
    assert.match(next.detail, new RegExp(code));
    assert.deepEqual(next.quarantined, ["stale-cache"]);
    assert.equal(fs.existsSync(path.join(root, "stale-cache")), false);
    assert.ok(fs.statSync(path.join(root, ".trash")).isDirectory());
    assert.equal(openPersistentSession(root, identity("dell-1", "2"), { rename }).outcome, "reentrant");
  });

  test(`a normal cache entry that fails quarantine with ${code} still fails recovery`, () => {
    const root = path.join(mkTmp(), "root");
    openPersistentSession(root, identity("dell-1", "1"));
    fs.writeFileSync(path.join(root, "stale-cache"), "stale");
    const rename = (from: string, to: string) => {
      if (from === path.join(fs.realpathSync(root), "stale-cache")) {
        throw Object.assign(new Error(`${code}: rename '${from}' -> '${to}'`), { code });
      }
      fs.renameSync(from, to);
    };
    assert.throws(() => openPersistentSession(root, identity("dell-1", "2"), { rename }), { code });
  });
}

test("a host mount point in the root (EBUSY) is kept in place and the root still recovers", () => {
  // jw22zc3: gh-runner overlays the toolchain CAS onto <root>/rustup. rename()
  // of a mount point fails EBUSY; that used to abort recovery, leave the stale
  // session record and wedge the root on the Actions cache for every later job.
  const root = path.join(mkTmp(), "root");
  openPersistentSession(root, identity("dell-1", "1"));
  fs.mkdirSync(path.join(root, "rustup", "toolchains"), { recursive: true });
  fs.writeFileSync(path.join(root, "rustup", "toolchains", "keep"), "cas");
  fs.mkdirSync(path.join(root, "cargo"));
  const rename = (from: string, to: string) => {
    if (path.basename(from) === "rustup") {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: "EBUSY" });
    }
    fs.renameSync(from, to);
  };
  const next = openPersistentSession(root, identity("dell-1", "2"), { rename });
  assert.equal(next.outcome, "recovered");
  assert.deepEqual(next.quarantined, ["cargo"]);
  assert.deepEqual(next.kept, ["rustup"]);
  assert.equal(fs.readFileSync(path.join(root, "rustup", "toolchains", "keep"), "utf8"), "cas");
  assert.equal(fs.existsSync(path.join(root, "cargo")), false);
  // The stale session is replaced, so the following job is not wedged.
  closePersistentSession(root);
  assert.equal(openPersistentSession(root, identity("dell-1", "3"), { rename }).outcome, "clean");
});

test("a fresh root that holds only host mount points is fresh, not recovered", () => {
  // gh-runner#1953: each job gets an empty root, into which the host binds
  // the shared catalogue and overlays rustup. Nothing is there to distrust.
  const root = path.join(mkTmp(), "root");
  const catalogue = path.join(root, "setup-soldr-soldr", "cache", "catalogue-v2");
  fs.mkdirSync(path.join(root, "rustup"), { recursive: true });
  fs.mkdirSync(catalogue, { recursive: true });
  fs.writeFileSync(path.join(catalogue, "shared-entry"), "shared");
  const real = fs.realpathSync(root);
  const mounts = [path.join(real, "rustup"), path.join(real, "setup-soldr-soldr", "cache", "catalogue-v2")];
  const opened = openPersistentSession(root, identity("dell-1", "1"), { mountPoints: () => mounts });
  assert.equal(opened.outcome, "fresh");
  assert.deepEqual(opened.quarantined, []);
  assert.equal(fs.readFileSync(path.join(catalogue, "shared-entry"), "utf8"), "shared");
});

test("anything beside a host mount point still makes an unmarked root recover", () => {
  for (const [name, plant] of [
    ["file", (p: string) => fs.writeFileSync(p, "half-written")],
    ["empty directory", (p: string) => fs.mkdirSync(p)],
    ["symlink", (p: string) => fs.symlinkSync("catalogue-v2", p)],
  ] as const) {
    const root = path.join(mkTmp(), "root");
    const cache = path.join(root, "setup-soldr-soldr", "cache");
    fs.mkdirSync(path.join(cache, "catalogue-v2"), { recursive: true });
    const stray = path.join(cache, "stray");
    plant(stray);
    const mounts = [path.join(fs.realpathSync(root), "setup-soldr-soldr", "cache", "catalogue-v2")];
    const opened = openPersistentSession(root, identity("dell-1", "1"), { mountPoints: () => mounts });
    assert.equal(opened.outcome, "recovered", name);
    assert.deepEqual(opened.quarantined, ["setup-soldr-soldr"], name);
    assert.throws(() => fs.lstatSync(stray), name);
  }
});

test("parseMountInfo extracts resolved mount paths and unescapes octal escapes (#755)", () => {
  const sample = [
    "312 100 259:1 / /opt/forge/soldr rw,noatime - xfs /dev/nvme0n1 rw",
    "313 312 259:1 /shared /opt/forge/soldr/linux-x64-u1001/setup-soldr-soldr/cache/catalogue-v2 rw - xfs /dev/nvme0n1 rw",
    "314 312 0:50 / /tmp/with\\040space rw - tmpfs tmpfs rw",
  ].join("\n");
  assert.deepEqual(parseMountInfo(sample), [
    path.resolve("/opt/forge/soldr"),
    path.resolve("/opt/forge/soldr/linux-x64-u1001/setup-soldr-soldr/cache/catalogue-v2"),
    path.resolve("/tmp/with space"),
  ]);
});

test("nested host mount point inside setup-soldr-soldr is preserved while siblings are quarantined (#755)", () => {
  const root = path.join(mkTmp(), "root");
  openPersistentSession(root, identity("dell-1", "1"), { mountPoints: () => [] });
  const realRoot = fs.realpathSync(root);
  const catalogue = path.join(root, "setup-soldr-soldr", "cache", "catalogue-v2");
  const zccache = path.join(root, "setup-soldr-soldr", "cache", "zccache");
  const binDir = path.join(root, "setup-soldr-soldr", "bin");
  fs.mkdirSync(catalogue, { recursive: true });
  fs.writeFileSync(path.join(catalogue, "shared-entry"), "shared");
  fs.mkdirSync(zccache, { recursive: true });
  fs.writeFileSync(path.join(zccache, "stale.o"), "stale");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "soldr"), "bin");
  fs.mkdirSync(path.join(root, "cargo"), { recursive: true });
  const nestedMount = path.join(realRoot, "setup-soldr-soldr", "cache", "catalogue-v2");

  const next = openPersistentSession(root, identity("dell-1", "2"), {
    mountPoints: () => [nestedMount],
  });
  assert.equal(next.outcome, "recovered");
  assert.ok(next.quarantined.includes("cargo"));
  assert.ok(next.quarantined.includes("setup-soldr-soldr"));
  assert.deepEqual(next.kept, [path.join("setup-soldr-soldr", "cache", "catalogue-v2")]);
  assert.equal(fs.readFileSync(path.join(catalogue, "shared-entry"), "utf8"), "shared");
  assert.equal(fs.existsSync(zccache), false);
  assert.equal(fs.existsSync(binDir), false);
  assert.equal(fs.existsSync(path.join(root, "cargo")), false);
  assert.deepEqual(fs.readdirSync(path.join(root, STATE_DIR)).filter((n) => n.startsWith("quarantine-")), []);
});

test("leftover quarantine with a nested mount point deletes only non-mount siblings (#755)", () => {
  const root = path.join(mkTmp(), "root");
  openPersistentSession(root, identity("dell-1", "1"), { mountPoints: () => [] });
  closePersistentSession(root, { sync: () => undefined });
  const realRoot = fs.realpathSync(root);
  const leftover = path.join(root, STATE_DIR, "quarantine-old-1");
  const mounted = path.join(leftover, "setup-soldr-soldr", "cache", "catalogue-v2");
  const sibling = path.join(leftover, "setup-soldr-soldr", "cache", "zccache");
  fs.mkdirSync(mounted, { recursive: true });
  fs.writeFileSync(path.join(mounted, "keep"), "shared");
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, "drop"), "old");
  const mountPath = path.join(realRoot, STATE_DIR, "quarantine-old-1", "setup-soldr-soldr", "cache", "catalogue-v2");

  const next = openPersistentSession(root, identity("dell-1", "2"), {
    mountPoints: () => [mountPath],
  });
  assert.equal(next.outcome, "fresh");
  assert.equal(fs.readFileSync(path.join(mounted, "keep"), "utf8"), "shared");
  assert.equal(fs.existsSync(sibling), false);
});

test("bounded quarantine removal defers cleanup instead of blocking job startup (#755)", () => {
  const root = path.join(mkTmp(), "root");
  openPersistentSession(root, identity("dell-1", "1"), { mountPoints: () => [] });
  fs.mkdirSync(path.join(root, "cargo"), { recursive: true });
  fs.writeFileSync(path.join(root, "cargo", "crate"), "x");

  const next = openPersistentSession(root, identity("dell-1", "2"), {
    mountPoints: () => [],
    removeBudgetMs: 0,
    removePath: () => {
      assert.fail("removePath must not be called when remaining budget is 0");
    },
  });
  assert.equal(next.outcome, "recovered");
  assert.equal(fs.existsSync(path.join(root, "cargo")), false, "quarantine rename still cleans the active root");
  assert.match(next.detail, /deferred remaining quarantine cleanup/);
  assert.equal(
    fs.readdirSync(path.join(root, STATE_DIR)).filter((n) => n.startsWith("quarantine-")).length,
    1,
    "quarantine remains in .setup-soldr for later bounded cleanup",
  );
});

test("content with no marker and no session record is untrusted", () => {
  const root = mkTmp();
  fs.writeFileSync(path.join(root, "leftover"), "x");
  assert.equal(openPersistentSession(root, identity("dell-1", "1")).outcome, "recovered");
  assert.equal(fs.existsSync(path.join(root, "leftover")), false);
});

test("a second setup-soldr step in the same job re-enters its own session", () => {
  const root = mkTmp();
  openPersistentSession(root, identity("dell-1", "7"));
  fs.mkdirSync(path.join(root, "cargo"));
  const second = openPersistentSession(root, identity("dell-1", "7"));
  assert.equal(second.outcome, "reentrant");
  assert.ok(fs.existsSync(path.join(root, "cargo")));
});

test("a root another runner holds open is left alone; a stale one is recovered", () => {
  const root = mkTmp();
  let now = Date.parse("2026-11-17T00:00:00Z");
  openPersistentSession(root, identity("dell-2", "1"), { now: () => now });
  fs.mkdirSync(path.join(root, "cargo"));
  const busy = openPersistentSession(root, identity("dell-1", "2"), { now: () => now + 60_000 });
  assert.equal(busy.outcome, "busy");
  assert.ok(fs.existsSync(path.join(root, "cargo")));
  now += 8 * 3600 * 1000;
  assert.equal(openPersistentSession(root, identity("dell-1", "3"), { now: () => now }).outcome, "recovered");
});

test("same-slot JIT runner recovers an unclosed predecessor immediately instead of wedging busy (#758)", () => {
  assert.equal(
    runnerSlot("dell-jw22zc3-dyn-forge-ci-10-jit-3fa5571774505384"),
    "dell-jw22zc3-dyn-forge-ci-10",
  );
  assert.equal(runnerSlot("dell-1"), "dell-1");

  const root = mkTmp();
  const now = Date.parse("2026-12-09T05:00:00Z");
  openPersistentSession(root, identity("dell-jw22zc3-dyn-forge-ci-10-jit-3fa5571774505384", "100"), {
    now: () => now,
  });
  fs.mkdirSync(path.join(root, "cargo"));

  // A different JIT slot sharing the root still sees it as busy.
  const otherSlot = openPersistentSession(
    root,
    identity("dell-jw22zc3-dyn-forge-ci-11-jit-aaaaaaaaaaaaaaaa", "101"),
    { now: () => now + 60_000 },
  );
  assert.equal(otherSlot.outcome, "busy");
  assert.ok(fs.existsSync(path.join(root, "cargo")));

  // A successor JIT container on the exact same slot recovers immediately.
  const sameSlot = openPersistentSession(
    root,
    identity("dell-jw22zc3-dyn-forge-ci-10-jit-bd81b1ffc36fe7ea", "102"),
    { now: () => now + 60_000 },
  );
  assert.equal(sameSlot.outcome, "recovered");
  assert.ok(!fs.existsSync(path.join(root, "cargo")));
});

test("preparePersistentRoot degrades to the Actions cache when the root is busy", () => {
  const root = mkTmp();
  openPersistentSession(root, identity("dell-2", "1"));
  fs.mkdirSync(path.join(root, "cargo"));
  const warnings: string[] = [];
  const prepared = preparePersistentRoot({
    input: root,
    env: { ...SELF_HOSTED, GITHUB_RUN_ID: "9", GITHUB_JOB: "build", GITHUB_RUN_ATTEMPT: "1" },
    dryRun: false,
    log: () => undefined,
    warn: (m) => warnings.push(m),
  });
  assert.equal(prepared.root, null);
  assert.match(warnings.join("\n"), /in use/);
});

test("writeFileAtomic replaces content without leaving temp files", () => {
  const dir = mkTmp();
  const file = path.join(dir, "sub", "f.json");
  writeFileAtomic(file, "one");
  writeFileAtomic(file, "two");
  assert.equal(fs.readFileSync(file, "utf8"), "two");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["f.json"]);
});

// --- the gates ----------------------------------------------------------

test("with a persistent root every save is skipped and every restore bypassed; verdicts still publish", async () => {
  process.env["GITHUB_EVENT_NAME"] = "push";
  delete process.env[PERSISTENT_ROOT_ENV];
  const logs: string[] = [];
  assert.equal(remoteCacheBypassed("build-cache", (m) => logs.push(m)), false);
  assert.equal(allowCacheSave("build-cache", (m) => logs.push(m)), true);

  process.env[PERSISTENT_ROOT_ENV] = "/srv/root";
  assert.equal(remoteCacheBypassed("build-cache", (m) => logs.push(m)), true);
  assert.equal(allowCacheSave("target-cache", (m) => logs.push(m)), false);
  assert.match(logs.join("\n"), /target-cache: save skipped: persistent-root \/srv\/root/);
  // Verdicts publish from the default branch only (#847), so name it as a real push does.
  const saved = { ref: process.env["GITHUB_REF"], event: process.env["GITHUB_EVENT_PATH"] };
  const event = path.join(mkTmp(), "event.json");
  fs.writeFileSync(event, JSON.stringify({ repository: { default_branch: "main" } }));
  process.env["GITHUB_REF"] = "refs/heads/main";
  process.env["GITHUB_EVENT_PATH"] = event;
  try {
    assert.equal(allowVerdictSave(() => undefined), true);
  } finally {
    if (saved.ref === undefined) delete process.env["GITHUB_REF"];
    else process.env["GITHUB_REF"] = saved.ref;
    if (saved.event === undefined) delete process.env["GITHUB_EVENT_PATH"];
    else process.env["GITHUB_EVENT_PATH"] = saved.event;
  }

  let calls = 0;
  const restoreCache = async (): Promise<string | undefined> => {
    calls += 1;
    return "k";
  };
  const dir = mkTmp();
  const single = await restoreCookCache({
    exactKey: "k",
    archivePath: path.join(dir, "a.tar.zst"),
    targetDir: path.join(dir, "t"),
    longWindow: 27,
    debug: false,
    log: () => undefined,
    restoreCache,
  } as Parameters<typeof restoreCookCache>[0]);
  assert.equal(calls, 0, "the legacy single cook layer never leaves the runner");
  // #675: the layered cook base reads through the root's local store; only
  // a local miss reaches the remote cache, once, for the base layer alone.
  const layered = await restoreLayeredCookCacheArchives({
    baseKey: "b",
    deltaKey: "d",
    baseArchivePath: path.join(dir, "b.tar.zst"),
    deltaArchivePath: path.join(dir, "d.tar.zst"),
    log: () => undefined,
    restoreCache,
  } as Parameters<typeof restoreLayeredCookCacheArchives>[0]);
  assert.equal(calls, 1, "one remote base read after a local cook-store miss");
  assert.equal(single.hit, false);
  assert.equal(layered.base.matchedKey, "");
});

test("contract: every Actions-cache restore call site is gated or reviewed", () => {
  // A new restoreCache call must either go through remoteCacheBypassed or be
  // added here with the reason it is safe on a persistent root.
  const reviewed: Record<string, string> = {
    "src/lib/cold-marker.ts": "lookup-only miss marker (#799), gated by remoteCacheBypassed",
    "src/main.ts": "restoreCacheSafe and the solo-toolchain probes (solo is forced off) are gated",
    "src/post.ts": "exact-key probes after a save, which allowCacheSave already refused",
    "src/lib/cook-cache.ts": "restoreCookCache is gated; restoreLayeredCookCacheArchives reads its local store first and the remote base only on a miss (#675)",
    "src/lib/solo-toolchain-cache.ts": "solo-toolchain-cache is forced off by resolveSetup",
    "src/lib/soldr-mini-cache.ts": "soldr-mini-cache is forced off by resolveSetup",
    "src/lib/symlinked-workspace.ts": "pass-through wrapper (#826); the gate stays with each caller, which this scan still lists",
    "src/lib/verdict-setup.ts": "verdicts are proof of finished work and stay on every profile",
  };
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".ts") && /\brestoreCache\(|\.restoreCache\(|restoreCache\s*\?\?/.test(fs.readFileSync(p, "utf8"))) {
        found.push(path.relative(process.cwd(), p).split(path.sep).join("/"));
      }
    }
  };
  walk(path.join(process.cwd(), "src"));
  for (const file of found) assert.ok(file in reviewed, `${file} restores from the Actions cache without a persistent-root review`);
  for (const gated of ["src/main.ts", "src/lib/cook-cache.ts", "src/lib/cold-marker.ts"]) {
    assert.match(fs.readFileSync(gated, "utf8"), /remoteCacheBypassed\(/, gated);
  }
});

test("#691: a cold persistent layer may read (never write) the Actions cache to seed itself", () => {
  process.env["GITHUB_EVENT_NAME"] = "push";
  process.env[PERSISTENT_ROOT_ENV] = "/srv/root";
  const logs: string[] = [];
  assert.equal(remoteCacheBypassed("build-cache", (m) => logs.push(m), process.env, { seedFromActions: true }), false);
  assert.match(logs.join("\n"), /build-cache: persistent-root \/srv\/root is cold; seeding read-only from the GitHub Actions cache/);
  // A warm layer on the same root is still bypassed.
  assert.equal(remoteCacheBypassed("cargo-registry", (m) => logs.push(m), process.env, { seedFromActions: false }), true);
  // Seeding never writes back: the save gate refuses both seeded layers.
  assert.equal(allowCacheSave("build-cache", (m) => logs.push(m)), false);
  assert.equal(allowCacheSave("cargo-registry-cache", (m) => logs.push(m)), false);
  assert.match(logs.join("\n"), /cargo-registry-cache: save skipped: persistent-root \/srv\/root/);
});

// --- resolveSetup layout ------------------------------------------------

async function resolveUnderRoot(prepare: (root: string) => void = () => undefined, extraEnv: Record<string, string> = {}) {
  const base = mkTmp();
  const workspace = path.join(base, "ws");
  const runnerTemp = path.join(base, "tmp");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(runnerTemp, { recursive: true });
  fs.writeFileSync(path.join(workspace, "Cargo.lock"), "# lock\n");
  const root = path.join(base, "persist");
  prepare(root);
  const env: Record<string, string | undefined> = {
    ACTION_WORKSPACE: workspace,
    RUNNER_TEMP: runnerTemp,
    HOME: path.join(base, "home"),
    CARGO_HOME: "/usr/local/cargo",
    RUSTUP_HOME: "/usr/local/rustup",
    INPUT_VERSION: "0.7.11",
    INPUT_TIMESTAMPS: "false",
    "INPUT_CARGO-REGISTRY-CACHE": "true",
    "INPUT_SOLO-TOOLCHAIN-CACHE": "true",
    "INPUT_PERSISTENT-ROOT": root,
    ...extraEnv,
  };
  const ctx: ActionContext = {
    env,
    workspace,
    runnerTemp,
    runnerOs: "Linux",
    runnerArch: "X64",
    githubSha: "0123456789abcdef",
    githubToken: "",
    parentSha: "",
    logger: createLogger(env),
  };
  const inputs = readRawInputs(env);
  const result = await resolveSetup(ctx, inputs, {
    fetchReleaseTag: async () => "v0.7.11",
    systemRustupOverride: async () => false,
  });
  return { root, inputs, result };
}

/** A root whose previous job left a registry and a zccache store behind. */
function warmRoot(root: string): void {
  const layout = persistentLayout(root);
  fs.mkdirSync(path.join(layout.cargoHome, "registry", "index"), { recursive: true });
  const zccache = path.join(`${layout.cacheDir}-soldr`, "cache", "zccache", "artifacts");
  fs.mkdirSync(zccache, { recursive: true });
  fs.writeFileSync(path.join(zccache, "a"), "x");
}

test("resolveSetup moves cache-dir, zccache, RUSTUP_HOME and CARGO_HOME under the root and drops Actions-cache layers", async () => {
  const { root, inputs, result } = await resolveUnderRoot(warmRoot);
  const layout = persistentLayout(root);
  assert.equal(result.persistentRoot, root);
  assert.equal(result.cargoHome, layout.cargoHome);
  assert.equal(result.rustupHome, layout.rustupHome);
  assert.ok(result.setupCache.setupCachePath.startsWith(root + path.sep), result.setupCache.setupCachePath);
  assert.ok(result.buildCache.path.startsWith(root + path.sep), `zccache ${result.buildCache.path}`);
  assert.equal(result.cargoRegistryCache.enabled, false);
  assert.equal(result.cargoRegistryCache.seedFromActions, false);
  assert.equal(result.buildCache.seedFromActions, false);
  assert.equal(result.targetCache.enabled, false);
  assert.equal(inputs.soloToolchainCache, "false");
  assert.equal(inputs.soldrMiniCache, "false");
});

test("#691: a cold root seeds its zccache and cargo-registry layers from the Actions cache", async () => {
  const { result, inputs } = await resolveUnderRoot(undefined, { SETUP_SOLDR_ZCCACHE_SEED: "true" });
  assert.equal(result.buildCache.enabled, true);
  assert.equal(result.buildCache.seedFromActions, true);
  assert.equal(result.cargoRegistryCache.enabled, true);
  assert.equal(result.cargoRegistryCache.seedFromActions, true);
  assert.ok(result.cargoRegistryCache.path.startsWith(result.persistentRoot! + path.sep), result.cargoRegistryCache.path);
  // The other layers stay off on a root, cold or not.
  assert.equal(result.targetCache.enabled, false);
  assert.equal(inputs.soloToolchainCache, "false");
});

test("#691: a root keys its zccache seed like a GitHub-hosted run of the same job", async () => {
  // On a root RUSTUP_HOME sits outside cache-dir, so the setup-cache layout
  // differs from a hosted run's managed toolchain. That layout says nothing
  // about zccache content and must not split the build-cache key, or a cold
  // root never finds the hosted store it should seed from.
  const { result: rooted } = await resolveUnderRoot();
  const { result: hosted } = await resolveUnderRoot(undefined, {
    "INPUT_PERSISTENT-ROOT": "",
    RUSTUP_HOME: "",
    CARGO_HOME: "",
  });
  assert.equal(hosted.persistentRoot ?? "", "");
  assert.equal(rooted.buildCache.restoreKeyToolchain, hosted.buildCache.restoreKeyToolchain);
  assert.equal(rooted.buildCache.key, hosted.buildCache.key);
});

test("#691: seeding never overrides an explicit cargo-registry-cache: false", async () => {
  const { result } = await resolveUnderRoot(undefined, { "INPUT_CARGO-REGISTRY-CACHE": "false", SETUP_SOLDR_ZCCACHE_SEED: "true" });
  assert.equal(result.cargoRegistryCache.enabled, false);
  assert.equal(result.cargoRegistryCache.seedFromActions, false);
  assert.equal(result.buildCache.seedFromActions, true);
});

/** What the soldr broker's sweep of a retired route leaves behind (gh-runner#75). */
function sweptZccache(root: string): void {
  const zccache = path.join(`${persistentLayout(root).cacheDir}-soldr`, "cache", "zccache");
  const route = path.join(zccache, "daemon-state", "embedded-v1-soldr-daemon-b7d6a3f126fe039d69d6cb4afc46e85a");
  fs.mkdirSync(route, { recursive: true });
  fs.writeFileSync(path.join(route, "image-source"), "/x/soldr-daemon\n");
  fs.mkdirSync(path.join(zccache, "logs"), { recursive: true });
  fs.writeFileSync(path.join(zccache, "logs", "last-session-stats.json"), "{}");
  fs.mkdirSync(path.join(zccache, "history", "1"), { recursive: true });
  fs.writeFileSync(path.join(zccache, "history", "1", "compile_journal.jsonl"), "{}\n");
}

test("gh-runner#75: a zccache dir holding only bookkeeping is cold; one artifact makes it warm", () => {
  const root = mkTmp();
  const zccache = path.join(`${persistentLayout(root).cacheDir}-soldr`, "cache", "zccache");
  assert.equal(zccacheStoreCold(zccache), true, "missing dir");
  sweptZccache(root);
  assert.equal(zccacheStoreCold(zccache), true, "swept store");
  const store = path.join(zccache, "daemon-state", "embedded-v1-soldr-daemon-b7d6a3f126fe039d69d6cb4afc46e85a", "v1.15.12");
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, ".writer.lock"), "");
  assert.equal(zccacheStoreCold(zccache), true, "a store with only its writer lock");
  fs.mkdirSync(path.join(store, "objects", "ab"), { recursive: true });
  fs.writeFileSync(path.join(store, "objects", "ab", "cdef"), "artifact");
  assert.equal(zccacheStoreCold(zccache), false);
});

test("gh-runner#75: a root whose zccache store was swept seeds from the Actions cache where the host opts in", async () => {
  const { result } = await resolveUnderRoot(sweptZccache, { SETUP_SOLDR_ZCCACHE_SEED: "true" });
  assert.equal(result.buildCache.seedFromActions, true);
});

test("gh-runner#75: a cold root does not seed its zccache store unless the host opts in", async () => {
  // zccache keys hold the daemon route and absolute paths: a hosted store
  // seeded on a Dell root downloaded 363 MB in 115 s and then missed all
  // 383 units (forge-ci/bosn job 137142553411). The registry seed, which is
  // path-free, stays on.
  const { result } = await resolveUnderRoot();
  assert.equal(result.buildCache.enabled, true);
  assert.equal(result.buildCache.seedFromActions, false);
  assert.equal(result.cargoRegistryCache.seedFromActions, true);
});

test("gh-runner#75: the seed asks for the hosted archive path and lands under this runner's workspace", () => {
  const seed = hostedSeedPaths({
    archivePath: "/var/cache/obs-runner/slots/s/setup-soldr/linux-x64-u1001/setup-soldr-soldr/cache/zccache.tar.zst",
    persistentRoot: "/var/cache/obs-runner/slots/s/setup-soldr/linux-x64-u1001",
    workspace: "/var/lib/obs-runner/forge-ci/r1/_work/bosn/bosn",
    repository: "forge-ci/bosn",
    platform: "linux",
  });
  // The exact string a GitHub-hosted Linux run passed to saveCache.
  assert.deepEqual(seed, {
    versionPath: "/home/runner/work/_temp/setup-soldr-soldr/cache/zccache.tar.zst",
    landingPath: "/var/lib/obs-runner/forge-ci/r1/_work/_temp/setup-soldr-soldr/cache/zccache.tar.zst",
  });
  assert.equal(hostedSeedPaths({
    archivePath: "/elsewhere/zccache.tar.zst",
    persistentRoot: "/var/cache/root",
    workspace: "/w/r/r",
    repository: "o/r",
    platform: "linux",
  }), null, "an archive outside the root has no hosted twin");
  assert.equal(hostedSeedPaths({
    archivePath: "/var/cache/root/setup-soldr-soldr/cache/zccache.tar.zst",
    persistentRoot: "/var/cache/root",
    workspace: "/w/r/r",
    repository: "",
    platform: "linux",
  }), null, "no repository, no hosted workspace");
});

test("gh-runner#75: moveSeededArchive moves the extracted archive into the root", () => {
  const dir = mkTmp();
  const from = path.join(dir, "temp", "zccache.tar.zst");
  const to = path.join(dir, "root", "cache", "zccache.tar.zst");
  fs.mkdirSync(path.dirname(from), { recursive: true });
  fs.writeFileSync(from, "zstd");
  moveSeededArchive(from, to);
  assert.equal(fs.readFileSync(to, "utf8"), "zstd");
  assert.equal(fs.existsSync(from), false);
  moveSeededArchive(to, to);
  assert.equal(fs.readFileSync(to, "utf8"), "zstd", "moving onto itself is a no-op");
});

// --- ledger -------------------------------------------------------------

test("ledger: a persistent layer hits only when it held content the phase left alone", () => {
  const dir = mkTmp();
  const empty = probeDir(path.join(dir, "missing"));
  fs.mkdirSync(path.join(dir, "toolchains", "1.95.0"), { recursive: true });
  fs.writeFileSync(path.join(dir, "toolchains", "1.95.0", "rustc"), "12345");
  const before = probeDir(path.join(dir, "toolchains"));
  assert.equal(before.bytes, 5);
  assert.equal(persistentLayerStatus(empty, before), "miss");
  assert.equal(persistentLayerStatus(before, probeDir(path.join(dir, "toolchains"))), "hit");
  // Shallow before-probe returns identical hit/miss status without walking subtrees.
  const shallowBefore = probeDirEntries(path.join(dir, "toolchains"));
  assert.equal(shallowBefore.exists, true);
  assert.deepEqual(shallowBefore.entries, ["1.95.0"]);
  assert.equal(shallowBefore.bytes, 0);
  assert.equal(persistentLayerStatus(probeDirEntries(path.join(dir, "missing")), before), "miss");
  assert.equal(persistentLayerStatus(shallowBefore, probeDir(path.join(dir, "toolchains"))), "hit");
  assert.equal(persistentLayerStatus(shallowBefore, probeDirEntries(path.join(dir, "toolchains"))), "hit");
  fs.mkdirSync(path.join(dir, "toolchains", "nightly"));
  assert.equal(persistentLayerStatus(before, probeDir(path.join(dir, "toolchains"))), "miss");
  assert.equal(persistentLayerStatus(shallowBefore, probeDir(path.join(dir, "toolchains"))), "miss");
  assert.equal(persistentLayerStatus(shallowBefore, probeDirEntries(path.join(dir, "toolchains"))), "miss");
  // #752: main.ts must use shallow probeDirEntries (never recursive probeDir) for persistent-root ledger probes.
  const mainSrc = fs.readFileSync("src/main.ts", "utf8");
  assert.doesNotMatch(mainSrc, /\bprobeDir\s*\(/);
  assert.ok((mainSrc.match(/\bprobeDirEntries\s*\(/g) ?? []).length >= 2);
});

test("#691 ledger: a cold layer filled from the Actions cache reports seeded-from-actions", () => {
  const dir = mkTmp();
  const empty = probeDir(path.join(dir, "zccache"));
  fs.mkdirSync(path.join(dir, "zccache"));
  fs.writeFileSync(path.join(dir, "zccache", "blob"), "123");
  const after = probeDir(path.join(dir, "zccache"));
  assert.equal(persistentLayerStatus(empty, after, true), "seeded-from-actions");
  // No seed, or a seed that brought nothing: an ordinary miss.
  assert.equal(persistentLayerStatus(empty, after, false), "miss");
  assert.equal(persistentLayerStatus(empty, empty, true), "miss");
  const ledger = summarizeLedger("persistent-root", dir, "fresh", [
    { layer: "zccache", status: "seeded-from-actions", bytes: 3, durationMs: 900, savedMs: null },
    { layer: "soldr", status: "miss", bytes: 10, durationMs: 2000, savedMs: null },
  ]);
  assert.deepEqual(ledger.totals, { hits: 0, partial: 0, misses: 1, seeded: 1, bytes: 13, durationMs: 2900, savedMs: 0 });
  assert.match(describeLedger(ledger), /persistent-root \(fresh\) hits=0 partial=0 seeded=1 misses=1 .*zccache=seeded-from-actions/);
});

test("ledger: a hit is credited with the duration of the layer's last miss on the root", () => {
  const root = mkTmp();
  appendLedgerHistory(root, { at: "t1", runId: "1", layers: [{ layer: "rust-toolchain", status: "miss", durationMs: 61_000 }] });
  appendLedgerHistory(root, { at: "t2", runId: "2", layers: [{ layer: "rust-toolchain", status: "hit", durationMs: 300 }] });
  const history = readLedgerHistory(root);
  assert.equal(history.length, 2);
  assert.equal(lastMissDurationMs(history, "rust-toolchain"), 61_000);
  assert.equal(lastMissDurationMs(history, "soldr"), null);

  const ledger = summarizeLedger("persistent-root", root, "clean", [
    { layer: "rust-toolchain", status: "hit", bytes: 1000, durationMs: 300, savedMs: 61_000 },
    { layer: "soldr", status: "miss", bytes: 10, durationMs: 2000, savedMs: null },
  ]);
  assert.deepEqual(ledger.totals, { hits: 1, partial: 0, misses: 1, seeded: 0, bytes: 1010, durationMs: 2300, savedMs: 61_000 });
  assert.match(describeLedger(ledger), /persistent-root \(clean\) hits=1 partial=0 seeded=0 misses=1 .*saved=61\.0s/);
});

test("ledger: hosted restores map exact to hit, restore-key to partial, none to miss", () => {
  const layers = ledgerLayersFromRestores([
    { label: "setup-cache", operation: "restore", hit: true, matchedKey: "a", archiveBytes: 5, durationMs: 100 },
    { label: "build-cache", operation: "restore", hit: false, matchedKey: "old", archiveBytes: 9, durationMs: 200 },
    { label: "target-cache", operation: "restore", hit: false, matchedKey: "", archiveBytes: null, durationMs: 50 },
    { label: "build-cache", operation: "save", hit: false, matchedKey: "", archiveBytes: 1, durationMs: 1 },
  ]);
  assert.deepEqual(layers.map((l) => [l.layer, l.status]), [["setup-cache", "hit"], ["build-cache", "partial"], ["target-cache", "miss"]]);
});

// --- post ---------------------------------------------------------------

test("post marks the root clean only when setup completed", async () => {
  const { closePersistentRootIfComplete } = (await import("../src/post.js")) as {
    closePersistentRootIfComplete: (log: (m: string) => void, warn: (m: string) => void, getState: (n: string) => string) => void;
  };
  const root = mkTmp();
  openPersistentSession(root, identity("dell-1", "1"));
  const warnings: string[] = [];
  closePersistentRootIfComplete(() => undefined, (m) => warnings.push(m), (n) => ({ persistentRoot: root, persistentMainComplete: "false" })[n] ?? "");
  assert.equal(fs.existsSync(path.join(root, CLEAN_MARKER)), false);
  assert.match(warnings.join("\n"), /left unclean/);
  closePersistentRootIfComplete(() => undefined, () => undefined, (n) => ({ persistentRoot: root, persistentMainComplete: "true" })[n] ?? "");
  assert.equal(fs.existsSync(path.join(root, CLEAN_MARKER)), true);
});

// --- #762: explicit slot identity, liveness proof, session lock, fail-closed & telemetry ---

function makeProcStat(pid: number, comm: string, state: string, ppid: number, startTicks: string): string {
  // Fields 3..22: state, ppid, pgrp..itrealvalue (17 zeros), starttime.
  const filler = Array.from({ length: 17 }, () => "0").join(" ");
  return `${pid} (${comm}) ${state} ${ppid} ${filler} ${startTicks} 0 0`;
}

test("#762: resolveSlotName prioritizes SETUP_SOLDR_SLOT > FORGE_SLOT_NAME > OBS_RUNNER_NAME > runnerSlot(RUNNER_NAME)", () => {
  assert.equal(
    resolveSlotName({
      SETUP_SOLDR_SLOT: "slot-a",
      FORGE_SLOT_NAME: "slot-b",
      OBS_RUNNER_NAME: "slot-c",
      RUNNER_NAME: "slot-d-jit-deadbeef",
    }),
    "slot-a",
  );
  assert.equal(
    resolveSlotName({
      SETUP_SOLDR_SLOT: "   ",
      FORGE_SLOT_NAME: "slot-b",
      OBS_RUNNER_NAME: "slot-c",
      RUNNER_NAME: "slot-d-jit-deadbeef",
    }),
    "slot-b",
  );
  assert.equal(
    resolveSlotName({
      OBS_RUNNER_NAME: "slot-c",
      RUNNER_NAME: "slot-d-ephemeral-ulid-01HZY",
    }),
    "slot-c",
  );
  assert.equal(
    resolveSlotName({ RUNNER_NAME: "dell-10-jit-0123456789abcdef" }),
    "dell-10",
  );
  assert.equal(resolveSlotName({}), "");

  const id = sessionIdentity({
    RUNNER_NAME: "dell-10-ephemeral-xyz",
    OBS_RUNNER_NAME: "dell-10",
    GITHUB_RUN_ID: "42",
    GITHUB_RUN_ATTEMPT: "2",
    GITHUB_JOB: "test",
    SETUP_SOLDR_HOLDER_ID: "holder-uuid-1",
    SETUP_SOLDR_HOLDER_LOCK: "/opt/forge/soldr/.slot-holder/holder-uuid-1.lock",
  });
  assert.deepEqual(id, {
    runner: "dell-10-ephemeral-xyz",
    runId: "42",
    runAttempt: "2",
    job: "test",
    slot: "dell-10",
    holderId: "holder-uuid-1",
    holderLock: "/opt/forge/soldr/.slot-holder/holder-uuid-1.lock",
  });
});

test("#762: choosePersistentRoot uses resolveSlotName for non-fixed-root slotRoot() and propagates descriptor.failClosed", () => {
  const markerChoice = choosePersistentRoot({
    input: "auto",
    env: {
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_NAME: "dell-10-jit-abcdef0123456789",
    },
    platform: "linux",
    arch: "x64",
    uid: 1001,
    descriptorPaths: ["/var/cache/obs-runner/.persistent-cache"],
    readFile: files({ "/var/cache/obs-runner/.persistent-cache": "dell\n" }),
  });
  assert.equal(
    markerChoice.root,
    path.join("/var/cache/obs-runner", "slots", "dell-10", "setup-soldr", "linux-x64-u1001"),
  );

  const explicitSlotChoice = choosePersistentRoot({
    input: "auto",
    env: {
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_NAME: "arc-ephemeral-runner-9999",
      OBS_RUNNER_NAME: "dell-canonical-slot",
    },
    platform: "linux",
    arch: "x64",
    uid: 0,
    descriptorPaths: ["/d.json"],
    readFile: files({ "/d.json": '{"schema":1,"store":"/srv/store","failClosed":true}' }),
  });
  assert.equal(
    explicitSlotChoice.root,
    path.join(path.resolve("/srv/store"), "slots", "dell-canonical-slot", "setup-soldr", "linux-x64-u0"),
  );
  assert.equal(explicitSlotChoice.failClosed, true);

  assert.deepEqual(
    parseDescriptor("/d.json", '{"schema":1,"store":"/x","root":"/opt/forge/soldr","failClosed":true}'),
    { store: path.resolve("/x"), root: path.resolve("/opt/forge/soldr"), failClosed: true },
  );
  assert.equal(parseDescriptor("/d.json", '{"schema":1,"store":"/x","failClosed":"yes"}'), null);
});

test("#762: host-reaped tombstone (session-reaped.json and inline reaped flag) recovers immediately", () => {
  const root = mkTmp();
  const now = Date.parse("2026-12-09T05:00:00Z");
  openPersistentSession(root, identity("completely-old-runner", "100"), {
    now: () => now,
    linuxBootId: () => "boot-1",
    findWorker: () => null,
  });
  fs.mkdirSync(path.join(root, "cargo"));
  const stateDir = path.join(root, STATE_DIR);
  const prev = JSON.parse(fs.readFileSync(path.join(stateDir, "session.json"), "utf8")) as SessionRecord;

  // Mismatched tombstone does not authorize recovery.
  writeFileAtomic(
    path.join(stateDir, "session-reaped.json"),
    JSON.stringify({ schema: 1, openedAt: "1999-01-01T00:00:00.000Z", pid: prev.pid }),
  );
  assert.equal(readReapedTombstone(stateDir, prev), false);
  const stillBusy = openPersistentSession(root, identity("totally-new-runner", "101"), {
    now: () => now + 5_000,
    linuxBootId: () => "boot-1",
    findWorker: () => null,
  });
  assert.equal(stillBusy.outcome, "busy");

  // Matching tombstone recovers immediately (0 ms) and cleans up the tombstone file.
  writeFileAtomic(
    path.join(stateDir, "session-reaped.json"),
    JSON.stringify({ schema: 1, openedAt: prev.openedAt, pid: prev.pid, reason: "reap" }),
  );
  assert.equal(readReapedTombstone(stateDir, prev), true);
  const reaped = openPersistentSession(root, identity("totally-new-runner", "102"), {
    now: () => now + 6_000,
    linuxBootId: () => "boot-1",
    findWorker: () => null,
  });
  assert.equal(reaped.outcome, "recovered");
  assert.match(reaped.detail, /reaped by host/);
  assert.equal(fs.existsSync(path.join(stateDir, "session-reaped.json")), false);

  // Inline `reaped: true` on session.json also recovers immediately.
  fs.mkdirSync(path.join(root, "cargo"));
  const curr = JSON.parse(fs.readFileSync(path.join(stateDir, "session.json"), "utf8")) as SessionRecord;
  writeFileAtomic(path.join(stateDir, "session.json"), JSON.stringify({ ...curr, reaped: true }));
  const inlineReaped = openPersistentSession(root, identity("third-runner", "103"), {
    now: () => now + 7_000,
    linuxBootId: () => "boot-1",
    findWorker: () => null,
  });
  assert.equal(inlineReaped.outcome, "recovered");
  assert.match(inlineReaped.detail, /reaped by host/);
});

test("#762: cross-boot bootId mismatch recovers immediately without SETUP_SOLDR_PERSISTENT_CHECKPOINT=boot", () => {
  const root = mkTmp();
  const now = Date.parse("2026-12-09T05:00:00Z");
  openPersistentSession(root, identity("runner-before-reboot", "100"), {
    now: () => now,
    linuxBootId: () => "11111111-1111-1111-1111-111111111111",
    findWorker: () => null,
  });
  fs.mkdirSync(path.join(root, "cargo"));
  const saved = JSON.parse(fs.readFileSync(path.join(root, STATE_DIR, "session.json"), "utf8")) as SessionRecord;
  assert.equal(saved.bootId, "11111111-1111-1111-1111-111111111111");

  // Same boot with different runner -> busy.
  const sameBoot = openPersistentSession(root, identity("runner-after-reboot", "101"), {
    now: () => now + 5_000,
    linuxBootId: () => "11111111-1111-1111-1111-111111111111",
    findWorker: () => null,
  });
  assert.equal(sameBoot.outcome, "busy");

  // Different boot -> immediate recovery regardless of runner name.
  const nextBoot = openPersistentSession(root, identity("runner-after-reboot", "102"), {
    now: () => now + 6_000,
    linuxBootId: () => "22222222-2222-2222-2222-222222222222",
    findWorker: () => null,
  });
  assert.equal(nextBoot.outcome, "recovered");
  assert.match(nextBoot.detail, /previous boot/);
  assert.equal(fs.existsSync(path.join(root, "cargo")), false);
});

test("#762: holderLock held returns busy even on identical slot; free/missing recovers immediately regardless of runner name", () => {
  const root = mkTmp();
  const lockDir = mkTmp("holder-locks-");
  const lock1 = path.join(lockDir, "holder-1.lock");
  fs.writeFileSync(lock1, "");
  const now = Date.parse("2026-12-09T05:00:00Z");

  openPersistentSession(
    root,
    {
      ...identity("dell-10-jit-aaaa", "100"),
      slot: "dell-10",
      holderId: "holder-1",
      holderLock: lock1,
    },
    { now: () => now, linuxBootId: () => "boot-1", findWorker: () => null },
  );
  fs.mkdirSync(path.join(root, "cargo"));

  // Double-spawn safety: same slot name + same runner name, different holderId, lock HELD -> busy!
  const doubleSpawn = openPersistentSession(
    root,
    {
      ...identity("dell-10-jit-aaaa", "101"),
      slot: "dell-10",
      holderId: "holder-2",
      holderLock: path.join(lockDir, "holder-2.lock"),
    },
    {
      now: () => now + 10_000,
      linuxBootId: () => "boot-1",
      findWorker: () => null,
      probeHolderLock: () => "held",
    },
  );
  assert.equal(doubleSpawn.outcome, "busy");
  assert.match(doubleSpawn.detail, /live holder lock/);
  assert.ok(fs.existsSync(path.join(root, "cargo")), "live holder cache must not be touched");

  // Dead holder lock ("free") -> unlinks dead lockfile and recovers immediately even with totally different runner & slot!
  const deadFree = openPersistentSession(
    root,
    {
      ...identity("totally-different-ulid-runner", "102"),
      slot: "different-slot",
      holderId: "holder-3",
      holderLock: path.join(lockDir, "holder-3.lock"),
    },
    {
      now: () => now + 11_000,
      linuxBootId: () => "boot-1",
      findWorker: () => null,
      probeHolderLock: () => "free",
    },
  );
  assert.equal(deadFree.outcome, "recovered");
  assert.match(deadFree.detail, /holder lock free/);
  assert.equal(fs.existsSync(lock1), false, "dead holder lockfile should be best-effort unlinked");

  // Dead holder lock ("missing") -> recovers immediately even with different runner & slot.
  fs.mkdirSync(path.join(root, "cargo"));
  const deadMissing = openPersistentSession(
    root,
    {
      ...identity("another-runner-format", "103"),
      slot: "yet-another-slot",
      holderId: "holder-4",
    },
    {
      now: () => now + 12_000,
      linuxBootId: () => "boot-1",
      findWorker: () => null,
      probeHolderLock: () => "missing",
    },
  );
  assert.equal(deadMissing.outcome, "recovered");
  assert.match(deadMissing.detail, /holder lock missing/);
});

test("#762: same holderId (static runner moving to next job) recovers immediately without probing its own lock", () => {
  const root = mkTmp();
  const now = Date.parse("2026-12-09T05:00:00Z");
  openPersistentSession(
    root,
    {
      ...identity("static-runner-1", "100"),
      slot: "static-1",
      holderId: "container-abc",
      holderLock: "/opt/forge/soldr/.slot-holder/container-abc.lock",
    },
    { now: () => now, linuxBootId: () => "boot-1", findWorker: () => null },
  );
  fs.mkdirSync(path.join(root, "cargo"));

  const nextJob = openPersistentSession(
    root,
    {
      ...identity("static-runner-renamed", "101"),
      slot: "static-2",
      holderId: "container-abc",
      holderLock: "/opt/forge/soldr/.slot-holder/container-abc.lock",
    },
    {
      now: () => now + 5_000,
      linuxBootId: () => "boot-1",
      findWorker: () => null,
      probeHolderLock: () => assert.fail("same holderId must not probe its own live lock"),
    },
  );
  assert.equal(nextJob.outcome, "recovered");
  assert.match(nextJob.detail, /same holder container-abc/);
});

test("#762: probeHolderLock distinguishes missing, free, and live flock on Linux", async (t) => {
  if (process.platform !== "linux") {
    t.skip("kernel flock probe test requires Linux");
    return;
  }
  const dir = mkTmp("probe-flock-");
  const missing = path.join(dir, "does-not-exist.lock");
  assert.equal(probeHolderLock(missing), "missing");
  assert.equal(fs.existsSync(missing), false, "probeHolderLock must never create a missing lockfile");

  const lockFile = path.join(dir, "live.lock");
  fs.writeFileSync(lockFile, "");
  assert.equal(probeHolderLock(lockFile), "free");

  const ready = path.join(dir, "ready");
  const child = spawn(
    "flock",
    ["-x", lockFile, "sh", "-c", 'printf ok > "$1"; sleep 30', "--", ready],
    { stdio: "ignore", detached: true },
  );
  try {
    const deadline = Date.now() + 5_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(fs.existsSync(ready), true, "flock holder child started");
    assert.equal(probeHolderLock(lockFile), "held");
  } finally {
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }
  const releaseDeadline = Date.now() + 3_000;
  while (probeHolderLock(lockFile) === "held" && Date.now() < releaseDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(probeHolderLock(lockFile), "free");
});

test("#762: ancestor worker PID parsing, traversal, and liveness (alive vs dead vs PID-reused vs zombie)", () => {
  const weird = parseProcStat(makeProcStat(42, "Runner (v2) Worker", "S", 10, "987654"));
  assert.deepEqual(weird, { pid: 42, comm: "Runner (v2) Worker", state: "S", ppid: 10, startTicks: "987654" });

  const tree: Record<number, string> = {
    300: makeProcStat(300, "node", "R", 200, "3000"),
    200: makeProcStat(200, "Runner.Worker", "S", 100, "2000"),
    100: makeProcStat(100, "Runner.Listener", "S", 1, "1000"),
  };
  const found = findAncestorWorker(300, (p) => tree[p] ?? null, () => "pid:[42]");
  assert.deepEqual(found, { pid: 200, startTicks: "2000", pidNs: "pid:[42]", comm: "Runner.Worker" });

  // Fallback to Runner.Listener when no Runner.Worker is in the chain.
  const listenerOnly: Record<number, string> = {
    300: makeProcStat(300, "node", "R", 100, "3000"),
    100: makeProcStat(100, "Runner.Listener", "S", 1, "1000"),
  };
  assert.deepEqual(
    findAncestorWorker(300, (p) => listenerOnly[p] ?? null, () => "pid:[42]"),
    { pid: 100, startTicks: "1000", pidNs: "pid:[42]", comm: "Runner.Listener" },
  );

  // isWorkerAlive cases: alive, dead (ENOENT), PID reused (different startTicks), zombie (Z), different pidNs.
  assert.equal(
    isWorkerAlive(200, "2000", "pid:[42]", {
      readStat: (p) => tree[p] ?? null,
      readNs: () => "pid:[42]",
    }),
    true,
  );
  assert.equal(
    isWorkerAlive(200, "2000", "pid:[42]", {
      readStat: () => null,
      readNs: () => "pid:[42]",
    }),
    false,
  );
  assert.equal(
    isWorkerAlive(200, "2000", "pid:[42]", {
      readStat: () => makeProcStat(200, "other-proc", "S", 1, "99999"),
      readNs: () => "pid:[42]",
    }),
    false,
  );
  assert.equal(
    isWorkerAlive(200, "2000", "pid:[42]", {
      readStat: () => makeProcStat(200, "Runner.Worker", "Z", 100, "2000"),
      readNs: () => "pid:[42]",
    }),
    false,
  );
  assert.equal(
    isWorkerAlive(200, "2000", "pid:[42]", {
      readStat: (p) => tree[p] ?? null,
      readNs: () => "pid:[99]",
    }),
    false,
  );

  // End-to-end Tier 5 in openPersistentSession:
  const root = mkTmp();
  const now = Date.parse("2026-12-09T05:00:00Z");
  openPersistentSession(root, identity("bare-metal-a", "100"), {
    now: () => now,
    linuxBootId: () => "boot-1",
    findWorker: () => ({ pid: 200, startTicks: "2000", pidNs: "pid:[42]" }),
  });
  fs.mkdirSync(path.join(root, "cargo"));

  // Alive worker -> busy even with matching slot!
  const aliveBusy = openPersistentSession(root, identity("bare-metal-a", "101"), {
    now: () => now + 10_000,
    linuxBootId: () => "boot-1",
    findWorker: () => ({ pid: 500, startTicks: "5000", pidNs: "pid:[42]" }),
    isWorkerAlive: () => true,
  });
  assert.equal(aliveBusy.outcome, "busy");
  assert.match(aliveBusy.detail, /live worker pid 200/);

  // Dead/recycled worker -> recovered immediately even with different runner name!
  const deadRecover = openPersistentSession(root, identity("bare-metal-renamed", "102"), {
    now: () => now + 11_000,
    linuxBootId: () => "boot-1",
    findWorker: () => ({ pid: 500, startTicks: "5000", pidNs: "pid:[42]" }),
    isWorkerAlive: () => false,
  });
  assert.equal(deadRecover.outcome, "recovered");
  assert.match(deadRecover.detail, /worker pid 200 exited/);
});

test("#762: canonical slot match handles non-JIT runner names; backward clock skew clamps TTL; legacy session.json stays compatible", () => {
  const root = mkTmp();
  const now = Date.parse("2026-12-09T05:00:00Z");

  // Legacy schema 1 session.json (no slot, bootId, holderId, holderLock, workerPid).
  fs.mkdirSync(path.join(root, STATE_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, "cargo"));
  writeFileAtomic(
    path.join(root, STATE_DIR, "session.json"),
    JSON.stringify({
      schema: 1,
      runner: "legacy-slot-1",
      runId: "50",
      runAttempt: "1",
      job: "build",
      pid: 999999,
      openedAt: new Date(now).toISOString(),
    }),
  );

  // Backward clock jump within 5 min tolerance (-2 min) -> still busy for a different runner.
  const minorSkew = openPersistentSession(root, identity("other-runner", "51"), {
    now: () => now - 2 * 60_000,
    linuxBootId: () => "boot-1",
    findWorker: () => null,
  });
  assert.equal(minorSkew.outcome, "busy");

  // Backward clock jump beyond 5 min tolerance (-10 min) -> recovered instead of wedging >7h!
  const majorSkew = openPersistentSession(root, identity("other-runner", "52"), {
    now: () => now - 10 * 60_000,
    linuxBootId: () => "boot-1",
    findWorker: () => null,
  });
  assert.equal(majorSkew.outcome, "recovered");

  // Canonical explicit `slot` recovers even when RUNNER_NAME changes to non-`-jit-<hex>` format.
  const root2 = mkTmp();
  const openedUlid = openPersistentSession(
    root2,
    { ...identity("runner-ulid-01HZY1", "60"), slot: "dell-slot-7" },
    { now: () => now, linuxBootId: () => "boot-1", findWorker: () => null },
  );
  assert.equal(openedUlid.outcome, "fresh");
  fs.mkdirSync(path.join(root2, "cargo"));
  const sameCanonicalSlot = openPersistentSession(
    root2,
    { ...identity("runner-uuid-550e8400-e29b", "61"), slot: "dell-slot-7" },
    { now: () => now + 5_000, linuxBootId: () => "boot-1", findWorker: () => null },
  );
  assert.equal(sameCanonicalSlot.outcome, "recovered");
  assert.equal(fs.existsSync(path.join(root2, "cargo")), false);
});

test("#762: withSessionLock supports re-entrancy, O_CREAT|O_EXCL fallback, and stale excl lock recovery", () => {
  const dir = mkTmp("session-lock-");
  const stateDir = path.join(dir, STATE_DIR);

  // Re-entrant call in the same process does not deadlock.
  const val = withSessionLock(stateDir, () => withSessionLock(stateDir, () => "ok"));
  assert.equal(val, "ok");

  // O_CREAT|O_EXCL fallback cleans up lockfile and recovers stale lock from a dead PID / old boot.
  const lockPath = path.join(stateDir, ".session.lock");
  writeFileAtomic(lockPath, JSON.stringify({ pid: 999999999, bootId: "00000000-0000-0000-0000-000000000000" }));
  const exclVal = withSessionLock(stateDir, () => "excl-ok", { forceExcl: true, timeoutMs: 2_000 });
  assert.equal(exclVal, "excl-ok");
  assert.equal(fs.existsSync(lockPath), false, "excl lockfile removed on release");
});

test("#762: preparePersistentRoot emits JSONL fallback telemetry and enforces failClosed on busy and unusable", () => {
  const root = mkTmp();
  const telemetryDir = mkTmp("fallback-log-");
  const fallbackLog = path.join(telemetryDir, "fallback.jsonl");
  openPersistentSession(root, identity("dell-2", "1"), { findWorker: () => null });
  fs.mkdirSync(path.join(root, "cargo"));

  // Default (non-fail-closed) busy fallback emits structured log + appends JSONL record.
  const logs: string[] = [];
  const warnings: string[] = [];
  const degraded = preparePersistentRoot({
    input: root,
    env: {
      ...SELF_HOSTED,
      OBS_RUNNER_NAME: "dell-1",
      GITHUB_RUN_ID: "9",
      GITHUB_JOB: "build",
      GITHUB_RUN_ATTEMPT: "1",
      [PERSISTENT_FALLBACK_LOG_ENV]: fallbackLog,
    },
    dryRun: false,
    log: (m) => logs.push(m),
    warn: (m) => warnings.push(m),
  });
  assert.equal(degraded.root, null);
  assert.match(logs.join("\n"), /setup-soldr: persistent-root-fallback outcome=busy/);
  const lines1 = fs.readFileSync(fallbackLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(lines1.length, 1);
  assert.equal(lines1[0]!["schema"], 1);
  assert.equal(lines1[0]!["outcome"], "busy");
  assert.equal(lines1[0]!["root"], root);
  assert.equal(lines1[0]!["runner"], "dell-1");
  assert.equal(lines1[0]!["slot"], "dell-1");
  assert.equal(lines1[0]!["runId"], "9");
  assert.equal(lines1[0]!["job"], "build");

  // Fail-closed via SETUP_SOLDR_PERSISTENT_FAIL_CLOSED=1 throws on busy (and still logs telemetry).
  assert.throws(
    () =>
      preparePersistentRoot({
        input: root,
        env: {
          ...SELF_HOSTED,
          GITHUB_RUN_ID: "10",
          GITHUB_JOB: "build",
          GITHUB_RUN_ATTEMPT: "1",
          [PERSISTENT_FAIL_CLOSED_ENV]: "1",
          [PERSISTENT_FALLBACK_LOG_ENV]: fallbackLog,
        },
        dryRun: false,
        log: () => undefined,
        warn: () => undefined,
      }),
    /is busy.*fail-closed/,
  );

  // Fail-closed via descriptor.failClosed=true throws on unusable root (file in place of dir).
  const blockerFile = path.join(mkTmp(), "not-a-dir");
  fs.writeFileSync(blockerFile, "file");
  const unusableRoot = path.join(blockerFile, "sub");
  assert.throws(
    () =>
      preparePersistentRoot({
        input: "auto",
        env: {
          ...SELF_HOSTED,
          GITHUB_RUN_ID: "11",
          GITHUB_JOB: "build",
          GITHUB_RUN_ATTEMPT: "1",
          [PERSISTENT_FALLBACK_LOG_ENV]: fallbackLog,
        },
        dryRun: false,
        log: () => undefined,
        warn: () => undefined,
        choose: () => ({
          root: unusableRoot,
          source: "descriptor",
          reason: "host descriptor /etc/forge/setup-soldr.json",
          failClosed: true,
        }),
      }),
    /unusable.*fail-closed/,
  );

  // Explicit SETUP_SOLDR_PERSISTENT_FAIL_CLOSED=0 overrides descriptor.failClosed=true.
  const optedOut = preparePersistentRoot({
    input: "auto",
    env: {
      ...SELF_HOSTED,
      GITHUB_RUN_ID: "12",
      GITHUB_JOB: "build",
      GITHUB_RUN_ATTEMPT: "1",
      [PERSISTENT_FAIL_CLOSED_ENV]: "0",
      [PERSISTENT_FALLBACK_LOG_ENV]: fallbackLog,
    },
    dryRun: false,
    log: () => undefined,
    warn: () => undefined,
    choose: () => ({
      root: unusableRoot,
      source: "descriptor",
      reason: "host descriptor /etc/forge/setup-soldr.json",
      failClosed: true,
    }),
  });
  assert.equal(optedOut.root, null);

  const allEvents = fs.readFileSync(fallbackLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.equal(allEvents.length, 4);
  assert.deepEqual(
    allEvents.map((e) => e["outcome"]),
    ["busy", "busy", "unusable", "unusable"],
  );
});
