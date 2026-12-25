import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import {
  auditDependencyYanks,
  cratesIoSparsePath,
  readRegistryDependencies,
  waitForYankAuditResult,
  writeYankAuditResult,
  resolveYankAuditResult,
  yankAuditWorkerEnv,
  type YankAuditDependency,
} from "../src/lib/yank-audit.js";
import { describeEviction, evictRestoredEntries, type EvictionDeps, type RestoredEntry } from "../src/lib/yank-evict.js";
import { restoreFamily, S3Client, type Transport } from "../src/lib/s3-cache.js";

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

function dependency(name: string, version: string): YankAuditDependency {
  return { name, version, source: CRATES_IO };
}

function sparseFetch(records: Record<string, Array<{ vers: string; yanked: boolean }>>): typeof fetch {
  return (async (input: string | URL | Request): Promise<Response> => {
    const crateName = String(input).split("/").at(-1) ?? "";
    const body = (records[crateName] ?? []).map((record) => JSON.stringify(record)).join("\n");
    return new Response(body, { status: records[crateName] ? 200 : 404 });
  }) as typeof fetch;
}

function bundledWorkerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.SETUP_SOLDR_TEST_IMPORT;
  delete env.SETUP_SOLDR_SKIP_AUTOSTART;
  return env;
}

test("Cargo.lock parser selects registry packages and deduplicates the closure", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-lock-"));
  try {
    const lockfile = path.join(root, "Cargo.lock");
    fs.writeFileSync(lockfile, `
version = 4

[[package]]
name = "workspace"
version = "0.1.0"

[[package]]
name = "serde"
version = "1.0.0"
source = "${CRATES_IO}"

[[package]]
name = "serde"
version = "1.0.0"
source = "${CRATES_IO}"

[[package]]
name = "git-dep"
version = "2.0.0"
source = "git+https://example.invalid/repo"
`, "utf8");
    assert.deepEqual(readRegistryDependencies(lockfile), [dependency("serde", "1.0.0")]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sparse-index paths follow the crates.io name layout", () => {
  assert.equal(cratesIoSparsePath("a"), "1/a");
  assert.equal(cratesIoSparsePath("ab"), "2/ab");
  assert.equal(cratesIoSparsePath("abc"), "3/a/abc");
  assert.equal(cratesIoSparsePath("Serde_JSON"), "se/rd/serde_json");
});

test("audit reports the yanked crate and version", async () => {
  const result = await auditDependencyYanks(
    [dependency("serde", "1.0.0"), dependency("itoa", "1.0.0")],
    {
      fetchImpl: sparseFetch({
        serde: [{ vers: "1.0.0", yanked: true }],
        itoa: [{ vers: "1.0.0", yanked: false }],
      }),
    },
  );
  assert.equal(result.status, "yanked");
  assert.deepEqual(result.yanked, [{ name: "serde", version: "1.0.0" }]);
  assert.equal(result.checkedCount, 2);
});

test("audit reports clean only after every registry dependency is checked", async () => {
  const result = await auditDependencyYanks([dependency("serde", "1.0.0")], {
    fetchImpl: sparseFetch({ serde: [{ vers: "1.0.0", yanked: false }] }),
  });
  assert.equal(result.status, "clean");
  assert.equal(result.checkedCount, 1);
  assert.deepEqual(result.errors, []);
});

test("large restored closure checks all 488 dependencies", async () => {
  const dependencies = Array.from({ length: 488 }, (_, index) => dependency(`crate-${index}`, "1.0.0"));
  const result = await auditDependencyYanks(dependencies, {
    fetchImpl: (async () => new Response('{"vers":"1.0.0","yanked":false}\n')) as typeof fetch,
    overallTimeoutMs: 5_000,
  });
  assert.equal(result.status, "clean");
  assert.equal(result.checkedCount, 488);
});

test("registry failure and unsupported registries are not checked, never clean", async () => {
  const unreachable = await auditDependencyYanks([dependency("serde", "1.0.0")], {
    fetchImpl: (async () => { throw new Error("network unreachable"); }) as typeof fetch,
  });
  assert.equal(unreachable.status, "not-checked");
  assert.match(unreachable.errors?.[0] ?? "", /network unreachable/);

  const unsupported = await auditDependencyYanks([
    { name: "private", version: "1.2.3", source: "registry+https://registry.example/index" },
  ]);
  assert.equal(unsupported.status, "not-checked");
  assert.match(unsupported.errors?.[0] ?? "", /not supported/);
});

test("one global deadline aborts every stalled request wave before post joins", async () => {
  const stalledFetch = ((_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })) as typeof fetch;
  const dependencies = Array.from({ length: 40 }, (_, index) =>
    dependency(`crate-${index}`, "1.0.0"));
  const started = Date.now();
  const result = await auditDependencyYanks(dependencies, {
    fetchImpl: stalledFetch,
    concurrency: 2,
    requestTimeoutMs: 5_000,
    overallTimeoutMs: 25,
  });
  assert.equal(result.status, "not-checked");
  assert.ok(Date.now() - started < 1_000, "global deadline must not wait for successive waves");
  assert.ok(result.errors?.some((error) => /aborted|deadline/.test(error)));
});

