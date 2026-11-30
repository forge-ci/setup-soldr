import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as exec from "@actions/exec";
import {
  detectHostZccacheTarget,
  findBundledZccacheDir,
  findVendoredZccacheDir,
  managedReleaseUrl,
  seedZccache,
  _internal,
} from "../src/lib/zccache-seed.js";

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeZccacheDir(dir: string, binaryExt: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const stem of ["zccache", "zccache-daemon", "zccache-fp"]) {
    fs.writeFileSync(path.join(dir, `${stem}${binaryExt}`), "fake");
  }
}

function makeExec(
  calls: Array<{ cmd: string; args: string[] }>,
  statusPayload: Record<string, unknown>,
  installCode = 0,
  runtimeStatusPayload: Record<string, unknown> | null = null,
): typeof exec.exec {
  return (async (cmd: string, args: string[] = [], options?: exec.ExecOptions): Promise<number> => {
    calls.push({ cmd, args });
    if (args[0] === "status" && args.includes("--json")) {
      if (runtimeStatusPayload === null) return 1;
      options?.listeners?.stdout?.(Buffer.from(JSON.stringify(runtimeStatusPayload)));
      return 0;
    }
    if (args[0] === "install-zccache" && args.includes("--status")) {
      options?.listeners?.stdout?.(Buffer.from(JSON.stringify(statusPayload)));
      return 0;
    }
    if (args[0] === "install-zccache") {
      if (installCode !== 0) {
        options?.listeners?.stderr?.(Buffer.from("install failed"));
      }
      return installCode;
    }
    return 1;
  }) as typeof exec.exec;
}

test("managedReleaseUrl uses zccache release asset naming", () => {
  assert.equal(
    managedReleaseUrl("1.11.2", {
      target: "x86_64-unknown-linux-gnu",
      archiveTarget: "x86_64-unknown-linux-musl",
      binaryExt: "",
      archiveExt: "tar.gz",
    }),
    "https://github.com/zackees/zccache/releases/download/1.11.2/zccache-v1.11.2-x86_64-unknown-linux-musl.tar.gz",
  );
});

test("detectHostZccacheTarget maps supported runner triples", () => {
  assert.deepEqual(detectHostZccacheTarget("linux", "x64"), {
    target: "x86_64-unknown-linux-gnu",
    archiveTarget: "x86_64-unknown-linux-musl",
    binaryExt: "",
    archiveExt: "tar.gz",
  });
  assert.deepEqual(detectHostZccacheTarget("darwin", "arm64"), {
    target: "aarch64-apple-darwin",
    archiveTarget: "aarch64-apple-darwin",
    binaryExt: "",
    archiveExt: "tar.gz",
  });
  assert.deepEqual(detectHostZccacheTarget("win32", "x64"), {
    target: "x86_64-pc-windows-msvc",
    archiveTarget: "x86_64-pc-windows-msvc",
    binaryExt: ".exe",
    archiveExt: "zip",
  });
});

