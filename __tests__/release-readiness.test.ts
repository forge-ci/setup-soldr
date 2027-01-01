import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PYPI_WHEEL_PLATFORM_TAGS,
  REQUIRED_RELEASE_TARGETS,
  assertReleaseReady,
  isSymbolsSidecar,
  pypiWheelHasTarget,
  retryReleaseRequest,
} from "../src/lib/release-readiness.js";

function readyRelease(): Record<string, unknown> {
  return {
    tag_name: "v0.8.9",
    draft: false,
    assets: REQUIRED_RELEASE_TARGETS.map((target) => ({
      name: `soldr-${target}.tar.zst`,
      browser_download_url: `https://example.invalid/${target}.tar.zst`,
    })),
  };
}

test("release readiness accepts a published release with every supported asset", () => {
  assert.doesNotThrow(() => assertReleaseReady(readyRelease()));
});

test("release readiness rejects drafts and missing target assets", () => {
  assert.throws(() => assertReleaseReady({ ...readyRelease(), draft: true }), /draft/);
  const release = readyRelease();
  release["assets"] = (release["assets"] as unknown[]).slice(1);
  assert.throws(() => assertReleaseReady(release), /x86_64-unknown-linux-gnu/);
});

test("isSymbolsSidecar recognizes the debug-symbol sidecar naming contract", () => {
  assert.equal(isSymbolsSidecar("soldr-v0.9.12-x86_64-unknown-linux-gnu-symbols.tar.zst"), true);
  assert.equal(isSymbolsSidecar("soldr-v0.9.12-aarch64-unknown-linux-gnu-symbols.tar.gz"), true);
  assert.equal(isSymbolsSidecar("soldr-v0.9.12-x86_64-pc-windows-msvc-symbols.zip"), true);
  assert.equal(isSymbolsSidecar("soldr-v0.9.12-x86_64-unknown-linux-gnu.tar.zst"), false);
  assert.equal(isSymbolsSidecar("soldr-v0.9.12-x86_64-unknown-linux-gnu-symbols-old.tar.zst"), false);
  assert.equal(isSymbolsSidecar("soldr-v0.9.12-x86_64-unknown-linux-gnu-symbols"), false);
});

test("release readiness treats a release that only publishes symbols sidecars as not ready", () => {
  const target = REQUIRED_RELEASE_TARGETS[0];
  const release = {
    tag_name: "v0.9.12",
    draft: false,
    assets: REQUIRED_RELEASE_TARGETS.flatMap((t) => [
      {
        name: `soldr-v0.9.12-${t}-symbols.tar.zst`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${t}-symbols.tar.zst`,
      },
    ]),
  };
  assert.throws(() => assertReleaseReady(release), new RegExp(target));
});

test("release readiness ignores a symbols sidecar listed before the real archive", () => {
  const release = {
    tag_name: "v0.9.12",
    draft: false,
    assets: REQUIRED_RELEASE_TARGETS.flatMap((t) => [
      {
        name: `soldr-v0.9.12-${t}-symbols.tar.zst`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${t}-symbols.tar.zst`,
      },
      {
        name: `soldr-v0.9.12-${t}.tar.zst`,
        browser_download_url: `https://example.invalid/soldr-v0.9.12-${t}.tar.zst`,
      },
    ]),
  };
  assert.doesNotThrow(() => assertReleaseReady(release));
});

test("release readiness accepts a PyPI wheel when a combined archive is absent", () => {
  const release = readyRelease();
  release["assets"] = (release["assets"] as unknown[]).slice(1);
  const target = REQUIRED_RELEASE_TARGETS[0];
  const platformTag = PYPI_WHEEL_PLATFORM_TAGS[target];
  const pypi = {
    urls: [
      {
        filename: `soldr-0.9.0-py3-none-${platformTag}.whl`,
        url: `https://files.pythonhosted.org/soldr-0.9.0-py3-none-${platformTag}.whl`,
        yanked: false,
        digests: { sha256: "a".repeat(64) },
      },
    ],
  };

  assert.equal(pypiWheelHasTarget((pypi.urls as unknown[])[0], target), true);
  assert.doesNotThrow(() => assertReleaseReady(release, REQUIRED_RELEASE_TARGETS, pypi));
});

