"""Verify the serialized comparison report, including missing competitors."""

import importlib
from pathlib import Path

from pytest import MonkeyPatch

ROOT = Path(__file__).resolve().parents[1]


def test_report_preserves_native_and_missing_competitors(
    tmp_path: Path, monkeypatch: MonkeyPatch
) -> None:
    monkeypatch.syspath_prepend(str(ROOT / ".github" / "scripts"))
    report = importlib.import_module("comparison_report")
    source = tmp_path / "results.json"
    source.write_text(
        """{
          "results": [{"competitor":"soldr","profile":"release","mutation":"soldr-cli",
                       "cold_seconds":8,"warm_seconds":4,"archive_seconds":1,
                       "cross_pr_seed_seconds":4,"cross_pr_build_seconds":2}],
          "native_sqlite": {"results": [{"target":"x86_64-unknown-linux-gnu",
            "zccache_stats":{"after_seed":"cold","after_warm":"warm"}}]}
        }""",
        encoding="utf-8",
    )
    monkeypatch.setenv("BENCHMARK_CONFIG_PATH", str(ROOT / "comparison.toml"))
    monkeypatch.setenv("BENCHMARK_INPUT_JSON", str(source))
    monkeypatch.setenv("SCENARIO", "test")
    monkeypatch.setenv("THRESHOLD_RATIO", "10")
    config = report._load_config()
    results = report._parse_results(config)
    model = report._build_report(config, results.measurements, results.native_sqlite)
    payload = model.to_dict()
    assert (
        payload["native_sqlite"]["results"][0]["zccache_stats"]["after_warm"] == "warm"
    )
    assert payload["comparisons"][0]["competitors"]["target-cache"] is None
    assert payload["comparisons"][0]["competitors"]["soldr"]["warm_seconds"] == 4
    assert report._restore_phase_rows(model)[0].base is None
    assert report._cross_pr_rows(model)[0].soldr.cross_pr_build_seconds == 2
