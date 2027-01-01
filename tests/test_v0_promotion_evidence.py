"""The promotion verifier refuses absent, failed, and wrong-SHA evidence."""

import http.client
import importlib.util
import io
import tempfile
import urllib.error
import zipfile
from email.message import Message
from pathlib import Path
from typing import Any
from unittest.mock import patch

import pytest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "v0_promotion", ROOT / "scripts/verify-v0-promotion.py"
)
assert SPEC is not None and SPEC.loader is not None
promotion = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(promotion)
SHA = "a" * 40


def evidence(
    *,
    contract=True,
    canary_status="success",
    pinned_sha=SHA,
    canary_path=".github/workflows/ci-minimal.yml",
    full_job_status="success",
    contract_repository_id=101,
    alias_repository_id=101,
    native_event="schedule",
    native_conclusion="success",
    missing_native_job=None,
):
    run = {
        "id": 42,
        "head_sha": SHA,
        "head_branch": "main",
        "status": "completed",
        "conclusion": "success",
        "event": "push",
        "path": ".github/workflows/setup-soldr-contract.yml",
        "repository": {
            "id": contract_repository_id,
            "full_name": "forge-ci/setup-soldr",
        },
        "html_url": "https://github.com/zackees/setup-soldr/actions/runs/42",
    }
    canary = {
        "id": 43,
        "head_sha": "b" * 40,
        "name": "ci-minimal",
        "workflow_id": 123,
        "run_number": 1,
        "repository": {"full_name": "FastLED/fbuild"},
        "status": "completed",
        "conclusion": canary_status,
        "event": "pull_request",
        "path": canary_path,
        "html_url": "https://github.com/FastLED/fbuild/actions/runs/43",
    }
    pin = f"zackees/setup-soldr@{pinned_sha}"
    blob = (
        f"Download action repository '{pin}' (SHA:{pinned_sha})\n##[group]Run {pin}\n"
    ).encode()
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w") as archive:
        archive.writestr("job.txt", blob)

    native = {**run, "id": 45, "event": native_event}
    native_jobs = [
        {"name": name, "status": "completed", "conclusion": native_conclusion}
        for name in promotion.NATIVE_JOBS
        if name != missing_native_job
    ]

    def fake_api(path, *, archive=False) -> Any:
        if path == promotion.SETUP_REPO:
            return {"id": alias_repository_id, "full_name": "forge-ci/setup-soldr"}
        if path.endswith("git/ref/heads/main"):
            return {"object": {"sha": SHA}}
        if "/actions/runs?" in path:
            return {"workflow_runs": [canary], "total_count": 1}
        if "/workflows/" in path and "status=completed" in path:
            return {"workflow_runs": [native]}
        if "/workflows/" in path:
            return {"workflow_runs": [run] if contract else []}
        if path.startswith(f"{promotion.SETUP_REPO}/actions/runs/45/jobs?"):
            return {"jobs": native_jobs, "total_count": len(native_jobs)}
        if "/jobs?" in path:
            return {
                "total_count": 2,
                "jobs": [
                    {
                        "name": "CI selected coverage",
                        "status": "completed",
                        "conclusion": "success",
                    },
                    {
                        "name": "full / Full coverage",
                        "status": "completed",
                        "conclusion": full_job_status,
                    },
                ],
            }
        if path.endswith("/logs"):
            return stream.getvalue()
        return canary

    return fake_api


@pytest.mark.parametrize(
    "api,error",
    [
        (evidence(contract=False), "no successful Setup Soldr Contract"),
        (evidence(alias_repository_id=102), "alias does not match"),
        (evidence(contract_repository_id=102), "no successful Setup Soldr Contract"),
        (evidence(canary_status="failure"), "expected successful"),
        (evidence(canary_status="cancelled"), "expected successful"),
        (evidence(canary_path=".github/workflows/trivial.yml"), "expected successful"),
        (evidence(full_job_status="skipped"), "lacks successful"),
        (evidence(pinned_sha="b" * 40), "do not prove"),
        (evidence(native_event="push"), "no native macOS and Windows run"),
        (evidence(native_conclusion="skipped"), "no native macOS and Windows run"),
        (evidence(native_conclusion="cancelled"), "no native macOS and Windows run"),
        (
            evidence(missing_native_job="Wheel fallback smoke (windows-11-arm)"),
            "no native macOS and Windows run",
        ),
    ],
)
def test_bad_evidence_fails_closed(api, error):
    with tempfile.TemporaryDirectory() as runner_temp:
        with (
            patch.object(promotion, "api", api),
            patch.object(promotion, "checked_out_sha", return_value=SHA),
            patch.dict(
                promotion.os.environ,
                {"RUNNER_TEMP": runner_temp, "GITHUB_REPOSITORY_ID": "101"},
            ),
        ):
            with pytest.raises(ValueError, match=error):
                promotion.verify(SHA, "43")


