#!/usr/bin/env python3
"""Repair known yanked lock entries in an isolated CI input."""

from __future__ import annotations

import sys
from pathlib import Path

REPAIRS: tuple[tuple[str, str, str], ...] = (
    (
        "expected at most one chacha20 0.10.1 or 0.10.2 lock entry",
        '''name = "chacha20"
version = "0.10.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "d524456ba66e72eb8b115ff89e01e497f8e6d11d78b70b1aa13c0fbd97540a81"''',
        '''name = "chacha20"
version = "0.10.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "65c35e4b699c7e15ccbe7ee35c005e4fc0a278d22238a2857e6ce2dadeda1b06"''',
    ),
    (
        "expected at most one pin-project-lite 0.2.17 or 0.2.19 lock entry",
        '''name = "pin-project-lite"
version = "0.2.17"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a89322df9ebe1c1578d689c92318e070967d1042b512afbe49518723f4e6d5cd"''',
        '''name = "pin-project-lite"
version = "0.2.19"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "f120c8d5021b34abd2f2ffd7ee96687cbcd6c54a3e68d86b6169f4a5cd480ffe"''',
    ),
)


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit(f"usage: {Path(sys.argv[0]).name} <Cargo.lock>")

    lock_path = Path(sys.argv[1])
    contents = lock_path.read_text(encoding="utf-8")
    updated = contents
    for error_prefix, old, new in REPAIRS:
        old_count = updated.count(old)
        if old_count == 1:
            updated = updated.replace(old, new)
            continue
        new_count = updated.count(new)
        if old_count == 0 and new_count <= 1:
            continue
        raise SystemExit(f"{error_prefix} in {lock_path}")
    if updated != contents:
        lock_path.write_text(updated, encoding="utf-8")


if __name__ == "__main__":
    main()
