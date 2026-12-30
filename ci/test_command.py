"""Run test fixtures with separate, file-backed output streams."""

from __future__ import annotations

import subprocess
from collections.abc import Mapping, Sequence
from pathlib import Path
from tempfile import TemporaryFile


def run_fixture(
    args: Sequence[str],
    *,
    cwd: Path | None = None,
    env: Mapping[str, str] | None = None,
    check: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Keep diagnostics available to assertions without blocking on full pipes."""
    with (
        TemporaryFile(mode="w+", encoding="utf-8", errors="replace") as out,
        TemporaryFile(mode="w+", encoding="utf-8", errors="replace") as err,
    ):
        child = subprocess.run(
            args, cwd=cwd, env=env, stdout=out, stderr=err, check=False
        )
        out.seek(0)
        err.seek(0)
        result = subprocess.CompletedProcess(
            child.args, child.returncode, out.read(), err.read()
        )
    if check:
        result.check_returncode()
    return result
