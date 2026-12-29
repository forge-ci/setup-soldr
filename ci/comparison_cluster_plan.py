# pyright: strict
"""Typed Stage-1 deploy planner for `.github/workflows/comparison-cluster.yml`.

Decides once whether a benchmark run on the repository's default branch should
publish GitHub Pages and the benchmark-stats branch. Verified statically via
`# ci-plan: ci/comparison_cluster_plan.py::ComparisonDeployPlan` (GEN-043f / GEN-043g).
"""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict

from ci._env import EnvKey, get_env_nonempty, get_env_path


class ComparisonDeployPlanPayload(TypedDict):
    """Wire JSON schema emitted by `ComparisonDeployPlan.to_json`."""

    deploy_pages: bool


@dataclass(frozen=True)
class ComparisonDeployPlan:
    """Typed deploy gate plan for `comparison-cluster.yml`."""

    deploy_pages: bool

    def to_json(self) -> str:
        payload: ComparisonDeployPlanPayload = {"deploy_pages": self.deploy_pages}
        return json.dumps(payload, separators=(",", ":"), sort_keys=True)


def compute_comparison_deploy_plan(
    *, github_ref: str, default_branch: str
) -> ComparisonDeployPlan:
    """Return `deploy_pages=True` only when running on the repository's default branch."""
    branch = default_branch.strip()
    deploy = bool(branch) and github_ref.strip() == f"refs/heads/{branch}"
    return ComparisonDeployPlan(deploy_pages=deploy)


def write_plan_output(plan_json: str, output_path: Path | None) -> None:
    """Append `plan=<json>` to `GITHUB_OUTPUT` when provided."""
    if output_path is not None:
        with output_path.open("a", encoding="utf-8") as handle:
            handle.write(f"plan={plan_json}\n")


def main() -> int:
    plan = compute_comparison_deploy_plan(
        github_ref=get_env_nonempty(EnvKey.GITHUB_REF, ""),
        default_branch=get_env_nonempty(EnvKey.DEFAULT_BRANCH, ""),
    )
    rendered = plan.to_json()
    write_plan_output(rendered, get_env_path(EnvKey.GITHUB_OUTPUT))
    print(f"comparison-deploy-plan={rendered}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
