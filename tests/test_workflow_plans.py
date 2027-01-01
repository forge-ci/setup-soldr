"""Unit tests for typed Stage-1 `# ci-plan:` workflow planners (GEN-043f / GEN-043g)."""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

import pytest
import yaml

from ci import ci_summary
from ci.comparison_cluster_plan import (
    ComparisonDeployPlan,
    compute_comparison_deploy_plan,
)
from ci.contract_plan import ContractPlan, compute_contract_plan
from ci.rust_ci_plan import RustCiPlan, compute_rust_ci_plan
from ci.test_command import run_fixture

REPO_ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    ("event_name", "selects_affected"),
    [
        ("pull_request", True),
        ("push", False),
        ("merge_group", False),
        ("schedule", False),
        ("workflow_dispatch", False),
    ],
)
def test_contract_plan_narrows_tests_for_pull_requests_only(
    event_name: str, selects_affected: bool
) -> None:
    plan = compute_contract_plan(event_name=event_name)
    assert plan == ContractPlan(
        select_affected_tests=selects_affected, event_name=event_name
    )
    assert json.loads(plan.to_json()) == {
        "event_name": event_name,
        "select_affected_tests": selects_affected,
    }


def test_contract_plan_cli_writes_github_output(tmp_path: Path) -> None:
    out = tmp_path / "gh_output.txt"
    env = {
        **os.environ,
        "GITHUB_EVENT_NAME": "merge_group",
        "GITHUB_OUTPUT": str(out),
    }
    res = run_fixture(
        [sys.executable, "-m", "ci.contract_plan"],
        cwd=REPO_ROOT,
        env=env,
    )
    assert res.returncode == 0, res.stderr
    lines = out.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1 and lines[0].startswith("plan=")
    assert json.loads(lines[0].removeprefix("plan=")) == {
        "event_name": "merge_group",
        "select_affected_tests": False,
    }


@pytest.mark.parametrize(
    ("event_name", "pilot", "expected"),
    [
        ("workflow_call", "", RustCiPlan(run_warm=True, run_ancestor_pilot=False)),
        ("workflow_call", "auto", RustCiPlan(run_warm=True, run_ancestor_pilot=False)),
        ("workflow_dispatch", "", RustCiPlan(run_warm=True, run_ancestor_pilot=False)),
        (
            "workflow_dispatch",
            "off",
            RustCiPlan(run_warm=True, run_ancestor_pilot=False),
        ),
        (
            "workflow_dispatch",
            "auto",
            RustCiPlan(run_warm=False, run_ancestor_pilot=True),
        ),
        (
            "workflow_dispatch",
            "seed-auto",
            RustCiPlan(run_warm=False, run_ancestor_pilot=True),
        ),
        (
            "workflow_dispatch",
            "legacy",
            RustCiPlan(run_warm=False, run_ancestor_pilot=True),
        ),
        (
            "workflow_dispatch",
            "seed-legacy",
            RustCiPlan(run_warm=False, run_ancestor_pilot=True),
        ),
    ],
)
def test_rust_ci_plan_matches_workflow_inline_step(
    tmp_path: Path, event_name: str, pilot: str, expected: RustCiPlan
) -> None:
    plan = compute_rust_ci_plan(event_name=event_name, ancestor_pilot=pilot)
    assert plan == expected

    workflow = yaml.safe_load(
        (REPO_ROOT / ".github" / "workflows" / "rust-ci.yml").read_text(
            encoding="utf-8"
        )
    )
    step = next(
        s for s in workflow["jobs"]["pool-status"]["steps"] if s.get("id") == "plan"
    )
    out = tmp_path / "gh_output.txt"
    env = {
        **os.environ,
        "GITHUB_EVENT_NAME": event_name,
        "PILOT_MODE": pilot,
        "GITHUB_OUTPUT": str(out),
    }
    res = run_fixture(
        ["bash", "-euo", "pipefail", "-c", step["run"]],
        env=env,
    )
    assert res.returncode == 0, res.stderr
    written = out.read_text(encoding="utf-8").strip()
    assert written == f"plan={plan.to_json()}"


@pytest.mark.parametrize(
    ("github_ref", "default_branch", "expected_deploy"),
    [
        ("refs/heads/main", "main", True),
        ("refs/heads/feat/other", "main", False),
        ("refs/tags/v0", "main", False),
        ("refs/heads/main", "", False),
    ],
)
def test_comparison_deploy_plan(
    tmp_path: Path, github_ref: str, default_branch: str, expected_deploy: bool
) -> None:
    plan = compute_comparison_deploy_plan(
        github_ref=github_ref, default_branch=default_branch
    )
    assert plan == ComparisonDeployPlan(deploy_pages=expected_deploy)

    out = tmp_path / "gh_output.txt"
    env = {
        **os.environ,
        "GITHUB_REF": github_ref,
        "DEFAULT_BRANCH": default_branch,
        "GITHUB_OUTPUT": str(out),
    }
    res = run_fixture(
        [sys.executable, "-m", "ci.comparison_cluster_plan"],
        cwd=REPO_ROOT,
        env=env,
    )
    assert res.returncode == 0, res.stderr
    assert out.read_text(encoding="utf-8").strip() == f"plan={plan.to_json()}"


# Owner decision 2026-12-31 (GEN-050): hosted macOS and Windows runners run
# nightly or by dispatch only, never on a pull request, queue entry or push.
NIGHTLY_ONLY_IF = (
    "${{ github.event_name == 'schedule' || github.event_name == 'workflow_dispatch' }}"
)
NIGHTLY_MATRIX_GUARD = (
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')"
)
ROUTINE_EVENTS = {"pull_request", "pull_request_target", "merge_group", "push"}
# A hosted runner label, not a target triple such as x86_64-pc-windows-msvc.
NATIVE_LABEL = re.compile(r"""(?<![\w-])(macos|windows)-(\d|latest)""")


def _workflows() -> dict[str, dict]:
    return {
        path.name: yaml.safe_load(path.read_text(encoding="utf-8"))
        for path in sorted((REPO_ROOT / ".github" / "workflows").glob("*.yml"))
    }


def test_no_routine_event_reaches_a_native_runner() -> None:
    offenders = []
    for name, workflow in _workflows().items():
        # PyYAML reads the `on:` key as the boolean True.
        if not ROUTINE_EVENTS & set(workflow[True]):
            continue
        for job_id, job in workflow["jobs"].items():
            runner = json.dumps([job.get("runs-on"), job.get("strategy")])
            if not NATIVE_LABEL.search(runner):
                continue
            matrix = json.dumps(job.get("strategy"))
            if job.get("if") != NIGHTLY_ONLY_IF and NIGHTLY_MATRIX_GUARD not in matrix:
                offenders.append(f"{name}#{job_id}")
    assert offenders == []


def test_every_required_native_job_is_scheduled_in_the_contract_workflow() -> None:
    workflow = _workflows()["setup-soldr-contract.yml"]
    assert "schedule" in workflow[True]
    declared = set()
    for job in workflow["jobs"].values():
        matrix = (job.get("strategy") or {}).get("matrix", {}).get("runner")
        if isinstance(matrix, str):
            nightly = matrix.split("'")
            matrix = json.loads(next(part for part in nightly if part.startswith("[")))
        for runner in matrix or [None]:
            declared.add(job["name"].replace("${{ matrix.runner }}", str(runner)))
    assert set(ci_summary.NIGHTLY_JOBS) | set(ci_summary.ROUTINE_JOBS) <= declared
