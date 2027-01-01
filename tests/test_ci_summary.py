import importlib.util
from pathlib import Path

from ci.test_command import run_fixture

spec = importlib.util.spec_from_file_location(
    "ci_summary", Path(__file__).parents[1] / "ci" / "ci_summary.py"
)
ci_summary = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci_summary)


def job(name, conclusion, status="completed"):
    return {"name": name, "conclusion": conclusion, "status": status}


def test_blocks_each_unsuccessful_conclusion():
    for conclusion in ci_summary.BLOCKING:
        assert ci_summary.blockers([job("Contract Tests", conclusion)]) == [
            ("Contract Tests", conclusion)
        ]


def test_passes_success_and_skipped_and_exempts_by_exact_name():
    jobs = [
        job("JS Build and Tests", "success"),
        job("Wheel fallback smoke (ubuntu-24.04)", "skipped"),
        job("CI summary", None, "in_progress"),
        job("Cancel superseded queue runs", "cancelled"),
    ]
    assert ci_summary.blockers(jobs) == []


def test_wheel_smoke_and_unfinished_jobs_block():
    jobs = [
        job("Wheel fallback smoke (windows-11-arm)", "failure"),
        job("Contract Tests", None, "queued"),
    ]
    assert [name for name, _ in ci_summary.blockers(jobs)] == [
        "Wheel fallback smoke (windows-11-arm)",
        "Contract Tests",
    ]


def test_workflow_gate_shape():
    import yaml

    wf = yaml.safe_load(
        (
            Path(__file__).parents[1] / ".github/workflows/setup-soldr-contract.yml"
        ).read_text()
    )
    gate = wf["jobs"]["ci-summary"]
    assert gate["name"] == "CI summary"
    assert gate["if"] == "${{ !cancelled() && github.event.action != 'closed' }}"
    assert gate["permissions"] == {"contents": "read", "actions": "read"}
    assert set(gate["needs"]) == set(wf["jobs"]) - {"ci-summary"}


def test_a_merge_group_run_holds_no_job_in_the_cache_janitor_group():
    """A displaced pending sweep concludes its run cancelled (run 42319023893)."""
    import yaml

    wf = yaml.safe_load(
        (
            Path(__file__).parents[1] / ".github/workflows/setup-soldr-contract.yml"
        ).read_text()
    )
    groups = [
        (job.get("concurrency") or {}).get("group") for job in wf["jobs"].values()
    ]
    assert "cache-janitor" not in groups


def test_queue_traffic_is_swept_after_the_run_completes():
    import yaml

    wf = yaml.safe_load(
        (
            Path(__file__).parents[1] / ".github/workflows/ingest-soldr-release.yml"
        ).read_text()
    )
    assert wf[True]["workflow_run"] == {
        "workflows": ["Setup Soldr Contract"],
        "types": ["completed"],
        "branches": ["gh-readonly-queue/main/**"],
    }
    # Top-level concurrency would let queue traffic displace a pending ingest.
    assert "concurrency" not in wf
    assert wf["jobs"]["ingest"]["if"] == "${{ github.event_name != 'workflow_run' }}"
    assert wf["jobs"]["ingest"]["concurrency"]["group"] == "ingest-soldr-release"
    sweep = wf["jobs"]["queue-cache-sweep"]
    assert "github.event.workflow_run.event == 'merge_group'" in sweep["if"]
    assert sweep["concurrency"] == {
        "group": "cache-janitor",
        "cancel-in-progress": False,
    }
    assert sweep["permissions"] == {"contents": "read", "actions": "write"}
    assert any(
        "ci_lint cache janitor" in step.get("run", "") for step in sweep["steps"]
    )


def test_workflow_triggers_are_unfiltered():
    import yaml

    wf = yaml.safe_load(
        (
            Path(__file__).parents[1] / ".github/workflows/setup-soldr-contract.yml"
        ).read_text()
    )
    on = wf[True]  # PyYAML reads the `on:` key as boolean True
    assert "pull_request" in on and "merge_group" in on
    for event, spec in on.items():
        assert not (spec if isinstance(spec, dict) else {}).get("paths"), (
            f"{event} must not be path-filtered: the required check would never run"
        )
        assert not (spec if isinstance(spec, dict) else {}).get("paths-ignore"), (
            f"{event} must not use paths-ignore"
        )


def test_sparse_checkout_scripts_run_in_isolation(tmp_path: Path) -> None:
    """Sparse-checkout jobs must check out all local modules their scripts import."""
    import shutil
    import sys

    import yaml

    repo_root = Path(__file__).parents[1]
    wf = yaml.safe_load(
        (repo_root / ".github/workflows/setup-soldr-contract.yml").read_text()
    )
    cases = [
        ("ci-summary", "ci/ci_summary.py"),
        ("cancel-superseded", "ci/cancel_superseded.py"),
    ]
    for job_id, script_rel in cases:
        checkout = wf["jobs"][job_id]["steps"][0]
        raw_paths = str(checkout["with"]["sparse-checkout"])
        paths = [line.strip() for line in raw_paths.splitlines() if line.strip()]
        sandbox = tmp_path / job_id
        for rel in paths:
            src = repo_root / rel
            dst = sandbox / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)
        probe = (
            "import importlib.util, pathlib; "
            f"p = pathlib.Path({script_rel!r}).resolve(); "
            "s = importlib.util.spec_from_file_location('probe', p); "
            "assert s and s.loader; "
            "m = importlib.util.module_from_spec(s); "
            "s.loader.exec_module(m)"
        )
        res = run_fixture(
            [sys.executable, "-c", probe],
            cwd=sandbox,
        )
        assert res.returncode == 0, (
            f"{job_id} sparse-checkout {paths!r} cannot import {script_rel}: "
            f"{res.stderr or res.stdout}"
        )


def planned(event):
    names = list(ci_summary.ROUTINE_JOBS)
    if event in ("schedule", "workflow_dispatch"):
        names += ci_summary.NIGHTLY_JOBS
    return [job(name, "success") for name in names]


EVENTS = ("pull_request", "merge_group", "push", "schedule", "workflow_dispatch")


def test_each_event_passes_with_exactly_its_planned_jobs():
    for event in EVENTS:
        assert ci_summary.unmet(planned(event), event) == [], event


def test_each_event_blocks_a_planned_job_that_is_absent_or_skipped():
    for event in EVENTS:
        jobs = planned(event)
        for index, victim in enumerate(jobs):
            rest = jobs[:index] + jobs[index + 1 :]
            name = victim["name"]
            assert ci_summary.unmet(rest, event) == [(name, "planned, not run")]
            skipped = rest + [job(name, "skipped")]
            assert ci_summary.unmet(skipped, event) == [(name, "planned, skipped")]


def test_native_jobs_are_planned_for_nightly_and_dispatch_only():
    for event in ("schedule", "workflow_dispatch"):
        blocked = [name for name, _ in ci_summary.unmet(planned("push"), event)]
        assert blocked == list(ci_summary.NIGHTLY_JOBS)
    assert not any(
        label in name
        for name in ci_summary.ROUTINE_JOBS
        for label in ("macos", "macOS", "windows")
    )
