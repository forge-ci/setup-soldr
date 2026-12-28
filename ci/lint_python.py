#!/usr/bin/env python3
"""Run `soldr lint python --check` with client-side `zccache fp` fingerprint caching.

Exits in <10ms on an unchanged Python lint surface when `zccache` is available.
Pass `--no-cache` or set `SOLDR_LINT_NO_CACHE=1` to force a full `soldr lint` run.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ci._env import EnvKey, get_env_flag

CACHE_FILE = ROOT / ".cache" / "soldr-lint-python.json"
EXCLUDES = [
    ".cache",
    ".git",
    ".pytest_cache",
    ".ruff_cache",
    "__pycache__",
    "_vender",
    "dist",
    "dist-cleanup",
    "dist-cook",
    "dist-cook-post",
    "dist-main",
    "dist-post",
    "dist-tsc",
    "node_modules",
    "target",
]
EXTENSIONS = ["py", "pyi", "toml", "json"]


def _fp_cmd(*args: str) -> list[str]:
    return ["zccache", "fp", "--cache-file", str(CACHE_FILE), *args]


def main(argv: list[str]) -> int:
    no_cache = "--no-cache" in argv or get_env_flag(EnvKey.SOLDR_LINT_NO_CACHE)
    extra_args = [arg for arg in argv if arg != "--no-cache"]
    use_fp = not no_cache and shutil.which("zccache") is not None

    if use_fp:
        CACHE_FILE.parent.mkdir(parents=True, exist_ok=True)
        check_cmd = _fp_cmd("check", "--root", str(ROOT))
        for ext in EXTENSIONS:
            check_cmd.extend(["--ext", ext])
        for excl in EXCLUDES:
            check_cmd.extend(["--exclude", excl])
        fp_res = subprocess.run(check_cmd, cwd=ROOT, check=False)
        if fp_res.returncode == 1:
            return 0

    lint_cmd = ["soldr", "lint", "python", "--check", *extra_args]
    res = subprocess.run(lint_cmd, cwd=ROOT, check=False)

    if use_fp:
        mark = "mark-success" if res.returncode == 0 else "mark-failure"
        subprocess.run(_fp_cmd(mark), cwd=ROOT, check=False)

    return res.returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
