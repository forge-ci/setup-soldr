// forge-ci/setup-soldr#717: SOLDR_DOWNLOAD_MIRROR for release-asset downloads
// (same name and rules as forge-ci/soldr#4315; design in forge-ci/gh-runner#347).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  isMirrorStrict,
  mirrorUrl,
  resolveDownloadMirror,
  withMirror,
} from "../src/lib/download-mirror.js";
import { OptionalAttemptBudget } from "../src/lib/optional-attempt.js";
import { bootstrapAssetFor, ensureBootstrap } from "../src/lib/bootstrap-soldr.js";
import { downloadManagedRelease, managedReleaseUrl } from "../src/lib/zccache-seed.js";
import { downloadReleaseAsset, probeReleaseWithoutApi } from "../src/lib/ensure-soldr.js";

const MIRROR = "http://127.0.0.1:1/";
const RELEASE = "https://github.com/forge-ci/soldr/releases/download/v1.2.3/soldr-v1.2.3-x86_64-unknown-linux-gnu.tar.zst";

function mkTmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "setup-soldr-mirror-"));
}

test("unset mirror leaves URLs unchanged", () => {
  assert.equal(resolveDownloadMirror("", {}), "");
  assert.equal(mirrorUrl(RELEASE, ""), RELEASE);
});

test("the input wins over the environment variable", () => {
  assert.equal(resolveDownloadMirror("", { SOLDR_DOWNLOAD_MIRROR: "http://10.0.0.5:8080" }), "http://10.0.0.5:8080");
  assert.equal(
    resolveDownloadMirror("http://10.0.0.6", { SOLDR_DOWNLOAD_MIRROR: "http://10.0.0.5:8080" }),
    "http://10.0.0.6",
  );
});

test("github.com URLs map to <mirror>/<host>/<path>", () => {
  assert.equal(
    mirrorUrl(RELEASE, MIRROR),
    "http://127.0.0.1:1/github.com/forge-ci/soldr/releases/download/v1.2.3/soldr-v1.2.3-x86_64-unknown-linux-gnu.tar.zst",
  );
  assert.equal(
    mirrorUrl("https://github.com/a/b/releases/download/t/f.zip", "https://cache.example.com/gh/"),
    "https://cache.example.com/gh/github.com/a/b/releases/download/t/f.zip",
  );
  assert.equal(mirrorUrl("https://pypi.org/simple/x", MIRROR), "https://pypi.org/simple/x");
});

test("plain http is accepted only for private or link-local hosts", () => {
  for (const ok of [
    "http://127.0.0.1:1",
    "http://10.1.2.3",
    "http://172.16.0.1",
    "http://192.168.1.1:3128",
    "http://169.254.169.254",
    "http://[::1]:8080",
    "http://[fe80::1]",
    "http://localhost:9",
    "http://urlcache.forge.internal:3128",
    "https://cache.example.com",
  ]) {
    assert.equal(resolveDownloadMirror(ok, {}), ok, ok);
  }
  for (const bad of [
    "http://cache.example.com",
    "http://8.8.8.8",
    "http://172.32.0.1",
    "http://[2001:db8::1]",
    "ftp://10.0.0.1",
    "https://user:pw@cache.example.com",
    "not a url",
  ]) {
    assert.throws(() => resolveDownloadMirror(bad, {}), /SOLDR_DOWNLOAD_MIRROR|download-mirror/, bad);
  }
});

test("strict mode is read from SOLDR_DOWNLOAD_MIRROR_STRICT", () => {
  assert.equal(isMirrorStrict({}), false);
  assert.equal(isMirrorStrict({ SOLDR_DOWNLOAD_MIRROR_STRICT: "1" }), true);
  assert.equal(isMirrorStrict({ SOLDR_DOWNLOAD_MIRROR_STRICT: "0" }), false);
});

test("withMirror falls back to the direct URL once on a mirror failure", async () => {
  const urls: string[] = [];
  const out = await withMirror(RELEASE, { SOLDR_DOWNLOAD_MIRROR: MIRROR }, async (u) => {
    urls.push(u);
    if (u.startsWith(MIRROR)) throw new Error("connection refused");
    return "ok";
  }, () => {});
  assert.equal(out, "ok");
  assert.deepEqual(urls, [mirrorUrl(RELEASE, MIRROR), RELEASE]);
});

test("withMirror does not fall back in strict mode", async () => {
  const urls: string[] = [];
  await assert.rejects(
    withMirror(RELEASE, { SOLDR_DOWNLOAD_MIRROR: MIRROR, SOLDR_DOWNLOAD_MIRROR_STRICT: "1" }, async (u) => {
      urls.push(u);
      throw new Error("connection refused");
    }, () => {}),
    /connection refused/,
  );
  assert.deepEqual(urls, [mirrorUrl(RELEASE, MIRROR)]);
});

