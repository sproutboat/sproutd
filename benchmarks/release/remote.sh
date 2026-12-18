#!/bin/bash
# The remote side of the release benchmark: run one step on the benchmark box, or all of them.
#
#   benchmarks/release/remote.sh setup|build|compile|payload|run|summary|all
#
# The Alchemy stack copies a checkout to $SRC, runs `all` over SSH as the `bench` user, and copies $B/results back. The steps
# are idempotent enough to resume by hand after a failure: an existing generation, pack or payload is kept unless you delete it.
#
# Environment: B (working dir, default /srv/sproutd-bench), SRC (harness checkout, default /srv/sproutd), PROFILE (full|smoke),
# EXTRA (extra corpus sets, default 2), LIMIT (first N corpus programs, 0 = all), JOBS (compile jobs), STAGES (run.ts stages),
# TRIALS (optional repeat count), APP_SET (synthetic, the default, or survey). With APP_SET=survey, SURVEY_APPS (default $B/memsurvey-apps) is the prepared
# survey tree: `setup` builds it from the survey's pins (appsets/survey/prep.ts), and the compile step emits its specs and
# request table instead of the synthetic programs. SURVEY_GROUPS (comma list) and SURVEY_INCLUDE_REFUSED narrow or widen that
# selection.
#
# THREE_ARM=1 runs the same-box three-arm path: SRC is the schema 2 harness tree, BASE_SRC and CANDIDATE_SRC are the two
# committed sproutd release trees (`up.ts --base-ref/--candidate-ref`), each built and compiled with its own toolchain on
# this one box. The pinned workerd reference is shared (runs once per trial from the candidate payload) and its rows are
# copied into both complete result directories ($B/results/base and $B/results/candidate). No pin is changed between arms.
set -euo pipefail
B=${B:-/srv/sproutd-bench}
SRC=${SRC:-/srv/sproutd}
THREE_ARM=${THREE_ARM:-0}
BASE_SRC=${BASE_SRC:-}
CANDIDATE_SRC=${CANDIDATE_SRC:-}
HERE="$SRC/benchmarks/release"
PROFILE=${PROFILE:-full}
EXTRA=${EXTRA:-2}
LIMIT=${LIMIT:-0}
JOBS=${JOBS:-7}
APP_SET=${APP_SET:-synthetic}
SURVEY_APPS=${SURVEY_APPS:-$B/memsurvey-apps}
export PATH="$HOME/.bun/bin:/usr/local/bin:$PATH"
export SPROUTD_CACHE=${SPROUTD_CACHE:-$HOME/.cache/sproutd}

die() { echo "$*" >&2; exit 1; }
[ "$APP_SET" = synthetic ] || [ "$APP_SET" = survey ] || die "APP_SET must be synthetic or survey"
if [ "$THREE_ARM" = 1 ]; then
  [ "$APP_SET" = synthetic ] || die "THREE_ARM=1 supports APP_SET=synthetic only"
  [ -n "$BASE_SRC" ] && [ -d "$BASE_SRC" ] || die "THREE_ARM=1 needs BASE_SRC (a release tree directory)"
  [ -n "$CANDIDATE_SRC" ] && [ -d "$CANDIDATE_SRC" ] || die "THREE_ARM=1 needs CANDIDATE_SRC (a release tree directory)"
  mkdir -p "$B/three-arm" "$B/bin"
  TIMINGS="$B/three-arm/remote-timings.jsonl"
else
  mkdir -p "$B/payload/bin" "$B/results"
  TIMINGS="$B/results/timings.jsonl"
fi
mkdir -p "$B" "$B/work"
# Go 1.21+ (the pin is 1.22.2) refuses even `go version` when it cannot stat the cwd, and prints the reason
# only on stderr. The stack launches this with `runuser` from root's SSH session, whose cwd is /root (mode 0700),
# so the bench user saw an empty stdout and the pin check said Go was not installed.
cd "$B"