@pytest.mark.parametrize("repository_id", ["", "0", "101x", "١٠١"])
def test_invalid_workflow_repository_identity_fails_closed(repository_id):
    with (
        patch.object(promotion, "api", evidence()),
        patch.object(promotion, "checked_out_sha", return_value=SHA),
        patch.dict(promotion.os.environ, {"GITHUB_REPOSITORY_ID": repository_id}),
    ):
        with pytest.raises(ValueError, match="repository"):
            promotion.verify(SHA, "43")


def test_exact_sha_success_returns_contract_run():
    with tempfile.TemporaryDirectory() as runner_temp:
        with (
            patch.object(promotion, "api", evidence()),
            patch.object(promotion, "checked_out_sha", return_value=SHA),
            patch.dict(
                promotion.os.environ,
                {"RUNNER_TEMP": runner_temp, "GITHUB_REPOSITORY_ID": "101"},
            ),
        ):
            assert promotion.verify(SHA, "43") == 42
            assert Path(runner_temp, "v0-contract-run-id").read_text() == "42"


def test_rerun_canary_reads_every_attempts_logs():
    # A re-run of only the failed job leaves the pin in attempt 1's logs; the
    # run-level /logs endpoint serves just the latest attempt (31 of 267 files).
    pinned = evidence()
    empty = io.BytesIO()
    with zipfile.ZipFile(empty, "w") as archive:
        archive.writestr("rerun.txt", b"Run actions/checkout@v4\n")
    requested = []

    def fake_api(path, *, archive=False) -> Any:
        if path.endswith("/logs"):
            requested.append(path)
            if path.endswith("/attempts/1/logs"):
                return pinned(path, archive=archive)
            return empty.getvalue()
        result = pinned(path, archive=archive)
        if path.endswith("/runs/43"):
            result = {**result, "run_attempt": 2}
        return result

    with tempfile.TemporaryDirectory() as runner_temp:
        with (
            patch.object(promotion, "api", fake_api),
            patch.object(promotion, "checked_out_sha", return_value=SHA),
            patch.dict(
                promotion.os.environ,
                {"RUNNER_TEMP": runner_temp, "GITHUB_REPOSITORY_ID": "101"},
            ),
        ):
            assert promotion.verify(SHA, "43") == 42
    assert "FastLED/fbuild/actions/runs/43/attempts/1/logs" in requested


def test_incomplete_archive_read_retries_with_bounded_backoff():
    class Response:
        def __init__(self, result):
            self.result = result

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self):
            if isinstance(self.result, Exception):
                raise self.result
            return self.result

    results = iter(
        [
            http.client.IncompleteRead(b"partial"),
            http.client.IncompleteRead(b"partial"),
            b"zip",
        ]
    )
    with (
        patch.dict(promotion.os.environ, {"GH_TOKEN": "test"}),
        patch.object(
            promotion.urllib.request,
            "urlopen",
            side_effect=lambda *_args, **_kwargs: Response(next(results)),
        ) as urlopen,
        patch.object(promotion.time, "sleep") as sleep,
    ):
        assert (
            promotion.api("FastLED/fbuild/actions/runs/43/logs", archive=True) == b"zip"
        )
    assert urlopen.call_count == 3
    assert [call.args[0] for call in sleep.call_args_list] == [1, 2]


def test_archive_retry_exhaustion_and_metadata_read_fail_closed():
    class BrokenResponse:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self):
            raise http.client.IncompleteRead(b"partial")

    with (
        patch.dict(promotion.os.environ, {"GH_TOKEN": "test"}),
        patch.object(
            promotion.urllib.request, "urlopen", return_value=BrokenResponse()
        ) as urlopen,
        patch.object(promotion.time, "sleep") as sleep,
    ):
        with pytest.raises(http.client.IncompleteRead):
            promotion.api("FastLED/fbuild/actions/runs/43/logs", archive=True)
        assert urlopen.call_count == 4
        assert [call.args[0] for call in sleep.call_args_list] == [1, 2, 4]
        urlopen.reset_mock()
        sleep.reset_mock()
        with pytest.raises(http.client.IncompleteRead):
            promotion.api("zackees/setup-soldr/git/ref/heads/main")
        assert urlopen.call_count == 4
        assert [call.args[0] for call in sleep.call_args_list] == [1, 2, 4]


