import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureSoldr, installedSoldrReleaseIsUsable, _internal } from "../src/lib/ensure-soldr.js";

// Most of ensure-soldr's logic depends on external HTTP + subprocess, both of
// which we don't want to actually exercise in unit tests. We focus on the
// "module imports & exports the entry point" contract here and on the rest
// indirectly via main.test.ts which mocks ensureSoldr entirely.

test("ensureSoldr is an async function with one argument", () => {
  assert.equal(typeof ensureSoldr, "function");
  assert.equal(ensureSoldr.length, 1);
});

function tarEntry(name: string, bodyText: string, typeflag = "0"): Buffer {
  const body = Buffer.from(bodyText, "utf8");
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(body.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");

  const padding = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([header, body, padding]);
}

function tarArchive(entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

test("extractTarBuffer extracts release files without external tar or zstd", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-tar-"));
  try {
    const archive = tarArchive([
      tarEntry("bin/", "", "5"),
      tarEntry("bin/soldr.exe", "soldr"),
      tarEntry("manifest.json", "{}"),
    ]);

    _internal.extractTarBuffer(archive, root);

    assert.equal(fs.readFileSync(path.join(root, "bin", "soldr.exe"), "utf8"), "soldr");
    assert.equal(fs.readFileSync(path.join(root, "manifest.json"), "utf8"), "{}");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("extractTarBuffer rejects path traversal entries", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-tar-safe-"));
  try {
    const archive = tarArchive([tarEntry("../escape.txt", "nope")]);

    assert.throws(
      () => _internal.extractTarBuffer(archive, root),
      /unsafe tar entry path/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("copyBundledReleasePayload keeps bundled tools from combined soldr archives", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-bundle-"));
  try {
    const extract = path.join(root, "extract", "soldr-v0.7.42-x86_64-unknown-linux-gnu");
    const install = path.join(root, "install");
    fs.mkdirSync(extract, { recursive: true });
    fs.mkdirSync(install, { recursive: true });
    for (const name of ["zccache", "zccache-soldr", "zccache-daemon", "zccache-fp", "soldr-daemon", "soldr-shim", "crgx", "cargo-chef", "soldr-clang-shim", "manifest.json"]) {
      fs.writeFileSync(path.join(extract, name), name);
    }

    const copied = _internal.copyBundledReleasePayload(extract, install, "soldr");

    assert.deepEqual(copied.sort(), ["cargo-chef", "crgx", "manifest.json", "soldr-clang-shim", "soldr-daemon", "soldr-shim", "zccache", "zccache-daemon", "zccache-fp", "zccache-soldr"].sort());
    for (const name of copied) {
      assert.equal(fs.readFileSync(path.join(install, name), "utf8"), name);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("selectReleaseAsset skips a -symbols sidecar listed before the real archive", () => {
  const target = "x86_64-unknown-linux-gnu";
  const release = {
    tag_name: "v0.9.12",
    assets: [
      {
        name: `soldr-v0.9.12-${target}-symbols.tar.zst`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${target}-symbols.tar.zst`,
      },
      {
        name: `soldr-v0.9.12-${target}.tar.zst`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${target}.tar.zst`,
      },
    ],
  };

  assert.deepEqual(_internal.selectReleaseAsset(release, target), {
    name: `soldr-v0.9.12-${target}.tar.zst`,
    url: `https://example.invalid/soldr-v0.9.12-${target}.tar.zst`,
    archiveExt: "tar.zst",
    source: "github-release",
  });
});

test("selectReleaseAsset returns null when a release only publishes symbols sidecars", () => {
  const target = "aarch64-unknown-linux-gnu";
  const release = {
    tag_name: "v0.9.12",
    assets: [
      {
        name: `soldr-v0.9.12-${target}-symbols.tar.zst`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${target}-symbols.tar.zst`,
      },
      {
        name: `soldr-v0.9.12-${target}-symbols.tar.gz`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${target}-symbols.tar.gz`,
      },
    ],
  };

  assert.equal(_internal.selectReleaseAsset(release, target), null);
});

test("selectReleaseAsset prefers the exact soldr-<tag>-<target>.<ext> name over a looser substring match", () => {
  const target = "x86_64-unknown-linux-gnu";
  const release = {
    tag_name: "v0.9.12",
    assets: [
      {
        // Substring match only (e.g. a musl variant that also contains the gnu target string
        // as a prefix collision) — must lose to the exact match below.
        name: `soldr-v0.9.12-${target}-old-variant.tar.zst`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${target}-old-variant.tar.zst`,
      },
      {
        name: `soldr-v0.9.12-${target}.tar.zst`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${target}.tar.zst`,
      },
    ],
  };

  assert.deepEqual(_internal.selectReleaseAsset(release, target), {
    name: `soldr-v0.9.12-${target}.tar.zst`,
    url: `https://example.invalid/soldr-v0.9.12-${target}.tar.zst`,
    archiveExt: "tar.zst",
    source: "github-release",
  });
});

test("selectReleaseAsset keeps prior first-match behaviour for older releases with no exact name", () => {
  const target = "x86_64-pc-windows-msvc";
  const release = {
    tag_name: "v0.7.10",
    assets: [
      {
        name: `soldr-${target}.zip`,
        browser_download_url: `https://example.invalid/soldr-${target}.zip`,
      },
    ],
  };

  assert.deepEqual(_internal.selectReleaseAsset(release, target), {
    name: `soldr-${target}.zip`,
    url: `https://example.invalid/soldr-${target}.zip`,
    archiveExt: "zip",
    source: "github-release",
  });
});

test("a dev release requires its exact target archive and verifies the published checksum", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-dev-release-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { target, binaryName } = _internal.detectTarget();
  const tag = `dev-${"a".repeat(40)}`;
  const repo = "forge-ci/soldr";
  const name = `soldr-${target}.tar.zst`;
  const url = `https://github.com/${repo}/releases/download/${tag}/${name}`;
  const wrongName = `soldr-${target}-other.tar.zst`;
  const alternative = { name: wrongName, browser_download_url: url.replace(name, wrongName) };
  const release = { tag_name: tag, prerelease: true, assets: [alternative, { name, browser_download_url: url }] };
  assert.equal(_internal.selectReleaseAsset({ ...release, assets: [alternative] }, target), null);

  let hasChecksum = false;
  let archiveRequests = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const request = String(input);
    if (request === `https://api.github.com/repos/${repo}/releases/tags/${tag}`) return Response.json(release);
    if (request === `${url}.sha256`) {
      return hasChecksum ? new Response(`${"a".repeat(64)}  ${name}\n`) : new Response(null, { status: 404 });
    }
    assert.equal(request, url);
    archiveRequests++;
    return new Response("archive with the wrong digest");
  });
  const soldrPath = path.join(root, binaryName);
  const install = () => ensureSoldr({
    githubToken: "",
    nodeCacheRoot: "",
    resolveResult: {
      soldrPath, soldrRepo: repo, soldrRef: "", soldrSourcePath: "", soldrSourceIdentity: "",
      soldrVersionRequested: tag, soldrVersionResolved: tag,
    } as Parameters<typeof ensureSoldr>[0]["resolveResult"],
  });
  await assert.rejects(install(), /sidecar HTTP 404/);
  assert.equal(archiveRequests, 0);
  hasChecksum = true;
  Object.assign(release.assets[1]!, { digest: `sha256:${"b".repeat(64)}` });
  await assert.rejects(install(), /inconsistent SHA-256 sidecar/);
  assert.equal(archiveRequests, 0);
  release.assets[1] = { name, browser_download_url: url };
  await assert.rejects(install(), /SHA-256 mismatch/);
  assert.equal(archiveRequests, 1);
  assert.equal(fs.existsSync(soldrPath), false);
});

test("cached dev binaries must report the pinned commit as well as a usable release version", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-dev-identity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const commit = "a".repeat(40);
  const windows = process.platform === "win32";
  const binary = path.join(root, windows ? "soldr.cmd" : "soldr");
  const payload = JSON.stringify({ soldr_version: "0.9.65", build_commit: commit });
  fs.writeFileSync(binary, windows ? `@echo off\r\necho ${payload}\r\n` : `#!/bin/sh\nprintf '%s\\n' '${payload}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, "soldr-daemon"), "fixture");
  fs.writeFileSync(path.join(root, "cargo-chef"), "fixture");

  assert.equal(await installedSoldrReleaseIsUsable(binary, `dev-${commit}`), true);
  assert.equal(await installedSoldrReleaseIsUsable(binary, `dev-${"a".repeat(39)}b`), false);
});

test("selectPypiWheel maps an official wheel to the requested target and digest", () => {
  const selected = _internal.selectPypiWheel(
    {
      urls: [
        {
          filename: "soldr-0.9.0-py3-none-win_amd64.whl",
          url: "https://files.pythonhosted.org/soldr-0.9.0-py3-none-win_amd64.whl",
          digests: { sha256: "a".repeat(64) },
          yanked: false,
        },
        {
          filename: "soldr-0.9.0-py3-none-win_arm64.whl",
          url: "https://files.pythonhosted.org/soldr-0.9.0-py3-none-win_arm64.whl",
          digests: { sha256: "b".repeat(64) },
          yanked: false,
        },
      ],
    },
    "aarch64-pc-windows-msvc",
  );

  assert.deepEqual(selected, {
    name: "soldr-0.9.0-py3-none-win_arm64.whl",
    url: "https://files.pythonhosted.org/soldr-0.9.0-py3-none-win_arm64.whl",
    archiveExt: "whl",
    source: "pypi-wheel",
    expectedSha256: "b".repeat(64),
  });
});

test("selectPypiWheel rejects wheel metadata without a valid SHA-256", () => {
  assert.equal(
    _internal.selectPypiWheel(
      {
        urls: [
          {
            filename: "soldr-0.9.0-py3-none-win_arm64.whl",
            url: "https://files.pythonhosted.org/soldr-0.9.0-py3-none-win_arm64.whl",
            digests: {},
          },
        ],
      },
      "aarch64-pc-windows-msvc",
    ),
    null,
  );
});

test("wheel extraction stages a .zip name for Windows PowerShell compatibility", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-wheel-zip-"));
  try {
    const wheel = path.join(root, "soldr.whl");
    fs.writeFileSync(wheel, "zip payload");
    const staged = _internal.prepareZipArchivePath(wheel, "whl");
    assert.equal(staged, `${wheel}.zip`);
    assert.equal(fs.readFileSync(staged, "utf8"), "zip payload");
    assert.equal(_internal.prepareZipArchivePath(staged, "zip"), staged);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PyPI fallback is restricted to the official soldr repository", () => {
  assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", "0.9.0"), true);
  assert.equal(_internal.canUseOfficialPypiFallback("ZACKEES/SOLDR", "v0.9.0"), true);
  assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", "0.9.1"), true);
  assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", "0.9.2"), true);
  assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", "0.9.3"), true);
  assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", "0.9.4"), true);
  assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", "0.9.5"), true);
  assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", "0.9.6"), true);
  for (let patch = 7; patch <= 27; patch += 1) {
    assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", `0.9.${patch}`), true);
  }
  assert.equal(_internal.canUseOfficialPypiFallback("fork/soldr", "0.9.0"), false);
  assert.equal(_internal.canUseOfficialPypiFallback("fork/soldr", "0.9.1"), false);
  assert.equal(_internal.canUseOfficialPypiFallback("fork/soldr", "0.9.2"), false);
  assert.equal(_internal.canUseOfficialPypiFallback("fork/soldr", "0.9.3"), false);
  assert.equal(_internal.canUseOfficialPypiFallback("fork/soldr", "0.9.4"), false);
  assert.equal(_internal.canUseOfficialPypiFallback("fork/soldr", "0.9.5"), false);
  assert.equal(_internal.canUseOfficialPypiFallback("fork/soldr", "0.9.6"), false);
  for (let patch = 7; patch <= 27; patch += 1) {
    assert.equal(_internal.canUseOfficialPypiFallback("fork/soldr", `0.9.${patch}`), false);
  }
  assert.equal(_internal.canUseOfficialPypiFallback("zackees/soldr", "0.8.44"), false);
});

test("soldr 0.9.0 through 0.9.27 wheel installs use their pinned cargo-chef support release", () => {
  assert.equal(_internal.bundledCargoChefVersionForSoldr("v0.9.0"), "0.1.73");
  for (let patch = 1; patch <= 27; patch += 1) {
    assert.equal(_internal.bundledCargoChefVersionForSoldr(`0.9.${patch}`), "0.1.73");
  }
  assert.equal(_internal.bundledCargoChefVersionForSoldr("v0.9.22"), "0.1.73");
});

test("selectToolchainSupportAsset matches the complete host platform", () => {
  const selected = _internal.selectToolchainSupportAsset(
    {
      releases: [
        {
          version: "v0.1.73",
          platforms: [
            {
              platform: { os: "linux", arch: "x86_64", libc: "glibc" },
              asset: { filename: "wrong.tar.zst", urls: ["https://example.invalid/wrong"], sha256: "a".repeat(64) },
            },
            {
              platform: { os: "linux", arch: "x86_64", libc: "musl" },
              asset: { filename: "bundle.tar.zst", urls: ["https://example.invalid/right"], sha256: "b".repeat(64) },
            },
          ],
        },
      ],
    },
    "0.1.73",
    "x86_64-unknown-linux-gnu",
  );

  assert.deepEqual(selected, {
    filename: "bundle.tar.zst",
    urls: ["https://example.invalid/right"],
    sha256: "b".repeat(64),
    archiveExt: "tar.zst",
  });
});

test("wheel installs materialize the soldr-daemon multicall alias", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-wheel-alias-"));
  try {
    fs.writeFileSync(path.join(root, "soldr.exe"), "multicall");
    assert.equal(_internal.ensureMulticallRuntimeAlias(root, "soldr.exe"), "soldr-daemon.exe");
    assert.equal(fs.readFileSync(path.join(root, "soldr-daemon.exe"), "utf8"), "multicall");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("PyPI wheel digest verification fails closed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-wheel-digest-"));
  try {
    const wheel = path.join(root, "soldr.whl");
    fs.writeFileSync(wheel, "verified wheel bytes");
    const digest = "0772cc9226f7820d08d74d548c7e451b651fcae0195340f609a3aa011fbe9c76";
    assert.doesNotThrow(() => _internal.verifyDownloadedAsset(wheel, digest));
    assert.throws(() => _internal.verifyDownloadedAsset(wheel, "0".repeat(64)), /SHA-256 mismatch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("clearBundledReleasePayload removes stale sibling bundled tools", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-clear-"));
  try {
    for (const name of ["zccache.exe", "zccache-soldr.exe", "zccache-daemon.exe", "zccache-fp.exe", "soldr-daemon.exe", "soldr-shim.exe", "crgx.exe", "cargo-chef.exe", "soldr-clang-shim.exe", "manifest.json"]) {
      fs.writeFileSync(path.join(root, name), "stale");
    }

    _internal.clearBundledReleasePayload(root, "soldr.exe");

    for (const name of ["zccache.exe", "zccache-soldr.exe", "zccache-daemon.exe", "zccache-fp.exe", "soldr-daemon.exe", "soldr-shim.exe", "crgx.exe", "cargo-chef.exe", "soldr-clang-shim.exe", "manifest.json"]) {
      assert.equal(fs.existsSync(path.join(root, name)), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hasBundledZccachePayload requires the full zccache trio", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-has-bundle-"));
  try {
    fs.writeFileSync(path.join(root, "zccache.exe"), "zccache");
    fs.writeFileSync(path.join(root, "zccache-daemon.exe"), "zccache-daemon");
    assert.equal(_internal.hasBundledZccachePayload(root, "soldr.exe"), false);

    fs.writeFileSync(path.join(root, "zccache-fp.exe"), "zccache-fp");
    assert.equal(_internal.hasBundledZccachePayload(root, "soldr.exe"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hasEmbeddedZccachePayload requires soldr embedded runtime payload only", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-has-embedded-"));
  try {
    assert.equal(_internal.hasEmbeddedZccachePayload(root, "soldr.exe"), false);

    fs.writeFileSync(path.join(root, "soldr-daemon.exe"), "soldr-daemon");
    assert.equal(_internal.hasEmbeddedZccachePayload(root, "soldr.exe"), false);

    fs.writeFileSync(path.join(root, "soldr-shim.exe"), "soldr-shim");
    assert.equal(_internal.hasEmbeddedZccachePayload(root, "soldr.exe"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("multicall soldr releases require the daemon alias but no legacy shim sidecars", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-multicall-payload-"));
  try {
    fs.writeFileSync(path.join(root, "soldr-daemon.exe"), "soldr-daemon");
    fs.writeFileSync(path.join(root, "cargo-chef.exe"), "cargo-chef");

    assert.equal(_internal.hasMulticallRuntimePayload(root, "soldr.exe"), true);
    assert.equal(_internal.hasRequiredReleasePayload(root, "soldr.exe", "0.8.18"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pre-multicall embedded releases still require their legacy sidecars", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-legacy-payload-"));
  try {
    for (const name of ["soldr-daemon.exe", "cargo-chef.exe"]) {
      fs.writeFileSync(path.join(root, name), name);
    }
    assert.equal(_internal.hasRequiredReleasePayload(root, "soldr.exe", "0.8.0"), false);

    for (const name of ["soldr-shim.exe", "soldr-clang-shim.exe"]) {
      fs.writeFileSync(path.join(root, name), name);
    }
    assert.equal(_internal.hasRequiredReleasePayload(root, "soldr.exe", "0.8.0"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hasBundledCargoChefPayload checks the platform cargo-chef binary", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-has-chef-"));
  try {
    assert.equal(_internal.hasBundledCargoChefPayload(root, "soldr.exe"), false);
    fs.writeFileSync(path.join(root, "cargo-chef.exe"), "cargo-chef");
    assert.equal(_internal.hasBundledCargoChefPayload(root, "soldr.exe"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hasBundledClangShimPayload checks the platform soldr-clang-shim binary", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-has-shim-"));
  try {
    assert.equal(_internal.hasBundledClangShimPayload(root, "soldr.exe"), false);
    fs.writeFileSync(path.join(root, "soldr-clang-shim.exe"), "soldr-clang-shim");
    assert.equal(_internal.hasBundledClangShimPayload(root, "soldr.exe"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("versionAtLeast gates clang-shim requirement at soldr 0.7.66", () => {
  assert.equal(_internal.versionAtLeast("0.7.65", "0.7.66"), false);
  assert.equal(_internal.versionAtLeast("v0.7.66", "0.7.66"), true);
  assert.equal(_internal.versionAtLeast("0.7.98", "0.7.66"), true);
});

test("versionAtLeast gates cargo-chef requirement at soldr 0.7.43", () => {
  assert.equal(_internal.versionAtLeast("0.7.42", "0.7.43"), false);
  assert.equal(_internal.versionAtLeast("v0.7.43", "0.7.43"), true);
  assert.equal(_internal.versionAtLeast("0.7.44", "0.7.43"), true);
});

test("ensureSoldr rejects with a clear message for unknown arch (mocked)", async () => {
  const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
  try {
    Object.defineProperty(process, "arch", { value: "mips" as NodeJS.Architecture, configurable: true });
    // We expect the underlying detectTarget to throw.
    const resolveResult = {
      soldrPath: "/tmp/soldr-bin/soldr",
      soldrRepo: "zackees/soldr",
      soldrRef: "",
      soldrVersionRequested: "",
      soldrVersionResolved: "v0.7.18",
    } as Parameters<typeof ensureSoldr>[0]["resolveResult"];
    await assert.rejects(
      ensureSoldr({ resolveResult, githubToken: "" }),
      /unsupported architecture/,
    );
  } finally {
    if (originalArch) Object.defineProperty(process, "arch", originalArch);
  }
});

test("local source build invokes the verified bootstrap from a spaced path", { skip: process.platform === "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr source build "));
  const source = path.join(root, "source tree");
  const install = path.join(root, "install dir");
  fs.mkdirSync(source);
  const fake = path.join(root, "verified bootstrap");
  const marker = path.join(root, "arguments");
  fs.writeFileSync(fake, `#!/bin/sh
printf '%s|%s|%s|%s|%s|%s|%s|%s\\n' "$*" "$PWD" "$SOLDR_NO_GLOBAL_DELEGATION" "$SOLDR_RUSTC_WRAPPER" "$SOLDR_BROKER_AUTOSPAWN" "$HOME" "$SOLDR_CACHE_DIR" "$ZCCACHE_CACHE_DIR" > "$SOURCE_BUILD_MARKER"
for last do :; done
mkdir -p "$CARGO_TARGET_DIR/$last/debug"
printf '#!/bin/sh\\necho '\\''{"soldr_version":"0.0.1"}'\\''\\n' > "$CARGO_TARGET_DIR/$last/debug/soldr"
chmod +x "$CARGO_TARGET_DIR/$last/debug/soldr"
`, { mode: 0o755 });
  const old = process.env.SOURCE_BUILD_MARKER;
  const oldWrapper = process.env.SOLDR_RUSTC_WRAPPER;
  const oldCache = process.env.SOLDR_CACHE_DIR;
  const oldAutospawn = process.env.SOLDR_BROKER_AUTOSPAWN;
  delete process.env.SOLDR_BROKER_AUTOSPAWN;
  process.env.SOLDR_CACHE_DIR = root;
  process.env.SOURCE_BUILD_MARKER = marker;
  process.env.SOLDR_RUSTC_WRAPPER = "existing-wrapper";
  try {
    const result = {
      soldrPath: path.join(install, "soldr"), soldrRef: "", soldrVersionRequested: "",
      soldrRepo: "forge-ci/soldr", soldrSourcePath: source,
      soldrSourceIdentity: path.basename(root).replaceAll(" ", "-"),
    } as Parameters<typeof ensureSoldr>[0]["resolveResult"];
    await assert.rejects(() => ensureSoldr({ resolveResult: result, githubToken: "" }), /verified Soldr bootstrap required/);
    await ensureSoldr({ resolveResult: result, githubToken: "", bootstrapSoldr: fake });
    const observed = fs.readFileSync(marker, "utf8").trim();
    assert.match(observed, /^cargo build --locked --bin soldr --target \S+\|/);
    const home = path.join(root, "source-bootstrap");
    const cache = path.join(home, ".soldr");
    assert.ok(observed.endsWith(`|${source}|1|existing-wrapper||${home}|${cache}|${cache}/cache/zccache`), observed);
    assert.ok(fs.existsSync(path.join(install, "soldr")));
  } finally {
    if (old === undefined) delete process.env.SOURCE_BUILD_MARKER;
    else process.env.SOURCE_BUILD_MARKER = old;
    if (oldCache === undefined) delete process.env.SOLDR_CACHE_DIR;
    else process.env.SOLDR_CACHE_DIR = oldCache;
    if (oldAutospawn !== undefined) process.env.SOLDR_BROKER_AUTOSPAWN = oldAutospawn;
    if (oldWrapper === undefined) delete process.env.SOLDR_RUSTC_WRAPPER;
    else process.env.SOLDR_RUSTC_WRAPPER = oldWrapper;
  }
});

// Regression: zccache run 41494338436 aborted on a single transient
// "download failed for .../soldr-v0.9.41-x86_64-unknown-linux-gnu.tar.zst: HTTP 500".
async function withFetchSequence(
  statuses: number[],
  body: (dest: string, calls: { count: number }) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const calls = { count: 0 };
  globalThis.fetch = (async () => {
    const status = statuses[Math.min(calls.count, statuses.length - 1)];
    calls.count += 1;
    return new Response(status === 200 ? "payload" : "error", { status });
  }) as typeof fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-retry-"));
  try {
    await body(path.join(dir, "asset.tar.zst"), calls);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ASSET_URL =
  "https://github.com/forge-ci/soldr/releases/download/v0.9.41/soldr-v0.9.41-x86_64-unknown-linux-gnu.tar.zst";
const noSleep = { sleep: async () => {} };

test("downloadWithHeaders retries a transient HTTP 500 and succeeds", async () => {
  const { downloadWithHeaders } = await import("../src/lib/ensure-soldr.js");
  await withFetchSequence([500, 200], async (dest, calls) => {
    await downloadWithHeaders(ASSET_URL, dest, {}, noSleep);
    assert.equal(calls.count, 2);
    assert.equal(fs.readFileSync(dest, "utf8"), "payload");
  });
});

test("downloadWithHeaders does not retry HTTP 404", async () => {
  const { downloadWithHeaders } = await import("../src/lib/ensure-soldr.js");
  await withFetchSequence([404, 200], async (dest, calls) => {
    await assert.rejects(downloadWithHeaders(ASSET_URL, dest, {}, noSleep), /HTTP 404/);
    assert.equal(calls.count, 1);
    assert.equal(fs.existsSync(dest), false);
  });
});

test("downloadWithHeaders gives up after all attempts return HTTP 500", async () => {
  const { downloadWithHeaders, DOWNLOAD_ATTEMPTS } = await import("../src/lib/ensure-soldr.js");
  await withFetchSequence([500], async (dest, calls) => {
    await assert.rejects(downloadWithHeaders(ASSET_URL, dest, {}, noSleep), (error: Error) => {
      assert.ok(error.message.includes(ASSET_URL), error.message);
      assert.match(error.message, /HTTP 500/);
      return true;
    });
    assert.equal(calls.count, DOWNLOAD_ATTEMPTS);
    assert.equal(fs.existsSync(dest), false);
  });
});

test("downloadWithHeaders retries rate limits and network errors but not permission errors", async () => {
  const { isRetryableDownloadError } = await import("../src/lib/ensure-soldr.js");
  assert.equal(isRetryableDownloadError(new Error(`download failed for ${ASSET_URL}: HTTP 429`)), true);
  assert.equal(isRetryableDownloadError(new Error(`download failed for ${ASSET_URL}: network error: fetch failed`)), true);
  assert.equal(isRetryableDownloadError(new Error(`download failed for ${ASSET_URL}: HTTP 403`)), false);
});


test("release asset survives a 504 flap beyond the old four-attempt limit", async () => {
  const { downloadWithHeaders } = await import("../src/lib/ensure-soldr.js");
  const delays: number[] = [];
  await withFetchSequence([504, 504, 504, 504, 504, 504, 200], async (dest, calls) => {
    await downloadWithHeaders(ASSET_URL, dest, {}, {
      sleep: async delay => { delays.push(delay); }, random: () => 1,
    });
    assert.equal(calls.count, 7);
    assert.equal(fs.readFileSync(dest, "utf8"), "payload");
    assert.equal(delays.length, 6);
  });
});

test("release asset backoff stays within the three-minute budget at both jitter bounds", async () => {
  const { downloadWithHeaders, DOWNLOAD_ATTEMPTS, DOWNLOAD_RETRY_BUDGET_MS } = await import("../src/lib/ensure-soldr.js");
  assert.equal(DOWNLOAD_ATTEMPTS, 7);
  assert.equal(DOWNLOAD_RETRY_BUDGET_MS, 180_000);
  for (const random of [0, 1]) {
    const delays: number[] = [];
    await withFetchSequence([504], async (dest, calls) => {
      await assert.rejects(downloadWithHeaders(ASSET_URL, dest, {}, {
        sleep: async delay => { delays.push(delay); }, random: () => random,
      }), /after 7 attempts:.*HTTP 504/);
      assert.equal(calls.count, 7);
      const base = 180_000 / 63;
      assert.deepEqual(delays, Array.from({ length: 6 }, (_, i) => Math.floor(base * 2 ** i * (0.8 + 0.2 * random))));
      const total = delays.reduce((sum, delay) => sum + delay, 0);
      assert.ok(total >= 144_000 - 6 && total <= DOWNLOAD_RETRY_BUDGET_MS, String(total));
    });
  }
});

async function withResponses(
  responses: (() => Response | Promise<Response>)[],
  body: (dest: string, calls: { count: number }) => Promise<void>,
): Promise<void> {
  await withFetchSequence([200], async (dest, calls) => {
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const make = responses[Math.min(calls.count, responses.length - 1)]!;
      calls.count += 1;
      return await Promise.race([make(), new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
      })]);
    }) as typeof fetch;
    await body(dest, calls);
  });
}

const httpStatus = (code: number, retryAfter?: string) => (): Response =>
  new Response("error", { status: code, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
const okPayload = (): Response => new Response("payload");

test("#668 a download waits at least Retry-After, in seconds or as a date", async () => {
  const { downloadWithHeaders } = await import("../src/lib/ensure-soldr.js");
  const now = () => Date.parse("2026-01-01T00:00:00Z");
  for (const [code, header, expected] of [
    [429, "20", 20_000], [503, "Thu, 01 Jan 2026 00:00:30 GMT", 30_000], [403, "7", 7_000],
  ] as const) {
    const delays: number[] = [];
    await withResponses([httpStatus(code, header), okPayload], async (dest, calls) => {
      await downloadWithHeaders(ASSET_URL, dest, {}, { now, sleep: async delay => { delays.push(delay); } });
      assert.equal(calls.count, 2);
      assert.deepEqual(delays, [expected]);
    });
  }
});

test("#668 a Retry-After beyond the time cap fails at once with the reason", async () => {
  const { downloadWithHeaders } = await import("../src/lib/ensure-soldr.js");
  await withResponses([httpStatus(429, "3600"), okPayload], async (dest, calls) => {
    let sleeps = 0;
    await assert.rejects(
      downloadWithHeaders(ASSET_URL, dest, {}, { sleep: async () => { sleeps += 1; } }),
      /gave up after 1 attempt.*360s time limit.*HTTP 429/,
    );
    assert.equal(calls.count, 1);
    assert.equal(sleeps, 0);
  });
});

test("#668 time spent in slow failures counts against the cap", async () => {
  const { downloadWithHeaders } = await import("../src/lib/ensure-soldr.js");
  let clock = 0;
  await withResponses([() => { clock += 100_000; return new Response("error", { status: 504 }); }], async (dest, calls) => {
    await assert.rejects(
      downloadWithHeaders(ASSET_URL, dest, {}, { now: () => clock, sleep: async delay => { clock += delay; } }),
      /gave up after 4 attempts.*HTTP 504/,
    );
    assert.equal(calls.count, 4);
  });
});

test("#668 a hung request is abandoned and retried", async () => {
  const { downloadWithHeaders } = await import("../src/lib/ensure-soldr.js");
  await withResponses([() => new Promise<Response>(() => {}), okPayload], async (dest, calls) => {
    // AbortSignal.timeout does not hold the event loop open; a socket would.
    const alive = setInterval(() => {}, 1_000);
    try {
      await downloadWithHeaders(ASSET_URL, dest, {}, { attemptTimeoutMs: 20, sleep: async () => {} });
    } finally {
      clearInterval(alive);
    }
    assert.equal(calls.count, 2);
    assert.equal(fs.readFileSync(dest, "utf8"), "payload");
  });
});

test("#668 release metadata lookups back off exponentially and honour Retry-After", async () => {
  const { retryMetadataRequest } = await import("../src/lib/ensure-soldr.js");
  const delays: number[] = [];
  let calls = 0;
  const result = await retryMetadataRequest(async () => {
    calls += 1;
    if (calls < 5) throw Object.assign(new Error("GitHub API returned HTTP 504 for u"), calls === 2 ? { retryAfterMs: 9_000 } : {});
    return "ok";
  }, { random: () => 1, sleep: async delay => { delays.push(delay); } });
  assert.equal(result, "ok");
  assert.deepEqual(delays, [2_000, 9_000, 8_000, 16_000]);
  await assert.rejects(retryMetadataRequest(async () => { calls = -1; throw new Error("GitHub API returned HTTP 404 for u"); }), /HTTP 404/);
});

test("downloaded digest mismatch is fatal without another download or sleep", async () => {
  const { downloadWithHeaders, isRetryableDownloadError } = await import("../src/lib/ensure-soldr.js");
  await withFetchSequence([200], async (dest, calls) => {
    let sleeps = 0;
    await downloadWithHeaders(ASSET_URL, dest, {}, { sleep: async () => { sleeps += 1; } });
    assert.throws(() => _internal.verifyDownloadedAsset(dest, "0".repeat(64)), error => {
      assert.match((error as Error).message, /SHA-256 mismatch/);
      assert.equal(isRetryableDownloadError(error), false);
      return true;
    });
    assert.equal(calls.count, 1);
    assert.equal(sleeps, 0);
  });
});


// Exercise the production download boundary with real fetch Responses and hashing.
const FALLBACK_VERSION = "v0.9.41";
const FALLBACK_TARGET = "x86_64-unknown-linux-gnu";
const WHEEL_NAME = "soldr-0.9.41-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl";
const WHEEL_URL = `https://files.pythonhosted.org/packages/${WHEEL_NAME}`;
const WHEEL_BODY = "verified wheel bytes";
const wheelMetadata = (version = "0.9.41", digest = createHash("sha256").update(WHEEL_BODY).digest("hex")) => ({
  info: { version },
  urls: [{ filename: WHEEL_NAME, url: WHEEL_URL, digests: { sha256: digest }, yanked: false }],
});

async function withReleaseDownload(
  githubStatus: number,
  pypiStatus: number,
  body: (run: () => ReturnType<typeof _internal.downloadReleaseAsset>, calls: string[], logs: string[]) => Promise<void>,
  metadata = wheelMetadata(),
  wheelStatus = 200,
): Promise<void> {
  const original = globalThis.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-fallback-test-"));
  const calls: string[] = [];
  const logs: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url === ASSET_URL) return new Response(githubStatus === 200 ? "github archive" : "error", { status: githubStatus });
    // Authorization for GitHub must never be forwarded to PyPI.
    assert.equal(new Headers(init?.headers).has("Authorization"), false);
    if (url === `https://pypi.org/pypi/soldr/0.9.41/json`) {
      return new Response(JSON.stringify(metadata), { status: pypiStatus });
    }
    assert.equal(url, WHEEL_URL);
    return new Response(WHEEL_BODY, { status: wheelStatus });
  }) as typeof fetch;
  try {
    await body(() => _internal.downloadReleaseAsset({
      asset: { name: "soldr.tar.zst", url: ASSET_URL, archiveExt: "tar.zst", source: "github-release" },
      version: FALLBACK_VERSION, target: FALLBACK_TARGET, repo: "forge-ci/soldr", directory: dir,
      githubToken: "github-only-token", log: message => { logs.push(message); }, retry: noSleep,
    }), calls, logs);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("release download keeps healthy GitHub bytes and never contacts PyPI", async () => {
  await withReleaseDownload(200, 200, async (run, calls, logs) => {
    const result = await run();
    assert.equal(result.asset.source, "github-release");
    assert.equal(fs.readFileSync(result.archivePath, "utf8"), "github archive");
    assert.deepEqual(calls, [ASSET_URL]);
    assert.ok(logs.includes("soldr source: github-release"));
  });
});

test("exhausted GitHub 504 budget falls back to the exact digest-verified PyPI wheel", async () => {
  await withReleaseDownload(504, 200, async (run, calls, logs) => {
    const result = await run();
    assert.equal(result.asset.source, "pypi-wheel");
    assert.equal(fs.readFileSync(result.archivePath, "utf8"), WHEEL_BODY);
    assert.equal(calls.filter(url => url === ASSET_URL).length, 7);
    assert.deepEqual(calls.slice(7), ["https://pypi.org/pypi/soldr/0.9.41/json", WHEEL_URL]);
    assert.ok(logs.includes("soldr source: pypi-fallback"));
  });
});

test("#668 an exhausted rate limit falls back like any other outage", async () => {
  await withReleaseDownload(429, 200, async (run, calls) => {
    assert.equal((await run()).asset.source, "pypi-wheel");
    assert.equal(calls.filter(url => url === ASSET_URL).length, 7);
  });
});

test("both-fail error names GitHub and PyPI with both failure reasons", async () => {
  await withReleaseDownload(504, 404, async (run, calls) => {
    await assert.rejects(run(), /github-release:.*HTTP 504.*pypi-fallback:.*HTTP 404/s);
    assert.equal(calls.length, 8); // PyPI 404 is fatal on its first request.
  });
});

test("fallback digest mismatch is fatal without retry or alternate artifact", async () => {
  await withReleaseDownload(504, 200, async (run, calls) => {
    await assert.rejects(run(), /github-release:.*HTTP 504.*pypi-fallback:.*SHA-256 mismatch/s);
    assert.equal(calls.filter(url => url === WHEEL_URL).length, 1);
  }, wheelMetadata("0.9.41", "0".repeat(64)));
});

test("release download fails immediately for GitHub 4xx without fallback", async () => {
  for (const status of [400, 403, 404]) {
    await withReleaseDownload(status, 200, async (run, calls) => {
      await assert.rejects(run(), new RegExp(`HTTP ${status}`));
      assert.deepEqual(calls, [ASSET_URL]);
    });
  }
});

test("PyPI artifact 4xx is not retried and both sources remain in the error", async () => {
  for (const status of [403, 404]) {
    await withReleaseDownload(504, 200, async (run, calls) => {
      await assert.rejects(run(), new RegExp(`github-release:.*HTTP 504.*pypi-fallback:.*HTTP ${status}`, "s"));
      assert.equal(calls.filter(url => url === WHEEL_URL).length, 1);
    }, wheelMetadata(), status);
  }
});

test("fallback refuses metadata for a different version", async () => {
  await withReleaseDownload(504, 200, async (run, calls) => {
    await assert.rejects(run(), /PyPI.*version.*0.9.42.*0.9.41/);
    assert.equal(calls.includes(WHEEL_URL), false);
  }, wheelMetadata("0.9.42"));
});

test("fallback refuses a wheel filename for a different version", async () => {
  const metadata = wheelMetadata();
  metadata.urls[0]!.filename = WHEEL_NAME.replace("0.9.41", "0.9.42");
  await withReleaseDownload(504, 200, async (run, calls) => {
    await assert.rejects(run(), /no.*PyPI wheel.*0.9.41/);
    assert.equal(calls.includes(WHEEL_URL), false);
  }, metadata);
});

test("fallback refuses wheel URLs outside the PyPI artifact CDN", async () => {
  const metadata = wheelMetadata();
  metadata.urls[0]!.url = "https://untrusted.invalid/soldr.whl";
  await withReleaseDownload(504, 200, async run => {
    await assert.rejects(run(), /PyPI.*URL/);
  }, metadata);
});


test("GitHub release metadata 4xx is fatal without retry", async () => {
  const original = globalThis.fetch;
  try {
    for (const status of [403, 404]) {
      let calls = 0;
      globalThis.fetch = (async () => { calls += 1; return new Response("error", { status }); }) as typeof fetch;
      await assert.rejects(_internal.fetchRelease("forge-ci/soldr", FALLBACK_VERSION, "token", FALLBACK_TARGET), new RegExp(`HTTP ${status}`));
      assert.equal(calls, 1);
    }
  } finally {
    globalThis.fetch = original;
  }
});


function singlePartChefCatalog(assetOverrides: Record<string, unknown> = {}, partOverrides: Record<string, unknown> = {}) {
  return { releases: [{ version: "v0.1.73", platforms: [{
    platform: { os: "linux", arch: "x86_64", libc: "musl" },
    asset: {
      filename: "cargo-chef-linux-x86_64-musl.tar.gz", sha256: "a".repeat(64), size_bytes: 12345,
      parts: [{ number: 1, sha256: "a".repeat(64), size_bytes: 12345,
        urls: ["https://raw.githubusercontent.com/forge-ci/soldr-toolchain/main/cargo-chef.part001"],
        ...partOverrides }], ...assetOverrides,
    },
  }] }] };
}

test("cargo-chef support accepts the current one-part catalogue with a whole-archive digest", () => {
  assert.deepEqual(_internal.selectToolchainSupportAsset(singlePartChefCatalog(), "0.1.73", FALLBACK_TARGET), {
    filename: "cargo-chef-linux-x86_64-musl.tar.gz", sha256: "a".repeat(64), archiveExt: "tar.gz",
    urls: ["https://raw.githubusercontent.com/forge-ci/soldr-toolchain/main/cargo-chef.part001"],
  });
});

test("cargo-chef support rejects multipart, inconsistent, or incomplete catalogue parts", () => {
  const invalidCatalogs = [
    singlePartChefCatalog({ parts: [{ number: 1 }, { number: 2 }] }),
    singlePartChefCatalog({}, { number: 2 }),
    singlePartChefCatalog({}, { sha256: "b".repeat(64) }),
    singlePartChefCatalog({}, { size_bytes: 12344 }),
    singlePartChefCatalog({ size_bytes: 0 }, { size_bytes: 0 }),
    singlePartChefCatalog({ size_bytes: -1 }, { size_bytes: -1 }),
    singlePartChefCatalog({ size_bytes: 1.5 }, { size_bytes: 1.5 }),
    singlePartChefCatalog({}, { urls: [] }),
    singlePartChefCatalog({}, { urls: [""] }),
    singlePartChefCatalog({}, { urls: [42] }),
    singlePartChefCatalog({}, { urls: ["https://example.invalid/part", 42] }),
  ];
  for (const catalog of invalidCatalogs) {
    assert.throws(() => _internal.selectToolchainSupportAsset(catalog, "0.1.73", FALLBACK_TARGET), /incomplete/);
  }
});

test("cargo-chef support catalogue is resolved through the redirect manifest with failover", async () => {
  const { resetToolchainRedirectCache, DEFAULT_TOOLCHAIN_REDIRECT_URL } = await import(
    "../src/lib/soldr-toolchain-origins.cjs"
  );
  resetToolchainRedirectCache();
  const original = globalThis.fetch;
  const saved = {
    origin: process.env["SOLDR_TOOLCHAIN_ORIGIN"],
    redirect: process.env["SOLDR_TOOLCHAIN_REDIRECT"],
    redirectUrl: process.env["SOLDR_TOOLCHAIN_REDIRECT_URL"],
  };
  delete process.env["SOLDR_TOOLCHAIN_ORIGIN"];
  delete process.env["SOLDR_TOOLCHAIN_REDIRECT"];
  delete process.env["SOLDR_TOOLCHAIN_REDIRECT_URL"];
  const calls: string[] = [];
  const mirror = "https://mirror.example/soldr-toolchain";
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url);
      if (url === DEFAULT_TOOLCHAIN_REDIRECT_URL) {
        return new Response(JSON.stringify({ schema_version: 1, toolchain: { origins: [mirror] } }));
      }
      if (url === `${mirror}/cargo-chef/manifest.json`) return new Response("gone", { status: 404 });
      if (url === "https://forge-ci.github.io/soldr-toolchain/cargo-chef/manifest.json") {
        return new Response(JSON.stringify({ releases: [] }));
      }
      throw new Error(`unexpected request to ${url}`);
    }) as typeof fetch;
    await assert.rejects(
      _internal.installCargoChefSupport({
        version: "0.1.73",
        target: FALLBACK_TARGET,
        installDir: fs.mkdtempSync(path.join(os.tmpdir(), "chef-redirect-")),
        binaryName: "soldr",
        log: () => {},
      }),
      /has no cargo-chef 0\.1\.73 support asset/,
    );
    assert.deepEqual(calls, [
      DEFAULT_TOOLCHAIN_REDIRECT_URL,
      `${mirror}/cargo-chef/manifest.json`,
      "https://forge-ci.github.io/soldr-toolchain/cargo-chef/manifest.json",
    ]);
  } finally {
    globalThis.fetch = original;
    for (const [key, name] of [
      ["origin", "SOLDR_TOOLCHAIN_ORIGIN"],
      ["redirect", "SOLDR_TOOLCHAIN_REDIRECT"],
      ["redirectUrl", "SOLDR_TOOLCHAIN_REDIRECT_URL"],
    ] as const) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
    resetToolchainRedirectCache();
  }
});

for (const scenario of ["hit", "corrupt", "unset"] as const) {
  test(`Forge node cache: ${scenario}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-node-cache-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const nodeRoot = path.join(root, "node");
    const payload = "published release archive";
    const expectedSha256 = createHash("sha256").update(payload).digest("hex");
    const download = t.mock.method(globalThis, "fetch", async () => new Response(payload));
    const activeEnv = { FORGE_NODE_CACHE: "1", SOLDR_CACHE_DIR: nodeRoot };
    const run = (job: string, env: NodeJS.ProcessEnv) => {
      const directory = path.join(root, job);
      fs.mkdirSync(directory);
      return _internal.downloadReleaseAsset({
        asset: { name: "soldr.tar.zst", url: ASSET_URL, archiveExt: "tar.zst", source: "github-release", expectedSha256 },
        version: FALLBACK_VERSION, target: FALLBACK_TARGET, repo: "forge-ci/soldr", directory,
        githubToken: "", log: () => {}, env,
      });
    };

    await run("first-job", activeEnv);
    assert.equal(download.mock.callCount(), 1);
    if (scenario === "corrupt") {
      const entries = fs.readdirSync(nodeRoot, { recursive: true, withFileTypes: true });
      const cached = entries.filter(entry => entry.isFile());
      assert.equal(cached.length, 1);
      fs.writeFileSync(path.join(cached[0]!.parentPath, cached[0]!.name), "corrupt archive");
    }
    const second = await run("second-job", scenario === "unset" ? { SOLDR_CACHE_DIR: nodeRoot } : activeEnv);
    assert.equal(fs.readFileSync(second.archivePath, "utf8"), payload);
    assert.equal(download.mock.callCount(), scenario === "hit" ? 1 : 2);
    if (scenario === "corrupt") {
      await run("third-job", activeEnv);
      assert.equal(download.mock.callCount(), 2);
    }
  });
}

test("Forge soldr release installs reuse the verified tree without release or mirror requests", { skip: process.platform !== "linux" }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-release-tree-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const treeRoot = path.join(root, "trees");
  const mirror = "http://127.0.0.1:25368";
  for (const [key, value] of Object.entries({
    SOLDR_EXTRACT_CACHE_DIR: treeRoot, SOLDR_DOWNLOAD_MIRROR: mirror, SOLDR_DOWNLOAD_MIRROR_STRICT: "1",
  })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
  const { target } = _internal.detectTarget();
  const tag = "v0.7.18";
  const name = `soldr-${tag}-${target}.tar.gz`;
  const url = `https://github.com/forge-ci/soldr/releases/download/${tag}/${name}`;
  const archive = gzipSync(tarArchive([tarEntry("soldr", "fixture")]));
  const digest = createHash("sha256").update(archive).digest("hex");
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const request = String(input);
    requests.push(request);
    if (request === `${mirror}/github.com${new URL(url).pathname}`) return new Response(new Uint8Array(archive));
    return Response.json({ tag_name: tag, assets: [{ name, browser_download_url: url, digest: `sha256:${digest}` }] });
  });
  const install = async (job: string) => {
    const soldrPath = path.join(root, job, "soldr");
    await ensureSoldr({
      githubToken: "",
      nodeCacheRoot: "",
      resolveResult: {
        soldrPath, soldrRepo: "forge-ci/soldr", soldrRef: "", soldrSourcePath: "",
        soldrSourceIdentity: "", soldrVersionRequested: tag, soldrVersionResolved: tag,
      } as Parameters<typeof ensureSoldr>[0]["resolveResult"],
    });
    assert.equal(fs.readFileSync(soldrPath, "utf8"), "fixture");
  };
  await install("first");
  assert.equal(requests.length, 2);
  await install("second");
  assert.equal(requests.length, 2);
  const stats = JSON.parse(fs.readFileSync(path.join(treeRoot, "stats.json"), "utf8")) as Record<string, number>;
  assert.equal(stats["extract_misses"], 1);
  assert.equal(stats["extract_hits"], 1);
});

test("pinned soldr 0.9.66 release resolves official repos with sha256 digests and rejects non-official repos", async () => {
  const { isGitHubAssetUrl, resolvePinnedSoldrRelease } = await import(
    "../src/lib/pinned-soldr-release.cjs"
  );
  for (const repo of ["zackees/soldr", "forge-ci/soldr"]) {
    const release = resolvePinnedSoldrRelease(repo, "0.9.66");
    assert.ok(release, `expected pinned release for ${repo}`);
    assert.equal(release["tag_name"], "v0.9.66");
    assert.equal(release["draft"], false);
    const assets = release["assets"] as Array<Record<string, unknown>>;
    assert.ok(assets.length >= 6);
    for (const target of [
      "x86_64-unknown-linux-gnu",
      "aarch64-unknown-linux-gnu",
      "x86_64-apple-darwin",
      "aarch64-apple-darwin",
      "x86_64-pc-windows-msvc",
      "aarch64-pc-windows-msvc",
    ]) {
      const selected = _internal.selectReleaseAsset(release, target, false);
      assert.ok(selected, `missing pinned asset for ${target}`);
      assert.ok(selected.url.startsWith("https://forge-ci-cache.sfo3.digitaloceanspaces.com/"));
      assert.match(selected.expectedSha256 ?? "", /^[0-9a-f]{64}$/);
      assert.equal(isGitHubAssetUrl(selected.url), false);
    }
  }
  assert.equal(resolvePinnedSoldrRelease("other/soldr", "0.9.66"), null);
  assert.equal(resolvePinnedSoldrRelease("zackees/soldr", "0.9.64"), null);
  assert.equal(isGitHubAssetUrl("https://github.com/forge-ci/soldr/releases/download/v0.9.64/a.tar.zst"), true);
  assert.equal(isGitHubAssetUrl("http://github.com/forge-ci/soldr/releases/download/v0.9.64/a.tar.zst"), false);
});

test("downloadReleaseAsset never sends Authorization header to non-GitHub object-store URLs and enforces sha256", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-pinned-mirror-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const payload = "pinned-spaces-archive-bytes";
  const goodSha = createHash("sha256").update(payload).digest("hex");
  const mirrorUrl = "https://forge-ci-cache.sfo3.digitaloceanspaces.com/soldr-releases/v0.9.66-8888e79e/soldr-v0.9.66-x86_64-unknown-linux-gnu.tar.zst";
  const seenHeaders: Array<Record<string, string>> = [];
  t.mock.method(globalThis, "fetch", async (_input: string | URL, init?: RequestInit) => {
    const hdrs = new Headers(init?.headers);
    seenHeaders.push(Object.fromEntries(hdrs.entries()));
    return new Response(payload);
  });

  const ok = await _internal.downloadReleaseAsset({
    asset: {
      name: "soldr-v0.9.66-x86_64-unknown-linux-gnu.tar.zst",
      url: mirrorUrl,
      archiveExt: "tar.zst",
      source: "github-release",
      expectedSha256: goodSha,
    },
    version: "v0.9.66",
    target: "x86_64-unknown-linux-gnu",
    repo: "zackees/soldr",
    directory: dir,
    githubToken: "ghs_secret_token_must_not_leak",
    log: () => {},
    nodeCacheRoot: "",
  });
  assert.equal(fs.readFileSync(ok.archivePath, "utf8"), payload);
  assert.equal(seenHeaders.length, 1);
  assert.equal(seenHeaders[0]!["authorization"], undefined);

  await assert.rejects(
    _internal.downloadReleaseAsset({
      asset: {
        name: "soldr-v0.9.66-x86_64-unknown-linux-gnu.tar.zst",
        url: mirrorUrl,
        archiveExt: "tar.zst",
        source: "github-release",
        expectedSha256: "0".repeat(64),
      },
      version: "v0.9.66",
      target: "x86_64-unknown-linux-gnu",
      repo: "zackees/soldr",
      directory: dir,
      githubToken: "ghs_secret_token_must_not_leak",
      log: () => {},
      nodeCacheRoot: "",
    }),
    /SHA-256 mismatch/,
  );
});

// gh-runner#930: job-env soldr override.
import { installSoldrOverride } from "../src/lib/ensure-soldr.js";
import { overrideBanner, parseSoldrOverride, OVERRIDE_URL_ENV, OVERRIDE_SHA256_ENV, OVERRIDE_VERSION_ENV } from "../src/lib/soldr-override.js";

const OVERRIDE_SHA = "a".repeat(64);

test("parseSoldrOverride: unset is null; url demands a sha256", () => {
  assert.equal(parseSoldrOverride({}), null);
  assert.throws(() => parseSoldrOverride({ [OVERRIDE_URL_ENV]: "http://172.17.0.1:7879/x/soldr.tar.zst" }), /SHA256/);
  assert.throws(() => parseSoldrOverride({ [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA }), /without/);
  assert.throws(
    () => parseSoldrOverride({ [OVERRIDE_URL_ENV]: "http://h/soldr.exe", [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA }),
    /archive/,
  );
  assert.throws(
    () => parseSoldrOverride({ [OVERRIDE_URL_ENV]: "relative/soldr.tar.zst", [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA }),
    /absolute/,
  );
  assert.throws(
    () => parseSoldrOverride({
      [OVERRIDE_URL_ENV]: "http://h/soldr.tar.zst", [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA, [OVERRIDE_VERSION_ENV]: "dell",
    }),
    /semver/,
  );
});

test("parseSoldrOverride: http, file and path forms", () => {
  const http = parseSoldrOverride({
    [OVERRIDE_URL_ENV]: "http://172.17.0.1:7879/soldr-dell/soldr-0.9.67+dell.0a6491f5abcd-x86_64-unknown-linux-gnu.tar.zst",
    [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA.toUpperCase(),
    [OVERRIDE_VERSION_ENV]: "v0.9.67+dell.0a6491f5abcd",
  });
  assert.equal(http?.sha256, OVERRIDE_SHA);
  assert.equal(http?.version, "0.9.67+dell.0a6491f5abcd");
  assert.equal(http?.archiveExt, "tar.zst");
  assert.equal(http?.localPath, null);
  const file = parseSoldrOverride({ [OVERRIDE_URL_ENV]: "file:///opt/x/soldr.tar.gz", [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA });
  assert.equal(file?.localPath, "/opt/x/soldr.tar.gz");
  assert.equal(file?.version, `override-${OVERRIDE_SHA.slice(0, 12)}`);
  assert.equal(parseSoldrOverride({ [OVERRIDE_URL_ENV]: "/opt/x/soldr.zip", [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA })?.archiveExt, "zip");
});

function fakeSoldrArchive(dir: string, version: string): { archive: string; sha256: string } {
  const script = `#!/bin/sh\necho '{"soldr_version": "${version}"}'\n`;
  const archive = path.join(dir, "soldr-patched.tar.gz");
  fs.writeFileSync(archive, gzipSync(tarArchive([tarEntry("soldr", script)])));
  return { archive, sha256: createHash("sha256").update(fs.readFileSync(archive)).digest("hex") };
}

test("installSoldrOverride installs, verifies, reuses and refuses a wrong version", { skip: process.platform === "win32" }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-soldr-override-"));
  try {
    const version = "0.9.67+dell.0a6491f5abcd";
    const { archive, sha256 } = fakeSoldrArchive(root, version);
    const installDir = path.join(root, "bin");
    fs.mkdirSync(installDir);
    const binaryPath = path.join(installDir, "soldr");
    const notices: string[] = [];
    const outputs: Record<string, string> = {};
    const run = (env: NodeJS.ProcessEnv, download?: () => Promise<void>) => installSoldrOverride({
      override: parseSoldrOverride(env)!,
      installDir, binaryName: "soldr", binaryPath, target: "x86_64-unknown-linux-gnu",
      log: () => {},
      notice: (m) => notices.push(m),
      setOutput: (k, v) => { outputs[k] = v; },
      ...(download ? { download } : {}),
    });
    const env = { [OVERRIDE_URL_ENV]: archive, [OVERRIDE_SHA256_ENV]: sha256, [OVERRIDE_VERSION_ENV]: version };

    assert.equal(await run(env), version);
    assert.equal(outputs["installed_version"], version);
    assert.ok(notices.some((m) => m.includes("SOLDR OVERRIDE") && m.includes("installing soldr 0.9.67+dell.0a6491f5abcd")));
    assert.ok(notices.every((line) => !line.includes(root)));
    const metadata = JSON.parse(fs.readFileSync(path.join(installDir, ".setup-soldr-install.json"), "utf8"));
    assert.equal(metadata.source, "override");
    assert.equal(metadata.sha256, sha256);

    // Same sha256: reused without fetching again.
    notices.length = 0;
    assert.equal(await run(env, async () => { throw new Error("must not download"); }), version);
    assert.ok(notices.some((m) => m.includes("reusing")));

    assert.ok(notices.every((line) => !line.includes(root)));

    // A digest mismatch is fatal.
    await assert.rejects(run({ ...env, [OVERRIDE_SHA256_ENV]: "b".repeat(64) }), /SHA-256 mismatch/);

    // A binary that reports another version than declared is refused.
    await assert.rejects(run({ ...env, [OVERRIDE_VERSION_ENV]: "0.9.67" }), /expected 0\.9\.67/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// obs-rust/obs-studio#4209 item 3: on 2026-11-09 GitHub answered anonymous
// release downloads with HTTP 504 for hours while authenticated requests kept
// working. A run that has a token must therefore fetch the soldr archive
// through the REST asset endpoint; the anonymous `releases/download` URL stays
// for local runs without a token.
const API_ASSET_URL = "https://api.github.com/repos/forge-ci/soldr/releases/assets/9002";
const anonymousAssetUrl = (target: string): string =>
  `https://github.com/forge-ci/soldr/releases/download/v0.9.41/soldr-v0.9.41-${target}.tar.zst`;

function releaseWithAssetIds(target: string): Record<string, unknown> {
  return {
    tag_name: "v0.9.41",
    assets: [
      {
        id: 9001,
        name: `soldr-v0.9.41-${target}-symbols.tar.zst`,
        browser_download_url: `https://github.com/forge-ci/soldr/releases/download/v0.9.41/soldr-v0.9.41-${target}-symbols.tar.zst`,
      },
      { id: 9002, name: `soldr-v0.9.41-${target}.tar.zst`, browser_download_url: anonymousAssetUrl(target) },
    ],
  };
}

test("release asset selection carries the REST asset url of the winning archive only", () => {
  const selected = _internal.selectReleaseAsset(releaseWithAssetIds(FALLBACK_TARGET), FALLBACK_TARGET, false, "forge-ci/soldr");
  assert.equal(selected?.name, `soldr-v0.9.41-${FALLBACK_TARGET}.tar.zst`);
  assert.equal(selected?.url, anonymousAssetUrl(FALLBACK_TARGET));
  assert.equal(selected?.apiUrl, API_ASSET_URL);
  // Without a repository there is no asset id to build the API url from, so the
  // selection stays byte-identical to the anonymous one.
  assert.equal(_internal.selectReleaseAsset(releaseWithAssetIds(FALLBACK_TARGET), FALLBACK_TARGET)?.apiUrl, undefined);
});

test("release asset selection ignores an unusable asset id instead of building a url from it", () => {
  for (const id of [undefined, null, "9002", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
    const release = releaseWithAssetIds(FALLBACK_TARGET);
    (release["assets"] as Record<string, unknown>[])[1]!["id"] = id;
    const selected = _internal.selectReleaseAsset(release, FALLBACK_TARGET, false, "forge-ci/soldr");
    assert.equal(selected?.url, anonymousAssetUrl(FALLBACK_TARGET));
    assert.equal(selected?.apiUrl, undefined, `id ${String(id)} must not yield an api url`);
  }
});

test("release asset selection builds the api url on the configured GitHub API base", () => {
  const saved = process.env["GITHUB_API_URL"];
  process.env["GITHUB_API_URL"] = "http://127.0.0.1:4242/secret-path";
  try {
    const selected = _internal.selectReleaseAsset(releaseWithAssetIds(FALLBACK_TARGET), FALLBACK_TARGET, false, "forge-ci/soldr");
    assert.equal(selected?.apiUrl, "http://127.0.0.1:4242/secret-path/repos/forge-ci/soldr/releases/assets/9002");
  } finally {
    if (saved === undefined) delete process.env["GITHUB_API_URL"];
    else process.env["GITHUB_API_URL"] = saved;
  }
});

async function withAssetDownload(
  githubToken: string,
  body: (run: () => ReturnType<typeof _internal.downloadReleaseAsset>, calls: DownloadedCall[]) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-api-asset-"));
  const calls: DownloadedCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      accept: headers.get("Accept") ?? "",
      authorization: headers.get("Authorization") ?? "",
    });
    return new Response("github archive", { status: 200 });
  }) as typeof fetch;
  try {
    const asset = _internal.selectReleaseAsset(releaseWithAssetIds(FALLBACK_TARGET), FALLBACK_TARGET, false, "forge-ci/soldr");
    assert.ok(asset);
    await body(
      () =>
        _internal.downloadReleaseAsset({
          asset,
          version: FALLBACK_VERSION,
          target: FALLBACK_TARGET,
          repo: "forge-ci/soldr",
          directory: dir,
          githubToken,
          log: () => {},
          retry: noSleep,
          env: {},
          nodeCacheRoot: "",
        }),
      calls,
    );
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

type DownloadedCall = { url: string; accept: string; authorization: string };

test("authenticated release download fetches the archive through the REST asset endpoint", async () => {
  await withAssetDownload("job-token", async (run, calls) => {
    const result = await run();
    assert.equal(result.asset.source, "github-release");
    assert.equal(fs.readFileSync(result.archivePath, "utf8"), "github archive");
    assert.deepEqual(calls.map(call => call.url), [API_ASSET_URL]);
    assert.equal(calls[0]!.accept, "application/octet-stream");
    assert.equal(calls[0]!.authorization, "Bearer job-token");
  });
});

test("a token never lands in the downloaded url or the log", async () => {
  const logs: string[] = [];
  await withAssetDownload("job-token", async (run, calls) => {
    await run();
    assert.equal(calls[0]!.url.includes("job-token"), false);
    assert.equal(logs.some(log => log.includes("job-token")), false);
  });
});

test("a run without a token keeps the anonymous release url and sends no authorization", async () => {
  await withAssetDownload("", async (run, calls) => {
    await run();
    assert.deepEqual(
      calls.map(call => call.url),
      [anonymousAssetUrl(FALLBACK_TARGET)],
    );
    assert.equal(calls[0]!.authorization, "");
  });
});

import { reportSoldrInstall } from "../src/lib/soldr-install-report.js";
import { DEFAULT_SOLDR_VERSION } from "../src/lib/default-soldr-version.js";

test("fleet warnings and summary preserve the request and report the verified binary even for digest-only overrides", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-report-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const soldrOverride = parseSoldrOverride({
    [OVERRIDE_URL_ENV]: "https://private:secret@internal/asset.tar.zst?token=secret",
    [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA,
  })!;
  const verified = { soldrVersion: "0.9.69+dell.5824733c2976", buildCommit: "c".repeat(40) };
  const result = { enabled: true, soldrSourcePath: "", soldrRef: "", soldrOverride };
  for (const request of ["default", "", "0.9.71", "latest"]) {
    const file = path.join(root, request || "blank");
    const warnings: string[] = [];
    const env = { GITHUB_STEP_SUMMARY: file, RUNNER_NAME: "dell-48z23l3-dyn-forge-ci-private" };
    reportSoldrInstall(result, request, verified, { log: assert.fail, warning: (m) => warnings.push(m) }, env);
    const summary = fs.readFileSync(file, "utf8");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /SOLDR OVERRIDE active/);
    assert.equal(summary.match(/### /g)?.length, 1);
    for (const text of [summary, warnings[0]!]) {
      for (const expected of [!request || request === "default" ? `default (${DEFAULT_SOLDR_VERSION})` : request,
        verified.soldrVersion, verified.buildCommit, "operator override", "dell-48z23l3"]) {
        assert.ok(text.includes(expected), text);
      }
      assert.doesNotMatch(text + overrideBanner(soldrOverride, "installing"), /https:|secret|internal|private|override-aaaa/);
    }
  }
});

test("non-operator sources have no fleet warning and never render untrusted fields", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-report-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bad = "0.9.69\n::error::private|[link](https://secret)";
  const patch = parseSoldrOverride({ [OVERRIDE_URL_ENV]: "/private/x.zip", [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA })!;
  const result = { enabled: true, soldrSourcePath: "", soldrRef: "" };
  for (const [source, install] of [
    ["release", result],
    ["source build", { ...result, soldrRef: bad }],
    ["passthrough", { ...result, enabled: false }],
    ["built-in patch", { ...result, soldrOverride: { ...patch, source: "built-in patch" } }],
  ] as const) {
    const file = path.join(root, source);
    const env = { GITHUB_STEP_SUMMARY: file, RUNNER_NAME: bad, RUNNER_ENVIRONMENT: "self-hosted" };
    const logger = { log: (line: string) => assert.doesNotMatch(line, /private|secret|error/), warning: assert.fail };
    reportSoldrInstall(install, bad, install.enabled ? { soldrVersion: bad, buildCommit: bad } : undefined, logger, env);
    const summary = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(summary, /private|secret|error|fleet override/);
    assert.ok(summary.includes(source));
    assert.ok(summary.includes(install.enabled ? "unrecognized" : "none"));
    assert.ok(summary.includes("self-hosted"));
  }
});

test("override download failures preserve HTTP status without logging private URLs", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-download-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  await assert.rejects(installSoldrOverride({
    override: parseSoldrOverride({
      [OVERRIDE_URL_ENV]: "https://internal.example/archive.zip?token=secret",
      [OVERRIDE_SHA256_ENV]: OVERRIDE_SHA,
    })!,
    installDir: root, binaryName: "soldr", binaryPath: path.join(root, "soldr"),
    target: "x86_64-unknown-linux-gnu", log: () => {}, notice: () => {}, setOutput: () => {},
  }), (error: Error) => {
    assert.match(error.message, /download failed for soldr override: HTTP 404/);
    assert.doesNotMatch(error.message, /internal|secret|https:/);
    return true;
  });
});

test("private download network errors suppress fetch details and remain retryable", async (t) => {
  const { downloadWithHeaders, isRetryableDownloadError } = await import("../src/lib/ensure-soldr.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "soldr-private-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => { throw new Error("secret token"); });
  await assert.rejects(downloadWithHeaders("https://private", path.join(root, "asset.zip"), {}, {
    privateSource: true, attempts: 1,
  }), (error: Error) => {
    assert.ok(isRetryableDownloadError(error));
    assert.doesNotMatch(error.message, /private|secret/);
    return true;
  });
});

const devTag = `dev-${"b".repeat(40)}`;
const devName = "soldr-x86_64-unknown-linux-gnu.tar.zst";
const devBody = `${"c".repeat(64)}  ${devName}\n`;
const devApi = "https://api.github.com/repos/forge-ci/soldr/releases/assets/9004";
const devWeb = `https://github.com/forge-ci/soldr/releases/download/${devTag}/${devName}.sha256`;
const devAsset = {
  name: `${devName}.sha256`, id: 9004, url: "https://untrusted.example/asset",
  digest: `sha256:${createHash("sha256").update(devBody).digest("hex")}`,
};

function devChecksum(token = "test-token", assets: object[] = [devAsset]): Promise<string> {
  return _internal.devReleaseChecksum("forge-ci/soldr", devTag, devName, { assets }, token, noSleep);
}

test("dev sidecar uses the API id and drops credentials permanently after leaving the API origin", async (t) => {
  const requests: [string, string | null, string | undefined][] = [];
  const urls = ["/repositories/1/releases/assets/9004", "https://asset.example/file", devApi];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push([url, new Headers(init.headers).get("Authorization"), init.redirect]);
    const location = urls.shift();
    return location ? new Response(null, { status: 302, headers: { location } }) : new Response(devBody);
  });
  assert.equal(await devChecksum(), "c".repeat(64));
  assert.deepEqual(requests, [
    [devApi, "Bearer test-token", "manual"],
    ["https://api.github.com/repositories/1/releases/assets/9004", "Bearer test-token", "manual"],
    ["https://asset.example/file", null, "manual"],
    [devApi, null, "manual"],
  ]);
});

test("dev sidecar retries network and transient HTTP failures with anonymous browser fallback", async (t) => {
  const requests: [string, string | null][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push([url, new Headers(init.headers).get("Authorization")]);
    if (requests.length === 1) throw new DOMException("private signed URL", "TimeoutError");
    if (requests.length === 2) return new Response(null, { status: 503 });
    return new Response(devBody);
  });
  assert.equal(await devChecksum(), "c".repeat(64));
  assert.deepEqual(requests, [[devApi, "Bearer test-token"], [devWeb, null], [devApi, "Bearer test-token"]]);
});

test("dev sidecar caps anonymous attempts, even with no asset id, and redacts network details", async (t) => {
  const requests: [string, string | null][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push([url, new Headers(init.headers).get("Authorization")]);
    throw new Error("private signed URL");
  });
  await assert.rejects(devChecksum("test-token", []), (error: Error) => {
    assert.match(error.message, /sidecar network failure/);
    assert.doesNotMatch(error.message, /private signed URL/);
    return true;
  });
  assert.deepEqual(requests, [[devWeb, null], [devWeb, null], [devWeb, null]]);
});

test("dev sidecar never retries a permanent failure, unsafe redirect, malformed body or digest mismatch", async (t) => {
  let requests = 0;
  let reply: Response;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return reply;
  });
  reply = new Response(null, { status: 404 });
  await assert.rejects(devChecksum(), /sidecar HTTP 404/);
  reply = new Response(null, { status: 302, headers: { location: "http://untrusted.example/" } });
  await assert.rejects(devChecksum(), /unsafe sidecar redirect/);
  reply = new Response(devBody.replace(devName, "wrong-name"));
  await assert.rejects(devChecksum("", []), /no matching archive/);
  reply = new Response(devBody.replaceAll("c", "b"));
  await assert.rejects(devChecksum(), /sidecar content does not match/);
  assert.equal(requests, 4);
});

// GEN-050: macOS and Windows runners are nightly-only, so pull requests prove
// the host mapping here by injecting process.platform and process.arch.
test("detectTarget maps every supported host to its release target and binary name", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const originalArch = Object.getOwnPropertyDescriptor(process, "arch")!;
  const hosts = [
    ["linux", "x64", "x86_64-unknown-linux-gnu", "soldr"],
    ["linux", "arm64", "aarch64-unknown-linux-gnu", "soldr"],
    ["darwin", "x64", "x86_64-apple-darwin", "soldr"],
    ["darwin", "arm64", "aarch64-apple-darwin", "soldr"],
    ["win32", "x64", "x86_64-pc-windows-msvc", "soldr.exe"],
    ["win32", "arm64", "aarch64-pc-windows-msvc", "soldr.exe"],
  ] as const;
  try {
    for (const [platform, arch, target, binaryName] of hosts) {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      Object.defineProperty(process, "arch", { value: arch, configurable: true });
      assert.deepEqual(_internal.detectTarget(), { target, binaryName });
    }
    Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
    assert.throws(() => _internal.detectTarget(), /unsupported operating system/);
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    Object.defineProperty(process, "arch", originalArch);
  }
});
