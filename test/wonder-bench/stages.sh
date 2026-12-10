#!/bin/bash
# stages.sh TAG ARMS STAGES (on the bench box, in its wonder directory): the stages of the Wonder-style bench, each under its own flock turn so the lock is
# released between them. STAGES is a comma list of t1 (handlers a, b, c, one tenant, 5 rounds), t64 (64 tenants, per handler) and cold (30 spawns).
#   ./stages.sh p2 "sb:base,sb:new,workerd,celld" t1,t64,cold
set -u
cd "$(dirname "$0")"
TAG=$1 ARMS=$2 STAGES=${3:-t64,cold}
OUT=results/$TAG.jsonl
L=${BENCH_LOCK:-${HOME}/.cache/sproutboat-bench/lock}
mkdir -p results
for s in ${STAGES//,/ }; do case $s in t1|t64|cold) ;; *) echo "unknown stage: $s" >&2; exit 2 ;; esac; done
rc=0
# record a failed stage (lock timeout, bun crash, a throw) in the state file so FINISHED never hides it
fail() { rc=$2; echo "FAILED $1 rc=$2" >> "results/$TAG.state"; }
if [[ $STAGES == *t1* ]]; then flock -w 14400 "$L" bun wonder-bench.ts --base . --arm "$ARMS" --handlers a,b,c --tenants 1 --rounds 5 --out "$OUT" > /dev/null 2> "results/$TAG.err1" || fail t1 $?; fi
if [[ $STAGES == *t64* ]]; then for h in a b c; do
  flock -w 14400 "$L" bun wonder-bench.ts --base . --arm "$ARMS" --handlers $h --tenants 64 --rounds 5 --memory-max 5G --out "$OUT" > /dev/null 2> "results/$TAG.err64$h" || fail "t64-$h" $?
done; fi
if [[ $STAGES == *cold* ]]; then flock -w 14400 "$L" bun wonder-bench.ts --base . --arm "$ARMS" --cold 30 --out "$OUT" > /dev/null 2> "results/$TAG.errcold" || fail cold $?; fi
echo "FINISHED rc=$rc" >> "results/$TAG.state"
exit $rc
