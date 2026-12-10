#!/bin/bash
# Plan 018's Bun smokes on the bench host, run by the qualification run from the folder the generation (runtime/) and the apps were copied to.
#   bash do-eviction-smokes.sh TIER     TIER host: the host side only (the generation has the live prelude); prelude or porffor: the eviction cases too
# Prints "  NAME passed/total" per smoke and exits 1 when any failed. Each smoke prints {checks, passed, total} as its last line.
BUN=${SB_BUN:-~/.local/share/sproutboat-bench/tools/bun}
tier=${1:-host}
status=0
run() { # NAME APP.so...
  local n=$1; shift
  # A wrong name must fail the tier: bun's "Module not found" leaves no JSON, and a jq that cannot parse it exits 0 (1.6) or not, so neither
  # the file check nor the shape check may be left to the last line alone (review 141 W1: do-pinned-slow-tick vs ...-smoke passed as " /").
  [ -f "$n.ts" ] || { echo "  $n MISSING"; status=1; return; }
  $BUN "$n.ts" runtime "$@" > "$n.log" 2>&1
  local r; r=$(tail -1 "$n.log" | jq -r '"\(.passed) \(.total)"' 2>/dev/null)
  case $r in
    [0-9]*" "[0-9]*) ;;
    *) echo "  $n NO RESULT (last line: $(tail -1 "$n.log" | head -c 120))"; status=1; return ;;
  esac
  echo "  $n ${r% *}/${r#* }"
  [ "${r% *}" = "${r#* }" ] && [ "${r#* }" != "0" ] || { status=1; grep ^FAIL "$n.log" | head -3; }
}
if [ "$tier" = host ]; then
  run ws-hibernate ws-hib-app.so
else
  run ws-hibernate ws-hib-app.so ws-hib-evict-app.so ws-hib-1122-app.so  # 2026-11-01, plus the LazyRoom case at 2026-11-22
  run do-evict-smoke soak-org-evict-app.so
  # A pinned object with no timers: capped like app-copies-smoke, as every daemon on the bench host is (review 141 F4).
  SB_CAP_MEM=768M SB_CAP_CPU=100% run do-pinned-slow-tick-smoke ws-hib-evict-app.so
fi
run do-limits-smoke limits-app.so
exit $status
