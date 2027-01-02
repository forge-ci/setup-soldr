"""Unit tests for typed Stage-1 `# ci-plan:` workflow planners (GEN-043f / GEN-043g)."""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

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


@dataclass(frozen=True)
class _Job:
    """The parts of a workflow job that decide where and when it runs."""

    job_id: str
    name: str
    condition: str | None
    # JSON text of `runs-on` and `strategy`, for the label searches below.
    runner: str
    strategy: str
    matrix_runner: str | tuple[str, ...]


@dataclass(frozen=True)
class _Workflow:
    name: str
    triggers: frozenset[str]
    jobs: tuple[_Job, ...]


def _job(job_id: str, raw: Any) -> _Job:
    strategy = raw.get("strategy")
    matrix = (strategy or {}).get("matrix")
    # A whole matrix can also be one `fromJSON` expression.
    runner = (matrix.get("runner") if isinstance(matrix, dict) else None) or ()
    return _Job(
        job_id=job_id,
        name=raw.get("name", job_id),
        condition=raw.get("if"),
        runner=json.dumps([raw.get("runs-on"), strategy]),
        strategy=json.dumps(strategy),
        matrix_runner=runner if isinstance(runner, str) else tuple(runner),
    )


def _workflows() -> list[_Workflow]:
    found: list[_Workflow] = []
    for path in sorted((REPO_ROOT / ".github" / "workflows").glob("*.yml")):
        raw: Any = yaml.safe_load(path.read_text(encoding="utf-8"))
        found.append(
            _Workflow(
                name=path.name,
                # PyYAML reads the `on:` key as the boolean True.
                triggers=frozenset(raw[True]),
                jobs=tuple(_job(key, job) for key, job in raw["jobs"].items()),
            )
        )
    return found


def test_no_routine_event_reaches_a_native_runner() -> None:
    offenders = [
        f"{workflow.name}#{job.job_id}"
        for workflow in _workflows()
        if ROUTINE_EVENTS & workflow.triggers
        for job in workflow.jobs
        if NATIVE_LABEL.search(job.runner)
        and job.condition != NIGHTLY_ONLY_IF
        and NIGHTLY_MATRIX_GUARD not in job.strategy
    ]
    assert offenders == []


def test_every_required_native_job_is_scheduled_in_the_contract_workflow() -> None:
    (workflow,) = (w for w in _workflows() if w.name == "setup-soldr-contract.yml")
    assert "schedule" in workflow.triggers
    declared: set[str] = set()
    for job in workflow.jobs:
        runners = job.matrix_runner
        if isinstance(runners, str):
            parts = runners.split("'")
            runners = tuple(json.loads(next(p for p in parts if p.startswith("["))))
        for runner in runners or ("None",):
            declared.add(job.name.replace("${{ matrix.runner }}", runner))
    assert set(ci_summary.NIGHTLY_JOBS) | set(ci_summary.ROUTINE_JOBS) <= declared
