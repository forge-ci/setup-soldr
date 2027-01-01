# pyright: strict
"""Typed Stage-1 workflow planner for `.github/workflows/setup-soldr-contract.yml`.

Computes all multi-event routing decisions once from GitHub event context and
emits a single JSON `plan` output verified statically via
`# ci-plan: ci/contract_plan.py::ContractPlan` (GEN-043f / GEN-043g).
"""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import TypedDict

from ci._env import EnvKey, get_env_nonempty, get_env_path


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


class ContractPlanPayload(TypedDict):
    """Wire JSON schema emitted by `ContractPlan.to_json`."""

    event_name: str
    select_affected_tests: bool


@dataclass(frozen=True)
class ContractPlan:
    """Typed multi-event execution plan for `Setup Soldr Contract`.

    Native macOS and Windows placement is not planned here: the workflow guards
    it with literal event conditions, which GEN-050 can read statically.
    """

    select_affected_tests: bool
    event_name: str

    def to_json(self) -> str:
        payload: ContractPlanPayload = {
            "event_name": self.event_name,
            "select_affected_tests": self.select_affected_tests,
        }
        return json.dumps(payload, separators=(",", ":"), sort_keys=True)


def compute_contract_plan(*, event_name: str) -> ContractPlan:
    """Compute the deterministic Stage-2 routing plan for `Setup Soldr Contract`."""
    normalized_event = event_name.strip()
    trigger = TriggerEvent.parse(normalized_event)
    return ContractPlan(
        select_affected_tests=trigger is TriggerEvent.PULL_REQUEST,
        event_name=normalized_event,
    )


def write_plan_output(plan_json: str, output_path: Path | None) -> None:
    """Append `plan=<json>` to `GITHUB_OUTPUT` when provided."""
    if output_path is not None:
        with output_path.open("a", encoding="utf-8") as handle:
            handle.write(f"plan={plan_json}\n")


def main() -> int:
    event_name = get_env_nonempty(EnvKey.GITHUB_EVENT_NAME, "")
    rendered = compute_contract_plan(event_name=event_name).to_json()
    write_plan_output(rendered, get_env_path(EnvKey.GITHUB_OUTPUT))
    print(f"contract-plan={rendered}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
