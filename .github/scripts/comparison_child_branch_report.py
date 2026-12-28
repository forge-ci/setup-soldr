#!/usr/bin/env python3
"""Generate the parent-to-child cache probe report for issue #168.

This turns the `cache-benchmark-child-branch.yml` workflow's step outputs
into a markdown comment body matching the suggested report shape from
https://github.com/zackees/soldr/issues/168.

Environment variables expected (all optional except where noted):
    COLD_RESULT, COLD_SECONDS
    WARM_RESULT, WARM_SECONDS
    CACHE_HIT, BUILD_CACHE_HIT, TARGET_CACHE_HIT
    SOLDR_VERSION, TOOLCHAIN
    CHILD_BRANCH_INPUT
    OUTPUT_PATH              - where to write the markdown body (required)

    GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID,
    GITHUB_REF_NAME, GITHUB_SHA, GITHUB_OUTPUT
        - standard GitHub Actions env vars. Missing values are rendered as
          `n/a` so the script stays runnable locally for smoke testing.

The script never raises on missing / malformed input: it degrades to `n/a`
so the comment still posts on partial failures. Exit code is 0 on success.
"""

from __future__ import annotations

import pathlib
import sys
from dataclasses import dataclass
from enum import Enum

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from ci._env import EnvKey, get_env_nonempty, get_env_path


class CacheHitFlag(Enum):
    """Tri-state cache-hit outcome emitted by setup-soldr outputs."""

    TRUE = "true"
    FALSE = "false"
    UNKNOWN = ""

    @classmethod
    def parse(cls, raw: str) -> CacheHitFlag:
        if raw == cls.TRUE.value:
            return cls.TRUE
        if raw == cls.FALSE.value:
            return cls.FALSE
        return cls.UNKNOWN


class CacheRestoreSummary(Enum):
    """Human-readable summary for the setup/build cache-hit combination."""

    EXACT_BUILD = "exact build-cache key match"
    SETUP_EXACT_FALLBACK_BUILD = (
        "setup-state cache exact hit; build-cache restored via restore-keys "
        "fallback or was a cold miss (inspect `build-cache-restore` logs to "
        "distinguish)"
    )
    NO_EXACT_BUILD = (
        "no exact build-cache match; inspect raw log for restore-key fallback"
    )
    UNKNOWN = "build-cache not enabled or unknown"


@dataclass(frozen=True)
class ChildBranchReportInput:
    """Typed parameters rendered into the parent-to-child cache probe report."""

    cold_result: str
    cold_seconds: float | None
    warm_result: str
    warm_seconds: float | None
    cache_hit: str
    build_cache_hit: str
    target_cache_hit: str
    soldr_version: str
    toolchain: str
    workflow_run_url: str
    branch_ref: str
    commit_sha: str


def _float_or_none(value: str) -> float | None:
    if value in ("", "n/a"):
        return None
    try:
        return float(value)
    except ValueError:
        return None


def _metric(value: float | None, suffix: str = "") -> str:
    return "n/a" if value is None else f"{value:.2f}{suffix}"


def _cache_hit_state(cache_hit: str, build_cache_hit: str) -> CacheRestoreSummary:
    """Classify the cache-hit triple into a typed summary enum."""
    build_flag = CacheHitFlag.parse(build_cache_hit)
    setup_flag = CacheHitFlag.parse(cache_hit)
    if build_flag is CacheHitFlag.TRUE:
        return CacheRestoreSummary.EXACT_BUILD
    if build_flag is CacheHitFlag.FALSE and setup_flag is CacheHitFlag.TRUE:
        return CacheRestoreSummary.SETUP_EXACT_FALLBACK_BUILD
    if build_flag is CacheHitFlag.FALSE:
        return CacheRestoreSummary.NO_EXACT_BUILD
    return CacheRestoreSummary.UNKNOWN