test("bootstrap requests only the mirror URL and verifies the digest", async () => {
  const root = mkTmp();
  const asset = bootstrapAssetFor("linux", "x64", "glibc");
  const urls: string[] = [];
  const deps = {
    download: async (url: string, dest: string) => { urls.push(url); fs.writeFileSync(dest, "tampered"); },
    extract: async () => { throw new Error("must not extract a tampered archive"); },
    version: async () => "0.0.0",
  };
  const cacheDir = path.join(root, "cache");
  await assert.rejects(
    ensureBootstrap(root, asset, deps as never, cacheDir, undefined, {
      SOLDR_DOWNLOAD_MIRROR: MIRROR,
      SOLDR_DOWNLOAD_MIRROR_STRICT: "1",
    }),
    /SHA-256 mismatch/,
  );
  assert.equal(urls.length, 1);
  assert.ok(urls[0]!.startsWith("http://127.0.0.1:1/github.com/forge-ci/soldr/releases/download/"), urls[0]);
  // A tampered mirror response is never published to the tool cache.
  assert.equal(fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir, { recursive: true }).length : 0, 0);
});

test("bootstrap falls back to github.com once when the mirror is down", async () => {
  const root = mkTmp();
  const asset = bootstrapAssetFor("linux", "x64", "glibc");
  const urls: string[] = [];
  const deps = {
    download: async (url: string, dest: string) => {
      urls.push(url);
      if (url.startsWith(MIRROR)) throw new Error("connection refused");
      fs.writeFileSync(dest, "direct bytes");
    },
    extract: async () => { throw new Error("stop after verify"); },
    version: async () => "0.0.0",
  };
  // The pinned digest will not match the fixture bytes, which proves the
  // direct download was verified too: the error is the digest check.
  await assert.rejects(
    ensureBootstrap(root, asset, deps as never, undefined, undefined, { SOLDR_DOWNLOAD_MIRROR: MIRROR }),
    /SHA-256 mismatch/,
  );
  assert.equal(urls.length, 2);
  assert.ok(urls[0]!.startsWith(MIRROR));
  assert.ok(urls[1]!.startsWith("https://github.com/forge-ci/soldr/releases/download/"));
});

test("zccache managed release is requested from the mirror only", async () => {
  const target = {
    target: "x86_64-unknown-linux-gnu",
    archiveTarget: "x86_64-unknown-linux-musl",
    binaryExt: "",
    archiveExt: "tar.gz" as const,
  };
  const urls: string[] = [];
  const dest = await downloadManagedRelease(
    managedReleaseUrl("1.11.2", target),
    target,
    { SOLDR_DOWNLOAD_MIRROR: MIRROR, RUNNER_TEMP: mkTmp() },
    async (url, to) => { urls.push(url); return to; },
  );
  assert.deepEqual(urls, [
    "http://127.0.0.1:1/github.com/zackees/zccache/releases/download/1.11.2/zccache-v1.11.2-x86_64-unknown-linux-musl.tar.gz",
  ]);
  assert.ok(dest.endsWith(".tar.gz"));
});

test("ensure-soldr probes and downloads through the mirror, tampered bytes fail the digest", async () => {
  const original = globalThis.fetch;
  const seen: string[] = [];
  const good = Buffer.from("good archive");
  let body = good;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push(url);
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  const env = { SOLDR_DOWNLOAD_MIRROR: MIRROR, SOLDR_DOWNLOAD_MIRROR_STRICT: "1" };
  try {
    const release = await probeReleaseWithoutApi("forge-ci/soldr", "1.2.3", "x86_64-unknown-linux-gnu", env);
    assert.ok(release);
    const asset = (release!["assets"] as Array<{ name: string; browser_download_url: string }>)[0]!;
    const directory = mkTmp();
    const installAsset = {
      name: asset.name,
      url: asset.browser_download_url,
      archiveExt: "tar.zst" as const,
      source: "github-release" as const,
      expectedSha256: createHash("sha256").update(good).digest("hex"),
    };
    const run = () => downloadReleaseAsset({
      asset: installAsset, version: "1.2.3", target: "x86_64-unknown-linux-gnu",
      repo: "forge-ci/soldr", directory, githubToken: "ghs_secret", log: () => {}, env,
    });
    await run();
    body = Buffer.from("tampered archive");
    await assert.rejects(run(), /SHA-256 mismatch/);
    assert.ok(seen.length >= 3);
    for (const url of seen) assert.ok(url.startsWith(MIRROR), url);
  } finally {
    globalThis.fetch = original;
  }
});

test("runner public release mirror is action-local and yields to the explicit mirror", async () => {
  const runner = "http://127.0.0.1:7879";
  const env = { FORGE_PUBLIC_RELEASE_MIRROR_URL: runner };
  const attempt = async (url: string, mirrored: boolean) => ({ url, mirrored });
  assert.deepEqual(await withMirror(RELEASE, env, attempt), {
    url: mirrorUrl(RELEASE, runner), mirrored: true,
  });
  assert.deepEqual(await withMirror(RELEASE, { ...env, SOLDR_DOWNLOAD_MIRROR: MIRROR }, attempt), {
    url: mirrorUrl(RELEASE, MIRROR), mirrored: true,
  });
  for (const url of ["https://github.com/example/repo/archive/main.zip", RELEASE + "?token=fixture"]) {
    assert.deepEqual(await withMirror(url, env, attempt), { url, mirrored: false });
  }
  assert.equal(resolveDownloadMirror("", env), "");
});

