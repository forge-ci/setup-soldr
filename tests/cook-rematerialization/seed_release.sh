#!/usr/bin/env bash
set -euo pipefail

fixture=/repo/_vender/soldr/tests/fixtures/cook-rematerialization
workspace=/workspace
# Only archives cross this boundary. Keep Soldr enabled on both sides.
# shellcheck source=tests/cook-rematerialization/wipe_caches.sh
. /repo/tests/cook-rematerialization/wipe_caches.sh
rm -rf "$workspace" /artifact/*
wipe_all_caches
mkdir -p "$workspace" /artifact "$CARGO_HOME" "$ZCCACHE_CACHE_DIR"
assert_caches_empty
cp -a "$fixture/." "$workspace/"
python3 /repo/scripts/repair-yanked-chacha20-lock.py "$workspace/Cargo.lock"
cd "$workspace"

started_ns="$(date +%s%N)"
soldr cook --release
finished_ns="$(date +%s%N)"
seed_ms="$(( (finished_ns - started_ns) / 1000000 ))"
printf '%s\n' "$seed_ms" > /artifact/seed-ms.txt

test -n "$(find target/release/build -type f -name 'build-script-build*' -print -quit)"
soldr save --cache-dir target --workspace "$workspace" --out /artifact/cook.tar.zst --zstd-level 1 --json
soldr save --cache-dir "$CARGO_HOME/registry" --out /artifact/cargo-registry.tar.zst --zstd-level 1 --json
test -s /artifact/cook.tar.zst
test -s /artifact/cargo-registry.tar.zst
