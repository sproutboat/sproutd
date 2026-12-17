#!/bin/bash
# The remote side of the release benchmark: run one step on the benchmark box, or all of them.
#
#   benchmarks/release/remote.sh setup|build|compile|payload|run|summary|all
#
# The Alchemy stack copies a checkout to $SRC, runs `all` over SSH as the `bench` user, and copies $B/results back. The steps
# are idempotent enough to resume by hand after a failure: an existing generation, pack or payload is kept unless you delete it.
#
# Environment: B (working dir, default /srv/sproutd-bench), SRC (checkout, default /srv/sproutd), PROFILE (full|smoke),
# EXTRA (extra corpus sets, default 2), LIMIT (first N corpus programs, 0 = all), JOBS (compile jobs), STAGES (run.ts stages),
# TRIALS (optional repeat count), APP_SET (synthetic, the default, or survey). With APP_SET=survey, SURVEY_APPS (default $B/memsurvey-apps) is the prepared
# survey tree: `setup` builds it from the survey's pins (appsets/survey/prep.ts), and the compile step emits its specs and
# request table instead of the synthetic programs. SURVEY_GROUPS (comma list) and SURVEY_INCLUDE_REFUSED narrow or widen that
# selection.
set -euo pipefail
B=${B:-/srv/sproutd-bench}
SRC=${SRC:-/srv/sproutd}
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
mkdir -p "$B" "$B/payload/bin" "$B/results" "$B/work"
# Go 1.21+ (the pin is 1.22.2) refuses even `go version` when it cannot stat the cwd, and prints the reason
# only on stderr. The stack launches this with `runuser` from root's SSH session, whose cwd is /root (mode 0700),
# so the bench user saw an empty stdout and the pin check said Go was not installed.
cd "$B"
TIMINGS="$B/results/timings.jsonl"

# Wall-clock row per remote step, so build, compile/pack/deploy, payload and the run stage have start/finish times next to
# the raw measurements. A failure is recorded before the step's non-zero exit is returned.
now_ms() { date +%s%3N; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
timed() {
  local step="$1"; shift
  local start_ms start_iso end_ms end_iso dur code=0
  start_ms=$(now_ms)
  start_iso=$(now_iso)
  "$@" || code=$?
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
  bun "$HERE/check-pins.ts"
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

case ${1:-all} in
  setup) timed setup ;;
  build) timed build ;;
  compile) timed compile ;;
  payload) timed payload ;;
  run) timed run ;;
  summary) timed summary ;;
  all) timed setup && timed build && timed compile && timed payload && timed run && timed summary ;;
  *) die "usage: $0 setup|build|compile|payload|run|summary|all" ;;
esac
