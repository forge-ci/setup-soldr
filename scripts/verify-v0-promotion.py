"""Fail-closed evidence check for the manually dispatched v0 promotion."""

import http.client
import io
import json
import os  # Kept for test harnesses patching process env via promotion.os.
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import Any, Literal, Required, TypedDict, overload

_REPO_ROOT = Path(__file__).resolve().parents[1]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from ci._env import EnvKey, get_env_nonempty, require_env, require_env_path
from ci.ci_summary import NATIVE_JOBS

SETUP_REPO = "zackees/setup-soldr"
CANARY_REPO = "FastLED/fbuild"
SHA_PATTERN = re.compile(r"[0-9a-f]{40}\Z")
CONTRACT_WORKFLOW_PATH = ".github/workflows/setup-soldr-contract.yml"
CANARY_WORKFLOW_PATH = ".github/workflows/ci-minimal.yml"
REQUIRED_CANARY_JOBS = frozenset({"CI selected coverage", "full / Full coverage"})

_KEEP_OS_REF = os


class RunStatus(Enum):
    COMPLETED = "completed"
    OTHER = "other"

    @classmethod
    def parse(cls, raw: str | None) -> "RunStatus":
        return cls.COMPLETED if raw == cls.COMPLETED.value else cls.OTHER


class RunConclusion(Enum):
    SUCCESS = "success"
    FAILURE = "failure"
    CANCELLED = "cancelled"
    OTHER = "other"

    @classmethod
    def parse(cls, raw: str | None) -> "RunConclusion":
        for member in (cls.SUCCESS, cls.FAILURE, cls.CANCELLED):
            if raw == member.value:
                return member
        return cls.OTHER


class WorkflowEvent(Enum):
    PULL_REQUEST = "pull_request"
    PUSH = "push"
    WORKFLOW_DISPATCH = "workflow_dispatch"
    SCHEDULE = "schedule"
    OTHER = "other"

    @classmethod
    def parse(cls, raw: str | None) -> "WorkflowEvent":
        for member in (cls.PULL_REQUEST, cls.PUSH, cls.WORKFLOW_DISPATCH, cls.SCHEDULE):
            if raw == member.value:
                return member
        return cls.OTHER


class RepositoryPayload(TypedDict, total=False):
    id: int
    full_name: str


class WorkflowRunPayload(TypedDict, total=False):
    id: Required[int]
    head_sha: str
    head_branch: str
    name: str
    workflow_id: int
    run_number: int
    run_attempt: int
    repository: RepositoryPayload | None
    status: str
    conclusion: str | None
    event: str
    path: str
    html_url: str


class WorkflowJobPayload(TypedDict, total=False):
    name: Required[str]
    status: str
    conclusion: str | None


class WorkflowRunListPayload(TypedDict):
    workflow_runs: list[WorkflowRunPayload]


class WorkflowJobPagePayload(TypedDict):
    jobs: list[WorkflowJobPayload]
    total_count: int


@dataclass(frozen=True)
class WorkflowRun:
    id: int
    head_sha: str
    head_branch: str
    name: str
    workflow_id: int
    run_number: int
    run_attempt: int
    repository_id: int | None
    repository_full_name: str
    status: RunStatus
    conclusion: RunConclusion
    event: WorkflowEvent
    path: str
    html_url: str
    raw: WorkflowRunPayload

    @classmethod
    def from_api(cls, payload: WorkflowRunPayload) -> "WorkflowRun":
        repo: RepositoryPayload = payload.get("repository") or {}
        repo_id = repo.get("id")
        return cls(
            id=int(payload["id"]),
            head_sha=str(payload.get("head_sha", "")),
            head_branch=str(payload.get("head_branch", "")),
            name=str(payload.get("name", "")),
            workflow_id=int(payload.get("workflow_id", 0)),
            run_number=int(payload.get("run_number", 0)),
            run_attempt=int(payload.get("run_attempt", 1)),
            repository_id=repo_id if type(repo_id) is int else None,
            repository_full_name=str(repo.get("full_name", "")),
            status=RunStatus.parse(payload.get("status")),
            conclusion=RunConclusion.parse(payload.get("conclusion")),
            event=WorkflowEvent.parse(payload.get("event")),
            path=str(payload.get("path", "")),
            html_url=str(payload.get("html_url", "")),
            raw=payload.copy(),
        )


