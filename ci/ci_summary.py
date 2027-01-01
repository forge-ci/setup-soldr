"""Aggregate merge gate: fail when any job of this run attempt did not succeed.

    python3 ci/ci_summary.py

Runs as the `CI summary` job of `Setup Soldr Contract` on pull_request and
merge_group (GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, a GH_TOKEN
with actions: read). It reads the attempt's full job list from the API rather
than `needs.*.result`, because a job reached through a reusable workflow can
end `cancelled` while its caller reports success.

Every job planned for the event must also be present and successful: a job that
`if:` or a matrix expression dropped by mistake blocks instead of passing as
"skipped" (GEN-050 moved the native jobs to schedule and workflow_dispatch).

Exempt jobs (by exact name, never by pattern):
  - CI summary                    this job; it is still running.
  - Cancel superseded queue runs  housekeeping; cancels other runs, not code.
"""

from __future__ import annotations

import json
import sys
import time
from http.client import HTTPResponse
from pathlib import Path
from typing import NamedTuple, NotRequired, TypedDict
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

_REPO_ROOT = Path(__file__).resolve().parents[1]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from ci._env import EnvKey, get_env_nonempty, require_env

SELF = "CI summary"
EXEMPT = frozenset({SELF, "Cancel superseded queue runs"})
BLOCKING = frozenset(
    {"failure", "cancelled", "timed_out", "startup_failure", "action_required"}
)
ATTEMPTS = 6

# Jobs every event must run. The attested lanes (JS/Python static checks and
# release readiness) may be skipped by `ci-mode`, so they are not listed.
ROUTINE_JOBS = (
    "CI mode",
    "JS Build and Tests",
    "Contract Tests",
    "Wheel fallback smoke (ubuntu-24.04)",
    "Wheel fallback smoke (ubuntu-24.04-arm)",
)
# Runs this checkout's action on macOS and Windows. `v0` promotion requires
# these on the exact candidate SHA (scripts/verify-v0-promotion.py).
NATIVE_JOBS = (
    "Wheel fallback smoke (macos-15-intel)",
    "Wheel fallback smoke (windows-11-arm)",
    "macOS managed toolchain keeps runner components",
    "Dylint map smoke (macos-15-intel)",
)
# The OBS cells install the released `v0` tag, so they prove nothing about a
# candidate and are not promotion evidence.
NIGHTLY_JOBS = NATIVE_JOBS + (
    "OBS pinned public install (ubuntu-24.04)",
    "OBS pinned public install (macos-15)",
    "OBS pinned public install (windows-2025)",
)
NIGHTLY_EVENTS = frozenset({"schedule", "workflow_dispatch"})


class Job(TypedDict):
    name: str
    conclusion: NotRequired[str | None]
    status: NotRequired[str]


class JobPage(NamedTuple):
    jobs: list[Job]
    link: str


class Blocker(NamedTuple):
    name: str
    reason: str


def parse_jobs_response(response: HTTPResponse) -> JobPage:
    data = json.load(response)
    if not isinstance(data, dict) or not isinstance(data.get("jobs"), list):
        raise ValueError("invalid job list response")
    return JobPage(data["jobs"], response.headers.get("Link", ""))


def get(url: str) -> JobPage:
    """GET with retries on rate limits, 5xx and network errors."""
    request = Request(
        url,
        headers={
            "Authorization": f"Bearer {require_env(EnvKey.GH_TOKEN)}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    for attempt in range(1, ATTEMPTS + 1):
        try:
            with urlopen(request, timeout=30) as response:
                return parse_jobs_response(response)
        except HTTPError as error:
            if (
                error.code not in (403, 429) and error.code < 500
            ) or attempt == ATTEMPTS:
                raise
            reason = f"HTTP {error.code}"
        except URLError as error:
            if attempt == ATTEMPTS:
                raise
            reason = str(error.reason)
        delay = min(60, 5 * 2 ** (attempt - 1))
        print(
            f"job list call failed ({reason}); retry {attempt}/{ATTEMPTS - 1} in {delay}s"
        )
        time.sleep(delay)
    raise AssertionError("unreachable")


def next_link(link: str) -> str | None:
    for part in link.split(","):
        url, _, rel = part.partition(";")
        if 'rel="next"' in rel:
            return url.strip().strip("<>")
    return None


def jobs() -> list[Job]:
    repo = require_env(EnvKey.GITHUB_REPOSITORY)
    run_id = require_env(EnvKey.GITHUB_RUN_ID)
    attempt = get_env_nonempty(EnvKey.GITHUB_RUN_ATTEMPT, "1")
    url: str | None = (
        f"https://api.github.com/repos/{repo}/actions/runs/{run_id}"
        f"/attempts/{attempt}/jobs?per_page=100"
    )
    found: list[Job] = []
    while url:
        page = get(url)
        found.extend(page.jobs)
        url = next_link(page.link)
    return found


def blockers(job_list: list[Job]) -> list[Blocker]:
    """(name, reason) for every non-exempt job that blocks the gate."""
    blocked = []
    for job in job_list:
        name = job["name"]
        if name in EXEMPT:
            continue
        conclusion = job.get("conclusion")
        if conclusion is not None and conclusion in BLOCKING:
            blocked.append(Blocker(name, conclusion))
        elif conclusion is None:
            blocked.append(Blocker(name, f"not finished ({job.get('status')})"))
    return blocked


def unmet(job_list: list[Job], event: str) -> list[Blocker]:
    """(name, reason) for every job planned for `event` that did not run."""
    planned = ROUTINE_JOBS + (NIGHTLY_JOBS if event in NIGHTLY_EVENTS else ())
    ran = {job["name"]: job.get("conclusion") for job in job_list}
    missing = []
    for name in planned:
        if name not in ran:
            missing.append(Blocker(name, "planned, not run"))
        elif ran[name] == "skipped":
            missing.append(Blocker(name, "planned, skipped"))
    return missing


def main() -> int:
    event = require_env(EnvKey.GITHUB_EVENT_NAME)
    job_list = jobs()
    for job in job_list:
        tag = " (exempt)" if job["name"] in EXEMPT else ""
        print(f"{job.get('conclusion') or job.get('status')}: {job['name']}{tag}")
    blocked = blockers(job_list) + unmet(job_list, event)
    if blocked:
        print(f"\n{SELF}: {len(blocked)} job(s) blocked the gate:")
        for name, reason in blocked:
            print(f"::error::{name}: {reason}")
        return 1
    print(f"\n{SELF}: all {len(job_list)} jobs passed or are exempt")
    return 0


if __name__ == "__main__":
    sys.exit(main())
