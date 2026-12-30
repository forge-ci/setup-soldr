#!/usr/bin/env bash
# Exercise the compiler snapshot before the separate cooked-closure proof.
set -euo pipefail
# shellcheck source=tests/cook-rematerialization/wipe_caches.sh
. /repo/tests/cook-rematerialization/wipe_caches.sh

fixture=/repo/_vender/soldr/tests/fixtures/cook-rematerialization
workspace=/workspace
artifact=/artifact

# Start over with the cache. This container is a different Bosn stack with its
# own cargo-home and soldr-home volumes, but wipe anyway so the proof does not
# depend on that isolation holding.
rm -rf "$workspace"
wipe_all_caches
mkdir -p "$workspace" "$CARGO_HOME" "$ZCCACHE_CACHE_DIR"
cp -a "$fixture/." "$workspace/"
python3 /repo/scripts/repair-yanked-chacha20-lock.py "$workspace/Cargo.lock"
cd "$workspace"

# Prove the wipe actually happened before restoring over it. Without this the
# whole proof is circular: a surviving cache would produce the HITs the test
# is trying to attribute to the restored archive.
assert_caches_empty || { echo "refusing to verify against a surviving cache" >&2; exit 1; }

soldr hydrate --archive "$artifact/registry.tar.zst" --cache-dir "$CARGO_HOME/registry" --json
soldr hydrate --archive "$artifact/zccache.tar.zst" --cache-dir "${ZCCACHE_CACHE_DIR%/zccache}" --json

# Only the registry and compiler snapshot are available. Use a new target
# even if a caller provided CARGO_TARGET_DIR or the fixture included target/.
empty_target="$(mktemp -d)"
soldr cargo build --release --locked --target-dir "$empty_target" \
  --message-format=json-render-diagnostics \
  > "$artifact/compiler-messages.jsonl" \
  2> "$artifact/compiler-stderr.log"
test "$("$empty_target/release/cook-rematerialization-fixture")" = '{"value":42}'
python3 /repo/tests/cook-rematerialization/assert_cache_hits.py \
  "$artifact/compiler-messages.jsonl" \
  "$artifact/compiler-stderr.log" \
  "$artifact/compiler-report.json"

# The closure must still avoid all external rebuilds, even if the compiler
# could satisfy them from cache. Keep its target and evidence separate.
soldr hydrate --archive "$artifact/cook.tar.zst" --cache-dir target --workspace "$workspace" --json

test -n "$(find target/release/build -type f -name 'build-script-build*' -print -quit)"

started_ns="$(date +%s%N)"
soldr cargo build --release --locked --target-dir target -vv \
  --message-format=json-render-diagnostics \
  > "$artifact/warm-messages.jsonl" \
  2> "$artifact/warm-stderr.log"
finished_ns="$(date +%s%N)"
printf '%s\n' "$(( (finished_ns - started_ns) / 1000000 ))" > "$artifact/warm-ms.txt"

# The build must actually produce a working binary; a cache proof over a
# broken artifact is worthless.
test "$(target/release/cook-rematerialization-fixture)" = '{"value":42}'

python3 /repo/tests/cook-rematerialization/assert_cache_hits.py \
  "$artifact/warm-messages.jsonl" \
  "$artifact/warm-stderr.log" \
  "$artifact/warm-report.json" --closure
