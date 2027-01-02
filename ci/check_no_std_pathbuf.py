#!/usr/bin/env python3
"""Preventive source guard banning std::path::PathBuf in non-_vender Rust files.

Tracked by forge-ci/soldr#5846, #5836, #5818.
"""

from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXCLUDED_DIRS = frozenset(
    {
        ".cache",
        ".git",
        "_vender",
        "dist",
        "node_modules",
        "target",
    }
)


@dataclass(frozen=True)
class BannedPattern:
    label: str
    pattern: re.Pattern[str]


BANNED_PATTERNS: tuple[BannedPattern, ...] = (
    BannedPattern("std::path::PathBuf", re.compile(r"\bPathBuf\b")),
    BannedPattern("Path::to_path_buf", re.compile(r"\.to_path_buf\s*\(")),
    BannedPattern(
        "std::env::current_dir", re.compile(r"\b(?:std::)?env::current_dir\s*\(")
    ),
    BannedPattern(
        "std::env::current_exe", re.compile(r"\b(?:std::)?env::current_exe\s*\(")
    ),
    BannedPattern("std::env::temp_dir", re.compile(r"\b(?:std::)?env::temp_dir\s*\(")),
    BannedPattern(
        "std::fs::canonicalize", re.compile(r"\b(?:std::)?fs::canonicalize\s*\(")
    ),
    BannedPattern("std::fs::read_link", re.compile(r"\b(?:std::)?fs::read_link\s*\(")),
    BannedPattern(
        "std::path::absolute", re.compile(r"\b(?:std::)?path::absolute\s*\(")
    ),
)


def _iter_rust_files(root: Path) -> list[Path]:
    files: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDED_DIRS)
        for name in sorted(filenames):
            if name.endswith(".rs"):
                files.append(Path(dirpath) / name)
    return files


def _scan_file(path: Path) -> list[str]:
    violations: list[str] = []
    rel = path.relative_to(ROOT).as_posix()
    for lineno, line in enumerate(
        path.read_text(encoding="utf-8").splitlines(), start=1
    ):
        code = line.split("//", 1)[0]
        for rule in BANNED_PATTERNS:
            if rule.pattern.search(code):
                violations.append(
                    f"{rel}:{lineno}: banned {rule.label} (forge-ci/soldr#5846)"
                )
    return violations


def main() -> int:
    violations: list[str] = []
    for rs_file in _iter_rust_files(ROOT):
        violations.extend(_scan_file(rs_file))
    if violations:
        for item in violations:
            print(item, file=sys.stderr)
        print(
            f"check_no_std_pathbuf: found {len(violations)} banned std::path::PathBuf reference(s)",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
