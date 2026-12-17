#!/usr/bin/env bash
# Smoke test of the sproutd container images: compile an app with the full image, serve it with the slim image, and check what the images
# promise (non-root, a read-only root file system, state in /data, a healthy daemon, a clean stop).
#
#   bash test/container-smoke.sh FULL_IMAGE SLIM_IMAGE
#
# FULL_IMAGE and SLIM_IMAGE are image names (a local build from docker/build.sh, or a published tag), for the architecture of this machine:
# the modules the full image compiles are for its own architecture, and the slim image serves them. Needs docker (or set DOCKER=podman),
# curl, and network access (the first compile downloads Zig). Nothing is written outside a scratch directory and the containers and
# volumes it makes, which it removes at the end. In order:
#   1. full: `sproutd build` compiles a Worker with a KV binding into a volume (the first compile fetches Zig into the cache volume).
#   2. full: the default command serves that folder of apps; /ready answers, and two requests answer "Visit 1." and "Visit 2.".
#   3. full: a project mounted as it is (source, no build) is compiled when the container starts and then served.
#   4. slim: the same folder served from a read-only root file system, all capabilities dropped, no new privileges, the apps volume read-only,
#      a new state volume: "Visit 1." and "Visit 2.", the app can resolve a name and fetch https://example.com/ (so the image's resolver files and
#      the daemon's CA roots work), the health check turns healthy, the daemon runs as uid 65532.
#   5. slim: stopped and started again on the same state volume, the visit count goes on ("Visit 3."); `stop` ends it with exit status 0.
# Any failure stops the script with a non-zero exit and the containers' logs on stderr.
#
# Environment: SMOKE_PORT (host port, default 18787), DOCKER (default docker), SMOKE_KEEP=1 (keep the scratch directory, containers and volumes),
# SPROUTD_ZIG_ARCHIVE (a verified Zig archive on the host to seed the first compile instead of downloading it).
set -euo pipefail

FULL=${1:-}
SLIM=${2:-}
[[ -n $FULL && -n $SLIM ]] || { echo "usage: bash test/container-smoke.sh FULL_IMAGE SLIM_IMAGE" >&2; exit 2; }
DOCKER=${DOCKER:-docker}
PORT=${SMOKE_PORT:-18787}
ID="sproutd-smoke-$$"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/sproutd-container-smoke.XXXXXX")
VOLS=("$ID-apps" "$ID-cache" "$ID-data-full" "$ID-data-slim")
CONTAINERS=()

die() { echo "container smoke: $*" >&2; exit 1; }
step() { echo; echo "== $*"; }

