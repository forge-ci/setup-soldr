"""JSON records emitted by the cache comparison report."""

from typing import NotRequired, TypedDict


class CompetitorFields(TypedDict):
    label: str
    backend: str
    show: NotRequired[bool]


class Competitor(CompetitorFields):
    id: str


class Mutation(TypedDict):
    id: str
    label: str
    path: str


class Policies(TypedDict, total=False):
    enabled: str
    disabled: str
    control: str


class Target(TypedDict):
    target: str
    runner: str
    os: str
    arch: str


class CacheStats(TypedDict, total=False):
    after_seed: str
    after_warm: str


class Metrics(TypedDict):
    speedup_ratio: str
    soldr_vs_base_warm_percent: str


class Measurement(TypedDict):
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


class NativeMeasurement(TypedDict):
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
    zccache_stats: CacheStats


class Comparison(TypedDict):
    profile: str
    profile_label: str
    mutation: str
    mutation_label: str
    competitors: dict[str, Measurement | None]
    soldr_vs_base_warm_percent: float | None


class Profile(TypedDict):
    id: str
    label: str
    command: str


class Metadata(TypedDict):
    generated_at_utc: str
    last_executed_at_human: str
    git_sha: str
    github_run_id: str
    runner_os: str
    runner_arch: str
    target: str


class Site(TypedDict):
    title: str
    soldr_note: str | None
    base_competitor: str


class NativeSection(TypedDict):
    issue: int | None
    label: str
    mode: str
    fixture_manifest: str | None
    command: str | None
    policies: Policies
    targets: list[Target]
    results: list[NativeMeasurement]


class Report(TypedDict):
    workflow: str
    config_path: str
    requested_scenario: str
    threshold_ratio: float | None
    headline: str
    metadata: Metadata
    site: Site
    competitors: list[Competitor]
    profiles: list[Profile]
    mutations: list[Mutation]
    comparisons: list[Comparison]
    results: list[Measurement]
    native_sqlite: NotRequired[NativeSection]
    metric_definition: Metrics
