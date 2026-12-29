"""setup-soldr#586: an existing bump branch with no PR must not be skipped forever.

Runs the real "Rebuild dist and open PR" script against a local origin, with
`npm` and `gh` stubbed.
"""

from __future__ import annotations

import os
import stat
import subprocess
import unittest
from pathlib import Path

import yaml

WORKFLOW = (
    Path(__file__).resolve().parents[1] / ".github/workflows/ingest-soldr-release.yml"
)
BRANCH = "chore/default-soldr-9.9.9"


def _script() -> str:
    steps = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"]["ingest"][
        "steps"
    ]
    return next(
        step["run"] for step in steps if step.get("name") == "Rebuild dist and open PR"
    )


def _git(cwd: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(cwd), *args],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    ).stdout.strip()


def _stub(path: Path, body: str) -> None:
    path.write_text(f"#!/usr/bin/env bash\n{body}\n", encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR)


class Repo:
    def __init__(self, root: Path) -> None:
        self.origin = root / "origin.git"
        self.work = root / "work"
        self.gh_log = root / "gh.log"
        self.bin = root / "bin"
        self.bin.mkdir()
        # `npm run build` produces the same dist on every run.
        _stub(
            self.bin / "npm", '[[ "$1" == run ]] && echo built > dist/main.js; exit 0'
        )
        _stub(
            self.bin / "gh",
            'echo "$1 $2" >> "$GH_LOG"\n[[ "$2" == list ]] && printf "%s" "$PR_STATES"; exit 0',
        )
        subprocess.run(
            ["git", "init", "-q", "--bare", "-b", "main", str(self.origin)], check=True
        )
        subprocess.run(
            ["git", "clone", "-q", str(self.origin), str(self.work)], check=True
        )
        _git(self.work, "config", "user.name", "t")
        _git(self.work, "config", "user.email", "t@example.invalid")
        for name in (
            "src/lib/default-soldr-version.ts",
            "action.yml",
            "README.md",
            "tests/test_action_target_cache_wiring.py",
            "dist/main.js",
        ):
            (self.work / name).parent.mkdir(parents=True, exist_ok=True)
            (self.work / name).write_text("old\n", encoding="utf-8")
        _git(self.work, "add", "-A")
        _git(self.work, "commit", "-qm", "base")
        _git(self.work, "push", "-q", "origin", "HEAD:main")

    def push_branch(self, dist: str) -> str:
        """Leave a branch on origin as an earlier run (or a person) would."""
        _git(self.work, "switch", "-qc", "seed")
        (self.work / "action.yml").write_text("9.9.9\n", encoding="utf-8")
        (self.work / "dist/main.js").write_text(dist, encoding="utf-8")
        _git(self.work, "commit", "-qam", "seed")
        _git(self.work, "push", "-q", "origin", f"HEAD:refs/heads/{BRANCH}")
        sha = _git(self.work, "rev-parse", "HEAD")
        _git(self.work, "switch", "-q", "main")
        _git(self.work, "branch", "-qD", "seed")
        return sha

    def remote_sha(self) -> str:
        return _git(self.origin, "rev-parse", f"refs/heads/{BRANCH}")

    def run(self, pr_states: str = "") -> subprocess.CompletedProcess[str]:
        # The bump step has already edited the checkout.
        (self.work / "action.yml").write_text("9.9.9\n", encoding="utf-8")
        env = {
            **os.environ,
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "VERSION": "9.9.9",
            "GH_LOG": str(self.gh_log),
            "PR_STATES": pr_states,
        }
        # A developer's BASH_ENV can put another `gh` ahead of the stub.
        env.pop("BASH_ENV", None)
        return subprocess.run(
            ["bash", "-c", _script()],
            cwd=self.work,
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )

    def gh_calls(self) -> list[str]:
        return (
            self.gh_log.read_text(encoding="utf-8").split("\n")[:-1]
            if self.gh_log.exists()
            else []
        )


def _repo(root: Path) -> Repo:
    if os.name == "nt":
        raise unittest.SkipTest("the step is bash on a Linux runner")
    return Repo(root)


def test_no_branch_pushes_and_opens_a_pr(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    result = repo.run()
    assert result.returncode == 0, result.stdout + result.stderr
    assert repo.remote_sha()
    assert repo.gh_calls() == ["pr create"]


def test_orphan_branch_with_this_runs_content_gets_a_pr(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    sha = repo.push_branch("built\n")
    result = repo.run()
    assert result.returncode == 0, result.stdout + result.stderr
    assert repo.gh_calls() == ["pr list", "pr create"]
    assert repo.remote_sha() == sha


def test_orphan_branch_with_other_content_fails_and_is_left_alone(
    tmp_path: Path,
) -> None:
    repo = _repo(tmp_path)
    sha = repo.push_branch("someone else's work\n")
    result = repo.run()
    assert result.returncode != 0
    assert f"git push origin --delete {BRANCH}" in result.stdout
    assert repo.gh_calls() == ["pr list"]
    assert repo.remote_sha() == sha


def test_open_pr_is_the_only_skip(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    repo.push_branch("built\n")
    result = repo.run("OPEN\n")
    assert result.returncode == 0, result.stdout + result.stderr
    assert repo.gh_calls() == ["pr list"]


def _assert_used_branch_fails(root: Path, state: str) -> None:
    repo = _repo(root)
    sha = repo.push_branch("built\n")
    result = repo.run(f"{state}\n")
    assert result.returncode != 0
    assert f"git push origin --delete {BRANCH}" in result.stdout
    assert repo.gh_calls() == ["pr list"]
    assert repo.remote_sha() == sha


def test_branch_whose_pr_was_closed_fails_with_instructions(tmp_path: Path) -> None:
    _assert_used_branch_fails(tmp_path, "CLOSED")


def test_branch_whose_pr_was_merged_fails_with_instructions(tmp_path: Path) -> None:
    _assert_used_branch_fails(tmp_path, "MERGED")
