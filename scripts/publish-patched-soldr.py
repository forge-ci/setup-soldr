#!/usr/bin/env -S uv run --no-project python
"""Repack, publish and pin a patched soldr (setup-soldr#773, gh-runner#932).

    scripts/publish-patched-soldr.py --commit <40-hex soldr sha> --built DIR [--publish]

DIR holds one freshly built soldr per target (build each with
scripts/build-patched-soldr.sh), `DIR/<target>/soldr[.exe]`,
compiled from forge-ci/soldr at --commit with
`SOLDR_VERSION_SUFFIX=patch.<sha12> SOLDR_BUILD_COMMIT=<sha>` (and without
`SOLDR_RELEASE_CI`, which refuses a suffix). For every target found, the script

1. downloads the official release archive for --base (default: the current
   DEFAULT_SOLDR_VERSION) and swaps in the built soldr, soldr-daemon and an
   updated manifest.json (version, commit, sha256s); crgx and cargo-chef are
   the release's own;
2. writes `soldr-v<base>-patch.<sha12>-<target>.tar.zst` to --out;
3. with --publish, creates the pre-release `v<base>+patch.<sha12>` on
   forge-ci/soldr with every archive plus a SHA256SUMS file;
4. rewrites PATCHED_SOLDR in src/lib/patched-soldr.ts so the action pins
   exactly those bytes. Then: `npm run build`, test, PR, release.

A target with no build keeps the plain release. Nothing here is a new
workflow; run it on a trusted machine.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict

ROOT = Path(__file__).resolve().parent.parent
TS = ROOT / "src/lib/patched-soldr.ts"
DEFAULT_TS = ROOT / "src/lib/default-soldr-version.ts"
REPO = "forge-ci/soldr"
SHA_RE = re.compile(r"[0-9a-f]{40}")
TARGETS = (
    "x86_64-unknown-linux-gnu",
    "aarch64-unknown-linux-gnu",
    "x86_64-unknown-linux-musl",
    "aarch64-unknown-linux-musl",
    "x86_64-apple-darwin",
    "aarch64-apple-darwin",
    "x86_64-pc-windows-msvc",
    "aarch64-pc-windows-msvc",
)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def run(*cmd: str, **kw) -> subprocess.CompletedProcess:
    print("+", shlex.join(cmd), flush=True)
    return subprocess.run(cmd, check=True, **kw)


def default_base() -> str:
    m = re.search(r'DEFAULT_SOLDR_VERSION = "([^"]+)"', DEFAULT_TS.read_text())
    if not m:
        raise SystemExit("cannot read DEFAULT_SOLDR_VERSION")
    return m.group(1)


@dataclass(frozen=True, order=True)
class ReleaseAsset:
    name: str
    sha256: str


def repack(
    target: str, built: Path, base: str, version: str, commit: str, out: Path
) -> ReleaseAsset:
    exe = ".exe" if "windows" in target else ""
    version_core = version.split("+", 1)[0]
    name = f"soldr-v{version_core}-patch.{commit[:12]}-{target}.tar.zst"
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        official = f"soldr-v{base}-{target}.tar.zst"
        run(
            "gh",
            "release",
            "download",
            f"v{base}",
            "-R",
            REPO,
            "-p",
            official,
            "-D",
            tmp,
        )
        tree = tmp_path / "tree"
        tree.mkdir()
        run("tar", "--zstd", "-xf", str(tmp_path / official), "-C", str(tree))
        digest = sha256(built)
        for stale in tree.glob("*.pdb"):
            stale.unlink()
        for bin_name in (f"soldr{exe}", f"soldr-daemon{exe}"):
            shutil.copyfile(built, tree / bin_name)
            (tree / bin_name).chmod(0o755)
        manifest_path = tree / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        soldr = manifest["soldr"]
        soldr["version"] = f"v{version}"
        soldr["sha256"] = digest
        soldr["commit_sha"] = commit
        soldr["debug_info"] = []
        for sidecar in soldr.get("sidecars", []):
            sidecar["sha256"] = digest
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
        archive = out / name
        members = sorted(p.name for p in tree.iterdir())
        run("tar", "--zstd", "-cf", str(archive), "-C", str(tree), *members)
    return ReleaseAsset(name, sha256(archive))


def render_ts(
    base: str, version: str, tag: str, assets: dict[str, ReleaseAsset]
) -> str:
    rows = "".join(
        f'    "{t}": {{ name: "{asset.name}", sha256: "{asset.sha256}" }},\n'
        for t, asset in sorted(assets.items())
    )
    return (
        "export const PATCHED_SOLDR: PatchedSoldr | null = {\n"
        f'  base: "{base}",\n'
        f'  version: "{version}",\n'
        f'  repo: "{REPO}",\n'
        f'  tag: "{tag}",\n'
        "  assets: {\n" + rows + "  },\n};\n"
    )


class PatchSummary(TypedDict):
    version: str
    tag: str
    assets: dict[str, list[str]]


def main() -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument(
        "--commit", required=True, help="full soldr commit the binaries were built from"
    )
    ap.add_argument(
        "--built", required=True, type=Path, help="DIR/<target>/soldr[.exe]"
    )
    ap.add_argument(
        "--base",
        default=None,
        help="release this replaces (default: DEFAULT_SOLDR_VERSION)",
    )
    ap.add_argument(
        "--version-base",
        default=None,
        help="Cargo version core stamped in the built binary (default: --base)",
    )
    ap.add_argument("--notes", default=None, help="GitHub pre-release notes")
    ap.add_argument("--out", type=Path, default=Path("patched-out"))
    ap.add_argument(
        "--publish", action="store_true", help="create the GitHub pre-release"
    )
    args = ap.parse_args()
    if not SHA_RE.fullmatch(args.commit):
        raise SystemExit("--commit must be a full 40-hex sha")
    base = args.base or default_base()
    version_base = args.version_base or base
    version = f"{version_base}+patch.{args.commit[:12]}"
    tag = f"v{version}"
    args.out.mkdir(parents=True, exist_ok=True)

    assets: dict[str, ReleaseAsset] = {}
    for target in TARGETS:
        exe = ".exe" if "windows" in target else ""
        built = args.built / target / f"soldr{exe}"
        if built.is_file():
            assets[target] = repack(target, built, base, version, args.commit, args.out)
    if not assets:
        raise SystemExit(f"no built soldr found under {args.built}/<target>/")
    sums = args.out / f"soldr-{tag.replace('+', '-')}-SHA256SUMS.txt"
    sums.write_text(
        "".join(f"{asset.sha256}  {asset.name}\n" for asset in sorted(assets.values()))
    )

    if args.publish:
        files = [str(args.out / asset.name) for asset in assets.values()] + [str(sums)]
        notes = args.notes or (
            f"Patched soldr main {args.commit}. Reports `{version}`; installed by "
            "setup-soldr's built-in pin (setup-soldr#773). Not a release: never latest, no PyPI or npm."
        )
        run(
            "gh",
            "release",
            "create",
            tag,
            *files,
            "-R",
            REPO,
            "--prerelease",
            "--target",
            args.commit,
            "--title",
            f"soldr {version} (patched main, not a release)",
            "--notes",
            notes,
        )

    body = TS.read_text()
    new = render_ts(base, version, tag, assets)
    body = re.sub(
        r"export const PATCHED_SOLDR: PatchedSoldr \| null = (?:null;|\{.*?\n\};)\n",
        lambda _: new,
        body,
        flags=re.S,
    )
    TS.write_text(body)
    # Preserve the existing target -> [name, digest] JSON contract.
    wire = {target: [asset.name, asset.sha256] for target, asset in assets.items()}
    print(json.dumps(PatchSummary(version=version, tag=tag, assets=wire), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
