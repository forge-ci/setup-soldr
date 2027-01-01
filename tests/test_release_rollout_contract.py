from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]


def test_rollout_contract_workflow_covers_main_pr_and_manual_runs() -> None:
    workflow = (REPO_ROOT / ".github/workflows/setup-soldr-contract.yml").read_text(
        encoding="utf-8"
    )

    assert "name: Setup Soldr Contract" in workflow
    assert "workflow_dispatch:" in workflow
    assert "push:" in workflow
    assert "pull_request:" in workflow
    assert "merge_group:" in workflow
    # The required `CI summary` lives here: a path filter would leave PRs on
    # unlisted paths without the check and wedge the merge queue.
    import yaml

    triggers = yaml.safe_load(workflow)[True]  # PyYAML reads `on:` as True
    for event, spec in triggers.items():
        assert not (spec if isinstance(spec, dict) else {}).get("paths"), event
        assert not (spec if isinstance(spec, dict) else {}).get("paths-ignore"), event


def test_rollout_contract_workflow_builds_and_tests_the_js_action() -> None:
    workflow = (REPO_ROOT / ".github/workflows/setup-soldr-contract.yml").read_text(
        encoding="utf-8"
    )

    assert "actions/setup-node@" in workflow
    # Node 24 matches the GitHub Actions runtime declared by action.yml and
    # still supports --experimental-strip-types for the TypeScript test files.
    assert "node-version: 24" in workflow
    assert "npm ci" in workflow
    assert "npm test" in workflow
    assert "node ci/js-static.mjs" in workflow
    assert "skip_tests" not in workflow

    static_checks = (REPO_ROOT / "ci/js-static.mjs").read_text(encoding="utf-8")
    assert 'run(npm, ["run", "typecheck"], build)' in static_checks
    assert 'run(npm, ["run", "build"], build)' in static_checks
    assert '"dist/main.js"' in static_checks
    assert '"dist/post.js"' in static_checks


def test_rollout_contract_workflow_runs_remaining_python_contract_tests() -> None:
    workflow = (REPO_ROOT / ".github/workflows/setup-soldr-contract.yml").read_text(
        encoding="utf-8"
    )

    assert "python -m pytest" in workflow
    assert "tests/test_action_target_cache_wiring.py" in workflow
    assert "tests/test_cook_rematerialization_workflow.py" in workflow
    assert "tests/test_rust_ci_workflow.py" in workflow
    assert "tests/test_release_rollout_contract.py" in workflow
    assert "tests/test_v0_promotion_evidence.py" in workflow


def test_default_release_readiness_is_part_of_the_contract() -> None:
    workflow = (REPO_ROOT / ".github/workflows/setup-soldr-contract.yml").read_text(
        encoding="utf-8"
    )

    assert "Default Release Readiness" in workflow
    assert "node ci/js-static.mjs --release-readiness" in workflow

    readiness = (REPO_ROOT / "scripts/check-default-release-readiness.mjs").read_text(
        encoding="utf-8"
    )
    assert "https://pypi.org/pypi/soldr/" in readiness
    # The cargo-chef catalogue goes through the shared toolchain origin
    # resolver (redirect manifest + built-in mirrors), never a pinned origin.
    assert "../src/lib/soldr-toolchain-origins.cjs" in readiness
    assert 'fetchToolchainJson("cargo-chef/manifest.json"' in readiness
    assert "github.io/soldr-toolchain" not in readiness
    assert "digests?.sha256" in readiness
    assert "missingSupport" in readiness
    assert "PyPI wheel fallbacks" in readiness


def test_toolchain_origin_resolver_carries_the_redirect_contract() -> None:
    resolver = (REPO_ROOT / "src/lib/soldr-toolchain-origins.cjs").read_text(
        encoding="utf-8"
    )

    assert '"https://forge-ci.github.io/soldr-redirect.v1.json"' in resolver
    forge = resolver.index('"https://forge-ci.github.io/soldr-toolchain"')
    zackees = resolver.index('"https://zackees.github.io/soldr-toolchain"')
    assert forge < zackees, "built-in list must try the forge-ci mirror before zackees"
    for env_name in (
        "SOLDR_TOOLCHAIN_ORIGIN",
        "SOLDR_TOOLCHAIN_REDIRECT",
        "SOLDR_TOOLCHAIN_REDIRECT_URL",
        "SOLDR_TOOLCHAIN_CATALOGUE_URL",
        "SOLDR_TOOLCHAIN_CATALOGUE_V2_URL",
    ):
        assert f'"{env_name}"' in resolver

    for consumer in (
        "src/lib/ensure-soldr.ts",
        "scripts/check-default-release-readiness.mjs",
    ):
        source = (REPO_ROOT / consumer).read_text(encoding="utf-8")
        assert "soldr-toolchain-origins.cjs" in source, consumer
        assert "github.io/soldr-toolchain" not in source, consumer


def test_install_smoke_runs_every_platform_that_uses_the_default_wheel_fallback() -> (
    None
):
    import yaml

    workflow_path = REPO_ROOT / ".github/workflows/setup-soldr-contract.yml"
    workflow = workflow_path.read_text(encoding="utf-8")

    for runner in (
        "ubuntu-24.04",
        "ubuntu-24.04-arm",
        "macos-15-intel",
        "windows-11-arm",
    ):
        assert f'"{runner}"' in workflow
    parsed = yaml.safe_load(workflow)
    smoke_runs_on = str(parsed["jobs"]["wheel-fallback-smoke"]["runs-on"])
    assert "matrix.runner == 'ubuntu-24.04'" in smoke_runs_on
    assert (
        "fromJSON(needs.pool-status.outputs.priority || vars.FORGE_POOL_LABELS)"
        in smoke_runs_on
    )
    assert "|| matrix.runner" in smoke_runs_on
    assert "cargo-chef 0.1.73" in workflow
    assert "soldr-daemon --help" in workflow


def test_v0_promotion_is_manual_and_repeats_the_gates() -> None:
    workflow = (REPO_ROOT / ".github/workflows/update-v0-tag.yml").read_text(
        encoding="utf-8"
    )

    assert "workflow_run:" not in workflow
    assert "workflow_dispatch:" in workflow
    assert "canary_run_id:" in workflow
    assert "default: true" in workflow
    assert "python3 scripts/verify-v0-promotion.py" in workflow
    assert "node scripts/check-default-release-readiness.mjs" in workflow
    assert "uses: ./" in workflow
    assert 'git push --force-with-lease="refs/tags/v0:${old_ref}"' in workflow
