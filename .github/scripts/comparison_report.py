#!/usr/bin/env python3
"""Generate the cache benchmark report and rendered site bundle."""

from __future__ import annotations

import importlib
import json
import math
import sys
import tomllib
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from html import escape
from pathlib import Path
from typing import Any, TypedDict

import comparison_wire as wire

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from ci._env import (
    EnvKey,
    get_env_nonempty,
    get_env_path,
    require_env,
    require_env_path,
)

DEFAULT_CONFIG_PATH = REPO_ROOT / "benchmark.toml"
DEFAULT_TARGET = "x86_64-unknown-linux-gnu"


class NativeSqliteInput(TypedDict, total=False):
    target: str
    runner: str
    os: str
    arch: str
    policy: str
    command: str
    result: str
    cold_seconds: float
    seed_seconds: float
    warm_seconds: float
    speedup_ratio: float
    cache_hit_detail: str
    zccache_stats: wire.CacheStats


class ReportMode(Enum):
    """CLI execution mode selected via BENCHMARK_REPORT_MODE."""

    STANDARD = "standard"
    PHASE1_SUMMARY = "phase1-summary"

    @classmethod
    def parse(cls, raw: str) -> ReportMode:
        if raw == cls.PHASE1_SUMMARY.value:
            return cls.PHASE1_SUMMARY
        return cls.STANDARD


class JobResultStatus(Enum):
    """Closed-set benchmark cell execution status."""

    SUCCESS = "success"
    SKIPPED = "skipped"
    FAILURE = "failure"
    CANCELLED = "cancelled"
    UNKNOWN = "unknown"

    @classmethod
    def parse(cls, raw: Any) -> JobResultStatus:
        text = str(raw) if raw is not None else cls.SUCCESS.value
        for member in cls:
            if text == member.value:
                return member
        return cls.UNKNOWN


class TrendDirection(Enum):
    """Headline direction for warm-time comparison."""

    FASTER = "faster"
    SLOWER = "slower"


@dataclass(frozen=True)
class CompetitorSpec:
    id: str
    label: str
    backend: str
    show: bool
    raw: wire.CompetitorFields

    def to_dict(self) -> wire.Competitor:
        return {"id": self.id, **self.raw}


@dataclass(frozen=True)
class ProfileSpec:
    id: str
    label: str
    command: str


@dataclass(frozen=True)
class MutationSpec:
    id: str
    label: str
    path: str
    raw: wire.Mutation

    def to_dict(self) -> wire.Mutation:
        return self.raw.copy()


@dataclass(frozen=True)
class SiteConfig:
    title: str
    soldr_note: str | None
    base_competitor: str
    default_target: str


@dataclass(frozen=True)
class NativeSqliteConfig:
    issue: int | None = None
    label: str = "Native SQLite"
    mode: str = "report-only"
    fixture_manifest: str | None = None
    command: str | None = None
    policies: wire.Policies = field(default_factory=wire.Policies)
    targets: list[wire.Target] = field(default_factory=list)


@dataclass(frozen=True)
class Phase1Config:
    issue: int | None
    runner: str
    target: str
    default_threshold_ratio: float
    command: str


@dataclass(frozen=True)
class BenchmarkConfig:
    config_path: Path
    site: SiteConfig
    competitors: tuple[CompetitorSpec, ...]
    profiles: tuple[ProfileSpec, ...]
    mutations: tuple[MutationSpec, ...]
    native_sqlite: NativeSqliteConfig
    phase1: Phase1Config | None


@dataclass(frozen=True)
class BenchmarkResult:
    competitor: str
    competitor_label: str
    backend: str
    profile: str
    profile_label: str
    mutation: str
    mutation_label: str
    mutation_path: str
    command: str
    result: str
    status: JobResultStatus
    cold_seconds: float | None
    warm_seconds: float | None
    saved_seconds: float | None
    speedup_ratio: float | None
    cache_hit: bool | None
    cache_hit_detail: str | None
    cache_dir_bytes: int | None
    archive_seconds: float | None
    archive_bytes: int | None
    restore_seconds: float | None
    restored_warm_seconds: float | None
    cross_pr_seed_seconds: float | None
    cross_pr_build_seconds: float | None
    threshold_failed: bool

    def to_dict(self) -> wire.Measurement:
        return {
            "competitor": self.competitor,
            "competitor_label": self.competitor_label,
            "backend": self.backend,
            "profile": self.profile,
            "profile_label": self.profile_label,
            "mutation": self.mutation,
            "mutation_label": self.mutation_label,
            "mutation_path": self.mutation_path,
            "command": self.command,
            "result": self.result,
            "cold_seconds": self.cold_seconds,
            "warm_seconds": self.warm_seconds,
            "saved_seconds": self.saved_seconds,
            "speedup_ratio": self.speedup_ratio,
            "cache_hit": self.cache_hit,
            "cache_hit_detail": self.cache_hit_detail,
            "cache_dir_bytes": self.cache_dir_bytes,
            "archive_seconds": self.archive_seconds,
            "archive_bytes": self.archive_bytes,
            "restore_seconds": self.restore_seconds,
            "restored_warm_seconds": self.restored_warm_seconds,
            "cross_pr_seed_seconds": self.cross_pr_seed_seconds,
            "cross_pr_build_seconds": self.cross_pr_build_seconds,
            "threshold_failed": self.threshold_failed,
        }


@dataclass(frozen=True)
class NativeSqliteResult:
    target: str
    runner: str
    os: str
    arch: str
    policy: str
    command: str | None
    result: str
    cold_seconds: float | None
    seed_seconds: float | None
    warm_seconds: float | None
    speedup_ratio: float | None
    cache_hit_detail: str | None
    zccache_stats: wire.CacheStats

    def to_dict(self) -> wire.NativeMeasurement:
        return {
            "target": self.target,
            "runner": self.runner,
            "os": self.os,
            "arch": self.arch,
            "policy": self.policy,
            "command": self.command,
            "result": self.result,
            "cold_seconds": self.cold_seconds,
            "seed_seconds": self.seed_seconds,
            "warm_seconds": self.warm_seconds,
            "speedup_ratio": self.speedup_ratio,
            "cache_hit_detail": self.cache_hit_detail,
            "zccache_stats": self.zccache_stats.copy(),
        }


@dataclass(frozen=True)
class CrossPrSpeedup:
    wall: float
    mean: float
    min: float
    max: float


@dataclass(frozen=True)
class CompetitorMeasurement:
    result: BenchmarkResult | None


@dataclass(frozen=True)
class ComparisonRow:
    profile: str
    profile_label: str
    mutation: str
    mutation_label: str
    competitors: dict[str, CompetitorMeasurement]
    soldr_vs_base_warm_percent: float | None

    def competitor(self, competitor_id: str) -> BenchmarkResult | None:
        measurement = self.competitors.get(competitor_id)
        return measurement.result if measurement else None

    def to_dict(self) -> wire.Comparison:
        return {
            "profile": self.profile,
            "profile_label": self.profile_label,
            "mutation": self.mutation,
            "mutation_label": self.mutation_label,
            "competitors": {
                comp_id: (item.result.to_dict() if item.result else None)
                for comp_id, item in self.competitors.items()
            },
            "soldr_vs_base_warm_percent": self.soldr_vs_base_warm_percent,
        }


@dataclass(frozen=True)
class ProfileCommand:
    id: str
    label: str
    command: str

    def to_dict(self) -> wire.Profile:
        return {"id": self.id, "label": self.label, "command": self.command}