def render_report_body(report: ChildBranchReportInput) -> str:
    """Render a typed ChildBranchReportInput into the markdown comment body."""
    ratio: float | None = None
    saved: float | None = None
    if (
        report.cold_seconds is not None
        and report.warm_seconds is not None
        and report.warm_seconds != 0
    ):
        ratio = report.cold_seconds / report.warm_seconds
        saved = report.cold_seconds - report.warm_seconds

    subsecond = (
        "yes" if report.warm_seconds is not None and report.warm_seconds < 1.0 else "no"
    )
    cache_state = _cache_hit_state(report.cache_hit, report.build_cache_hit)

    lines = [
        "### Parent-to-child zccache cache report",
        "",
        f"- workflow run: {report.workflow_run_url}",
        f"- branch/ref: `{report.branch_ref}`",
        f"- commit: `{report.commit_sha}`",
        f"- cold control result: `{report.cold_result or 'n/a'}`",
        f"- warm setup-soldr result: `{report.warm_result or 'n/a'}`",
        f"- cold build seconds: `{_metric(report.cold_seconds)}`",
        f"- warm soldr build seconds: `{_metric(report.warm_seconds)}`",
        f"- seconds saved: `{_metric(saved)}`",
        f"- speedup vs cold control: `{_metric(ratio, 'x')}`",
        f"- setup cache hit: `{report.cache_hit or 'n/a'}`",
        f"- zccache build-cache hit: `{report.build_cache_hit or 'n/a'}`",
        f"- target-cache hit: `{report.target_cache_hit or 'n/a'}`",
        f"- cache-restore summary: {cache_state.value}",
        f"- soldr version: `{report.soldr_version or 'n/a'}`",
        f"- toolchain: `{report.toolchain or 'n/a'}`",
        f"- sub-second target met: `{subsecond}`",
        "",
        (
            "Note: `build-cache-hit=false` can still indicate a useful restore "
            "via the restore-keys prefix fallback. Inspect the "
            "`build-cache-restore` step's raw log to confirm whether the "
            "parent (main) branch seeded this run or whether the cache was a "
            "cold miss. Re-run this workflow against the same child branch a "
            "second time to force the same-branch warm path."
        ),
    ]
    return "\n".join(lines) + "\n"


def build_report_body(
    cold_result: str,
    cold_seconds: float | None,
    warm_result: str,
    warm_seconds: float | None,
    cache_hit: str,
    build_cache_hit: str,
    target_cache_hit: str,
    soldr_version: str,
    toolchain: str,
    workflow_run_url: str,
    branch_ref: str,
    commit_sha: str,
) -> str:
    return render_report_body(
        ChildBranchReportInput(
            cold_result=cold_result,
            cold_seconds=cold_seconds,
            warm_result=warm_result,
            warm_seconds=warm_seconds,
            cache_hit=cache_hit,
            build_cache_hit=build_cache_hit,
            target_cache_hit=target_cache_hit,
            soldr_version=soldr_version,
            toolchain=toolchain,
            workflow_run_url=workflow_run_url,
            branch_ref=branch_ref,
            commit_sha=commit_sha,
        )
    )


def main() -> int:
    output_path = get_env_path(EnvKey.OUTPUT_PATH)
    if output_path is None:
        sys.stderr.write("OUTPUT_PATH is required\n")
        return 1

    workflow_run_url = "n/a"
    server = get_env_nonempty(EnvKey.GITHUB_SERVER_URL)
    repo = get_env_nonempty(EnvKey.GITHUB_REPOSITORY)
    run_id = get_env_nonempty(EnvKey.GITHUB_RUN_ID)
    if server and repo and run_id:
        workflow_run_url = f"{server}/{repo}/actions/runs/{run_id}"

    child_branch_input = get_env_nonempty(EnvKey.CHILD_BRANCH_INPUT)
    branch_ref = child_branch_input or get_env_nonempty(EnvKey.GITHUB_REF_NAME, "n/a")
    commit_sha = get_env_nonempty(EnvKey.GITHUB_SHA, "n/a")

    body = render_report_body(
        ChildBranchReportInput(
            cold_result=get_env_nonempty(EnvKey.COLD_RESULT),
            cold_seconds=_float_or_none(get_env_nonempty(EnvKey.COLD_SECONDS)),
            warm_result=get_env_nonempty(EnvKey.WARM_RESULT),
            warm_seconds=_float_or_none(get_env_nonempty(EnvKey.WARM_SECONDS)),
            cache_hit=get_env_nonempty(EnvKey.CACHE_HIT),
            build_cache_hit=get_env_nonempty(EnvKey.BUILD_CACHE_HIT),
            target_cache_hit=get_env_nonempty(EnvKey.TARGET_CACHE_HIT),
            soldr_version=get_env_nonempty(EnvKey.SOLDR_VERSION),
            toolchain=get_env_nonempty(EnvKey.TOOLCHAIN),
            workflow_run_url=workflow_run_url,
            branch_ref=branch_ref,
            commit_sha=commit_sha,
        )
    )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(body, encoding="utf-8")

    github_output = get_env_path(EnvKey.GITHUB_OUTPUT)
    if github_output is not None:
        with github_output.open("a", encoding="utf-8") as fh:
            fh.write(f"body_path={output_path}\n")

    sys.stdout.write(body)
    return 0


if __name__ == "__main__":
    sys.exit(main())