test("global deadline settles even when a fetch ignores its abort signal", async () => {
  const neverSettles = (() => new Promise<Response>(() => {})) as typeof fetch;
  const started = Date.now();
  const result = await auditDependencyYanks([dependency("serde", "1.0.0")], {
    fetchImpl: neverSettles,
    requestTimeoutMs: 10,
    overallTimeoutMs: 25,
  });
  assert.equal(result.status, "not-checked");
  assert.equal(result.auditTimedOut, true);
  assert.ok(Date.now() - started < 1_000);
});

test("post join waits for a pending worker result", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-result-"));
  try {
    const resultPath = path.join(root, "result.json");
    writeYankAuditResult(resultPath, { status: "pending" });
    setTimeout(() => writeYankAuditResult(resultPath, {
      status: "clean",
      checkedAt: new Date().toISOString(),
      dependencyCount: 1,
      checkedCount: 1,
    }), 20);
    const result = await waitForYankAuditResult(resultPath, { timeoutMs: 1_000, pollMs: 5 });
    assert.equal(result.status, "clean");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("post join timeout is reported as not checked", async () => {
  const result = await waitForYankAuditResult("missing-result.json", {
    timeoutMs: 10,
    pollMs: 2,
  });
  assert.equal(result.status, "not-checked");
  assert.equal(result.joinTimedOut, true);
  assert.match(result.errors?.[0] ?? "", /did not finish/);
});

test("bundled audit worker writes a terminal result for an empty closure", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-bundle-"));
  try {
    const config = path.join(root, "config.json");
    const result = path.join(root, "result.json");
    fs.writeFileSync(config, JSON.stringify({ dependencies: [], requestTimeoutMs: 100, overallTimeoutMs: 100 }));
    const child = spawn(process.execPath, [path.resolve("dist/main.js"), "--setup-soldr-yank-audit-worker", config, result], { env: bundledWorkerEnv(), stdio: "pipe" });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
    assert.equal(JSON.parse(fs.readFileSync(result, "utf8")).status, "clean");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bundled worker crash leaves a non-clean result", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-crash-"));
  try {
    const result = path.join(root, "result.json");
    const child = spawn(process.execPath, [path.resolve("dist/main.js"), "--setup-soldr-yank-audit-worker", path.join(root, "missing-config.json"), result], { env: bundledWorkerEnv(), stdio: "pipe" });
    await new Promise((resolve) => child.on("close", resolve));
    assert.equal(JSON.parse(fs.readFileSync(result, "utf8")).status, "not-checked");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("killed bundled worker leaves pending and a foreground recheck recovers", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-kill-"));
  try {
    const result = path.join(root, "result.json");
    const config = path.join(root, "config.json");
    const preload = path.join(root, "stall.cjs");
    fs.writeFileSync(config, JSON.stringify({ dependencies: [dependency("serde", "1.0.0")], requestTimeoutMs: 5_000, overallTimeoutMs: 5_000 }));
    fs.writeFileSync(preload, "globalThis.fetch = () => new Promise(() => {});\n");
    writeYankAuditResult(result, { status: "pending" });
    const child = spawn(process.execPath, [path.resolve("dist/main.js"), "--setup-soldr-yank-audit-worker", config, result], {
      env: { ...bundledWorkerEnv(), NODE_OPTIONS: `--require=${preload}` }, stdio: "pipe",
    });
    await new Promise<void>((resolve, reject) => {
      // Liveness, not a stopwatch: a worker that exits fails at once, and a live
      // one may take as long as a loaded host needs (a fixed 3 s flaked at load
      // ~120). The 60 s cap only stops a wedged worker from using the whole
      // per-test timeout.
      let exited = false;
      child.once("exit", () => { exited = true; });
      const deadline = Date.now() + 60_000;
      const poll = () => {
        if (JSON.parse(fs.readFileSync(result, "utf8")).workerPid === child.pid) resolve();
        else if (exited) reject(new Error("bundled worker exited before reporting ready"));
        else if (Date.now() > deadline) reject(new Error("bundled worker never reported ready"));
        else setTimeout(poll, 10);
      };
      poll();
    });
    child.kill("SIGKILL");
    await new Promise((resolve) => child.on("close", resolve));
    const recovered = await resolveYankAuditResult(result, async () => ({ status: "clean", dependencyCount: 1, checkedCount: 1 }), {
      startedAtMs: Date.now() - 100, backgroundDeadlineMs: 50, fallbackDeadlineMs: 100,
    });
    assert.equal(recovered.status, "clean");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lost and hung bundled workers trigger a bounded foreground recheck", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-recheck-"));
  try {
    const result = path.join(root, "result.json");
    writeYankAuditResult(result, { status: "pending" });
    let calls = 0;
    const audit = async () => {
      calls += 1;
      return { status: "clean" as const, dependencyCount: 1, checkedCount: 1 };
    };
    const recovered = await resolveYankAuditResult(result, audit, { backgroundDeadlineMs: 10, fallbackDeadlineMs: 100 });
    assert.equal(recovered.status, "clean");
    assert.equal(calls, 1);
    writeYankAuditResult(result, { status: "not-checked", errors: ["worker failed before finishing"] });
    const retried = await resolveYankAuditResult(result, audit, { backgroundDeadlineMs: 10, fallbackDeadlineMs: 100 });
    assert.equal(retried.status, "clean");
    assert.equal(calls, 2);
    writeYankAuditResult(result, { status: "not-checked", yanked: [{ name: "serde", version: "1.0.0" }], errors: ["deadline"] });
    const poisoned = await resolveYankAuditResult(result, audit, { backgroundDeadlineMs: 10, fallbackDeadlineMs: 100 });
    assert.equal(poisoned.status, "yanked");
    assert.equal(calls, 2);
    writeYankAuditResult(result, { status: "pending" });
    const stalled = await resolveYankAuditResult(result, () => new Promise(() => {}), { backgroundDeadlineMs: 10, fallbackDeadlineMs: 10 });
    assert.equal(stalled.status, "not-checked");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// setup-soldr#771: the repair must go to the tier the entry was restored from.
const restoredKey = "setup-soldr-buildcache-v3-linux-x64-abc-static-0864-s886";

function evictionHarness(options: {
  actionsIds?: number[];
  actionsStatus?: number;
  s3Status?: { head?: number; delete?: number };
  s3Gate?: { save: boolean; reason: string };
} = {}) {
  const calls: string[] = [];
  const transport: Transport = async (request) => {
    calls.push(`s3 ${request.method} ${new URL(request.url).pathname}`);
    const status = request.method === "HEAD" ? options.s3Status?.head ?? 200 : options.s3Status?.delete ?? 204;
    return { status, body: Buffer.alloc(0) };
  };
  const deps: EvictionDeps = {
    actions: {
      owner: "o",
      repo: "r",
      token: "t",
      listCachesForKey: async (key) => {
        calls.push(`actions list ${key}`);
        return (options.actionsIds ?? []).map((id) => ({ id, key, size_in_bytes: 1, created_at: "2026-01-01T00:00:00Z" }));
      },
      deleteCacheById: async (id) => {
        calls.push(`actions delete ${id}`);
        if (options.actionsStatus) throw Object.assign(new Error("denied"), { status: options.actionsStatus });
      },
    },
    s3: new S3Client({ bucket: "b", endpoint: "s3.example", region: "r", accessKey: "a", secretKey: "s", transport }),
    s3Gate: options.s3Gate ?? { save: true, reason: "" },
    log: () => undefined,
  };
  return { calls, deps };
}

const restored = (tier: RestoredEntry["tier"], files?: string[]): RestoredEntry =>
  ({ layer: "build-cache", key: restoredKey, tier, files });

test("an S3-restored entry is deleted from S3, not looked up in the Actions cache", async () => {
  const { calls, deps } = evictionHarness();
  const [outcome] = await evictRestoredEntries([restored("s3")], deps);
  assert.equal(outcome!.evicted, true);
  assert.deepEqual(calls, [
    `s3 HEAD /b/build/${restoredKey}.tar.zst`,
    `s3 DELETE /b/build/${restoredKey}.tar.zst`,
  ]);
  const report = describeEviction([outcome!], ["serde"]);
  assert.match(report, /^evicted layer=build-cache tier=s3 /);
  assert.match(report, /cargo update -p serde/);
});

test("an Actions-restored entry is deleted from the Actions cache only", async () => {
  const { calls, deps } = evictionHarness({ actionsIds: [7] });
  const [outcome] = await evictRestoredEntries([restored("actions")], deps);
  assert.equal(outcome!.evicted, true);
  assert.deepEqual(calls, [`actions list ${restoredKey}`, "actions delete 7"]);
});

test("zero matched entries is reported as not evicted, naming key and tier", async () => {
  for (const tier of ["actions", "s3"] as const) {
    const { deps } = evictionHarness({ s3Status: { head: 404 } });
    const outcomes = await evictRestoredEntries([restored(tier)], deps);
    assert.equal(outcomes[0]!.evicted, false);
    const report = describeEviction(outcomes, ["serde"]);
    assert.ok(report.startsWith(`NOT evicted layer=build-cache tier=${tier} key=${restoredKey} (`), report);
    assert.match(report, /cache: false/);
    assert.doesNotMatch(report, /no longer restores/);
  }
});

test("permission denied and forbidden S3 writes are not reported as evicted", async () => {
  const cases: [RestoredEntry, Parameters<typeof evictionHarness>[0], RegExp][] = [
    [restored("actions"), { actionsIds: [7], actionsStatus: 403 }, /actions: write/],
    [restored("s3"), { s3Status: { delete: 403 } }, /HTTP 403/],
    [restored("s3"), { s3Gate: { save: false, reason: "save-cache=false" } }, /save-cache=false/],
    [restored("fleet"), {}, /cannot delete from the fleet tier/],
    [restored("snapshot"), {}, /cannot delete from the snapshot tier/],
  ];
  for (const [entry, options, detail] of cases) {
    const [outcome] = await evictRestoredEntries([entry], evictionHarness(options).deps);
    assert.equal(outcome!.evicted, false);
    assert.match(outcome!.detail, detail);
  }
});

test("local copies of a restored entry are removed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-evict-"));
  try {
    for (const tier of ["l2", "cook-store", "s3"] as const) {
      const file = path.join(root, `${tier}.tar.zst`);
      fs.writeFileSync(file, "x");
      const [outcome] = await evictRestoredEntries([restored(tier, [file])], evictionHarness().deps);
      assert.equal(outcome!.evicted, true);
      assert.equal(fs.existsSync(file), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// #771 with the per-lane generation names of #825: restore through the real S3
// lookup, then evict what it returned.
test("S3 eviction deletes only the restored generation, lane-named or legacy", async () => {
  const lane = "0123456789abcdef";
  const otherLane = "fedcba9876543210";
  const cases: { lane: string; keys: [string, number][]; restored: string }[] = [
    {
      lane,
      keys: [["", 1], ["-g10-l" + lane, 2], ["-g11-l" + otherLane, 3], ["-g9", 4]],
      restored: "-g10-l" + lane,
    },
    { lane, keys: [["", 1], ["-g12-2", 2]], restored: "-g12-2" },
  ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-lane-"));
  try {
    for (const [index, testCase] of cases.entries()) {
      const listing = testCase.keys.map(([suffix, day]) =>
        `<Contents><Key>build/${restoredKey}${suffix}.tar.zst</Key>` +
        `<LastModified>2026-01-0${day}T00:00:00Z</LastModified><Size>1</Size></Contents>`).join("");
      const deleted: string[] = [];
      const transport: Transport = async (request) => {
        if (request.method === "DELETE") deleted.push(new URL(request.url).pathname);
        if (request.responseFile) fs.writeFileSync(request.responseFile, "x");
        return { status: 200, body: Buffer.from(request.url.includes("list-type") ? listing : "") };
      };
      const client = new S3Client({ bucket: "b", endpoint: "s3.example", region: "r", accessKey: "a", secretKey: "s", transport });
      const restore = await restoreFamily(client, {
        family: "build", key: restoredKey, restoreKeys: [], archivePath: path.join(root, `archive-${index}`),
        l2Root: path.join(root, "l2"), log: () => undefined, lane: testCase.lane,
      });
      assert.equal(restore.matchedKey, restoredKey + testCase.restored);
      const [outcome] = await evictRestoredEntries(
        [{ layer: "build-cache", key: restore.matchedKey, tier: "s3" }],
        { ...evictionHarness().deps, s3: client },
      );
      assert.equal(outcome!.evicted, true);
      assert.deepEqual(deleted, [`/b/build/${restoredKey}${testCase.restored}.tar.zst`]);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// setup-soldr#547: an empty, truncated or non-JSON reply is unknown, never
// clean and never a crash.
const goodBody = '{"vers":"1.0.0","yanked":false}\n';
const badBodies: [string, string][] = [
  ["empty", ""],
  ["truncated", '{"vers":"1.0.0","yank'],
  ["non-JSON", "<html>502 Bad Gateway</html>"],
];

for (const [label, body] of badBodies) {
  test(`a ${label} registry reply is retried and then succeeds`, async () => {
    let calls = 0;
    const result = await auditDependencyYanks([dependency("serde", "1.0.0")], {
      retryDelayMs: 1,
      fetchImpl: (async () => new Response(++calls === 1 ? body : goodBody)) as typeof fetch,
    });
    assert.equal(result.status, "clean");
    assert.equal(calls, 2);
  });

  test(`a persistently ${label} registry reply is unknown for that crate only`, async () => {
    let calls = 0;
    const result = await auditDependencyYanks([dependency("serde", "1.0.0"), dependency("anyhow", "1.0.0")], {
      retryDelayMs: 1,
      fetchImpl: (async (input: string | URL | Request) => {
        if (!String(input).endsWith("/serde")) return new Response(goodBody);
        calls += 1;
        return new Response(body);
      }) as typeof fetch,
    });
    assert.equal(result.status, "not-checked");
    assert.equal(result.checkedCount, 1);
    assert.equal(calls, 3);
    assert.equal(result.errors?.length, 1);
    assert.match(result.errors![0]!, /^serde: /);
  });
}

test("a permanent HTTP status is not retried", async () => {
  let calls = 0;
  const result = await auditDependencyYanks([dependency("serde", "1.0.0")], {
    retryDelayMs: 1,
    fetchImpl: (async () => { calls += 1; return new Response("", { status: 404 }); }) as typeof fetch,
  });
  assert.equal(result.status, "not-checked");
  assert.equal(calls, 1);
});

test("a yank found before the global deadline stays a yank", async () => {
  const result = await auditDependencyYanks([dependency("serde", "1.0.0"), dependency("anyhow", "1.0.0")], {
    overallTimeoutMs: 50,
    fetchImpl: (async (input: string | URL | Request) => String(input).endsWith("/serde")
      ? new Response('{"vers":"1.0.0","yanked":true}\n')
      : new Promise<Response>(() => {})) as typeof fetch,
  });
  assert.equal(result.status, "yanked");
  assert.deepEqual(result.yanked, [{ name: "serde", version: "1.0.0" }]);
});

test("bundled worker does not load the event payload", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-yank-event-"));
  try {
    const config = path.join(root, "config.json");
    const result = path.join(root, "result.json");
    const event = path.join(root, "event.json");
    fs.writeFileSync(event, "");
    fs.writeFileSync(config, JSON.stringify({ dependencies: [], requestTimeoutMs: 100, overallTimeoutMs: 100 }));
    const child = spawn(process.execPath, [path.resolve("dist/main.js"), "--setup-soldr-yank-audit-worker", config, result], {
      env: yankAuditWorkerEnv({ ...bundledWorkerEnv(), GITHUB_EVENT_PATH: event }), stdio: "ignore",
    });
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    assert.equal(code, 0);
    assert.equal(JSON.parse(fs.readFileSync(result, "utf8")).status, "clean");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an entry that cannot be deleted names the trusted remedy, not a wider PR permission", async () => {
  const { deps } = evictionHarness({ actionsIds: [7], actionsStatus: 403 });
  const report = describeEviction(await evictRestoredEntries([restored("actions")], deps), ["serde"]);
  assert.ok(report.includes(`gh cache delete '${restoredKey}' -R o/r`), report);
  assert.match(report, /do not grant actions: write to pull request runs/);
});