@dataclass(frozen=True)
class ReportMetadata:
    generated_at_utc: str
    last_executed_at_human: str
    git_sha: str
    github_run_id: str
    runner_os: str
    runner_arch: str
    target: str

    def to_dict(self) -> wire.Metadata:
        return {
            "generated_at_utc": self.generated_at_utc,
            "last_executed_at_human": self.last_executed_at_human,
            "git_sha": self.git_sha,
            "github_run_id": self.github_run_id,
            "runner_os": self.runner_os,
            "runner_arch": self.runner_arch,
            "target": self.target,
        }


@dataclass(frozen=True)
class ReportSiteSummary:
    title: str
    soldr_note: str | None
    base_competitor: str

    def to_dict(self) -> wire.Site:
        return {
            "title": self.title,
            "soldr_note": self.soldr_note,
            "base_competitor": self.base_competitor,
        }


@dataclass(frozen=True)
class NativeSqliteReportSection:
    issue: int | None
    label: str
    mode: str
    fixture_manifest: str | None
    command: str | None
    policies: wire.Policies
    targets: list[wire.Target]
    results: tuple[NativeSqliteResult, ...]

    def to_dict(self) -> wire.NativeSection:
        return {
            "issue": self.issue,
            "label": self.label,
            "mode": self.mode,
            "fixture_manifest": self.fixture_manifest,
            "command": self.command,
            "policies": self.policies.copy(),
            "targets": list(self.targets),
            "results": [item.to_dict() for item in self.results],
        }


@dataclass(frozen=True)
class BenchmarkReport:
    workflow: str
    config_path: str
    requested_scenario: str
    threshold_ratio: float | None
    headline: str
    metadata: ReportMetadata
    site: ReportSiteSummary
    competitors: tuple[CompetitorSpec, ...]
    profiles: tuple[ProfileCommand, ...]
    mutations: tuple[MutationSpec, ...]
    comparisons: tuple[ComparisonRow, ...]
    results: tuple[BenchmarkResult, ...]
    native_sqlite: NativeSqliteReportSection | None = None

    def to_dict(self) -> wire.Report:
        payload: wire.Report = {
            "workflow": self.workflow,
            "config_path": self.config_path,
            "requested_scenario": self.requested_scenario,
            "threshold_ratio": self.threshold_ratio,
            "headline": self.headline,
            "metadata": self.metadata.to_dict(),
            "site": self.site.to_dict(),
            "competitors": [comp.to_dict() for comp in self.competitors],
            "profiles": [profile.to_dict() for profile in self.profiles],
            "mutations": [mutation.to_dict() for mutation in self.mutations],
            "comparisons": [row.to_dict() for row in self.comparisons],
            "results": [result.to_dict() for result in self.results],
            "metric_definition": {
                "speedup_ratio": "cold_seconds / warm_seconds",
                "soldr_vs_base_warm_percent": "(base_warm_seconds - soldr_warm_seconds) / base_warm_seconds * 100",
            },
        }
        if self.native_sqlite is not None:
            payload["native_sqlite"] = self.native_sqlite.to_dict()
        return payload


@dataclass(frozen=True)
class Phase1ResultRow:
    mutation: str
    status_text: str
    status: JobResultStatus
    cold_seconds: float | None
    warm_seconds: float | None
    saved_seconds: float | None
    speedup_ratio: float | None
    cache_hit: bool | None
    cache_hit_detail: str


@dataclass(frozen=True)
class Phase1Payload:
    runner: str
    target: str
    threshold_ratio: float
    cache_backend: str
    scenario: str
    results: tuple[Phase1ResultRow, ...]


class _SafeFormatDict(dict[str, str]):
    def __missing__(self, key: str) -> str:
        return "{" + key + "}"


def _read_float(value: Any) -> float | None:
    if value in ("", None):
        return None
    return float(value)


def _read_int(value: Any) -> int | None:
    if value in ("", None):
        return None
    return int(value)


def _read_bool(value: Any) -> bool | None:
    if value in ("", None):
        return None
    if isinstance(value, bool):
        return value
    if value == "true":
        return True
    if value == "false":
        return False
    raise ValueError(f"unsupported boolean value: {value!r}")


def _percent_less_time(baseline: float, candidate: float) -> float:
    if baseline <= 0:
        return 0.0
    return ((baseline - candidate) / baseline) * 100.0


def _round_metric(value: float | None) -> float | None:
    if value is None or not math.isfinite(value):
        return None
    return round(value, 2)


def _format_seconds(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.2f}s"


def _format_ratio(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.2f}x"


def _format_percent(value: float | None) -> str:
    return "n/a" if value is None else f"{value:.2f}%"


def _compute_cross_pr_speedup(
    comparison_rows: tuple[ComparisonRow, ...] | list[ComparisonRow],
    base_competitor_id: str,
) -> CrossPrSpeedup | None:
    """Aggregate cross-PR speedup across every row whose backends both
    populated `cross_pr_build_seconds` (Issue #650).
    """
    s_total = 0.0
    b_total = 0.0
    ratios: list[float] = []
    for row in comparison_rows:
        soldr = row.competitor("soldr")
        base = row.competitor(base_competitor_id)
        s = soldr.cross_pr_build_seconds if soldr is not None else None
        b = base.cross_pr_build_seconds if base is not None else None
        if s is not None and b is not None and s > 0:
            s_total += s
            b_total += b
            ratios.append(b / s)
    if not ratios or s_total <= 0:
        return None
    return CrossPrSpeedup(
        wall=b_total / s_total,
        mean=sum(ratios) / len(ratios),
        min=min(ratios),
        max=max(ratios),
    )


