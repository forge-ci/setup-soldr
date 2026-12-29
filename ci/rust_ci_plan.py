# pyright: strict
"""Typed Stage-1 workflow planner for `.github/workflows/rust-ci.yml`.

Separates normal reusable/manual Rust CI (`warm` -> fan-out) from the explicit
bounded `workflow_dispatch` ancestor-cache pilot (`ancestor-pilot`). Verified
statically via `# ci-plan: ci/rust_ci_plan.py::RustCiPlan` (GEN-043f / GEN-043g).
"""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict

from ci._env import EnvKey, get_env_nonempty, get_env_path


class RustCiPlanPayload(TypedDict):
    """Wire JSON schema emitted by `RustCiPlan.to_json`."""

    run_ancestor_pilot: bool
    run_warm: bool


@dataclass(frozen=True)
class RustCiPlan:
    """Typed execution plan for `.github/workflows/rust-ci.yml`."""

    run_warm: bool
    run_ancestor_pilot: bool

    def to_json(self) -> str:
        payload: RustCiPlanPayload = {
            "run_ancestor_pilot": self.run_ancestor_pilot,
            "run_warm": self.run_warm,
        }
        return json.dumps(payload, separators=(",", ":"), sort_keys=True)


def compute_rust_ci_plan(*, event_name: str, ancestor_pilot: str) -> RustCiPlan:
    """Compute mutually exclusive `warm` vs `ancestor-pilot` routing."""
    pilot = ancestor_pilot.strip()
    run_pilot = (
        event_name.strip() == "workflow_dispatch" and bool(pilot) and pilot != "off"
    )
    return RustCiPlan(run_warm=not run_pilot, run_ancestor_pilot=run_pilot)


def write_plan_output(plan_json: str, output_path: Path | None) -> None:
    """Append `plan=<json>` to `GITHUB_OUTPUT` when provided."""
    if output_path is not None:
        with output_path.open("a", encoding="utf-8") as handle:
            handle.write(f"plan={plan_json}\n")


def main() -> int:
    plan = compute_rust_ci_plan(
        event_name=get_env_nonempty(EnvKey.GITHUB_EVENT_NAME, ""),
        ancestor_pilot=get_env_nonempty(EnvKey.PILOT_MODE, ""),
    )
    rendered = plan.to_json()
    write_plan_output(rendered, get_env_path(EnvKey.GITHUB_OUTPUT))
    print(f"rust-ci-plan={rendered}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