# Wall-clock row per remote step, so build, compile/pack/deploy, payload and the run stage have start/finish times next to
# the raw measurements. A failure is recorded before the step's non-zero exit is returned.
now_ms() { date +%s%3N; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
timed() {
  local step="$1"; shift
  local -a cmd=("$@")
  [ ${#cmd[@]} -eq 0 ] && cmd=("$step")
  local start_ms start_iso end_ms end_iso dur code=0
  start_ms=$(now_ms)
  start_iso=$(now_iso)
  "${cmd[@]}" || code=$?
  end_ms=$(now_ms)
  end_iso=$(now_iso)
  dur=$((end_ms - start_ms))
  printf '{"schemaVersion":2,"phase":"remote","step":"%s","startedAt":"%s","finishedAt":"%s","durationMs":%s,"exitCode":%s}\n' \
    "$step" "$start_iso" "$end_iso" "$dur" "$code" >> "$TIMINGS"
  return "$code"
}

setup() {
  command -v bun >/dev/null || die "bun is not installed (cloud-init installs the pinned version)"
  command -v workerd >/dev/null || die "workerd is not installed (cloud-init installs the pinned version)"
  command -v go >/dev/null || die "go is not installed (cloud-init installs the pinned Go from go.dev)"
  command -v jq >/dev/null || die "jq is not installed"
  loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -q 'Linger=yes' || die "lingering is off: loginctl enable-linger $(id -un)"
  ulimit -n 65536 || true
  bun "$HERE/check-pins.ts" || die "pin check failed"
  if [ "$THREE_ARM" = 1 ]; then
    # The schema 2 harness's ramp/soak stages need the loadgen from the harness checkout (open-loop flags). Fall back to a
    # release tree only if a harness checkout carries no loadgen at all.
    local loadsrc="$SRC"
    if [ ! -d "$loadsrc/test/wonder-bench/loadgen" ]; then loadsrc="$CANDIDATE_SRC"; fi
    if [ ! -d "$loadsrc/test/wonder-bench/loadgen" ]; then loadsrc="$BASE_SRC"; fi
    [ -d "$loadsrc/test/wonder-bench/loadgen" ] || die "no test/wonder-bench/loadgen in SRC, CANDIDATE_SRC or BASE_SRC"
    (cd "$loadsrc/test/wonder-bench/loadgen" && CGO_ENABLED=0 go build -o "$B/bin/loadgen" .) || die "loadgen build failed"
    install -m 0755 "$(command -v workerd)" "$B/bin/workerd" || die "installing the pinned workerd failed"
    [ -x "$B/bin/workerd" ] && [ -x "$B/bin/loadgen" ] || die "setup did not install the shared pinned workerd/loadgen in $B/bin"
    return 0
  fi
  (cd "$SRC/test/wonder-bench/loadgen" && CGO_ENABLED=0 go build -o "$B/payload/bin/loadgen" .)
  install -m 0755 "$(command -v workerd)" "$B/payload/bin/workerd"
  if [ "$APP_SET" = survey ]; then
    # The survey tree is fetched and built here, not carried in the checkout: each app at its pinned commit, with the
    # CLI that emits the standalone source the scan compiles. Pinned rather than "latest" so a run matches its record.
    if ! sproutboat --version 2>/dev/null | grep -q '^0\.73\.0$'; then bun install -g sproutboat@0.73.0; fi
    prep_args=(--apps "$SURVEY_APPS")
    [ -n "${SURVEY_GROUPS:-}" ] && prep_args+=(--groups "$SURVEY_GROUPS")
    [ -n "${SURVEY_INCLUDE_REFUSED:-}" ] && prep_args+=(--include-refused)
    bun "$HERE/appsets/survey/prep.ts" "${prep_args[@]}"
  fi
}

build() {
  [ -f "$B/build.json" ] && { echo "build: $B/build.json exists, kept"; return; }
  # The generation (runtime + native-host). stdout is the digest JSON and "matchesExpected"; progress goes to stderr.
  (cd "$SRC" && systemd-run --user --scope --quiet -p MemoryMax=24G bun build/build.ts "$B/gen" > "$B/build.json" 2> "$B/build.log") \
    || { tail -40 "$B/build.log" >&2; die "build failed; see $B/build.log"; }
  grep -q '"matchesExpected": true' "$B/build.json" || die "the generation differs from inputs/expected.json; see $B/build.json"
}

compile() {
  [ -f "$B/pack.path" ] && { echo "compile: $B/pack.path exists, kept"; return; }
  if [ "$APP_SET" = survey ]; then
    [ -d "$SURVEY_APPS" ] || die "APP_SET=survey needs a prepared tree at $SURVEY_APPS (see benchmarks/release/appsets/survey/README.md)"
    survey_args=(--apps "$SURVEY_APPS" --out "$B/specs.json" --requests "$B/payload/survey-requests.json")
    [ -n "${SURVEY_GROUPS:-}" ] && survey_args+=(--groups "$SURVEY_GROUPS")
    [ -n "${SURVEY_INCLUDE_REFUSED:-}" ] && survey_args+=(--include-refused)
    bun "$HERE/appsets/survey/load.ts" "${survey_args[@]}" \
      || die "the survey app set did not load; see the messages above"
  else
    bun "$HERE/specs.ts" "$B/specs.json" --extra "$EXTRA" --limit "$LIMIT"
  fi
  (cd "$SRC" && SPROUTD_COMPAT_TIMEOUT_S=900 systemd-run --user --scope --quiet -p MemoryMax=26G \
    bun build/a21/scan-dynamic-compatibility.ts "$B/gen/generation" "$B/specs.json" --slim --jobs "$JOBS" --work "$B/work" > "$B/scan.log")
  SCAN=$(tail -1 "$B/scan.log" | jq -r .output)
  [ -d "$SCAN" ] || die "scan did not print a directory; see $B/scan.log"
  PACK=$(cd "$SRC" && bun build/a21/pack-compatibility-proof.ts "$B/gen/generation" "$SCAN" --work "$B/work" | tail -1)
  [ -d "$PACK" ] || die "pack did not print a directory"
  (cd "$SRC" && bun build/build-dynamic-apps.ts "$PACK")
  echo "$PACK" > "$B/pack.path"
  jq -r '.summary' "$B/scan.log" || true
}

payload() {
  [ -f "$B/payload/programs.json" ] && { echo "payload: $B/payload/programs.json exists, kept"; return; }
  if [ "$APP_SET" = survey ]; then
    [ -f "$B/payload/survey-requests.json" ] || die "APP_SET=survey needs $B/payload/survey-requests.json from the compile step"
    bun "$HERE/bench.ts" prepare "$B/payload" "$(cat "$B/pack.path")" --survey "$B/payload/survey-requests.json"
  else
    bun "$HERE/bench.ts" prepare "$B/payload" "$(cat "$B/pack.path")"
  fi
}

run() {
  ulimit -n 65536 || true
  local args=(--profile "$PROFILE" --app-set "$APP_SET")
  [ -n "${STAGES:-}" ] && args+=(--stages "$STAGES")
  [ -n "${TRIALS:-}" ] && args+=(--trials "$TRIALS")
  bun "$HERE/run.ts" "$B/payload" "$B/results" "${args[@]}"
}

summary() {
  bun "$HERE/summarize.ts" "$B/results"
}

# ---------- three-arm same-box path (THREE_ARM=1) ----------
build_arm() {
  local arm="$1" src="$2"
  mkdir -p "$B/$arm"
  [ -f "$B/$arm/build.json" ] && { echo "build-$arm: $B/$arm/build.json exists, kept"; return; }
  (cd "$src" && systemd-run --user --scope --quiet -p MemoryMax=24G bun build/build.ts "$B/$arm/gen" > "$B/$arm/build.json" 2> "$B/$arm/build.log") \
    || { tail -40 "$B/$arm/build.log" >&2; die "build-$arm failed; see $B/$arm/build.log"; }
  grep -q '"matchesExpected": true' "$B/$arm/build.json" || die "the $arm generation differs from its inputs/expected.json; see $B/$arm/build.json"
}

compile_arm() {
  local arm="$1" src="$2"
  [ -f "$B/$arm/pack.path" ] && { echo "compile-$arm: $B/$arm/pack.path exists, kept"; return 0; }
  mkdir -p "$B/$arm"
  if [ ! -f "$B/specs.json" ]; then
    bun "$HERE/specs.ts" "$B/specs.json" --extra "$EXTRA" --limit "$LIMIT" || die "specs generation failed"
  fi
  (cd "$src" && SPROUTD_COMPAT_TIMEOUT_S=900 systemd-run --user --scope --quiet -p MemoryMax=26G \
    bun build/a21/scan-dynamic-compatibility.ts "$B/$arm/gen/generation" "$B/specs.json" --slim --jobs "$JOBS" --work "$B/$arm/work" > "$B/$arm/scan.log") \
    || { tail -40 "$B/$arm/scan.log" >&2 || true; die "compile-$arm scan failed; see $B/$arm/scan.log"; }
  local scan pack
  scan=$(tail -1 "$B/$arm/scan.log" | jq -r .output)
  [ -d "$scan" ] || die "scan-$arm did not print a directory; see $B/$arm/scan.log"
  pack=$(cd "$src" && bun build/a21/pack-compatibility-proof.ts "$B/$arm/gen/generation" "$scan" --work "$B/$arm/work" | tail -1) || die "pack-$arm failed"
  [ -d "$pack" ] || die "pack-$arm did not print a directory"
  (cd "$src" && bun build/build-dynamic-apps.ts "$pack") || die "build-dynamic-apps-$arm failed"
  echo "$pack" > "$B/$arm/pack.path"
  jq -r '.summary' "$B/$arm/scan.log" || true
}

payload_arm() {
  local arm="$1"
  mkdir -p "$B/$arm/payload/bin"
  [ -f "$B/$arm/payload/programs.json" ] && { echo "payload-$arm: $B/$arm/payload/programs.json exists, kept"; return; }
  [ -f "$B/bin/workerd" ] && [ -f "$B/bin/loadgen" ] || die "setup did not install the shared pinned workerd/loadgen in $B/bin"
  install -m 0755 "$B/bin/workerd" "$B/$arm/payload/bin/workerd"
  install -m 0755 "$B/bin/loadgen" "$B/$arm/payload/bin/loadgen"
  bun "$HERE/bench.ts" prepare "$B/$arm/payload" "$(cat "$B/$arm/pack.path")"
}

run3() {
  ulimit -n 65536 || true
  # run.ts writes the provenance and three-arm block into both run.json manifests; export the stack's release metadata
  # under the BENCH_* names it reads (the stack passes it to remote.sh, not directly to this child process).
  export BENCH_BASE_COMMIT="${BASE_COMMIT:-}" BENCH_CANDIDATE_COMMIT="${CANDIDATE_COMMIT:-}"
  export BENCH_BASE_ARCHIVE_SHA256="${BASE_ARCHIVE_SHA256:-}" BENCH_CANDIDATE_ARCHIVE_SHA256="${CANDIDATE_ARCHIVE_SHA256:-}"
  export BENCH_BASE_LABEL="${BASE_LABEL:-}" BENCH_CANDIDATE_LABEL="${CANDIDATE_LABEL:-}"
  export BENCH_BASE_REF="${BASE_REF:-}" BENCH_CANDIDATE_REF="${CANDIDATE_REF:-}"
  export BENCH_HARNESS_COMMIT="${HARNESS_COMMIT:-}" BENCH_HARNESS_ARCHIVE_SHA256="${HARNESS_ARCHIVE_SHA256:-}"
  local args=(--profile "$PROFILE" --app-set "$APP_SET" --base-payload "$B/base/payload" --base-results "$B/results/base")
  [ -n "${STAGES:-}" ] && args+=(--stages "$STAGES")
  [ -n "${TRIALS:-}" ] && args+=(--trials "$TRIALS")
  BENCH_BASE_BUILD_JSON="$B/base/build.json" BENCH_CANDIDATE_BUILD_JSON="$B/candidate/build.json" \
    bun "$HERE/run.ts" "$B/candidate/payload" "$B/results/candidate" "${args[@]}"
}

summary3() {
  bun "$HERE/summarize.ts" "$B/results/base"
  bun "$HERE/summarize.ts" "$B/results/candidate"
}

finalize_single() {
  bun "$HERE/finalize.ts" --results "$B/results"
}

finalize3() {
  local arm dir
  for arm in base candidate; do
    dir="$B/results/$arm"
    [ -d "$dir" ] || die "missing result directory $dir"
    cp -f "$B/$arm/build.json" "$dir/build.json" 2>/dev/null || true
    cp -f "$B/$arm/build.log" "$dir/build.log" 2>/dev/null || true
    cp -f "$B/$arm/scan.log" "$dir/scan.log" 2>/dev/null || true
    cp -f "$B/specs.json" "$dir/specs.json" 2>/dev/null || true
    cp -f "$B/run.log" "$dir/run.log" 2>/dev/null || true
  done
  bun "$HERE/finalize.ts" --results "$B/results/base" --results "$B/results/candidate" --timings "$TIMINGS" --all-files
}

if [ "$THREE_ARM" = 1 ]; then
  case ${1:-all} in
    setup) timed setup ;;
    build-base) timed build-base build_arm base "$BASE_SRC" ;;
    compile-base) timed compile-base compile_arm base "$BASE_SRC" ;;
    payload-base) timed payload-base payload_arm base ;;
    build-candidate) timed build-candidate build_arm candidate "$CANDIDATE_SRC" ;;
    compile-candidate) timed compile-candidate compile_arm candidate "$CANDIDATE_SRC" ;;
    payload-candidate) timed payload-candidate payload_arm candidate ;;
    run) timed run run3 ;;
    summary) timed summary summary3 ;;
    finalize) finalize3 ;;
    all)
      timed setup &&
        timed build-base build_arm base "$BASE_SRC" &&
        timed compile-base compile_arm base "$BASE_SRC" &&
        timed payload-base payload_arm base &&
        timed build-candidate build_arm candidate "$CANDIDATE_SRC" &&
        timed compile-candidate compile_arm candidate "$CANDIDATE_SRC" &&
        timed payload-candidate payload_arm candidate &&
        timed run run3 &&
        timed summary summary3 &&
        finalize3
      ;;
    *) die "usage (THREE_ARM=1): $0 setup|build-base|compile-base|payload-base|build-candidate|compile-candidate|payload-candidate|run|summary|finalize|all" ;;
  esac
else
  case ${1:-all} in
    setup) timed setup ;;
    build) timed build ;;
    compile) timed compile ;;
    payload) timed payload ;;
    run) timed run ;;
    summary) timed summary ;;
    all) timed setup && timed build && timed compile && timed payload && timed run && timed summary && finalize_single ;;
    *) die "usage: $0 setup|build|compile|payload|run|summary|all" ;;
  esac
fi
