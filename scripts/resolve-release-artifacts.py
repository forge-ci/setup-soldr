"""Resolve and validate the release lane's explicit artifact allowlist."""

from __future__ import annotations

import glob
import json
import re
import secrets
import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[1]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from ci._env import EnvKey, get_env_nonempty

SAFE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def required(key: EnvKey) -> str:
    value = get_env_nonempty(key)
    if not value:
        raise SystemExit(f"missing required environment variable {key.value}")
    return value


def contained(path: Path, root: Path, label: str) -> None:
    try:
        path.relative_to(root)
    except ValueError as error:
        raise SystemExit(f"{label} escapes its allowed directory: {path}") from error


def main() -> None:  # noqa: C901 - measured baseline, zackees/ci.yml#229
    workspace = Path(required(EnvKey.GITHUB_WORKSPACE)).resolve()
    root = (workspace / required(EnvKey.WORKING_DIRECTORY)).resolve()
    contained(root, workspace, "working-directory")

    prefix = required(EnvKey.ARTIFACT_PREFIX)
    target = required(EnvKey.PREPARED_TARGET)
    if not SAFE_NAME.fullmatch(prefix):
        raise SystemExit(
            "artifact-name must start with an alphanumeric character and contain only "
            "letters, digits, '.', '_', or '-' (128 characters maximum)"
        )
    if not SAFE_NAME.fullmatch(target):
        raise SystemExit("prepared target is not safe for an artifact name")
    artifact_name = f"{prefix}-{target}"
    if len(artifact_name) > 255:
        raise SystemExit("resolved artifact name exceeds 255 characters")

    patterns = [
        line.strip()
        for line in required(EnvKey.ARTIFACT_PATHS).splitlines()
        if line.strip()
    ]
    if not patterns:
        raise SystemExit("artifact-paths must contain at least one file or glob")

    resolved: list[Path] = []
    for pattern in patterns:
        if "\r" in pattern or "\n" in pattern or "\0" in pattern:
            raise SystemExit("artifact paths cannot contain control characters")
        if Path(pattern).is_absolute():
            raise SystemExit(
                f"Artifact path must be relative to working-directory: {pattern}"
            )
        matches: list[Path] = []
        for candidate in glob.glob(str(root / pattern), recursive=True):
            path = Path(candidate).resolve()
            contained(path, root, f"Artifact path/glob {pattern!r}")
            if path.is_file():
                if "\r" in str(path) or "\n" in str(path):
                    raise SystemExit(
                        f"Artifact filename contains a newline and cannot be uploaded safely: {path}"
                    )
                matches.append(path)
        if not matches:
            raise SystemExit(
                f"No release artifacts matched required path/glob: {pattern}"
            )
        resolved.extend(matches)

    unique = list(dict.fromkeys(resolved))
    relative = [path.relative_to(workspace).as_posix() for path in unique]
    delimiter = f"SETUP_SOLDR_RELEASE_PATHS_{secrets.token_hex(16)}"
    while any(str(path) == delimiter for path in unique):
        delimiter = f"SETUP_SOLDR_RELEASE_PATHS_{secrets.token_hex(16)}"

    output = Path(required(EnvKey.GITHUB_OUTPUT))
    with output.open("a", encoding="utf-8") as handle:
        handle.write(f"artifact-name={artifact_name}\n")
        handle.write(f"resolved-paths<<{delimiter}\n")
        handle.write("\n".join(str(path) for path in unique) + "\n")
        handle.write(f"{delimiter}\n")
        handle.write(f"resolved-json={json.dumps(relative, separators=(',', ':'))}\n")


if __name__ == "__main__":
    main()
