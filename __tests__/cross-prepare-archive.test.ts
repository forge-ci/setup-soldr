import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// setup-soldr#833: the cold/warm prepare jobs accept an SDK served by the
// read-only lower cache, and only that.
const target = "x86_64-pc-windows-msvc";
const NOTHING = "soldr prepare: nothing to save (no xwin dirs found)";

interface Fake {
  /** Bytes `--save` writes; absent means no archive file. */
  save?: string;
  output?: string;
  /** Lower-cache path the warm prepare exports. */
  exports?: (lower: string) => string;
  builds?: boolean;
  status?: number;
}

async function harness(fake: Fake, withLower = true) {
  const script = await import("../scripts/cross-prepare-archive.mjs");
  const root = mkdtempSync(join(tmpdir(), "cross-prepare-"));
  const lower = join(root, "soldr-lower");
  if (withLower) mkdirSync(lower);
  const env: Record<string, string | undefined> = {
    RUNNER_TEMP: root,
    SOLDR_TOOLCHAIN_LOWER: withLower ? lower : undefined,
  };
  const calls: { args: string[]; env: Record<string, string | undefined> }[] = [];
  const run = (args: string[], runEnv: Record<string, string | undefined>) => {
    calls.push({ args, env: runEnv });
    const flag = (name: string) => args[args.indexOf(name) + 1]!;
    if (args.includes("--save") && fake.save !== undefined) writeFileSync(flag("--save"), fake.save);
    if (args[0] === "prepare" && !args.includes("--save") && fake.exports) {
      writeFileSync(flag("--github-env"), `XWIN_CACHE_DIR=${fake.exports(lower)}\nMULTI<<EOF\na\nEOF\n`);
    }
    if (args[0] === "build" && fake.builds !== false) {
      const out = join(runEnv["CARGO_TARGET_DIR"]!, target, "release");
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, "target-smoke.exe"), "MZ");
    }
    return { status: fake.status ?? 0, output: fake.output ?? "" };
  };
  const options = { target, archive: join(root, "a", "prepared.tar.zst"), githubEnv: join(root, "env"), env, run };
  return { script, options, calls, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("a normally saved archive is restored in the warm pass", async () => {
  const h = await harness({ save: "bytes" }, false);
  try {
    assert.equal(h.script.coldPrepare(h.options), h.options.archive);
    h.script.warmPrepare(h.options);
    assert.ok(h.calls[1]!.args.includes("--restore"));
    assert.equal(h.calls.length, 2);
    assert.equal(readFileSync(h.options.archive, "utf8"), "bytes");
  } finally {
    h.cleanup();
  }
});

test("a lower-cache SDK saves nothing and must link the fixture when warm", async () => {
  const h = await harness({ output: NOTHING, exports: (lower) => join(lower, "xwin") });
  try {
    assert.equal(h.script.coldPrepare(h.options), "");
    assert.equal(existsSync(h.options.archive), false);
    h.script.warmPrepare({ ...h.options, archive: "" });
    const build = h.calls.at(-1)!;
    assert.equal(build.args[0], "build");
    assert.match(build.env["XWIN_CACHE_DIR"]!, /soldr-lower/);
    assert.match(build.env["CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS"]!, /-C metadata=warm-/);
  } finally {
    h.cleanup();
  }
});

test("an empty or unexplained save fails, as does nothing-to-save without a lower cache", async () => {
  const cases: [Fake, boolean, RegExp][] = [
    [{}, true, /did not say why/],
    [{ save: "", output: NOTHING }, true, /empty archive/],
    [{ output: NOTHING }, false, /no lower cache/],
    [{ save: "bytes", status: 1 }, true, /exited 1/],
  ];
  for (const [fake, withLower, expected] of cases) {
    const h = await harness(fake, withLower);
    try {
      assert.throws(() => h.script.coldPrepare(h.options), expected);
    } finally {
      h.cleanup();
    }
  }
});

test("a lower-cache warm pass without a usable SDK fails", async () => {
  const cases: [Fake, RegExp][] = [
    [{}, /exported no path under the lower cache/],
    [{ exports: () => "/elsewhere" }, /exported no path under the lower cache/],
    [{ exports: (lower) => lower, builds: false }, /built no/],
  ];
  for (const [fake, expected] of cases) {
    const h = await harness(fake);
    try {
      assert.throws(() => h.script.warmPrepare({ ...h.options, archive: "" }), expected);
    } finally {
      h.cleanup();
    }
  }
});

test("cross-prepare.yml runs both phases through the script", () => {
  const workflow = readFileSync(".github/workflows/cross-prepare.yml", "utf8");
  assert.match(workflow, /node scripts\/cross-prepare-archive\.mjs cold/);
  assert.match(workflow, /node scripts\/cross-prepare-archive\.mjs warm/);
});
