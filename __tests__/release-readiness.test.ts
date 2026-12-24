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