test("release readiness rejects yanked or wrong-platform wheel fallbacks", () => {
  const target = "aarch64-pc-windows-msvc";
  const good = {
    filename: "soldr-0.9.0-py3-none-win_arm64.whl",
    url: "https://files.pythonhosted.org/soldr-0.9.0-py3-none-win_arm64.whl",
    digests: { sha256: "b".repeat(64) },
  };
  assert.equal(pypiWheelHasTarget(good, target), true);
  assert.equal(pypiWheelHasTarget({ ...good, yanked: true }, target), false);
  assert.equal(pypiWheelHasTarget({ ...good, filename: "soldr-0.9.0-py3-none-win_amd64.whl" }, target), false);
  assert.equal(pypiWheelHasTarget({ ...good, digests: {} }, target), false);
});

test("a transient 404 retries the exact requested release", async () => {
  let calls = 0;
  const result = await retryReleaseRequest(
    async () => {
      calls += 1;
      if (calls === 1) throw new Error("GitHub API returned HTTP 404 for exact tag");
      return "v0.8.9";
    },
    { sleep: async () => undefined },
  );
  assert.equal(result, "v0.8.9");
  assert.equal(calls, 2);
});

test("exhausted 404 retries fail without a fallback version", async () => {
  let calls = 0;
  await assert.rejects(
    retryReleaseRequest(
      async () => {
        calls += 1;
        throw new Error("GitHub API returned HTTP 404 for exact tag");
      },
      { attempts: 2, sleep: async () => undefined },
    ),
    /after 2 attempts.*404/,
  );
  assert.equal(calls, 2);
});

// #815: the post-push read of v0 can reach a replica that has not caught up.
// Runs the real promotion step against a fake `git` and `sleep`.
function runPromotion(opts: { staleReads: number; pushStatus?: number }) {
  const workflow = readFileSync(".github/workflows/update-v0-tag.yml", "utf8");
  const step = workflow.split("name: Report decision and compare-and-swap v0")[1] ?? "";
  const script = (step.split(/\n\s+run: \|\n/)[1] ?? "").replace(/^ {10}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "v0-promotion-"));
  const oldSha = "a".repeat(40);
  const newSha = "b".repeat(40);
  writeFileSync(join(dir, "v0-contract-run-id"), "1\n");
  writeFileSync(join(dir, "v0-canary-run-id"), "2\n");
  writeFileSync(
    join(dir, "git"),
    `#!/usr/bin/env bash
if [[ "$1" == push ]]; then touch "${dir}/pushed"; exit ${opts.pushStatus ?? 0}; fi
if [[ "$3" == refs/heads/main ]]; then printf '%s\\trefs/heads/main\\n' ${newSha}; exit 0; fi
sha=${oldSha}
if [[ -e "${dir}/pushed" ]]; then
  echo x >> "${dir}/reads"
  if (( $(wc -l < "${dir}/reads") > ${opts.staleReads} )); then sha=${newSha}; fi
fi
printf '%s\\trefs/tags/v0\\n' "$sha"
`,
  );
  writeFileSync(join(dir, "sleep"), `#!/usr/bin/env bash\necho "$1" >> "${dir}/sleeps"\n`);
  chmodSync(join(dir, "git"), 0o755);
  chmodSync(join(dir, "sleep"), 0o755);
  const result = spawnSync("bash", ["--norc", "-eo", "pipefail", "-c", script], {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      RUNNER_TEMP: dir,
      TARGET_SHA: newSha,
      DRY_RUN: "false",
    },
    encoding: "utf8",
  });
  const lines = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n") : [];
  const outcome = { status: result.status, stderr: result.stderr, pushed: existsSync(join(dir, "pushed")), reads: lines("reads").length, sleeps: lines("sleeps") };
  rmSync(dir, { recursive: true, force: true });
  return outcome;
}

const posixOnly = { skip: process.platform === "win32" };

test("v0 promotion succeeds when the tag read is stale and then fresh", posixOnly, () => {
  const outcome = runPromotion({ staleReads: 2 });
  assert.equal(outcome.status, 0, outcome.stderr);
  assert.equal(outcome.reads, 3);
});