def test_transport_error_and_5xx_retry_but_4xx_does_not():
    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self):
            return b"complete"

    with (
        patch.dict(promotion.os.environ, {"GH_TOKEN": "test"}),
        patch.object(
            promotion.urllib.request,
            "urlopen",
            side_effect=[urllib.error.URLError("connection dropped"), Response()],
        ) as urlopen,
        patch.object(promotion.time, "sleep") as sleep,
    ):
        assert (
            promotion.api("FastLED/fbuild/actions/runs/43/logs", archive=True)
            == b"complete"
        )
        assert urlopen.call_count == 2
        sleep.assert_called_once_with(1)

    error = urllib.error.HTTPError(
        "https://example.com", 404, "missing", Message(), None
    )
    with (
        patch.dict(promotion.os.environ, {"GH_TOKEN": "test"}),
        patch.object(
            promotion.urllib.request,
            "urlopen",
            side_effect=error,
        ) as urlopen,
        patch.object(promotion.time, "sleep") as sleep,
    ):
        with pytest.raises(urllib.error.HTTPError):
            promotion.api("FastLED/fbuild/actions/runs/43/logs", archive=True)
        assert urlopen.call_count == 1
        sleep.assert_not_called()


def test_gateway_502_retries_on_metadata_calls():
    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def read(self):
            return b'{"ok": true}'

    bad_gateway = urllib.error.HTTPError(
        "https://example.com", 502, "Bad Gateway", Message(), None
    )
    with (
        patch.dict(promotion.os.environ, {"GH_TOKEN": "test"}),
        patch.object(
            promotion.urllib.request,
            "urlopen",
            side_effect=[bad_gateway, Response()],
        ) as urlopen,
        patch.object(promotion.time, "sleep") as sleep,
    ):
        assert promotion.api("FastLED/fbuild/actions/runs/43/jobs") == {"ok": True}
        assert urlopen.call_count == 2
        sleep.assert_called_once_with(1)


@pytest.mark.parametrize(
    "conclusion,newer,other_workflow,wrong_sha,accepted,seed_status",
    [
        ("success", True, False, False, True, "cancelled"),
        ("success", True, False, False, False, "failure"),
        ("success", False, False, False, False, "cancelled"),
        ("success", True, True, False, False, "cancelled"),
        ("success", True, False, True, False, "cancelled"),
        ("failure", True, False, False, False, "cancelled"),
        ("cancelled", True, False, False, False, "cancelled"),
    ],
)
def test_cancelled_duplicate_requires_newer_exact_workflow_success(
    conclusion,
    newer,
    other_workflow,
    wrong_sha,
    accepted,
    seed_status,
):
    fake = evidence(canary_status=seed_status)
    seed = fake("/runs/43")
    sibling = {
        **seed,
        "id": 44,
        "run_number": 2 if newer else 0,
        "conclusion": conclusion,
        "name": "Formatting" if other_workflow else seed["name"],
        "workflow_id": 999 if other_workflow else seed["workflow_id"],
        "head_sha": "c" * 40 if wrong_sha else seed["head_sha"],
    }
    with patch.object(
        promotion,
        "api",
        return_value={
            "workflow_runs": [seed, sibling],
            "total_count": 2,
        },
    ):
        if accepted:
            assert promotion.select_canary(seed)["id"] == 44
        else:
            with pytest.raises(ValueError, match="expected successful"):
                promotion.select_canary(seed)


def test_resolved_canary_jobs_and_logs_use_successful_replacement():
    base = evidence()
    cancelled = {**base("/runs/43"), "conclusion": "cancelled"}
    replacement = {**base("/runs/43"), "id": 44, "run_number": 2}
    requested = []

    def fake_api(path, *, archive=False) -> Any:
        requested.append(path)
        if path.endswith("/runs/43"):
            return cancelled
        if "/actions/runs?" in path:
            assert "head_sha=" + cancelled["head_sha"] in path
            return {"workflow_runs": [cancelled, replacement], "total_count": 2}
        return base(path, archive=archive)

    with tempfile.TemporaryDirectory() as runner_temp:
        with (
            patch.object(promotion, "api", fake_api),
            patch.object(promotion, "checked_out_sha", return_value=SHA),
            patch.dict(
                promotion.os.environ,
                {"RUNNER_TEMP": runner_temp, "GITHUB_REPOSITORY_ID": "101"},
            ),
        ):
            assert promotion.verify(SHA, "43") == 42
            assert Path(runner_temp, "v0-canary-run-id").read_text() == "44"
    assert any("/runs/44/jobs?" in path for path in requested)
    assert any("/runs/44/attempts/1/logs" in path for path in requested)
    assert not any("/runs/43/jobs?" in path for path in requested)
