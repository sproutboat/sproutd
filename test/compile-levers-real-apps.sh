#!/bin/bash
# The real-apps half of the build-lever gate: the 24 real apps of test/corpus
# (21 CLI examples, hello, example and three workers-verbatim apps) linked with and without SPROUTD_LINK_SPLIT_KB, and
# every app's own smoke checks run in one native host (landlock + cgroup), which must pass the same checks both ways.
#
#   test/compile-levers-real-apps.sh GENERATION SMOKE_TS     (Linux, systemd --user; about 3 minutes)
#
# GENERATION is a built generation with a native host (out/ci/generation); SMOKE_TS is sproutboat-cli's examples/smoke.ts.
# What it does: one admission scan and one pack of test/corpus/b10-real-specs.json, then the link three times from the
# same pack (no lever; SPLIT_KB=64, which splits only example; SPLIT_KB=8, which splits every module whose unit is over
# 12 KB, 18 of 24), then `test/real-apps-smoke.ts --serve` on each candidate. Exits 1 on any failed check or if the three
# runs do not report the same set of checks. Needs no network.
set -euo pipefail
cd "$(dirname "$0")/.."
GEN=$(realpath "${1:?GENERATION}") SMOKE=$(realpath "${2:?SMOKE_TS}")
W=out/levers-real-$$; mkdir -p "$W"
trap 'rm -rf "$W" ' EXIT
bun build/a21/scan-dynamic-compatibility.ts "$GEN" test/corpus/b10-real-specs.json --slim --jobs 4 > "$W/scan.log"
SCAN=$(tail -1 "$W/scan.log" | sed -E 's/.*"output": "([^"]+)".*/\1/')
PACK=$(bun build/a21/pack-compatibility-proof.ts "$GEN" "$SCAN" | tail -1)
for v in base split64 split8; do cp -a "$PACK" "$W/pack-$v"; done
bun build/build-dynamic-apps.ts "$W/pack-base" > /dev/null
SPROUTD_LINK_SPLIT_KB=64 SPROUTD_LINK_JOBS=2 bun build/build-dynamic-apps.ts "$W/pack-split64" > /dev/null
SPROUTD_LINK_SPLIT_KB=8 SPROUTD_LINK_JOBS=2 bun build/build-dynamic-apps.ts "$W/pack-split8" > /dev/null
echo "modules differing from the single-unit build: split64 $(cd "$W" && for i in pack-base pack-split64; do (cd $i/native-host && sha256sum app-*.so | sort -k2 -V); done | sort | uniq -u | wc -l | awk '{print $1/2}'), split8 $(cd "$W" && for i in pack-base pack-split8; do (cd $i/native-host && sha256sum app-*.so | sort -k2 -V); done | sort | uniq -u | wc -l | awk '{print $1/2}')"
rc=0
for v in base split64 split8; do
  echo "== $v"
  bun test/real-apps-smoke.ts "$W/pack-$v" "$SMOKE" "$W/result-$v.json" --serve | tail -1 || rc=1
done
for v in split64 split8; do
  diff <(jq -c '.rows|map([.family,.check,.ok])|sort' "$W/result-base.json") <(jq -c '.rows|map([.family,.check,.ok])|sort' "$W/result-$v.json") > /dev/null || { echo "FAIL: $v reports different checks than base"; rc=1; }
  [ "$(jq .failed "$W/result-$v.json")" = 0 ] || { echo "FAIL: $v has failed checks"; rc=1; }
done
[ "$(jq .failed "$W/result-base.json")" = 0 ] || { echo "FAIL: base has failed checks"; rc=1; }
exit $rc