@dataclass(frozen=True)
class WorkflowJob:
    name: str
    status: RunStatus
    conclusion: RunConclusion

    @classmethod
    def from_api(cls, payload: WorkflowJobPayload) -> "WorkflowJob":
        return cls(
            name=str(payload["name"]),
            status=RunStatus.parse(payload.get("status")),
            conclusion=RunConclusion.parse(payload.get("conclusion")),
        )

    @property
    def succeeded(self) -> bool:
        return (
            self.status is RunStatus.COMPLETED
            and self.conclusion is RunConclusion.SUCCESS
        )


@overload
def api(path: str, *, archive: Literal[True]) -> bytes: ...


@overload
def api(path: str, *, archive: Literal[False] = False) -> Any: ...


def api(path: str, *, archive: bool = False) -> Any:
    token = require_env(EnvKey.GH_TOKEN)
    request = urllib.request.Request(
        f"https://api.github.com/repos/{path}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    # Every call retries transport failures and 5xx: a 502 from the API
    # gateway (or the log archive's blob redirect) is transient, and failing
    # the promotion on it forces a re-run of the whole verification.
    data = b""
    for attempt in range(4):
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                data = response.read()
            break
        except (
            http.client.IncompleteRead,
            ConnectionError,
            TimeoutError,
            urllib.error.URLError,
        ) as exc:
            if isinstance(exc, urllib.error.HTTPError) and exc.code < 500:
                raise
            if attempt == 3:
                raise
            time.sleep(2**attempt)
    return data if archive else json.loads(data)


def _fetch_canary_siblings(seed: WorkflowRun) -> list[WorkflowRun]:
    groups: dict[str, list[WorkflowRun]] = {}
    for page in range(1, 11):
        result = api(
            f"{CANARY_REPO}/actions/runs?head_sha={seed.head_sha}"
            f"&event={WorkflowEvent.PULL_REQUEST.value}&per_page=100&page={page}"
        )
        for raw_run in result["workflow_runs"]:
            run = WorkflowRun.from_api(raw_run)
            if (
                run.head_sha == seed.head_sha
                and run.repository_full_name.lower() == CANARY_REPO.lower()
                and run.event is WorkflowEvent.PULL_REQUEST
            ):
                groups.setdefault(run.name, []).append(run)
        if page * 100 >= result["total_count"]:
            break
    else:
        raise ValueError("canary run listing exceeds verification limit")
    return [
        run
        for run in groups.get(seed.name, [])
        if run.path == seed.path and run.workflow_id == seed.workflow_id
    ]


def select_canary_run(seed: WorkflowRun) -> WorkflowRun:
    """Resolve superseded duplicates only within the required workflow and commit."""
    if (
        seed.repository_full_name.lower() != CANARY_REPO.lower()
        or seed.event is not WorkflowEvent.PULL_REQUEST
        or seed.path.lstrip("/") != CANARY_WORKFLOW_PATH
        or not SHA_PATTERN.fullmatch(seed.head_sha)
    ):
        raise ValueError(
            "expected successful FastLED/fbuild ci-minimal pull-request canary"
        )
    runs = _fetch_canary_siblings(seed)
    # A different workflow's green run is never replacement coverage. Require
    # the newest run to succeed; older successes cannot hide failures or an
    # unsuperseded cancellation. GitHub run_number orders same-second starts.
    latest = max(runs, key=lambda run: (run.run_number, run.id), default=seed)
    if (
        latest.status is not RunStatus.COMPLETED
        or latest.conclusion is not RunConclusion.SUCCESS
        or any(run.conclusion is RunConclusion.FAILURE for run in runs)
    ):
        raise ValueError(
            "expected successful FastLED/fbuild ci-minimal pull-request canary"
        )
    return seed if latest.id == seed.id else latest


def select_canary(seed: WorkflowRunPayload) -> WorkflowRunPayload:
    """Boundary adapter preserving dict return for callers and unit tests."""
    return select_canary_run(WorkflowRun.from_api(seed)).raw


def checked_out_sha() -> str:
    with tempfile.TemporaryFile(
        mode="w+", encoding="utf-8", errors="replace"
    ) as output:
        subprocess.run(["git", "rev-parse", "HEAD"], stdout=output, check=True)
        output.seek(0)
        return output.read().strip()


def _validate_target_and_repo(target: str, canary_id: str) -> int:
    if not SHA_PATTERN.fullmatch(target):
        raise ValueError("target_sha must be a full lowercase 40-character commit SHA")
    if not canary_id.isdecimal() or int(canary_id) <= 0:
        raise ValueError("canary_run_id must be a positive run ID")
    if checked_out_sha() != target:
        raise ValueError("checked-out action is not the candidate SHA")
    workflow_repository_id = get_env_nonempty(EnvKey.GITHUB_REPOSITORY_ID)
    if not workflow_repository_id.isascii() or not workflow_repository_id.isdecimal():
        raise ValueError("promotion workflow has no valid repository identity")
    repository_id = api(SETUP_REPO).get("id")
    if (
        type(repository_id) is not int
        or repository_id <= 0
        or repository_id != int(workflow_repository_id)
    ):
        raise ValueError("setup-soldr alias does not match the promotion repository")
    main = api(f"{SETUP_REPO}/git/ref/heads/main")["object"]["sha"]
    if main != target:
        raise ValueError("candidate is not current main")
    return repository_id


def _find_contract_run(target: str, repository_id: int) -> WorkflowRun:
    raw_runs = api(
        f"{SETUP_REPO}/actions/workflows/setup-soldr-contract.yml/runs"
        f"?head_sha={target}&branch=main&status=success&per_page=100"
    )["workflow_runs"]
    contracts = [
        run
        for run in (WorkflowRun.from_api(item) for item in raw_runs)
        if run.head_sha == target
        and run.head_branch == "main"
        and run.status is RunStatus.COMPLETED
        and run.conclusion is RunConclusion.SUCCESS
        and run.event in (WorkflowEvent.PUSH, WorkflowEvent.WORKFLOW_DISPATCH)
        and run.path.lstrip("/") == CONTRACT_WORKFLOW_PATH
        and run.repository_id == repository_id
    ]
    if not contracts:
        raise ValueError("no successful Setup Soldr Contract run for exact main SHA")
    return max(contracts, key=lambda run: run.id)


def _successful_jobs(repo: str, run_id: int) -> set[str]:
    found: set[str] = set()
    for page in range(1, 34):
        result = api(
            f"{repo}/actions/runs/{run_id}/jobs?filter=latest&per_page=30&page={page}"
        )
        found.update(
            job.name
            for job in (WorkflowJob.from_api(item) for item in result["jobs"])
            if job.succeeded
        )
        if page * 30 >= result["total_count"]:
            break
    return found


def _find_native_run(target: str, repository_id: int) -> WorkflowRun:
    """A nightly or dispatched contract run that passed every native job.

    Push runs skip macOS and Windows, so the contract run alone proves neither.
    The run's own conclusion is not read: only the native jobs are evidence.
    """
    listing: WorkflowRunListPayload = api(
        f"{SETUP_REPO}/actions/workflows/setup-soldr-contract.yml/runs"
        f"?head_sha={target}&branch=main&status=completed&per_page=100"
    )
    candidates = sorted(
        (
            run
            for run in (WorkflowRun.from_api(item) for item in listing["workflow_runs"])
            if run.head_sha == target
            and run.head_branch == "main"
            and run.status is RunStatus.COMPLETED
            and run.event in (WorkflowEvent.SCHEDULE, WorkflowEvent.WORKFLOW_DISPATCH)
            and run.path.lstrip("/") == CONTRACT_WORKFLOW_PATH
            and run.repository_id == repository_id
        ),
        key=lambda run: run.id,
        reverse=True,
    )
    for run in candidates:
        if set(NATIVE_JOBS) <= _successful_jobs(SETUP_REPO, run.id):
            return run
    raise ValueError(
        "no native macOS and Windows run for exact main SHA; dispatch "
        "setup-soldr-contract.yml on main and wait for it"
    )


def _verify_canary_jobs(canary_id: str) -> None:
    successful_jobs: set[str] = set()
    # 30 per page: on a re-run canary (116 jobs) the API answers
    # `per_page=100` with a deterministic 502 Bad Gateway.
    for page in range(1, 34):
        result: WorkflowJobPagePayload = api(
            f"{CANARY_REPO}/actions/runs/{canary_id}/jobs"
            f"?filter=latest&per_page=30&page={page}"
        )
        successful_jobs.update(
            job.name
            for job in (WorkflowJob.from_api(item) for item in result["jobs"])
            if job.succeeded
        )
        if REQUIRED_CANARY_JOBS <= successful_jobs:
            return
        if page * 30 >= result["total_count"]:
            break
    raise ValueError("canary lacks successful selected and full coverage jobs")


def _verify_canary_logs(canary: WorkflowRun, target: str) -> None:
    pin = f"zackees/setup-soldr@{target}"
    download = f"Download action repository '{pin}' (SHA:{target})"
    executed = f"Run {pin}"
    texts: list[str] = []
    # The run-level /logs archive holds only the latest attempt, so a canary
    # whose failed job was re-run would hide the jobs that ran the pin.
    for attempt in range(1, canary.run_attempt + 1):
        logs = api(
            f"{CANARY_REPO}/actions/runs/{canary.id}/attempts/{attempt}/logs",
            archive=True,
        )
        if len(logs) > 100_000_000:
            raise ValueError("canary log archive exceeds verification limit")
        with zipfile.ZipFile(io.BytesIO(logs)) as archive:
            texts.extend(
                archive.read(name).decode("utf-8", errors="replace")
                for name in archive.namelist()
                if name.endswith(".txt")
            )
    if not any(download in text for text in texts) or not any(
        executed in text for text in texts
    ):
        raise ValueError(
            "canary logs do not prove download and execution of exact action SHA"
        )


def verify(target: str, canary_id: str) -> int:
    repository_id = _validate_target_and_repo(target, canary_id)
    contract = _find_contract_run(target, repository_id)
    native = _find_native_run(target, repository_id)

    seed = WorkflowRun.from_api(api(f"{CANARY_REPO}/actions/runs/{canary_id}"))
    if seed.id != int(canary_id):
        raise ValueError("canary run ID mismatch")
    canary = select_canary_run(seed)
    resolved_canary_id = str(canary.id)

    _verify_canary_jobs(resolved_canary_id)
    _verify_canary_logs(canary, target)

    print(f"Contract: {contract.html_url}")
    print(f"Native: {native.html_url}")
    print(f"Canary: {canary.html_url}")
    runner_temp = require_env_path(EnvKey.RUNNER_TEMP)
    (runner_temp / "v0-contract-run-id").write_text(str(contract.id))
    (runner_temp / "v0-canary-run-id").write_text(resolved_canary_id)
    return contract.id


if __name__ == "__main__":
    verify(require_env(EnvKey.TARGET_SHA), require_env(EnvKey.CANARY_RUN_ID))