test("v0 promotion fails after a bounded retry when the tag never moves", posixOnly, () => {
  const outcome = runPromotion({ staleReads: 1000 });
  assert.notEqual(outcome.status, 0);
  assert.ok(outcome.reads > 1 && outcome.reads <= 8, `reads=${outcome.reads}`);
  assert.ok(outcome.sleeps.reduce((sum, s) => sum + Number(s), 0) < 30);
});

test("v0 promotion fails immediately when the push fails", posixOnly, () => {
  const outcome = runPromotion({ staleReads: 0, pushStatus: 1 });
  assert.notEqual(outcome.status, 0);
  assert.equal(outcome.pushed, true);
  assert.equal(outcome.reads, 0);
  assert.equal(outcome.sleeps.length, 0);
});

function makeDevPrereleaseFixture(tag: string) {
  const digests: Record<string, string> = {
    "x86_64-unknown-linux-gnu": "1".repeat(64),
    "aarch64-unknown-linux-gnu": "2".repeat(64),
  };
  const assets = Object.entries(digests).flatMap(([target, sha256]) => {
    const name = `soldr-${target}.tar.zst`;
    const base = `https://github.com/forge-ci/soldr/releases/download/${tag}`;
    return [
      {
        name,
        browser_download_url: `${base}/${name}`,
        digest: `sha256:${sha256}`,
      },
      {
        name: `${name}.sha256`,
        browser_download_url: `${base}/${name}.sha256`,
      },
    ];
  });
  const payload = {
    tag_name: tag,
    prerelease: true,
    draft: false,
    assets,
  };
  const sidecars = Object.fromEntries(
    Object.entries(digests).map(([target, sha256]) => {
      const name = `soldr-${target}.tar.zst`;
      return [
        `https://github.com/forge-ci/soldr/releases/download/${tag}/${name}.sha256`,
        `${sha256}  ${name}\n`,
      ];
    }),
  );
  return { payload, sidecars, digests };
}