test("findVendoredZccacheDir accepts per-target vendor directory", () => {
  const root = mkTmp("zccache-vendor-");
  try {
    const target = detectHostZccacheTarget();
    const vendorDir = path.join(root, "vendor", "zccache", target.archiveTarget);
    writeFakeZccacheDir(vendorDir, target.binaryExt);

    assert.equal(findVendoredZccacheDir({ actionRoot: root, target }), vendorDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("findBundledZccacheDir accepts zccache next to installed soldr", () => {
  const root = mkTmp("zccache-bundled-");
  try {
    const target = detectHostZccacheTarget();
    const binDir = path.join(root, "bin");
    const soldrPath = path.join(binDir, target.binaryExt ? "soldr.exe" : "soldr");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(soldrPath, "fake soldr");
    writeFakeZccacheDir(binDir, target.binaryExt);

    assert.equal(findBundledZccacheDir({ soldrPath, target }), binDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("parseRuntimeStatus recognizes embedded zccache from soldr status", () => {
  const parsed = _internal.parseRuntimeStatus(JSON.stringify({
    managed_zccache_version: "1.12.13",
    zccache: {
      binary_source: "embedded",
    },
  }));

  assert.equal(parsed?.embedded, true);
  assert.equal(parsed?.managedVersion, "1.12.13");
  assert.equal(parsed?.zccacheSource, "embedded");
});

test("parseRuntimeStatus recognizes in-process zccache from soldr 0.8.7", () => {
  const parsed = _internal.parseRuntimeStatus(JSON.stringify({
    managed_zccache_version: "1.12.13",
    zccache: {
      binary_source: "in-process",
    },
  }));

  assert.equal(parsed?.embedded, true);
  assert.equal(parsed?.zccacheSource, "in-process");
});

test("seedZccache skips legacy install-zccache when soldr reports embedded zccache", async () => {
  const root = mkTmp("zccache-seed-embedded-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  try {
    await seedZccache({
      soldrPath: "soldr",
      actionRoot: root,
      enabled: true,
      strict: true,
      log: () => undefined,
      warn: (msg) => assert.fail(msg),
      execFn: makeExec(calls, {}, 0, {
        schema_version: 1,
        command: "status",
        managed_zccache_version: "1.12.13",
        zccache: { binary_source: "embedded" },
      }),
      env: {},
    });

    assert.deepEqual(calls.map((call) => call.args), [["status", "--json"]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache installs vendored zccache when present", async () => {
  const root = mkTmp("zccache-seed-vendor-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const target = detectHostZccacheTarget();
  const vendorDir = path.join(root, "vendor", "zccache", target.archiveTarget, "bin");
  writeFakeZccacheDir(vendorDir, target.binaryExt);
  try {
    await seedZccache({
      soldrPath: "soldr",
      actionRoot: root,
      enabled: true,
      strict: false,
      log: () => undefined,
      warn: (msg) => assert.fail(msg),
      execFn: makeExec(calls, {
        command: "install-zccache --status",
        managed_version: "1.11.2",
        pinned: null,
      }),
      env: {},
    });

    assert.deepEqual(calls.map((call) => call.args), [
      ["status", "--json"],
      ["install-zccache", "--status", "--json"],
      ["install-zccache", vendorDir, "--json"],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache installs zccache from the bundled soldr release before downloading", async () => {
  const root = mkTmp("zccache-seed-bundled-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const downloads: string[] = [];
  const target = detectHostZccacheTarget();
  const binDir = path.join(root, "bin");
  const soldrPath = path.join(binDir, target.binaryExt ? "soldr.exe" : "soldr");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(soldrPath, "fake soldr");
  writeFakeZccacheDir(binDir, target.binaryExt);
  try {
    await seedZccache({
      soldrPath,
      actionRoot: root,
      enabled: true,
      strict: true,
      log: () => undefined,
      warn: (msg) => assert.fail(msg),
      execFn: makeExec(calls, {
        command: "install-zccache --status",
        managed_version: "1.11.2",
        pinned: null,
      }),
      downloadFn: async (url) => {
        downloads.push(url);
        throw new Error("download should not run");
      },
      env: {},
    });

    assert.deepEqual(calls.map((call) => call.args), [
      ["status", "--json"],
      ["install-zccache", "--status", "--json"],
      ["install-zccache", binDir, "--json"],
    ]);
    assert.deepEqual(downloads, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache falls back to managed release URL when no vendor exists", async () => {
  const root = mkTmp("zccache-seed-release-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const downloads: string[] = [];
  try {
    const target = detectHostZccacheTarget();
    const archivePath = path.join(root, `downloaded-zccache.${target.archiveExt}`);
    await seedZccache({
      soldrPath: "soldr",
      actionRoot: root,
      enabled: true,
      strict: false,
      log: () => undefined,
      warn: (msg) => assert.fail(msg),
      execFn: makeExec(calls, {
        command: "install-zccache --status",
        managed_version: "1.11.2",
        pinned: null,
      }),
      downloadFn: async (url) => {
        downloads.push(url);
        return archivePath;
      },
      env: {},
    });

    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0]?.args, ["status", "--json"]);
    assert.deepEqual(calls[1]?.args, ["install-zccache", "--status", "--json"]);
    assert.equal(downloads.length, 1);
    assert.match(downloads[0] ?? "", /^https:\/\/github\.com\/zackees\/zccache\/releases\/download\/1\.11\.2\/zccache-v1\.11\.2-/);
    assert.equal(calls[2]?.args[0], "install-zccache");
    assert.equal(calls[2]?.args[1], archivePath);
    assert.equal(calls[2]?.args[2], "--json");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache fails when managed zccache version cannot be resolved", async () => {
  const root = mkTmp("zccache-seed-missing-version-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  try {
    await assert.rejects(
      seedZccache({
        soldrPath: "soldr",
        actionRoot: root,
        enabled: true,
        strict: true,
        log: () => undefined,
        warn: (msg) => assert.fail(msg),
        execFn: makeExec(calls, {}),
        env: {},
      }),
      /zccache seed failed: could not determine managed zccache version/,
    );
    assert.deepEqual(calls.map((call) => call.args), [
      ["status", "--json"],
      ["install-zccache", "--status", "--json"],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache fails instead of allowing a later cargo-install fallback", async () => {
  const root = mkTmp("zccache-seed-install-fail-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const target = detectHostZccacheTarget();
  const vendorDir = path.join(root, "vendor", "zccache", target.archiveTarget);
  writeFakeZccacheDir(vendorDir, target.binaryExt);
  try {
    await assert.rejects(
      seedZccache({
        soldrPath: "soldr",
        actionRoot: root,
        enabled: true,
        strict: true,
        log: () => undefined,
        warn: (msg) => assert.fail(msg),
        execFn: makeExec(
          calls,
          {
            command: "install-zccache --status",
            managed_version: "1.11.2",
            pinned: null,
          },
          1,
        ),
        env: {},
      }),
      /refusing to continue because later isolated SOLDR_CACHE_DIR roots would fall back to cargo-installing zccache: install failed/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache warns on install failure when strict mode is disabled", async () => {
  const root = mkTmp("zccache-seed-install-warn-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const warnings: string[] = [];
  const target = detectHostZccacheTarget();
  const vendorDir = path.join(root, "vendor", "zccache", target.archiveTarget);
  writeFakeZccacheDir(vendorDir, target.binaryExt);
  try {
    await seedZccache({
      soldrPath: "soldr",
      actionRoot: root,
      enabled: true,
      strict: false,
      log: () => undefined,
      warn: (msg) => warnings.push(msg),
      execFn: makeExec(
        calls,
        {
          command: "install-zccache --status",
          managed_version: "1.11.2",
          pinned: null,
        },
        1,
      ),
      env: {},
    });

    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /later isolated SOLDR_CACHE_DIR roots may fetch zccache again: install failed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache fails when strict managed release download cannot complete", async () => {
  const root = mkTmp("zccache-seed-download-fail-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  try {
    await assert.rejects(
      seedZccache({
        soldrPath: "soldr",
        actionRoot: root,
        enabled: true,
        strict: true,
        log: () => undefined,
        warn: (msg) => assert.fail(msg),
        execFn: makeExec(calls, {
          command: "install-zccache --status",
          managed_version: "1.11.2",
          pinned: null,
        }),
        downloadFn: async () => {
          throw new Error("release missing");
        },
        env: {},
      }),
      /managed zccache release could not be downloaded.*release missing/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache warns when non-strict managed release download cannot complete", async () => {
  const root = mkTmp("zccache-seed-download-warn-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const warnings: string[] = [];
  try {
    await seedZccache({
      soldrPath: "soldr",
      actionRoot: root,
      enabled: true,
      strict: false,
      log: () => undefined,
      warn: (msg) => warnings.push(msg),
      execFn: makeExec(calls, {
        command: "install-zccache --status",
        managed_version: "1.11.2",
        pinned: null,
      }),
      downloadFn: async () => {
        throw new Error("release missing");
      },
      env: {},
    });

    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /managed zccache release could not be downloaded/);
    assert.match(warnings[0] ?? "", /may fetch zccache again: release missing/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache skips when an up-to-date pin already exists", async () => {
  const root = mkTmp("zccache-seed-existing-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  try {
    await seedZccache({
      soldrPath: "soldr",
      actionRoot: root,
      enabled: true,
      strict: false,
      log: () => undefined,
      warn: (msg) => assert.fail(msg),
      execFn: makeExec(calls, {
        command: "install-zccache --status",
        managed_version: "1.11.2",
        pinned: { version: "1.11.2" },
        drift_from_managed: false,
      }),
      env: {},
    });

    assert.deepEqual(calls.map((call) => call.args), [
      ["status", "--json"],
      ["install-zccache", "--status", "--json"],
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("seedZccache does not override SOLDR_ZCCACHE_LOCAL_DIR", async () => {
  const root = mkTmp("zccache-seed-local-");
  const calls: Array<{ cmd: string; args: string[] }> = [];
  try {
    await seedZccache({
      soldrPath: "soldr",
      actionRoot: root,
      enabled: true,
      strict: false,
      log: () => undefined,
      warn: (msg) => assert.fail(msg),
      execFn: makeExec(calls, {}),
      env: { SOLDR_ZCCACHE_LOCAL_DIR: "/already/set" },
    });

    assert.deepEqual(calls, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Forge zccache seed reuses the verified tree across fresh installs", { skip: process.platform !== "linux" }, async (t) => {
  const root = mkTmp("zccache-tree-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { RUNNER_TEMP: root, SOLDR_EXTRACT_CACHE_DIR: path.join(root, "trees") };
  const target = detectHostZccacheTarget();
  const archive = "verified fixture";
  const digest = createHash("sha256").update(archive).digest("hex");
  let requests = 0;
  let extracts = 0;
  let payload = archive;
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const opts = {
    soldrPath: path.join(root, "bin", "soldr"),
    actionRoot: root,
    enabled: true,
    strict: true,
    log: () => {},
    env,
    execFn: makeExec(calls, { managed_version: "1.11.2", pinned_present: false }),
    digestFn: async () => { requests++; return digest; },
    downloadFn: async () => {
      requests++;
      const file = path.join(fs.mkdtempSync(path.join(root, "archive-")), "file.tar.gz");
      fs.writeFileSync(file, payload);
      return file;
    },
    extractFn: async (_archive: string, dir: string) => {
      extracts++;
      writeFakeZccacheDir(dir, target.binaryExt);
    },
  };
  payload = "tampered fixture";
  await assert.rejects(() => seedZccache(opts), /SHA-256 mismatch/);
  assert.equal(extracts, 0);
  assert.deepEqual(fs.readdirSync(path.join(env.SOLDR_EXTRACT_CACHE_DIR, "v1")), []);
  payload = archive;
  requests = 0;
  await seedZccache(opts);
  const first = [requests, extracts];
  assert.deepEqual(first, [2, 1]);
  await seedZccache(opts);
  assert.deepEqual([requests, extracts], first);
  const installs = calls.filter(({ args }) => args[0] === "install-zccache" && !args.includes("--status"));
  assert.equal(installs.length, 2);
  assert.equal(installs[0]?.args[1], installs[1]?.args[1]);
  assert.match(installs[0]?.args[1] ?? "", /\/v1\/[a-f0-9]{64}\/tree$/);
});