for (const status of [401, 403]) {
  test(`a mirror HEAD returning ${status} checks the exact public release URL`, async (t) => {
    const calls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      calls.push(url);
      return new Response(null, { status: url.startsWith(MIRROR) ? status : 200 });
    });
    const release = await probeReleaseWithoutApi(
      "forge-ci/soldr", "1.2.3", "x86_64-unknown-linux-gnu", { SOLDR_DOWNLOAD_MIRROR: MIRROR },
    );
    assert.equal(release?.["tag_name"], "v1.2.3");
    assert.deepEqual(calls, [mirrorUrl(RELEASE, MIRROR), RELEASE]);
  });
}

test("an optional mirror download receives a deadline and falls back on a stalled body", async (t) => {
  const calls: string[] = [];
  let mirrorAborted = false;
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    calls.push(url);
    if (!url.startsWith(MIRROR)) return new Response("public archive");
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("partial"));
        options?.signal?.addEventListener("abort", () => {
          mirrorAborted = true;
        }, { once: true });
      },
    }));
  });
  const asset = {
    name: "soldr.tar.zst", url: RELEASE, archiveExt: "tar.zst" as const,
    source: "github-release" as const,
    expectedSha256: createHash("sha256").update("public archive").digest("hex"),
  };
  const result = await downloadReleaseAsset({
    asset, version: "1.2.3", target: "x86_64-unknown-linux-gnu", repo: "forge-ci/soldr",
    directory: mkTmp(), githubToken: "", env: { SOLDR_DOWNLOAD_MIRROR: MIRROR }, log: () => {},
  });
  assert.equal(fs.readFileSync(result.archivePath, "utf8"), "public archive");
  assert.deepEqual(calls, [mirrorUrl(RELEASE, MIRROR), RELEASE]);
  assert.equal(mirrorAborted, true);
});


test("mirror attempts skip the backend after the shared deadline expires", async (t) => {
  // AbortSignal timers can fire just before the monotonic clock reaches the deadline.
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const budget = new OptionalAttemptBudget(200, 200);
  const attempted: boolean[] = [];
  const attempt = (url: string, viaMirror: boolean, signal?: AbortSignal): Promise<string> => {
    attempted.push(viaMirror);
    if (!viaMirror) return Promise.resolve(url);
    assert.ok(signal);
    return new Promise((_, reject) => {
      const guard = setTimeout(() => reject(new Error("test guard reached")), 2000);
      signal.addEventListener("abort", () => {
        clearTimeout(guard);
        reject(signal.reason);
      }, { once: true });
    });
  };
  const env = { SOLDR_DOWNLOAD_MIRROR: MIRROR };
  assert.equal(await withMirror(RELEASE, env, attempt, () => {}, budget), RELEASE);
  now = 200;
  assert.equal(await withMirror(RELEASE, env, attempt, () => {}, budget), RELEASE);
  assert.deepEqual(attempted, [true, false, false]);
});

test("a progressing release mirror download can outlast the metadata deadline", async (t) => {
  const calls: string[] = [];
  const payload = "archive";
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    calls.push(url);
    if (!url.startsWith(MIRROR)) return new Response(payload);
    assert.equal(new Headers(options?.headers).has("Authorization"), false);
    let offset = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 650));
        options?.signal?.throwIfAborted();
        controller.enqueue(Buffer.from(payload[offset++]!));
        if (offset === payload.length) controller.close();
      },
    }));
  });
  const asset = {
    name: "soldr.tar.zst", url: RELEASE, archiveExt: "tar.zst" as const,
    source: "github-release" as const,
    expectedSha256: createHash("sha256").update(payload).digest("hex"),
  };
  const result = await downloadReleaseAsset({
    asset, version: "1.2.3", target: "x86_64-unknown-linux-gnu", repo: "forge-ci/soldr",
    directory: mkTmp(), githubToken: "private", env: { SOLDR_DOWNLOAD_MIRROR: MIRROR }, log: () => {},
  });
  assert.equal(fs.readFileSync(result.archivePath, "utf8"), payload);
  assert.deepEqual(calls, [mirrorUrl(RELEASE, MIRROR)]);
});

test("a progressing optional transfer still has a total deadline", async () => {
  const budget = new OptionalAttemptBudget(500, 500);
  const result = await budget.run(async (signal, _, progress) => {
    assert.ok(progress);
    progress();
    await new Promise<void>(resolve => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }, undefined, 50);
  assert.equal(result.kind, "timed-out");
  if (result.kind === "timed-out") assert.match(result.error.message, /transfer timed out after 50ms/);
});
