from __future__ import annotations

import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
REPAIR = REPO_ROOT / "scripts" / "repair-yanked-chacha20-lock.py"

OLD = '''name = "chacha20"
version = "0.10.1"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "d524456ba66e72eb8b115ff89e01e497f8e6d11d78b70b1aa13c0fbd97540a81"'''
NEW = '''name = "chacha20"
version = "0.10.2"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "65c35e4b699c7e15ccbe7ee35c005e4fc0a278d22238a2857e6ce2dadeda1b06"'''
OLD_PIN = '''name = "pin-project-lite"
version = "0.2.17"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a89322df9ebe1c1578d689c92318e070967d1042b512afbe49518723f4e6d5cd"'''
NEW_PIN = '''name = "pin-project-lite"
version = "0.2.19"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "f120c8d5021b34abd2f2ffd7ee96687cbcd6c54a3e68d86b6169f4a5cd480ffe"'''
OLD_SERDE = '''name = "serde"
version = "1.0.229"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "4148590afebada386688f18773da617792bf2ef03ffc1e4cbd2b1d45b023e0ba"'''
NEW_SERDE = '''name = "serde"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "8437a8b4601ee770ce0c773480d21c760ee62f8fd64acfa662c4ab70a984f7a9"'''
OLD_SERDE_CORE = '''name = "serde_core"
version = "1.0.229"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "67dca2c9c51e58a4791a4b1ed58308b39c64224d349a935ab5039aa360942a48"'''
NEW_SERDE_CORE = '''name = "serde_core"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "10d1b8f4d9b0d838d1d99669695e4f1624eee663c864b8082bf19e9ee97d9d28"'''
OLD_SERDE_DERIVE = '''name = "serde_derive"
version = "1.0.229"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "e7a5d71263a5a7d47b41f6b3f06ba276f10cc18b0931f1799f710578e2309348"'''
NEW_SERDE_DERIVE = '''name = "serde_derive"
version = "1.0.230"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "b0ae7ca74a3d1f19b1f0505dd53c9be96d8f4b54175516764124da7422cfb85e"'''


def _repair(lock_path: Path) -> None:
    subprocess.run([sys.executable, str(REPAIR), str(lock_path)], check=True)


def test_repair_replaces_the_yanked_lock_entry(tmp_path: Path) -> None:
    lock_path = tmp_path / "Cargo.lock"
    lock_path.write_text(
        f"{OLD}\n\n{OLD_PIN}\n\n{OLD_SERDE}\n\n{OLD_SERDE_CORE}\n\n{OLD_SERDE_DERIVE}\n",
        encoding="utf-8",
    )

    _repair(lock_path)

    assert (
        lock_path.read_text(encoding="utf-8")
        == f"{NEW}\n\n{NEW_PIN}\n\n{NEW_SERDE}\n\n{NEW_SERDE_CORE}\n\n{NEW_SERDE_DERIVE}\n"
    )


def test_repair_is_a_noop_for_unaffected_or_already_repaired_locks(
    tmp_path: Path,
) -> None:
    for name, contents in {
        "unaffected": 'name = "serde"\nversion = "1.0.0"\n',
        "repaired": (
            f"{NEW}\n\n{NEW_PIN}\n\n{NEW_SERDE}\n\n{NEW_SERDE_CORE}\n\n{NEW_SERDE_DERIVE}\n"
        ),
    }.items():
        lock_path = tmp_path / f"{name}.lock"
        lock_path.write_text(contents, encoding="utf-8")

        _repair(lock_path)

        assert lock_path.read_text(encoding="utf-8") == contents
