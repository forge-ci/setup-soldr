#!/usr/bin/env bash
set -euo pipefail

fixture=/repo/_vender/soldr/tests/fixtures/cook-rematerialization
workspace=/workspace
# Only archives cross this boundary. Keep Soldr enabled on both sides.
# shellcheck source=tests/cook-rematerialization/wipe_caches.sh
. /repo/tests/cook-rematerialization/wipe_caches.sh
rm -rf "$workspace"
wipe_all_caches
mkdir -p "$workspace" /artifact "$CARGO_HOME" "$ZCCACHE_CACHE_DIR"
assert_caches_empty
cp -a "$fixture/." "$workspace/"
python3 /repo/scripts/repair-yanked-chacha20-lock.py "$workspace/Cargo.lock"
cd "$workspace"

soldr hydrate --archive /artifact/cargo-registry.tar.zst --cache-dir "$CARGO_HOME/registry" --json
soldr hydrate --archive /artifact/cook.tar.zst --cache-dir target --workspace "$workspace" --json
test -n "$(find target/release/build -type f -name 'build-script-build*' -print -quit)"

started_ns="$(date +%s%N)"
soldr cargo build --release --locked -vv \
  --message-format=json-render-diagnostics \
  > /artifact/warm-messages.jsonl \
  2> /artifact/warm-stderr.log
finished_ns="$(date +%s%N)"
warm_ms="$(( (finished_ns - started_ns) / 1000000 ))"
printf '%s\n' "$warm_ms" > /artifact/warm-ms.txt
printf '%s\n' "$warm_ms" >> /artifact/warm-samples.txt
test "$(target/release/cook-rematerialization-fixture)" = '{"value":42}'
python3 /repo/tests/cook-rematerialization/assert_warm.py \
  /artifact/warm-messages.jsonl \
  /artifact/warm-stderr.log \
  /artifact/seed-ms.txt \
  /artifact/warm-ms.txt \
  /artifact/warm-samples.txt \
  /artifact/warm-report.json
