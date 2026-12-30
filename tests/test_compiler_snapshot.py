"""Regression tests for #881: dependency freshness cannot prove compiler hits."""

import json
import sys
from pathlib import Path

import pytest

from ci.test_command import run_fixture

CHECK = Path(__file__).parent / "cook-rematerialization" / "assert_cache_hits.py"


@pytest.mark.parametrize(
    ("fresh", "hit", "count", "passes"),
    [
        (True, "", 0, False),  # 116 fresh dependencies and one workspace miss
        (True, "dep_0", 1, False),
        (False, "local", 1, False),
        (False, "build_script_build", 1, False),
        (False, "unknown", 1, False),
        (False, "dep_0", 0, False),
        (False, "dep_0", 1, True),
    ],
)
def test_compiler_snapshot(
    tmp_path: Path, fresh: bool, hit: str, count: int, passes: bool
) -> None:
    messages = tmp_path / "messages"
    log = tmp_path / "stderr"
    report = tmp_path / "report"
    with messages.open("w", encoding="utf-8") as stream:
        for i in range(117):
            workspace = i == 116
            name = "local" if workspace else f"dep-{i}"
            source = (
                "path+file:///workspace"
                if workspace
                else "registry+https://example.org"
            )
            artifact = {
                "reason": "compiler-artifact",
                "package_id": f"{source}#{name}@1.0.0",
                "target": {"name": name},
                "fresh": fresh and not workspace,
            }
            print(json.dumps(artifact), file=stream)
    log.write_text(
        "soldr[cache] local [MISS]\n"
        + (f"soldr[cache] {hit} [HIT!]\n" if hit else "")
        + f"soldr: cache {count} HIT, 1 MISS ({count * 50}% hit rate, saved 0.0s)\n",
        encoding="utf-8",
    )
    result = run_fixture(
        [sys.executable, str(CHECK), str(messages), str(log), str(report)]
    )
    evidence = json.loads(report.read_text(encoding="utf-8"))
    assert (result.returncode == 0) == passes, result.stderr
    assert evidence["external_packages_seen"] == 116
    assert evidence["external_cache_reuse"] is passes
    if not passes:
        assert "external compiler-cache hit" in result.stderr

    closure = run_fixture(
        [sys.executable, str(CHECK), str(messages), str(log), str(report), "--closure"]
    )
    assert (closure.returncode == 0) == fresh, closure.stderr
    assert json.loads(report.read_text(encoding="utf-8"))["proof"] == "closure"


def test_compiler_probe_precedes_cooked_target_restore() -> None:
    script = CHECK.with_name("verify_cached.sh").read_text(encoding="utf-8")
    compiler, closure = script.split('soldr hydrate --archive "$artifact/cook.tar.zst"')
    assert 'empty_target="$(mktemp -d)"' in compiler
    assert '--target-dir "$empty_target"' in compiler
    assert '"$artifact/compiler-report.json"' in compiler
    assert '"$artifact/warm-report.json" --closure' in closure
