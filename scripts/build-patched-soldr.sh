#!/usr/bin/env bash
# Build one patched soldr target for scripts/publish-patched-soldr.py
# (setup-soldr#773, gh-runner#932).
#
#   scripts/build-patched-soldr.sh <soldr-checkout> <driver-soldr> <target> <out-dir>
#
# <soldr-checkout>  forge-ci/soldr at the commit to patch-release (submodules
#                   initialised); its HEAD is the commit stamped into the build.
# <driver-soldr>    a soldr that is itself free of the admission stall (the
#                   previous patched build, or a fixed release) -- it drives
#                   `soldr build`, it is not what gets published.
# <target>          e.g. x86_64-unknown-linux-gnu, aarch64-apple-darwin,
#                   x86_64-pc-windows-msvc (every target cross-builds on Linux).
# <out-dir>         receives <out-dir>/<target>/soldr[.exe], the layout
#                   publish-patched-soldr.py --built expects.
#
# SOLDR_VERSION_SUFFIX stamps `<base>+patch.<sha12>` into `soldr --version`.
# soldr refuses a suffix when SOLDR_RELEASE_CI=1, so this is deliberately not
# the official release recipe (thin LTO off, 16 codegen units: faster, larger).
# ELF outputs are stripped; PE symbols live in a separate .pdb; Mach-O is left
# alone because stripping can invalidate the linker's ad-hoc signature, which
# arm64 macOS requires.
set -euo pipefail

if [[ $# -ne 4 ]]; then
  sed -n '2,20p' "$0" >&2
  exit 2
fi
checkout=$(cd "$1" && pwd)
driver=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
target=$3
out=$4

commit=$(git -C "$checkout" rev-parse HEAD)
export SOLDR_VERSION_SUFFIX="patch.${commit:0:12}"
export SOLDR_BUILD_COMMIT="$commit"
export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-8}" SOLDR_JOBS="${SOLDR_JOBS:-8}"
unset SOLDR_RELEASE_CI RUSTC_WRAPPER
case "$target" in
  *-apple-darwin) export CARGO_PROFILE_RELEASE_SPLIT_DEBUGINFO=packed ;;
esac

(cd "$checkout" && "$driver" --no-cache build --release --target "$target" \
  --package soldr-cli --features tokio-console --bin soldr)

exe=soldr
[[ $target == *-windows-* ]] && exe=soldr.exe
mkdir -p "$out/$target"
cp "$checkout/target/$target/release/$exe" "$out/$target/$exe"
case "$target" in
  *-apple-darwin | *-windows-*) ;;
  *) "${LLVM_STRIP:-strip}" "$out/$target/$exe" ;;
esac
ls -la "$out/$target/$exe"