def _compute_cache_ratio_pct(
    comparison_rows: tuple[ComparisonRow, ...] | list[ComparisonRow],
    base_competitor_id: str,
) -> float | None:
    """Median soldr cache size / target-cache cache size across successful rows (Issue #639)."""
    ratios: list[float] = []
    for row in comparison_rows:
        soldr = row.competitor("soldr")
        base = row.competitor(base_competitor_id)
        s_bytes = soldr.cache_dir_bytes if soldr is not None else None
        b_bytes = base.cache_dir_bytes if base is not None else None
        if not s_bytes or not b_bytes:
            continue
        ratios.append(100.0 * s_bytes / b_bytes)
    if not ratios:
        return None
    ratios.sort()
    n = len(ratios)
    if n % 2 == 1:
        return ratios[n // 2]
    return 0.5 * (ratios[n // 2 - 1] + ratios[n // 2])


def _format_bytes(value: int | None) -> str:
    """Compact human-readable size. Powers of 1024 with two-decimal MiB / GiB (Issue #639)."""
    if value is None:
        return "n/a"
    if value < 1024 * 1024:
        return f"{value / 1024:.1f} KiB"
    if value < 1024 * 1024 * 1024:
        return f"{value / (1024 * 1024):.1f} MiB"
    return f"{value / (1024 * 1024 * 1024):.2f} GiB"


def _format_bool(value: bool | None) -> str:
    if value is None:
        return "n/a"
    return "true" if value else "false"


def _generated_at_utc() -> str:
    override = get_env_nonempty(EnvKey.BENCHMARK_GENERATED_AT_UTC)
    if override:
        return override
    return (
        datetime.now(timezone.utc)
        .replace(microsecond=0)
        .isoformat()
        .replace("+00:00", "Z")
    )


def _human_datetime_utc(value: str) -> str:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return value
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    parsed = parsed.astimezone(timezone.utc)
    hour = parsed.strftime("%I").lstrip("0") or "0"
    return f"{parsed.strftime('%B')} {parsed.day}, {parsed.year} at {hour}:{parsed:%M} {parsed:%p} UTC"


def _parse_config(raw: object, config_path: Path) -> BenchmarkConfig:
    if not isinstance(raw, Mapping):
        raise ValueError("benchmark configuration must be a table")
    raw_site = raw["site"]
    site = SiteConfig(
        title=str(raw_site["title"]),
        soldr_note=raw_site.get("soldr_note"),
        base_competitor=str(raw_site["base_competitor"]),
        default_target=str(raw_site.get("default_target", DEFAULT_TARGET)),
    )
    competitors = tuple(
        CompetitorSpec(
            id=str(comp_id),
            label=str(comp["label"]),
            backend=str(comp["backend"]),
            show=bool(comp.get("show", True)),
            raw=wire.CompetitorFields(**comp),
        )
        for comp_id, comp in raw["competitors"].items()
        if comp.get("show", True)
    )
    profiles = tuple(
        ProfileSpec(
            id=str(profile["id"]),
            label=str(profile["label"]),
            command=str(profile["command"]),
        )
        for profile in raw["profiles"]
    )
    mutations = tuple(
        MutationSpec(
            id=str(mutation["id"]),
            label=str(mutation["label"]),
            path=str(mutation["path"]),
            raw=wire.Mutation(**mutation),
        )
        for mutation in raw.get("mutations", [])
    )
    raw_native = raw.get("native_sqlite", {})
    native_sqlite = NativeSqliteConfig(
        issue=raw_native.get("issue"),
        label=str(raw_native.get("label", "Native SQLite")),
        mode=str(raw_native.get("mode", "report-only")),
        fixture_manifest=raw_native.get("fixture_manifest"),
        command=raw_native.get("command"),
        policies=wire.Policies(**raw_native.get("policies", {})),
        targets=list(raw_native.get("targets", [])),
    )
    raw_phase1 = raw.get("phase1")
    phase1 = (
        Phase1Config(
            issue=raw_phase1.get("issue"),
            runner=str(raw_phase1["runner"]),
            target=str(raw_phase1["target"]),
            default_threshold_ratio=float(raw_phase1["default_threshold_ratio"]),
            command=str(raw_phase1["command"]),
        )
        if raw_phase1 is not None
        else None
    )
    return BenchmarkConfig(
        config_path=config_path,
        site=site,
        competitors=competitors,
        profiles=profiles,
        mutations=mutations,
        native_sqlite=native_sqlite,
        phase1=phase1,
    )


def _load_config() -> BenchmarkConfig:
    config_path = get_env_path(EnvKey.BENCHMARK_CONFIG_PATH) or DEFAULT_CONFIG_PATH
    if not config_path.is_absolute():
        config_path = REPO_ROOT / config_path
    config_path = config_path.resolve()
    raw = tomllib.loads(config_path.read_text(encoding="utf-8"))
    return _parse_config(raw, config_path)


def _mutation_by_id(config: BenchmarkConfig) -> dict[str, MutationSpec]:
    return {mutation.id: mutation for mutation in config.mutations}


def _format_command(template: str, target: str) -> str:
    return template.format_map(_SafeFormatDict(target=target))


def _resolve_target(config: BenchmarkConfig) -> str:
    return (
        get_env_nonempty(EnvKey.BENCHMARK_COMMAND_TARGET) or config.site.default_target
    )


def _raw_native_sqlite_rows(rows: object) -> list[NativeSqliteInput]:
    if isinstance(rows, dict):
        rows = rows.get("results", [rows])
    if not isinstance(rows, list):
        raise ValueError("native_sqlite must be a list, object, or object with results")
    if not all(isinstance(row, dict) for row in rows):
        raise ValueError("native_sqlite rows must be objects")
    return rows


def _load_native_sqlite_results(
    config: BenchmarkConfig, rows: object
) -> tuple[NativeSqliteResult, ...]:
    command_template = config.native_sqlite.command
    results: list[NativeSqliteResult] = []
    for raw_result in _raw_native_sqlite_rows(rows):
        target = str(raw_result.get("target") or "unknown")
        command = raw_result.get("command")
        if not command and command_template:
            command = _format_command(command_template, target)
        results.append(
            NativeSqliteResult(
                target=target,
                runner=str(raw_result.get("runner") or "unknown"),
                os=str(raw_result.get("os") or "unknown"),
                arch=str(raw_result.get("arch") or "unknown"),
                policy=str(raw_result.get("policy") or "unknown"),
                command=str(command) if command is not None else None,
                result=str(raw_result.get("result", JobResultStatus.SUCCESS.value)),
                cold_seconds=_round_metric(_read_float(raw_result.get("cold_seconds"))),
                seed_seconds=_round_metric(_read_float(raw_result.get("seed_seconds"))),
                warm_seconds=_round_metric(_read_float(raw_result.get("warm_seconds"))),
                speedup_ratio=_round_metric(
                    _read_float(raw_result.get("speedup_ratio"))
                ),
                cache_hit_detail=raw_result.get("cache_hit_detail") or None,
                zccache_stats=raw_result.get("zccache_stats") or wire.CacheStats(),
            )
        )
    return tuple(results)


@dataclass(frozen=True)
class BenchmarkResults:
    measurements: tuple[BenchmarkResult, ...]
    native_sqlite: tuple[NativeSqliteResult, ...]


def _parse_results(config: BenchmarkConfig) -> BenchmarkResults:
    input_path = require_env_path(EnvKey.BENCHMARK_INPUT_JSON)
    payload = json.loads(input_path.read_text(encoding="utf-8"))
    raw_results = payload["results"] if isinstance(payload, dict) else payload
    native_sqlite_results = (
        _load_native_sqlite_results(config, payload.get("native_sqlite", []))
        if isinstance(payload, dict)
        else ()
    )

    target = _resolve_target(config)
    competitor_by_id = {comp.id: comp for comp in config.competitors}
    profile_by_id = {profile.id: profile for profile in config.profiles}
    mutation_by_id = _mutation_by_id(config)

    results: list[BenchmarkResult] = []
    for raw_result in raw_results:
        competitor = competitor_by_id[raw_result["competitor"]]
        profile = profile_by_id[raw_result["profile"]]
        mutation = mutation_by_id[raw_result["mutation"]]
        result_text = str(raw_result.get("result", JobResultStatus.SUCCESS.value))
        results.append(
            BenchmarkResult(
                competitor=competitor.id,
                competitor_label=competitor.label,
                backend=competitor.backend,
                profile=profile.id,
                profile_label=profile.label,
                mutation=mutation.id,
                mutation_label=mutation.label,
                mutation_path=mutation.path,
                command=_format_command(profile.command, target),
                result=result_text,
                status=JobResultStatus.parse(result_text),
                cold_seconds=_round_metric(_read_float(raw_result.get("cold_seconds"))),
                warm_seconds=_round_metric(_read_float(raw_result.get("warm_seconds"))),
                saved_seconds=_round_metric(
                    _read_float(raw_result.get("saved_seconds"))
                ),
                speedup_ratio=_round_metric(
                    _read_float(raw_result.get("speedup_ratio"))
                ),
                cache_hit=_read_bool(raw_result.get("cache_hit")),
                cache_hit_detail=raw_result.get("cache_hit_detail") or None,
                cache_dir_bytes=_read_int(raw_result.get("cache_dir_bytes")),
                archive_seconds=_read_float(raw_result.get("archive_seconds")),
                archive_bytes=_read_int(raw_result.get("archive_bytes")),
                restore_seconds=_read_float(raw_result.get("restore_seconds")),
                restored_warm_seconds=_read_float(
                    raw_result.get("restored_warm_seconds")
                ),
                cross_pr_seed_seconds=_read_float(
                    raw_result.get("cross_pr_seed_seconds")
                ),
                cross_pr_build_seconds=_read_float(
                    raw_result.get("cross_pr_build_seconds")
                ),
                threshold_failed=bool(raw_result.get("threshold_failed", False)),
            )
        )

    return BenchmarkResults(tuple(results), native_sqlite_results)


def _build_comparison_rows(
    config: BenchmarkConfig,
    results: tuple[BenchmarkResult, ...],
    visible_mutations: tuple[MutationSpec, ...],
) -> tuple[ComparisonRow, ...]:
    base_competitor_id = config.site.base_competitor
    results_by_key = {
        (result.profile, result.mutation, result.competitor): result
        for result in results
    }
    rows: list[ComparisonRow] = []
    for profile in config.profiles:
        for mutation in visible_mutations:
            visible_results = {
                competitor.id: CompetitorMeasurement(
                    results_by_key.get((profile.id, mutation.id, competitor.id))
                )
                for competitor in config.competitors
            }
            soldr_result = results_by_key.get((profile.id, mutation.id, "soldr"))
            base_result = results_by_key.get(
                (profile.id, mutation.id, base_competitor_id)
            )
            soldr_vs_base: float | None = None
            if (
                soldr_result is not None
                and base_result is not None
                and soldr_result.status is JobResultStatus.SUCCESS
                and base_result.status is JobResultStatus.SUCCESS
                and soldr_result.warm_seconds is not None
                and base_result.warm_seconds is not None
            ):
                soldr_vs_base = _round_metric(
                    _percent_less_time(
                        base_result.warm_seconds, soldr_result.warm_seconds
                    )
                )
            rows.append(
                ComparisonRow(
                    profile=profile.id,
                    profile_label=profile.label,
                    mutation=mutation.id,
                    mutation_label=mutation.label,
                    competitors=visible_results,
                    soldr_vs_base_warm_percent=soldr_vs_base,
                )
            )
    return tuple(rows)


def _build_headline(
    comparison_rows: tuple[ComparisonRow, ...], base_competitor_id: str
) -> str:
    comparison_values = [
        row.soldr_vs_base_warm_percent
        for row in comparison_rows
        if row.soldr_vs_base_warm_percent is not None
    ]
    if not comparison_values:
        return "No successful soldr vs target-cache comparisons yet."

    soldr_wins = sum(1 for value in comparison_values if value > 0)
    average = sum(comparison_values) / len(comparison_values)
    trend = TrendDirection.FASTER if average >= 0 else TrendDirection.SLOWER
    cache_ratio_pct = _compute_cache_ratio_pct(comparison_rows, base_competitor_id)
    cache_clause = ""
    if cache_ratio_pct is not None and cache_ratio_pct < 95:
        cache_clause = (
            f"; soldr's cache is {cache_ratio_pct:.0f}% the size of target-cache's"
        )
    cross_pr_speedup = _compute_cross_pr_speedup(comparison_rows, base_competitor_id)
    cross_pr_clause = ""
    if cross_pr_speedup is not None and cross_pr_speedup.max >= 1.10:
        cross_pr_clause = (
            f"; in the cross-PR cache-sharing scenario, soldr is "
            f"{cross_pr_speedup.min:.1f}×-{cross_pr_speedup.max:.1f}× "
            f"faster than target-cache (mean {cross_pr_speedup.mean:.2f}×)"
        )
    return (
        f"Across {len(comparison_values)} configured comparisons, soldr is "
        f"{abs(average):.2f}% {trend.value} on warm time than target-cache and leads "
        f"{soldr_wins} rows{cache_clause}{cross_pr_clause}."
    )


def _build_report(
    config: BenchmarkConfig,
    results: tuple[BenchmarkResult, ...],
    native_sqlite_results: tuple[NativeSqliteResult, ...],
) -> BenchmarkReport:
    target = _resolve_target(config)
    measured_mutation_ids = {result.mutation for result in results}
    visible_mutations = tuple(
        mutation
        for mutation in config.mutations
        if mutation.id in measured_mutation_ids
    )
    comparison_rows = _build_comparison_rows(config, results, visible_mutations)
    headline = _build_headline(comparison_rows, config.site.base_competitor)
    profile_commands = tuple(
        ProfileCommand(
            id=profile.id,
            label=profile.label,
            command=_format_command(profile.command, target),
        )
        for profile in config.profiles
    )
    generated_at_utc = _generated_at_utc()
    metadata = ReportMetadata(
        generated_at_utc=generated_at_utc,
        last_executed_at_human=_human_datetime_utc(generated_at_utc),
        git_sha=get_env_nonempty(EnvKey.GITHUB_SHA, "unknown"),
        github_run_id=get_env_nonempty(EnvKey.GITHUB_RUN_ID, "local"),
        runner_os=get_env_nonempty(EnvKey.RUNNER_OS, "unknown"),
        runner_arch=get_env_nonempty(EnvKey.RUNNER_ARCH, "unknown"),
        target=target,
    )
    native_section: NativeSqliteReportSection | None = None
    if native_sqlite_results:
        native_cfg = config.native_sqlite
        native_section = NativeSqliteReportSection(
            issue=native_cfg.issue,
            label=native_cfg.label,
            mode=native_cfg.mode,
            fixture_manifest=native_cfg.fixture_manifest,
            command=native_cfg.command,
            policies=native_cfg.policies,
            targets=native_cfg.targets,
            results=native_sqlite_results,
        )
    return BenchmarkReport(
        workflow="cache-benchmark.yml",
        config_path=str(config.config_path.relative_to(REPO_ROOT)),
        requested_scenario=require_env(EnvKey.SCENARIO),
        threshold_ratio=_round_metric(float(require_env(EnvKey.THRESHOLD_RATIO))),
        headline=headline,
        metadata=metadata,
        site=ReportSiteSummary(
            title=config.site.title,
            soldr_note=config.site.soldr_note,
            base_competitor=config.site.base_competitor,
        ),
        competitors=config.competitors,
        profiles=profile_commands,
        mutations=visible_mutations,
        comparisons=comparison_rows,
        results=results,
        native_sqlite=native_section,
    )


def _write_json_report(report: BenchmarkReport) -> None:
    output_path = require_env_path(EnvKey.BENCHMARK_SUMMARY_JSON)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(report.to_dict(), indent=2) + "\n", encoding="utf-8"
    )


def _build_table_rows(report: BenchmarkReport) -> str:
    rows: list[str] = []
    for row in report.comparisons:
        soldr = row.competitor("soldr")
        baseline = row.competitor(report.site.base_competitor)
        rows.append(
            "<tr>"
            f"<td>{escape(row.profile_label)}</td>"
            f"<td>{escape(row.mutation_label)}</td>"
            f"<td>{_format_seconds(soldr.cold_seconds if soldr else None)}</td>"
            f"<td>{_format_seconds(soldr.warm_seconds if soldr else None)}</td>"
            f"<td>{_format_ratio(soldr.speedup_ratio if soldr else None)}</td>"
            f"<td>{_format_bytes(soldr.cache_dir_bytes if soldr else None)}</td>"
            f"<td>{_format_seconds(baseline.cold_seconds if baseline else None)}</td>"
            f"<td>{_format_seconds(baseline.warm_seconds if baseline else None)}</td>"
            f"<td>{_format_ratio(baseline.speedup_ratio if baseline else None)}</td>"
            f"<td>{_format_bytes(baseline.cache_dir_bytes if baseline else None)}</td>"
            f"<td>{_format_percent(row.soldr_vs_base_warm_percent)}</td>"
            "</tr>"
        )
    return "\n".join(rows)


def _build_profile_command_items(report: BenchmarkReport) -> str:
    return "\n".join(
        f"<li><strong>{escape(profile.label)}</strong>: <code>{escape(profile.command)}</code></li>"
        for profile in report.profiles
    )


def _native_sqlite_results(report: BenchmarkReport) -> tuple[NativeSqliteResult, ...]:
    if report.native_sqlite is None:
        return ()
    return report.native_sqlite.results


def _build_native_sqlite_table_rows(report: BenchmarkReport) -> str:
    rows: list[str] = []
    for result in _native_sqlite_results(report):
        rows.append(
            "<tr>"
            f"<td><code>{escape(result.target)}</code></td>"
            f"<td>{escape(result.runner)}</td>"
            f"<td>{escape(result.policy)}</td>"
            f"<td>{escape(result.result)}</td>"
            f"<td>{_format_seconds(result.cold_seconds)}</td>"
            f"<td>{_format_seconds(result.seed_seconds)}</td>"
            f"<td>{_format_seconds(result.warm_seconds)}</td>"
            f"<td>{_format_ratio(result.speedup_ratio)}</td>"
            "</tr>"
        )
    return "\n".join(rows)


def _has_restore_metrics(result: BenchmarkResult | None) -> bool:
    if result is None:
        return False
    return any(
        value is not None
        for value in (
            result.archive_seconds,
            result.archive_bytes,
            result.restore_seconds,
            result.restored_warm_seconds,
        )
    )


@dataclass(frozen=True)
class MetricComparison:
    row: ComparisonRow
    soldr: BenchmarkResult | None
    base: BenchmarkResult | None


def _restore_phase_rows(
    report: BenchmarkReport,
) -> list[MetricComparison]:
    """Yield (row, soldr_result, baseline_result) when restore-phase data exists (Issue #639)."""
    base_competitor_id = report.site.base_competitor
    out: list[MetricComparison] = []
    for row in report.comparisons:
        soldr = row.competitor("soldr")
        base = row.competitor(base_competitor_id)
        if _has_restore_metrics(soldr) or _has_restore_metrics(base):
            out.append(MetricComparison(row, soldr, base))
    return out


def _build_restore_phase_section(report: BenchmarkReport) -> str:
    rows_with_data = _restore_phase_rows(report)
    if not rows_with_data:
        return ""
    table_rows: list[str] = []
    for pair in rows_with_data:
        row, soldr, base = pair.row, pair.soldr, pair.base
        table_rows.append(
            "<tr>"
            f"<td>{escape(row.profile_label)}</td>"
            f"<td>{escape(row.mutation_label)}</td>"
            f"<td>{_format_bytes(soldr.archive_bytes if soldr else None)}</td>"
            f"<td>{_format_seconds(soldr.archive_seconds if soldr else None)}</td>"
            f"<td>{_format_seconds(soldr.restore_seconds if soldr else None)}</td>"
            f"<td>{_format_seconds(soldr.restored_warm_seconds if soldr else None)}</td>"
            f"<td>{_format_bytes(base.archive_bytes if base else None)}</td>"
            f"<td>{_format_seconds(base.archive_seconds if base else None)}</td>"
            f"<td>{_format_seconds(base.restore_seconds if base else None)}</td>"
            f"<td>{_format_seconds(base.restored_warm_seconds if base else None)}</td>"
            "</tr>"
        )
    return f"""
      <h2>Cross-job restore</h2>
      <p class="meta">
        Opt-in measurement (workflow_dispatch input
        <code>include_restore_phase=true</code>). Snapshots the backend's
        cache to a <code>tar.gz</code>, wipes the workspace, untars,
        applies the mutation, and runs cargo again. Local untar is a
        <strong>lower bound</strong> on GHA cache restore (no network
        round-trip); the size + restore-time pair extrapolates the actual
        CI cost. Tracking under
        <a href="https://github.com/zackees/soldr/issues/639">soldr#639</a>.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Profile</th>
              <th>Change</th>
              <th>soldr archive</th>
              <th>soldr tar</th>
              <th>soldr untar</th>
              <th>soldr warm</th>
              <th>target-cache archive</th>
              <th>target-cache tar</th>
              <th>target-cache untar</th>
              <th>target-cache warm</th>
            </tr>
          </thead>
          <tbody>
            {chr(10).join(table_rows)}
          </tbody>
        </table>
      </div>
"""


def _has_cross_pr_metrics(result: BenchmarkResult | None) -> bool:
    if result is None:
        return False
    return (
        result.cross_pr_seed_seconds is not None
        or result.cross_pr_build_seconds is not None
    )


def _cross_pr_rows(
    report: BenchmarkReport,
) -> list[MetricComparison]:
    """Yield (row, soldr_result, baseline_result) when cross-PR data exists (Issue #650)."""
    base_competitor_id = report.site.base_competitor
    out: list[MetricComparison] = []
    for row in report.comparisons:
        soldr = row.competitor("soldr")
        base = row.competitor(base_competitor_id)
        if _has_cross_pr_metrics(soldr) or _has_cross_pr_metrics(base):
            out.append(MetricComparison(row, soldr, base))
    return out


def _build_cross_pr_section(report: BenchmarkReport) -> str:
    rows = _cross_pr_rows(report)
    if not rows:
        return ""
    table_rows: list[str] = []
    for pair in rows:
        row, soldr, base = pair.row, pair.soldr, pair.base
        s_seed = soldr.cross_pr_seed_seconds if soldr else None
        s_build = soldr.cross_pr_build_seconds if soldr else None
        b_seed = base.cross_pr_seed_seconds if base else None
        b_build = base.cross_pr_build_seconds if base else None
        speedup = (
            f"{b_build / s_build:.2f}x"
            if s_build is not None
            and b_build is not None
            and s_build > 0
            and b_build > 0
            else "n/a"
        )
        table_rows.append(
            "<tr>"
            f"<td>{escape(row.profile_label)}</td>"
            f"<td>{escape(row.mutation_label)}</td>"
            f"<td>{_format_seconds(s_seed)}</td>"
            f"<td>{_format_seconds(s_build)}</td>"
            f"<td>{_format_seconds(b_seed)}</td>"
            f"<td>{_format_seconds(b_build)}</td>"
            f"<td>{escape(speedup)}</td>"
            "</tr>"
        )
    return f"""
      <h2>Cross-PR cache sharing</h2>
      <p class="meta">
        Opt-in measurement (workflow_dispatch input
        <code>include_cross_pr=true</code>). Seeds the backend's cache
        with mutation A applied (touch
        <code>crates/soldr-cli/src/fetch/github.rs</code>), switches to
        mutation B (touch <code>crates/soldr-cli/src/core/git.rs</code>,
        a deep module in a different subtree), wipes <code>target/</code>
        so cargo invokes rustc per unit, and times the rebuild. target-cache
        has no cross-PR cache share so this is effectively a cold rebuild
        for it; soldr's content-addressed cache serves hits for every
        unit whose inputs are unchanged across mutations. Tracking under
        <a href="https://github.com/zackees/soldr/issues/650">soldr#650</a>.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Profile</th>
              <th>Change</th>
              <th>soldr seed (A)</th>
              <th>soldr build (B)</th>
              <th>target-cache seed (A)</th>
              <th>target-cache build (B)</th>
              <th>soldr speedup vs target-cache</th>
            </tr>
          </thead>
          <tbody>
            {chr(10).join(table_rows)}
          </tbody>
        </table>
      </div>
"""


def _build_native_sqlite_section(report: BenchmarkReport) -> str:
    native = report.native_sqlite
    if native is None or not native.results:
        return ""
    issue_text = (
        f"issue #{native.issue}"
        if native.issue is not None
        else "native cache tracking"
    )
    return f"""
      <h2>Native SQLite</h2>
      <p class="meta">
        Report-only bundled SQLite native C benchmark for {escape(issue_text)}.
        Mode: {escape(native.mode)}.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Target</th>
              <th>Runner</th>
              <th>Policy</th>
              <th>Result</th>
              <th>Cold</th>
              <th>Seed</th>
              <th>Warm</th>
              <th>Speedup</th>
            </tr>
          </thead>
          <tbody>
            {_build_native_sqlite_table_rows(report)}
          </tbody>
        </table>
      </div>
"""


def _metadata_line(report: BenchmarkReport) -> str:
    metadata = report.metadata
    short_sha = (
        metadata.git_sha[:12] if metadata.git_sha != "unknown" else metadata.git_sha
    )
    last_executed = metadata.last_executed_at_human or metadata.generated_at_utc
    return (
        f"Last run {last_executed} | "
        f"SHA {short_sha} | "
        f"{metadata.runner_os}/{metadata.runner_arch} | "
        f"Target {metadata.target}"
    )


def _format_threshold(threshold: float | None) -> str:
    return "n/a" if threshold is None else f"{threshold:.2f}x"


def _build_html_page(report: BenchmarkReport) -> str:
    soldr_note = report.site.soldr_note or ""
    return f"""<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>{escape(report.site.title)}</title>
    <style>
      body {{
        margin: 0;
        padding: 32px 20px 40px;
        font-family: Arial, sans-serif;
        color: #202426;
        background: #f8f8f6;
      }}
      main {{
        max-width: 1080px;
        margin: 0 auto;
      }}
      h1 {{
        margin: 0 0 12px;
        font-size: 32px;
      }}
      h2 {{
        margin: 28px 0 10px;
        font-size: 22px;
      }}
      p, li {{
        line-height: 1.5;
      }}
      p {{
        margin: 0 0 12px;
      }}
      .meta {{
        color: #4e5a5f;
      }}
      .note {{
        color: #2f3d42;
        background: #eef2f3;
        border: 1px solid #d7dcdf;
        padding: 12px 14px;
      }}
      ul {{
        margin: 0;
        padding-left: 20px;
      }}
      table {{
        width: 100%;
        border-collapse: collapse;
        margin-top: 20px;
        background: #ffffff;
      }}
      th, td {{
        border: 1px solid #d7dcdf;
        padding: 10px 12px;
        text-align: left;
        font-size: 14px;
      }}
      th {{
        background: #eef2f3;
      }}
      tbody tr:nth-child(even) {{
        background: #fafcfc;
      }}
      .footer {{
        margin-top: 18px;
        color: #4e5a5f;
        font-size: 13px;
      }}
      @media (max-width: 900px) {{
        .table-wrap {{
          overflow-x: auto;
        }}
        table {{
          min-width: 880px;
        }}
      }}
    </style>
  </head>
  <body>
    <main>
      <h1>{escape(report.site.title)}</h1>
      <p>{escape(report.headline)}</p>
      <p class="meta">
        Workflow: {escape(report.workflow)} |
        Scenario: {escape(report.requested_scenario)} |
        Threshold: {_format_threshold(report.threshold_ratio)}
      </p>
      <p class="meta">{escape(_metadata_line(report))}</p>
      <p class="note">
        {escape(soldr_note)} Raw detail is published beside this page as
        <a href="latest.json">latest.json</a>.
      </p>
      <p class="note">
        <strong>What "warm" measures here:</strong> every cell runs cold &rarr;
        warm inside the same CI job, so the warm pass already has a hot
        <code>target/</code> from the cold seed. target-cache's strength
        (multi-GB <code>target/</code> restore from a prior job) and soldr's
        strength (on-demand artifact fetch from a shared
        <a href="https://github.com/zackees/zccache">zccache</a>) are
        therefore both invisible &mdash; only the per-rustc wrapper overhead
        on the few units cargo's mtime fingerprint flags as dirty is on the
        clock. Treat the headline as a same-job-seed measurement, not a
        general &ldquo;A is faster than B&rdquo; claim. Tracking under
        <a href="https://github.com/zackees/soldr/issues/633">soldr#633</a>.
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Profile</th>
              <th>Change</th>
              <th>soldr cold</th>
              <th>soldr warm</th>
              <th>soldr speedup</th>
              <th>soldr cache</th>
              <th>target-cache cold</th>
              <th>target-cache warm</th>
              <th>target-cache speedup</th>
              <th>target-cache cache</th>
              <th>soldr vs target-cache</th>
            </tr>
          </thead>
          <tbody>
            {_build_table_rows(report)}
          </tbody>
        </table>
      </div>
      {_build_restore_phase_section(report)}
      {_build_cross_pr_section(report)}
      {_build_native_sqlite_section(report)}
      <h2>Benchmarked Commands</h2>
      <ul>
        {_build_profile_command_items(report)}
      </ul>
      <p class="footer">Config: <code>{escape(report.config_path)}</code>.</p>
    </main>
  </body>
</html>
"""


def _import_pillow_module(module_name: str) -> Any:
    try:
        return importlib.import_module(module_name)
    except ImportError as exc:
        raise SystemExit(
            "Pillow is required to generate benchmark.jpg. Install it with `python -m pip install pillow`."
        ) from exc


def _load_image_font(size: int, bold: bool = False) -> Any:
    image_font = _import_pillow_module("PIL.ImageFont")
    names = (
        ["DejaVuSans-Bold.ttf", "Arial Bold.ttf"]
        if bold
        else ["DejaVuSans.ttf", "Arial.ttf"]
    )
    paths = [Path("/usr/share/fonts/truetype/dejavu") / name for name in names] + [
        Path("C:/Windows/Fonts") / name for name in names
    ]
    for path in paths:
        if path.exists():
            try:
                return image_font.truetype(str(path), size)
            except OSError:
                continue
    return image_font.load_default()


def _text_width(draw: Any, text: str, font: Any) -> int:
    left, _top, right, _bottom = draw.textbbox((0, 0), text, font=font)
    return right - left


def _truncate_text(draw: Any, text: str, font: Any, max_width: int) -> str:
    if _text_width(draw, text, font) <= max_width:
        return text
    suffix = "..."
    trimmed = text
    while trimmed and _text_width(draw, trimmed + suffix, font) > max_width:
        trimmed = trimmed[:-1]
    return (trimmed + suffix) if trimmed else suffix


def _wrap_text(
    draw: Any, text: str, font: Any, max_width: int, max_lines: int
) -> list[str]:
    words = text.split()
    lines: list[str] = []
    current = ""
    for word in words:
        candidate = word if not current else f"{current} {word}"
        if _text_width(draw, candidate, font) <= max_width:
            current = candidate
            continue
        if current:
            lines.append(current)
        current = word
        if len(lines) == max_lines:
            break
    if current and len(lines) < max_lines:
        lines.append(current)
    lines = lines[:max_lines]
    if len(lines) == max_lines and len(" ".join(lines)) < len(text):
        lines[-1] = _truncate_text(draw, lines[-1], font, max_width)
    return lines


def _base_competitor_label(report: BenchmarkReport) -> str:
    base = report.site.base_competitor
    for competitor in report.competitors:
        if competitor.id == base:
            return competitor.label
    return base


def _draw_benchmark_table(
    draw: Any,
    report: BenchmarkReport,
    table_x: int,
    table_y: int,
    table_w: int,
    table_font: Any,
    table_header_font: Any,
) -> None:
    ink = "#202426"
    border = "#d7dcdf"
    panel = "#ffffff"
    row_h = 46
    columns = [
        ("Profile", 205),
        ("Change", 220),
        ("soldr warm", 160),
        (f"{_base_competitor_label(report)} warm", 190),
        ("soldr vs base", 160),
    ]
    used_w = sum(col_width for _label, col_width in columns)
    columns[-1] = (columns[-1][0], columns[-1][1] + max(0, table_w - used_w))

    draw.rounded_rectangle(
        (table_x, table_y, table_x + table_w, table_y + row_h * 7),
        radius=8,
        fill=panel,
        outline=border,
        width=1,
    )
    draw.rectangle(
        (table_x, table_y, table_x + table_w, table_y + row_h), fill="#eef2f3"
    )

    cursor = table_x
    for label, col_w in columns:
        draw.text((cursor + 14, table_y + 13), label, fill=ink, font=table_header_font)
        cursor += col_w
        draw.line((cursor, table_y, cursor, table_y + row_h * 7), fill=border, width=1)
    draw.line(
        (table_x, table_y + row_h, table_x + table_w, table_y + row_h),
        fill=border,
        width=1,
    )

    base_id = report.site.base_competitor
    for idx, row in enumerate(report.comparisons[:6]):
        row_y = table_y + row_h * (idx + 1)
        if idx % 2 == 1:
            draw.rectangle(
                (table_x, row_y, table_x + table_w, row_y + row_h), fill="#fafcfc"
            )
        soldr = row.competitor("soldr")
        base = row.competitor(base_id)
        values = [
            row.profile_label,
            row.mutation_label,
            _format_seconds(soldr.warm_seconds if soldr else None),
            _format_seconds(base.warm_seconds if base else None),
            _format_percent(row.soldr_vs_base_warm_percent),
        ]
        cursor = table_x
        for value, (_label, col_w) in zip(values, columns):
            text = _truncate_text(draw, value, table_font, col_w - 24)
            draw.text((cursor + 14, row_y + 13), text, fill=ink, font=table_font)
            cursor += col_w
        draw.line(
            (table_x, row_y + row_h, table_x + table_w, row_y + row_h),
            fill=border,
            width=1,
        )


def _write_benchmark_image(report: BenchmarkReport, output_path: Path) -> None:
    image_mod = _import_pillow_module("PIL.Image")
    image_draw = _import_pillow_module("PIL.ImageDraw")

    width, height = 1200, 630
    image = image_mod.new("RGB", (width, height), "#f8f8f6")
    draw = image_draw.Draw(image)

    title_font = _load_image_font(48, bold=True)
    headline_font = _load_image_font(27, bold=True)
    body_font = _load_image_font(24)
    small_font = _load_image_font(19)
    table_font = _load_image_font(20)
    table_header_font = _load_image_font(20, bold=True)

    ink = "#202426"
    muted = "#4e5a5f"
    accent = "#0f766e"
    x = 52
    y = 42

    draw.text((x, y), report.site.title, fill=ink, font=title_font)
    y += 66
    for line in _wrap_text(draw, report.headline, headline_font, width - 2 * x, 2):
        draw.text((x, y), line, fill=accent, font=headline_font)
        y += 36

    y += 12
    last_executed = f"Last run {report.metadata.last_executed_at_human or report.metadata.generated_at_utc}"
    draw.text(
        (x, y),
        _truncate_text(draw, last_executed, small_font, width - 2 * x),
        fill=muted,
        font=small_font,
    )
    y += 28

    short_sha = (
        report.metadata.git_sha[:12]
        if report.metadata.git_sha != "unknown"
        else "unknown"
    )
    metadata = (
        f"Scenario {report.requested_scenario} | "
        f"Threshold {_format_threshold(report.threshold_ratio)} | "
        f"SHA {short_sha} | "
        f"{report.metadata.runner_os}/{report.metadata.runner_arch} | "
        f"Target {report.metadata.target}"
    )
    draw.text(
        (x, y),
        _truncate_text(draw, metadata, small_font, width - 2 * x),
        fill=muted,
        font=small_font,
    )
    y += 46

    _draw_benchmark_table(
        draw, report, x, y, width - 2 * x, table_font, table_header_font
    )

    footer_y = height - 70
    footer = "Full report: https://zackees.github.io/soldr/ | Raw data: latest.json"
    draw.text((x, footer_y), footer, fill=muted, font=body_font)
    image.save(output_path, "JPEG", quality=90, optimize=True)


def _write_www_bundle(report: BenchmarkReport) -> None:
    output_dir = get_env_path(EnvKey.BENCHMARK_SUMMARY_WWW_DIR)
    if output_dir is None:
        return
    output_dir.mkdir(parents=True, exist_ok=True)
    (output_dir / "index.html").write_text(_build_html_page(report), encoding="utf-8")
    (output_dir / "latest.json").write_text(
        json.dumps(report.to_dict(), indent=2) + "\n", encoding="utf-8"
    )
    _write_benchmark_image(report, output_dir / "benchmark.jpg")
    (output_dir / ".nojekyll").write_text("", encoding="utf-8")


def _build_summary_lines(report: BenchmarkReport) -> list[str]:
    lines = [
        "### Cache Benchmark Summary",
        "",
        f"- requested scenario: `{report.requested_scenario}`",
        f"- threshold ratio: `{_format_threshold(report.threshold_ratio)}`",
        f"- config: `{report.config_path}`",
        "- artifact: `cache-benchmark-summary.json`",
        "- raw detail artifact: `cache-benchmark-results.json`",
        "",
        "### Warm Comparison",
        "",
        "| profile | change | soldr warm | target-cache warm | soldr vs target-cache |",
        "| --- | --- | ---: | ---: | ---: |",
    ]

    for row in report.comparisons:
        soldr = row.competitor("soldr")
        baseline = row.competitor(report.site.base_competitor)
        lines.append(
            f"| `{row.profile_label}` | `{row.mutation_label}` | "
            f"`{_format_seconds(soldr.warm_seconds if soldr else None)}` | "
            f"`{_format_seconds(baseline.warm_seconds if baseline else None)}` | "
            f"`{_format_percent(row.soldr_vs_base_warm_percent)}` |"
        )

    native_rows = _native_sqlite_results(report)
    if native_rows:
        lines.extend(
            [
                "",
                "### Native SQLite",
                "",
                "| target | runner | policy | result | cold | seed | warm | speedup |",
                "| --- | --- | --- | --- | ---: | ---: | ---: | ---: |",
            ]
        )
        for result in native_rows:
            lines.append(
                f"| `{result.target}` | `{result.runner}` | "
                f"`{result.policy}` | `{result.result}` | "
                f"`{_format_seconds(result.cold_seconds)}` | "
                f"`{_format_seconds(result.seed_seconds)}` | "
                f"`{_format_seconds(result.warm_seconds)}` | "
                f"`{_format_ratio(result.speedup_ratio)}` |"
            )

    return lines


def _append_step_summary(report: BenchmarkReport) -> None:
    summary_path = get_env_path(EnvKey.GITHUB_STEP_SUMMARY)
    if summary_path is None:
        return
    summary_lines = _build_summary_lines(report)
    with summary_path.open("a", encoding="utf-8") as handle:
        handle.write("\n".join(summary_lines) + "\n")


def _phase1_result_label(
    mutation_by_id: Mapping[str, MutationSpec], mutation_id: str
) -> str:
    mutation = mutation_by_id.get(mutation_id)
    if mutation is None:
        return f"`{mutation_id}`"
    return f"{mutation.label} (`{mutation.path}`)"


def _phase1_issue_target(phase1: Phase1Config) -> str:
    return (
        f"#{phase1.issue}" if phase1.issue is not None else "the Phase 1 tracker issue"
    )


def _parse_phase1_payload(phase1: Phase1Config, raw: object) -> Phase1Payload:
    if not isinstance(raw, Mapping):
        raise ValueError("phase 1 input must be a JSON object")
    rows: list[Phase1ResultRow] = []
    for item in raw["results"]:
        status_text = str(item.get("result", JobResultStatus.SUCCESS.value))
        rows.append(
            Phase1ResultRow(
                mutation=str(item["mutation"]),
                status_text=status_text,
                status=JobResultStatus.parse(status_text),
                cold_seconds=_read_float(item.get("cold_seconds")),
                warm_seconds=_read_float(item.get("warm_seconds")),
                saved_seconds=_read_float(item.get("saved_seconds")),
                speedup_ratio=_read_float(item.get("speedup_ratio")),
                cache_hit=_read_bool(item.get("cache_hit")),
                cache_hit_detail=str(item.get("cache_hit_detail") or "n/a"),
            )
        )
    return Phase1Payload(
        runner=str(raw.get("runner") or phase1.runner),
        target=str(raw.get("target") or phase1.target),
        threshold_ratio=float(
            raw.get("threshold_ratio") or phase1.default_threshold_ratio
        ),
        cache_backend=str(raw["cache_backend"]),
        scenario=str(raw["scenario"]),
        results=tuple(rows),
    )


def _build_phase1_issue_comment_lines(
    config: BenchmarkConfig, payload: Phase1Payload
) -> list[str]:
    mutation_by_id = _mutation_by_id(config)
    issue_comment_lines = [
        "### Phase 1 benchmark results",
        "",
        "- workflow: `cache-benchmark.yml`",
        f"- cache backend under test: `{payload.cache_backend}`",
        f"- threshold used: `{payload.threshold_ratio:.2f}x`",
        f"- runner: `{payload.runner}`",
        f"- target: `{payload.target}`",
        "",
    ]

    for row in payload.results:
        if row.status is JobResultStatus.SKIPPED:
            continue
        label = _phase1_result_label(mutation_by_id, row.mutation)
        summary_line = f"- {label}: job result `{row.status_text}`"
        if row.status is JobResultStatus.SUCCESS:
            summary_line = (
                f"- {label}: cold `{_format_seconds(row.cold_seconds)}`, "
                f"warm `{_format_seconds(row.warm_seconds)}`, "
                f"saved `{_format_seconds(row.saved_seconds)}`, "
                f"speedup `{_format_ratio(row.speedup_ratio)}`, "
                f"cache hit `{_format_bool(row.cache_hit)}`"
            )
        issue_comment_lines.extend(
            [summary_line, f"  cache detail: `{row.cache_hit_detail}`"]
        )

    issue_comment_lines.extend(
        [
            "",
            "Timing artifacts are attached for each seed, cold, and warm child job as `cache-benchmark-<backend>-<mutation>-<stage>-timings`.",
        ]
    )
    return issue_comment_lines


def _build_phase1_workflow_detail_lines(
    config: BenchmarkConfig, payload: Phase1Payload
) -> list[str]:
    mutation_by_id = _mutation_by_id(config)
    detail_lines: list[str] = []

    for row in payload.results:
        if row.status is JobResultStatus.SKIPPED:
            continue
        label = _phase1_result_label(mutation_by_id, row.mutation)
        detail_lines.extend(
            [
                f"#### {label}",
                "",
                f"- job result: `{row.status_text}`",
                f"- cold wall seconds: `{_format_seconds(row.cold_seconds)}`",
                f"- warm wall seconds: `{_format_seconds(row.warm_seconds)}`",
                f"- seconds saved: `{_format_seconds(row.saved_seconds)}`",
                f"- speedup ratio: `{_format_ratio(row.speedup_ratio)}`",
                f"- warm cache hit: `{_format_bool(row.cache_hit)}`",
                f"- warm cache hit detail: `{row.cache_hit_detail}`",
                "",
            ]
        )

    return detail_lines


def _write_phase1_issue_comment(lines: list[str]) -> str | None:
    issue_comment_path = get_env_nonempty(EnvKey.BENCHMARK_PHASE1_ISSUE_COMMENT_PATH)
    if not issue_comment_path:
        return None
    output_path = Path(issue_comment_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return issue_comment_path


def _build_phase1_summary_lines(
    config: BenchmarkConfig, phase1: Phase1Config, payload: Phase1Payload
) -> list[str]:
    command = _format_command(phase1.command, payload.target)
    issue_comment_lines = _build_phase1_issue_comment_lines(config, payload)
    issue_target = _phase1_issue_target(phase1)
    issue_comment_path = _write_phase1_issue_comment(issue_comment_lines)
    workflow_summary = [
        "### Cache Benchmark Summary",
        "",
        f"- cache backend: `{payload.cache_backend}`",
        f"- requested scenario: `{payload.scenario}`",
        f"- required ratio: `{payload.threshold_ratio:.2f}x`",
        f"- runner: `{payload.runner}`",
        f"- target: `{payload.target}`",
        f"- measured command: `{command}`",
        "",
    ]
    workflow_summary.extend(_build_phase1_workflow_detail_lines(config, payload))
    if issue_comment_path:
        workflow_summary.extend(
            [
                "### Issue Comment Artifact",
                "",
                f"- markdown artifact: `{issue_comment_path}`",
                "",
            ]
        )

    return workflow_summary + [
        "### Issue Comment Draft",
        "",
        "```markdown",
        *issue_comment_lines,
        "```",
        "",
        f"Copy this block into issue {issue_target}.",
    ]


def _append_phase1_step_summary(config: BenchmarkConfig) -> None:
    phase1 = config.phase1
    if phase1 is None:
        raise ValueError("phase1 configuration section is required for phase1-summary")
    input_path = require_env_path(EnvKey.BENCHMARK_PHASE1_INPUT_JSON)
    raw_payload = json.loads(input_path.read_text(encoding="utf-8"))
    summary_path = get_env_path(EnvKey.GITHUB_STEP_SUMMARY)
    if summary_path is None:
        return
    payload = _parse_phase1_payload(phase1, raw_payload)
    summary_lines = _build_phase1_summary_lines(config, phase1, payload)
    with summary_path.open("a", encoding="utf-8") as handle:
        handle.write("\n".join(summary_lines) + "\n")


def main() -> None:
    config = _load_config()
    mode = ReportMode.parse(get_env_nonempty(EnvKey.BENCHMARK_REPORT_MODE))
    if mode is ReportMode.PHASE1_SUMMARY:
        _append_phase1_step_summary(config)
        return
    results = _parse_results(config)
    report = _build_report(config, results.measurements, results.native_sqlite)
    _write_json_report(report)
    _write_www_bundle(report)
    _append_step_summary(report)


if __name__ == "__main__":
    main()
