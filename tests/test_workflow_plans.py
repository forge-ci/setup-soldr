"""Unit tests for typed Stage-1 `# ci-plan:` workflow planners (GEN-043f / GEN-043g)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from ci.comparison_cluster_plan import (
    ComparisonDeployPlan,
    compute_comparison_deploy_plan,
)
from ci.contract_plan import (
    ContractPlan,
    WheelSmokeExcludeRunner,
    compute_contract_plan,
    parse_pr_labels_json,
)
from ci.rust_ci_plan import RustCiPlan, compute_rust_ci_plan

REPO_ROOT = Path(__file__).resolve().parents[1]


def test_contract_plan_pr_ordinary_excludes_macos_and_selects_affected() -> None:
    plan = compute_contract_plan(
        event_name="pull_request",
        pr_labels=(),
        diff_touches_install_paths=False,
    )
    assert plan == ContractPlan(
        run_obs_public_install_smoke=False,
        select_affected_tests=True,
        event_name="pull_request",
        wheel_smoke_exclude_runner=WheelSmokeExcludeRunner.MACOS_INTEL,
    )
    decoded = json.loads(plan.to_json())
    assert decoded == {
        "event_name": "pull_request",
        "run_obs_public_install_smoke": False,
        "select_affected_tests": True,
        "wheel_smoke_exclude_runner": "macos-15-intel",
    }


def test_contract_plan_pr_with_ci_full_and_install_diff() -> None:
    plan = compute_contract_plan(
        event_name="pull_request",
        pr_labels=("bug", "ci-full"),
        diff_touches_install_paths=True,
    )
    assert plan.run_obs_public_install_smoke is True
    assert plan.select_affected_tests is True
    assert plan.wheel_smoke_exclude_runner is WheelSmokeExcludeRunner.NONE


@pytest.mark.parametrize("event_name", ["schedule", "workflow_dispatch"])
def test_contract_plan_schedule_and_dispatch_enable_full_smoke(
    event_name: str,
) -> None:
    plan = compute_contract_plan(
        event_name=event_name,
        pr_labels=(),
        diff_touches_install_paths=False,
    )
    assert plan.run_obs_public_install_smoke is True
    assert plan.select_affected_tests is False
    assert plan.wheel_smoke_exclude_runner is WheelSmokeExcludeRunner.NONE


@pytest.mark.parametrize("event_name", ["push", "merge_group"])
def test_contract_plan_main_and_merge_group_skip_macos_and_obs_smoke(
    event_name: str,
) -> None:
    plan = compute_contract_plan(
        event_name=event_name,
        pr_labels=(),
        diff_touches_install_paths=True,
    )
    assert plan.run_obs_public_install_smoke is False
    assert plan.select_affected_tests is False
    assert plan.wheel_smoke_exclude_runner is WheelSmokeExcludeRunner.MACOS_INTEL


def test_parse_pr_labels_json_handles_empty_null_and_lists() -> None:
    assert parse_pr_labels_json("") == ()
    assert parse_pr_labels_json("null") == ()
    assert parse_pr_labels_json("[]") == ()
    assert parse_pr_labels_json("not-json") == ()
    assert parse_pr_labels_json('["ci-full", "docs"]') == ("ci-full", "docs")


def test_contract_plan_cli_writes_github_output(tmp_path: Path) -> None:
    out = tmp_path / "gh_output.txt"
    env = {
        **os.environ,
        "GITHUB_EVENT_NAME": "merge_group",
        "CONTRACT_BASE_SHA": "",
        "CONTRACT_PR_LABELS_JSON": "null",
        "GITHUB_OUTPUT": str(out),
    }
    res = subprocess.run(
        [sys.executable, "-m", "ci.contract_plan"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    assert res.returncode == 0, res.stderr
    lines = out.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1 and lines[0].startswith("plan=")
    assert json.loads(lines[0].removeprefix("plan=")) == {
        "event_name": "merge_group",
        "run_obs_public_install_smoke": False,
        "select_affected_tests": False,
        "wheel_smoke_exclude_runner": "macos-15-intel",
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
    res = subprocess.run(
        ["bash", "-euo", "pipefail", "-c", step["run"]],
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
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
    res = subprocess.run(
        [sys.executable, "-m", "ci.comparison_cluster_plan"],
        cwd=REPO_ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    assert res.returncode == 0, res.stderr
    assert out.read_text(encoding="utf-8").strip() == f"plan={plan.to_json()}"