test("check-default-release-readiness rejects dev-<40-hex> on stable mode and accepts it on dev mode", async () => {
  const { checkDefaultReleaseReadiness, parseReadinessArgs } = await import(
    "../scripts/check-default-release-readiness.mjs"
  );
  const tag = `dev-${"a".repeat(40)}`;
  const { payload, sidecars } = makeDevPrereleaseFixture(tag);
  const requestedUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.endsWith(`/releases/tags/${tag}`)) {
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    if (url in sidecars) {
      return new Response(sidecars[url], { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  // Default stable mode MUST reject dev-<40-hex> without hitting GitHub.
  await assert.rejects(
    checkDefaultReleaseReadiness({
      requestedVersion: tag,
      repo: "forge-ci/soldr",
      fetchImpl: fakeFetch,
      log: () => undefined,
    }),
    /--channel dev|--allow-dev/,
  );
  assert.equal(requestedUrls.length, 0);

  // --channel dev and --allow-dev both validate the exact dev prerelease + sidecars.
  for (const mode of [{ channel: "dev" as const }, { allowDev: true }]) {
    const logs: string[] = [];
    const summary = await checkDefaultReleaseReadiness({
      requestedVersion: tag,
      repo: "forge-ci/soldr",
      fetchImpl: fakeFetch,
      log: (line: string) => logs.push(line),
      ...mode,
    });
    assert.match(summary, new RegExp(`Dev release readiness passed for ${tag}`));
    assert.equal(logs.at(-1), summary);
  }
  assert.ok(requestedUrls.includes(`https://api.github.com/repos/forge-ci/soldr/releases/tags/${tag}`));

  // CLI argument parser handles both flags cleanly.
  assert.deepEqual(parseReadinessArgs(["--channel", "dev", "--version", tag, "--repo", "forge-ci/soldr"]), {
    channel: "dev",
    allowDev: false,
    version: tag,
    repo: "forge-ci/soldr",
    actionPath: "action.yml",
  });
  assert.deepEqual(parseReadinessArgs(["--allow-dev", `--version=${tag}`]), {
    channel: "stable",
    allowDev: true,
    version: tag,
    repo: "zackees/soldr",
    actionPath: "action.yml",
  });
  assert.throws(() => parseReadinessArgs(["--channel", "canary"]), /invalid --channel/);
});

test("check-default-release-readiness rejects incomplete, draft, non-prerelease, or mismatched dev releases", async () => {
  const { checkDefaultReleaseReadiness } = await import(
    "../scripts/check-default-release-readiness.mjs"
  );
  const tag = `dev-${"b".repeat(40)}`;

  // Stable version on --channel dev is rejected.
  await assert.rejects(
    checkDefaultReleaseReadiness({
      requestedVersion: "0.9.69",
      channel: "dev",
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
      log: () => undefined,
    }),
    /dev-<40-hex>/,
  );

  const checkWith = async (
    mutatePayload: (p: ReturnType<typeof makeDevPrereleaseFixture>["payload"]) => void,
    mutateSidecars?: (s: Record<string, string>) => void,
  ) => {
    const fixture = makeDevPrereleaseFixture(tag);
    mutatePayload(fixture.payload);
    mutateSidecars?.(fixture.sidecars);
    await checkDefaultReleaseReadiness({
      requestedVersion: tag,
      channel: "dev",
      repo: "forge-ci/soldr",
      log: () => undefined,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith(`/releases/tags/${tag}`)) {
          return new Response(JSON.stringify(fixture.payload), { status: 200 });
        }
        if (url in fixture.sidecars) {
          return new Response(fixture.sidecars[url], { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });
  };

  await assert.rejects(checkWith((p) => { p.prerelease = false; }), /prerelease/);
  await assert.rejects(checkWith((p) => { p.draft = true; }), /draft/);
  await assert.rejects(
    checkWith((p) => {
      p.assets = p.assets.filter((a) => !a.name.endsWith(".sha256"));
    }),
    /\.sha256/,
  );
  await assert.rejects(
    checkWith(
      () => undefined,
      (s) => {
        const firstKey = Object.keys(s)[0]!;
        s[firstKey] = `${"9".repeat(64)}  soldr-x86_64-unknown-linux-gnu.tar.zst\n`;
      },
    ),
    /digest mismatch/,
  );
});

test("update-dev-tag workflow is manual, dry-run by default, smokes via local action, and never touches main or v0", () => {
  const workflow = readFileSync(".github/workflows/update-dev-tag.yml", "utf8");
  assert.ok(!workflow.includes("workflow_run:"));
  assert.ok(workflow.includes("workflow_dispatch:"));
  assert.ok(workflow.includes("soldr_dev_version:"));
  assert.ok(workflow.includes("default: true"));
  assert.ok(workflow.includes("scripts/check-default-release-readiness.mjs --channel dev"));
  assert.ok(workflow.includes("scripts/bump-default-soldr.mjs --channel dev"));
  assert.ok(workflow.includes("uses: ./"));
  assert.ok(workflow.includes("refs/tags/dev"));
  assert.ok(!workflow.includes("refs/tags/v0:"));
  assert.ok(!workflow.includes(":refs/tags/v0"));
  assert.ok(!workflow.includes(":refs/heads/main"));
});

test("check-default-release-readiness CLI runs under bare node without custom loaders", () => {
  const devTag = `dev-${"a".repeat(40)}`;
  const env = { ...process.env, NODE_OPTIONS: "" };

  const rejectedOnStable = spawnSync(
    process.execPath,
    ["scripts/check-default-release-readiness.mjs", "--version", devTag],
    { env, encoding: "utf8" },
  );
  assert.notEqual(rejectedOnStable.status, 0);
  assert.match(rejectedOnStable.stderr, /--channel dev|--allow-dev/);

  const rejectedSemverOnDev = spawnSync(
    process.execPath,
    ["scripts/check-default-release-readiness.mjs", "--channel", "dev", "--version", "0.9.69"],
    { env, encoding: "utf8" },
  );
  assert.notEqual(rejectedSemverOnDev.status, 0);
  assert.match(rejectedSemverOnDev.stderr, /dev-<40-hex>/);
});

test("a refused release lookup reports the API's reason and rate limit", async () => {
  const { checkDefaultReleaseReadiness } = await import(
    "../scripts/check-default-release-readiness.mjs"
  );
  await assert.rejects(
    checkDefaultReleaseReadiness({
      requestedVersion: "0.9.70",
      env: {},
      log: () => undefined,
      fetchImpl: async () =>
        new Response('{"message":"API rate limit exceeded"}', {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
    }),
    /HTTP 403; x-ratelimit-remaining=0; \{"message":"API rate limit exceeded"\}/,
  );
});