cleanup() {
  code=$?
  if [[ $code -ne 0 ]]; then
    for c in "${CONTAINERS[@]}"; do
      echo "---- logs of $c ----" >&2
      "$DOCKER" logs --tail 60 "$c" >&2 2>&1 || true
    done
    echo "container smoke: FAILED" >&2
  fi
  if [[ ${SMOKE_KEEP:-} = 1 ]]; then echo "kept: $WORK, containers $ID-*, volumes $ID-*" >&2; exit "$code"; fi
  for c in "${CONTAINERS[@]}"; do "$DOCKER" rm -f "$c" >/dev/null 2>&1 || true; done
  for v in "${VOLS[@]}"; do "$DOCKER" volume rm -f "$v" >/dev/null 2>&1 || true; done
  # The project was made world-writable for the container's uid, so files the container made in it belong to that uid: it removes them.
  "$DOCKER" run --rm -v "$WORK:/w" --entrypoint /bin/sh "$FULL" -c 'rm -rf /w/project/hello/.sproutboat' >/dev/null 2>&1 || true
  rm -rf "$WORK" 2>/dev/null || true
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

expect() { # WHAT GOT WANT
  if [[ $2 != "$3" ]]; then echo "container smoke: $1: got '${2:0:300}', want '$3'" >&2; exit 1; fi
  echo "ok: $1 = $3"
}

# A request to the app named hello (its host is hello.localhost, whatever port the container is published on).
hello() { curl -fsS --max-time 60 -H 'Host: hello.localhost:8787' "http://127.0.0.1:$PORT/"; }

wait_ready() { # CONTAINER
  local i
  for i in $(seq 1 240); do
    [[ $("$DOCKER" inspect -f '{{.State.Running}}' "$1") = true ]] || die "$1 exited before it was ready"
    if [[ $(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:$PORT/ready" || true) = 200 ]]; then echo "ok: $1 /ready answers 200 after ${i}s"; return 0; fi
    sleep 1
  done
  die "$1 did not answer /ready in 240 s"
}

run_detached() { # NAME ARGS... (docker run options, then image, then the command)
  local name=$1; shift
  CONTAINERS+=("$name")
  "$DOCKER" run -d --name "$name" -p "127.0.0.1:$PORT:8787" "$@" >/dev/null
}

stop_container() { # NAME
  local started stopped
  started=$(date +%s)
  "$DOCKER" stop "$1" >/dev/null
  stopped=$(date +%s)
  echo "ok: $1 stopped in $((stopped - started)) s, exit status $("$DOCKER" inspect -f '{{.State.ExitCode}}' "$1")"
  expect "$1 exit status after docker stop" "$("$DOCKER" inspect -f '{{.State.ExitCode}}' "$1")" "0"
}

# ---- the app: a Worker with a KV binding, in a folder named for its host (hello.localhost) ----
mkdir -p "$WORK/hello/src" "$WORK/project"
cat > "$WORK/hello/wrangler.jsonc" <<'EOF'
{
  "name": "hello",
  "main": "src/index.js",
  "compatibility_date": "2026-11-18",
  "kv_namespaces": [{ "binding": "KV", "id": "kv_hello" }],
}
EOF
cat > "$WORK/hello/src/index.js" <<'EOF'
export default {
  async fetch(request, env) {
    // /fetch: the app resolves a name and makes a TLS request, so the image's resolver files and the daemon's built-in CA roots are in use.
    if (new URL(request.url).pathname === "/fetch") return new Response(String((await fetch("https://example.com/")).status));
    const visits = Number((await env.KV.get("visits")) ?? "0") + 1;
    await env.KV.put("visits", String(visits));
    return new Response(`Visit ${visits}.`);
  },
};
EOF
chmod -R a+rX "$WORK/hello"
for v in "${VOLS[@]}"; do "$DOCKER" volume create "$v" >/dev/null; done

# A workflow may hand us the verified Zig archive so the first compile does not depend on ziglang.org;
# the kit still checks it against its pinned SHA-256. The archive goes into the build container only.
SEED_ARGS=()
if [[ -n ${SPROUTD_ZIG_ARCHIVE:-} && -f $SPROUTD_ZIG_ARCHIVE ]]; then
  SEED_ARGS=(-v "$SPROUTD_ZIG_ARCHIVE:/tmp/sproutd-zig-seed.tar.xz:ro" -e SPROUTD_ZIG_ARCHIVE=/tmp/sproutd-zig-seed.tar.xz)
fi

step "full: sproutd build compiles the app into the apps volume (the first compile downloads Zig into the cache volume)"
"$DOCKER" run --rm --name "$ID-build" --memory 4g -v "$WORK/hello:/src:ro" -v "$ID-apps:/apps" -v "$ID-cache:/cache" \
  ${SEED_ARGS[@]+"${SEED_ARGS[@]}"} "$FULL" build /src --out /apps/hello
"$DOCKER" run --rm --entrypoint /bin/sh -v "$ID-apps:/apps:ro" "$FULL" -c 'ls -l /apps/hello && id -u' | tee "$WORK/ls.txt"
grep -q module.so "$WORK/ls.txt" || die "the build left no module.so in /apps/hello"
[[ $(tail -n 1 "$WORK/ls.txt") = 65532 ]] || die "the full image does not run as uid 65532"
echo "ok: module.so is in the apps volume and the full image runs as uid 65532"

step "full: the default command serves the folder of apps"
run_detached "$ID-full" -v "$ID-apps:/apps" -v "$ID-data-full:/data" -v "$ID-cache:/cache" "$FULL"
wait_ready "$ID-full"
expect "full, first request" "$(hello)" "Visit 1."
expect "full, second request" "$(hello)" "Visit 2."
stop_container "$ID-full"

step "full: a project mounted as it is (no build step) is compiled at start and served"
cp -R "$WORK/hello" "$WORK/project/hello"
chmod -R a+rwX "$WORK/project"
run_detached "$ID-project" -v "$WORK/project:/apps" -v "$ID-cache:/cache" -v "$ID-data-full:/data" "$FULL"
wait_ready "$ID-project"
expect "full, project, request" "$(hello | cut -c1-6)" "Visit "
stop_container "$ID-project"
[[ -f $WORK/project/hello/.sproutboat/build/sproutd/module.so ]] || die "the project has no build in .sproutboat/build/sproutd"
echo "ok: the build of the project is in its .sproutboat folder"

step "slim: read-only root file system, no capabilities, the apps volume read-only, a new state volume"
run_detached "$ID-slim" --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges --health-interval 2s --health-start-period 1s \
  -v "$ID-apps:/apps:ro" -v "$ID-data-slim:/data" "$SLIM"
wait_ready "$ID-slim"
expect "slim, first request" "$(hello)" "Visit 1."
expect "slim, second request" "$(hello)" "Visit 2."
fetched=
for _ in 1 2 3; do
  fetched=$(curl -fsS --max-time 60 -H 'Host: hello.localhost:8787' "http://127.0.0.1:$PORT/fetch" || true)
  [[ $fetched = 200 ]] && break
  sleep 2
done
expect "slim, the app fetches https://example.com/" "$fetched" "200"
for _ in $(seq 1 30); do
  health=$("$DOCKER" inspect -f '{{.State.Health.Status}}' "$ID-slim")
  [[ $health = healthy ]] && break
  sleep 1
done
expect "slim, health check" "$health" "healthy"
expect "slim, configured user" "$("$DOCKER" inspect -f '{{.Config.User}}' "$ID-slim")" "65532:65532"
pid=$("$DOCKER" inspect -f '{{.State.Pid}}' "$ID-slim")
if [[ -r /proc/$pid/status ]]; then
  uid=$(awk '/^Uid:/ {print $2}' "/proc/$pid/status")
  expect "slim, uid of the daemon process" "$uid" "65532"
fi
stop_container "$ID-slim"

step "slim: started again on the same state volume, the count goes on"
"$DOCKER" start "$ID-slim" >/dev/null
wait_ready "$ID-slim"
expect "slim, after a restart" "$(hello)" "Visit 3."
stop_container "$ID-slim"

echo
echo "container smoke: PASSED ($FULL, $SLIM)"
