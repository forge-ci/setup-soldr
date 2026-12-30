"""Typed environment variable access for repository Python scripts (ENV-03)."""

from __future__ import annotations

import os
from collections.abc import Iterator, Mapping
from enum import Enum
from pathlib import Path

_TRUTHY_FLAGS = frozenset({"1", "true", "yes", "on"})
_FALSY_FLAGS = frozenset({"0", "false", "no", "off"})


class EnvKey(Enum):
    """Catalog of environment variables accessed by repository Python scripts."""

    ARTIFACT_PATHS = "ARTIFACT_PATHS"
    ARTIFACT_PREFIX = "ARTIFACT_PREFIX"
    BENCHMARK_COMMAND_TARGET = "BENCHMARK_COMMAND_TARGET"
    BENCHMARK_CONFIG_PATH = "BENCHMARK_CONFIG_PATH"
    BENCHMARK_GENERATED_AT_UTC = "BENCHMARK_GENERATED_AT_UTC"
    BENCHMARK_INPUT_JSON = "BENCHMARK_INPUT_JSON"
    BENCHMARK_PHASE1_INPUT_JSON = "BENCHMARK_PHASE1_INPUT_JSON"
    BENCHMARK_PHASE1_ISSUE_COMMENT_PATH = "BENCHMARK_PHASE1_ISSUE_COMMENT_PATH"
    BENCHMARK_REPORT_MODE = "BENCHMARK_REPORT_MODE"
    BENCHMARK_SUMMARY_JSON = "BENCHMARK_SUMMARY_JSON"
    BENCHMARK_SUMMARY_WWW_DIR = "BENCHMARK_SUMMARY_WWW_DIR"
    BUILD_CACHE_HIT = "BUILD_CACHE_HIT"
    CACHE_HIT = "CACHE_HIT"
    CANARY_RUN_ID = "CANARY_RUN_ID"
    CHILD_BRANCH_INPUT = "CHILD_BRANCH_INPUT"
    COLD_RESULT = "COLD_RESULT"
    COLD_SECONDS = "COLD_SECONDS"
    CONTRACT_BASE_SHA = "CONTRACT_BASE_SHA"
    CONTRACT_PR_LABELS_JSON = "CONTRACT_PR_LABELS_JSON"
    DEFAULT_BRANCH = "DEFAULT_BRANCH"
    GH_TOKEN = "GH_TOKEN"
    GITHUB_EVENT_NAME = "GITHUB_EVENT_NAME"
    GITHUB_OUTPUT = "GITHUB_OUTPUT"
    GITHUB_REF = "GITHUB_REF"
    GITHUB_REF_NAME = "GITHUB_REF_NAME"
    GITHUB_REPOSITORY = "GITHUB_REPOSITORY"
    GITHUB_REPOSITORY_ID = "GITHUB_REPOSITORY_ID"
    GITHUB_RUN_ATTEMPT = "GITHUB_RUN_ATTEMPT"
    GITHUB_RUN_ID = "GITHUB_RUN_ID"
    GITHUB_SERVER_URL = "GITHUB_SERVER_URL"
    GITHUB_SHA = "GITHUB_SHA"
    GITHUB_STEP_SUMMARY = "GITHUB_STEP_SUMMARY"
    GITHUB_WORKSPACE = "GITHUB_WORKSPACE"
    OUTPUT_PATH = "OUTPUT_PATH"
    PILOT_ANCESTOR_JSON = "PILOT_ANCESTOR_JSON"
    PILOT_BUILD_CACHE_PATH = "PILOT_BUILD_CACHE_PATH"
    PILOT_MATCHED_KEY = "PILOT_MATCHED_KEY"
    PILOT_MODE = "PILOT_MODE"
    PILOT_TRUSTED_WRITERS = "PILOT_TRUSTED_WRITERS"
    PILOT_WRITE_KEY = "PILOT_WRITE_KEY"
    PREPARED_TARGET = "PREPARED_TARGET"
    RUNNER_ARCH = "RUNNER_ARCH"
    RUNNER_OS = "RUNNER_OS"
    RUNNER_TEMP = "RUNNER_TEMP"
    SCENARIO = "SCENARIO"
    SOLDR_LINT_NO_CACHE = "SOLDR_LINT_NO_CACHE"
    SOLDR_VERSION = "SOLDR_VERSION"
    TARGET_CACHE_HIT = "TARGET_CACHE_HIT"
    TARGET_SHA = "TARGET_SHA"
    THRESHOLD_RATIO = "THRESHOLD_RATIO"
    TOOLCHAIN = "TOOLCHAIN"
    WARM_RESULT = "WARM_RESULT"
    WARM_SECONDS = "WARM_SECONDS"
    WORKING_DIRECTORY = "WORKING_DIRECTORY"


class ProcessEnvironment(Mapping[str, str]):
    """Read-only live view for callers passing the environment to child processes."""

    def __getitem__(self, key: str) -> str:
        return os.environ[key]

    def __iter__(self) -> Iterator[str]:
        return iter(os.environ)

    def __len__(self) -> int:
        return len(os.environ)


def env_mapping() -> ProcessEnvironment:
    """Return the live process environment mapping."""
    return ProcessEnvironment()


def get_env(
    key: EnvKey,
    default: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> str | None:
    """Read an optional environment variable, returning default if unset."""
    source = os.environ if env is None else env
    return source.get(key.value, default)


def get_env_nonempty(
    key: EnvKey,
    default: str = "",
    *,
    env: Mapping[str, str] | None = None,
) -> str:
    """Read an environment variable, falling back to default when unset or empty."""
    source = os.environ if env is None else env
    value = source.get(key.value)
    if value is None or value == "":
        return default
    return value


def require_env(
    key: EnvKey,
    *,
    env: Mapping[str, str] | None = None,
) -> str:
    """Read a required environment variable, raising KeyError when unset."""
    source = os.environ if env is None else env
    return source[key.value]


def get_env_path(
    key: EnvKey,
    default: Path | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> Path | None:
    """Read an optional filesystem path from the environment."""
    raw = get_env_nonempty(key, "", env=env)
    return Path(raw) if raw else default


def require_env_path(
    key: EnvKey,
    *,
    env: Mapping[str, str] | None = None,
) -> Path:
    """Read a required filesystem path from the environment."""
    return Path(require_env(key, env=env))


def get_env_flag(
    key: EnvKey,
    default: bool = False,
    *,
    env: Mapping[str, str] | None = None,
) -> bool:
    """Parse a boolean environment flag using canonical truthy/falsy tokens."""
    raw = get_env(key, None, env=env)
    if raw is None:
        return default
    normalized = raw.strip().lower()
    if not normalized:
        return default
    if normalized in _TRUTHY_FLAGS:
        return True
    if normalized in _FALSY_FLAGS:
        return False
    return default


def get_env_int(
    key: EnvKey,
    default: int | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> int | None:
    """Parse an integer environment variable, returning default when unset/empty."""
    raw = get_env_nonempty(key, "", env=env).strip()
    if not raw:
        return default
    return int(raw)


def get_env_float(
    key: EnvKey,
    default: float | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> float | None:
    """Parse a float environment variable, returning default when unset/empty."""
    raw = get_env_nonempty(key, "", env=env).strip()
    if not raw:
        return default
    return float(raw)
