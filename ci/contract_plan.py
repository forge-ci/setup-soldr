# pyright: strict
"""Typed Stage-1 workflow planner for `.github/workflows/setup-soldr-contract.yml`.

Computes all multi-event routing decisions once from GitHub event context and
emits a single JSON `plan` output verified statically via
`# ci-plan: ci/contract_plan.py::ContractPlan` (GEN-043f / GEN-043g).
"""

from __future__ import annotations

import json
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import TypedDict, cast

from ci._env import EnvKey, get_env_nonempty, get_env_path

_REPO_ROOT = Path(__file__).resolve().parents[1]

OBS_INSTALL_SMOKE_PATHS: tuple[str, ...] = (
    "action.yml",
    "src/lib/ensure-soldr.ts",
    "src/lib/bootstrap-soldr.ts",
    "src/lib/download-mirror.ts",
    "src/lib/optional-attempt.ts",
    "src/lib/patched-soldr.ts",
    "src/lib/soldr-override.ts",
    ".github/workflows/setup-soldr-contract.yml",
)


class TriggerEvent(Enum):
    """Parsed GitHub Actions trigger event category."""

    PULL_REQUEST = "pull_request"
    PUSH = "push"
    MERGE_GROUP = "merge_group"
    SCHEDULE = "schedule"
    WORKFLOW_DISPATCH = "workflow_dispatch"
    OTHER = "other"

    @classmethod
    def parse(cls, raw: str) -> TriggerEvent:
        try:
            return cls(raw.strip())
        except ValueError:
            return cls.OTHER


class WheelSmokeExcludeRunner(Enum):
    """Matrix `exclude` runner value for `wheel-fallback-smoke` (soldr#4395)."""

    NONE = "none"
    MACOS_INTEL = "macos-15-intel"


class ContractPlanPayload(TypedDict):
    """Wire JSON schema emitted by `ContractPlan.to_json`."""

    event_name: str
    run_obs_public_install_smoke: bool
    select_affected_tests: bool
    wheel_smoke_exclude_runner: str


@dataclass(frozen=True)
class ContractPlan:
    """Typed multi-event execution plan for `Setup Soldr Contract`."""

    run_obs_public_install_smoke: bool
    select_affected_tests: bool
    event_name: str
    wheel_smoke_exclude_runner: WheelSmokeExcludeRunner

    def to_json(self) -> str:
        payload: ContractPlanPayload = {
            "event_name": self.event_name,
            "run_obs_public_install_smoke": self.run_obs_public_install_smoke,
            "select_affected_tests": self.select_affected_tests,
            "wheel_smoke_exclude_runner": self.wheel_smoke_exclude_runner.value,
        }
        return json.dumps(payload, separators=(",", ":"), sort_keys=True)


def parse_pr_labels_json(raw: str) -> tuple[str, ...]:
    """Parse `toJSON(github.event.pull_request.labels.*.name)` safely."""
    text = raw.strip()
    if not text or text == "null":
        return ()
    try:
        parsed: object = json.loads(text)
    except json.JSONDecodeError:
        return ()
    if not isinstance(parsed, list):
        return ()
    items = cast(list[object], parsed)
    return tuple(item for item in items if isinstance(item, str))


def diff_touches_obs_install_paths(base_sha: str, repo_root: Path) -> bool:
    """Return True when `base_sha...HEAD` modifies any OBS public install watch path."""
    sha = base_sha.strip()
    if not sha:
        return False
    result = subprocess.run(
        ["git", "diff", "--quiet", f"{sha}...HEAD", "--", *OBS_INSTALL_SMOKE_PATHS],
        cwd=repo_root,
        check=False,
        timeout=30,
    )
    return result.returncode != 0


def compute_contract_plan(
    *,
    event_name: str,
    pr_labels: Sequence[str],
    diff_touches_install_paths: bool,
) -> ContractPlan:
    """Compute the deterministic Stage-2 routing plan for `Setup Soldr Contract`."""
    normalized_event = event_name.strip()
    trigger = TriggerEvent.parse(normalized_event)
    is_schedule_or_dispatch = trigger in (
        TriggerEvent.SCHEDULE,
        TriggerEvent.WORKFLOW_DISPATCH,
    )
    run_obs_smoke = is_schedule_or_dispatch or (
        trigger is TriggerEvent.PULL_REQUEST and diff_touches_install_paths
    )
    select_affected = trigger is TriggerEvent.PULL_REQUEST
    include_macos_intel = is_schedule_or_dispatch or ("ci-full" in pr_labels)
    exclude_runner = (
        WheelSmokeExcludeRunner.NONE
        if include_macos_intel
        else WheelSmokeExcludeRunner.MACOS_INTEL
    )
    return ContractPlan(
        run_obs_public_install_smoke=run_obs_smoke,
        select_affected_tests=select_affected,
        event_name=normalized_event,
        wheel_smoke_exclude_runner=exclude_runner,
    )


def write_plan_output(plan_json: str, output_path: Path | None) -> None:
    """Append `plan=<json>` to `GITHUB_OUTPUT` when provided."""
    if output_path is not None:
        with output_path.open("a", encoding="utf-8") as handle:
            handle.write(f"plan={plan_json}\n")


def main() -> int:
    event_name = get_env_nonempty(EnvKey.GITHUB_EVENT_NAME, "")
    base_sha = get_env_nonempty(EnvKey.CONTRACT_BASE_SHA, "")
    labels = parse_pr_labels_json(get_env_nonempty(EnvKey.CONTRACT_PR_LABELS_JSON, ""))
    touches_install = (
        diff_touches_obs_install_paths(base_sha, _REPO_ROOT)
        if TriggerEvent.parse(event_name) is TriggerEvent.PULL_REQUEST
        else False
    )
    plan = compute_contract_plan(
        event_name=event_name,
        pr_labels=labels,
        diff_touches_install_paths=touches_install,
    )
    rendered = plan.to_json()
    write_plan_output(rendered, get_env_path(EnvKey.GITHUB_OUTPUT))
    print(f"contract-plan={rendered}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
