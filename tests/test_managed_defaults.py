"""#881: alternate entrypoints must also defer to Soldr."""

from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    "entry",
    [
        "scripts/build-patched-soldr.sh",
        "tests/cook-rematerialization/Dockerfile.synthetic",
        "tests/cook-rematerialization/seed_release.sh",
        "tests/cook-rematerialization/verify_release_warm.sh",
        "src/lib/ensure-soldr.ts",
        "src/lib/ensure-rust-toolchain.ts",
        "src/lib/toolchain.ts",
        "src/lib/solo-toolchain-cache.ts",
    ],
)
def test_managed_defaults(entry: str) -> None:
    source = (ROOT / entry).read_text(encoding="utf-8")
    for override in (
        "CARGO_BUILD_JOBS",
        "SOLDR_JOBS",
        "ZCCACHE_DISABLE=",
        "--no-cache",
        'SOLDR_RUSTC_WRAPPER"] = "none"',
        "-Zthreads",
        "--test-threads",
    ):
        assert override not in source


@pytest.mark.parametrize(
    "bundle", ["dist/main.js", "dist/post.js", "cook/dist/main.js"]
)
def test_published_bootstrap_commands_allow_cache(bundle: str) -> None:
    source = (ROOT / bundle).read_text(encoding="utf-8")
    assert '"--no-cache"' not in source
    assert 'SOLDR_RUSTC_WRAPPER"] = "none"' not in source
