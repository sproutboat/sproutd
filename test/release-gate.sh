#!/usr/bin/env bash
# The release gate: install a published release the way a user does, then compile and serve real apps with it.
#
#   bash test/release-gate.sh VERSION          VERSION is the tag without the v: 2026.12.10, 2026.12.10.1-rc.2, ...
#
# release.yml runs this after it publishes a release (a release candidate or a final), on a clean GitHub-hosted
# Linux runner of each architecture (x86-64 and arm64). It can be run by hand on any Linux x86-64 or arm64 machine with curl, git, node (22 or later) and
# npm: nothing is written outside a scratch directory, and HOME is a fresh directory inside it. The installer takes the release files of the machine's own
# architecture, so each runner tests its own.
#
# What it does, in order. Any failure stops the script with a non-zero exit and the server logs on stderr.
#   1. Downloads scripts/install.sh from the tagged commit (GATE_REF, default the tag) and runs it as a user does:
#      SPROUTD_VERSION=VERSION sh, which downloads the public release assets, checks them and installs under ~/.local.
#   2. `sproutd --version` prints `sproutd VERSION`.
#   3. visits: a Worker with a KV binding. `sproutd serve` it, curl it twice: "Visit 1." then "Visit 2.".
#   4. Three real apps at pinned commits, not edited (the example sources are fetched, never stored here):
#        vite-react-template   cloudflare/templates  UI built with its own `npm ci && npm run build`; GET /api/ is {"name":"Cloudflare"}
#        durable-chat-template cloudflare/templates  UI built with its own esbuild command plus --minify; GET / is the chat page,
#                                                    and a WebSocket on /parties/chat/ROOM echoes a message back
#        durable-objects       honojs/examples       ships a wrangler.toml only, so the equivalent wrangler.jsonc is written here;
#                                                    /increment?name=A answers count 1, then count 2
#      They are served as one folder, `sproutd serve --experimental ./apps`, and each is requested by its NAME.localhost:8787 host.
#
# Environment:
#   GATE_REF        git ref the installer is fetched from (default: the tag, v<VERSION>). release.yml passes the tagged commit's SHA.
#   GATE_REPO       the repository the installer is fetched from (default sproutboat/sproutd)
#   GATE_PORT       the port serve listens on (default 8787)
#   GATE_WORK       a new or empty scratch directory to use instead of a temporary one (refused when it holds anything)
#   GATE_KEEP=1     keep the scratch directory when the script ends
#   GATE_DRY_RUN=1  check the version and print the plan; download and run nothing (works on any machine)
#   GATE_PREPARE_ONLY=1  fetch and prepare the apps (their npm installs and builds), then stop: no install, no serve (any machine)
set -euo pipefail

VERSION=${1:-}
REPO=${GATE_REPO:-sproutboat/sproutd}
PORT=${GATE_PORT:-8787}

# The same rule as the installer, the kit and the workflow: YYYY.MM.DD[.N][-rc.K], N and K positive integers without leading zeros.
VERSION_RE='^[0-9]{4}\.[0-9]{2}\.[0-9]{2}(\.[1-9][0-9]*)?(-rc\.[1-9][0-9]*)?$'
if [[ ! $VERSION =~ $VERSION_RE ]]; then
  echo "usage: bash test/release-gate.sh VERSION   (YYYY.MM.DD[.N][-rc.K], without the v)" >&2
  exit 2
fi
REF=${GATE_REF:-v$VERSION}

TEMPLATES_REPO=https://github.com/cloudflare/templates
TEMPLATES_SHA=9674298a122ac464f8d4d8d2b38c3491d6b35d18
HONO_REPO=https://github.com/honojs/examples
HONO_SHA=3b0b62875a0e1265763fea1c6388866d5697ef81
# The example has no lockfile (its package.json asks for hono ^4.2.4): the gate pins the version, so the gate is the same every run.
HONO_VERSION=4.13.24

if [[ ${GATE_DRY_RUN:-} = 1 ]]; then
  cat <<EOF
release gate for sproutd ${VERSION} (dry run: nothing is downloaded or run)
  install   https://raw.githubusercontent.com/${REPO}/${REF}/scripts/install.sh  with SPROUTD_VERSION=${VERSION}
  check     sproutd --version = "sproutd ${VERSION}"
  visits    sproutd serve ./visits (KV): "Visit 1." then "Visit 2."
  apps      sproutd serve --experimental ./apps on port ${PORT}:
              vite-react-template    ${TEMPLATES_REPO}@${TEMPLATES_SHA:0:7}  GET /api/ = {"name":"Cloudflare"}
              durable-chat-template  ${TEMPLATES_REPO}@${TEMPLATES_SHA:0:7}  GET / = 200 chat page, WebSocket echo
              durable-objects-counter ${HONO_REPO}@${HONO_SHA:0:7}  /increment?name=A = count 1, then count 2
EOF
  exit 0
fi

die() { echo "release gate: $*" >&2; exit 1; }

for tool in curl git node npm tar; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required"; done
if [[ ${GATE_PREPARE_ONLY:-} != 1 ]]; then
  [[ $(uname -s) = Linux && $(uname -m) =~ ^(x86_64|amd64|aarch64|arm64)$ ]] || die "the release is for Linux x86-64 and arm64, and this is $(uname -s) $(uname -m) (GATE_DRY_RUN=1 or GATE_PREPARE_ONLY=1 run elsewhere)"
fi

WORK=${GATE_WORK:-$(mktemp -d "${TMPDIR:-/tmp}/sproutd-gate.XXXXXX")}
if [[ -n ${GATE_WORK:-} && -d $WORK && -n $(ls -A "$WORK") ]]; then die "GATE_WORK=$WORK is not empty: give a new or empty directory (it is deleted at the end unless GATE_KEEP=1)"; fi
mkdir -p "$WORK/home" "$WORK/apps"
WORK=$(cd "$WORK" && pwd -P)

# A fresh HOME: the installer's default prefix (~/.local), sproutd's compile cache and npm's cache all start empty, as on a new machine.
export HOME="$WORK/home"
unset XDG_CACHE_HOME XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME SPROUTD_VERSION SPROUTD_DOWNLOAD_BASE SPROUTD_NO_BUN SPROUTD_USE_SYSTEM_BUN
export PATH="$HOME/.local/bin:$PATH"

SERVER_PID=
SERVER_LOG=
step() { echo; echo "== $*"; }

stop_server() {
  [[ -n $SERVER_PID ]] || return 0
  if kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 1 100); do kill -0 "$SERVER_PID" 2>/dev/null || break; sleep 0.2; done
    if kill -0 "$SERVER_PID" 2>/dev/null; then kill -KILL "$SERVER_PID" 2>/dev/null || true; fi
  fi
  wait "$SERVER_PID" 2>/dev/null || true
  SERVER_PID=
}

cleanup() {
  code=$?
  stop_server
  if [[ $code -ne 0 ]]; then
    for f in "$WORK"/*.log; do
      [[ -f $f ]] || continue
      echo "---- tail of ${f#"$WORK"/} ----" >&2
      tail -n 60 "$f" >&2 || true
    done
    echo "release gate: FAILED for sproutd $VERSION" >&2
  fi
  if [[ ${GATE_KEEP:-} = 1 ]]; then echo "scratch directory kept: $WORK" >&2; else rm -rf "$WORK"; fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# curl a host of the running server (curl --resolve: no resolver involved). Prints the body; fails on a non-2xx status.
req() { # HOST PATH
  curl -fsS --max-time 180 --resolve "$1.localhost:$PORT:127.0.0.1" "http://$1.localhost:$PORT$2"
}
expect() { # WHAT GOT WANT
  if [[ $2 != "$3" ]]; then
    echo "release gate: $1: got '${2:0:300}', want '$3'" >&2
    exit 1
  fi
  echo "ok: $1 = $3"
}

# Start `sproutd serve ARGS...`, wait for its serving line (the front command compiles first, so this includes every compile).
start_server() { # LOGNAME ARGS...
  SERVER_LOG="$WORK/$1.log"; shift
  sproutd serve "$@" >"$SERVER_LOG" 2>&1 &
  SERVER_PID=$!
  local waited=0
  until grep -q 'serving [0-9][0-9]* app(s) on http' "$SERVER_LOG" 2>/dev/null; do
    kill -0 "$SERVER_PID" 2>/dev/null || { echo "release gate: sproutd serve exited before it served" >&2; exit 1; }
    ((waited < 2400)) || { echo "release gate: sproutd serve did not start in 40 minutes" >&2; exit 1; }
    sleep 1; waited=$((waited + 1))
  done
  echo "serve is up after ${waited}s: $(grep -m1 'serving [0-9][0-9]* app(s)' "$SERVER_LOG")"
}

# A repository at a pinned commit, only the folders asked for (the examples are fetched, never copied into this repository).
fetch_at() { # REPO SHA DEST PATH...
  local repo=$1 sha=$2 dest=$3; shift 3
  mkdir -p "$dest"
  git -C "$dest" init -q
  git -C "$dest" remote add origin "$repo"
  git -C "$dest" config core.sparseCheckout true
  git -C "$dest" sparse-checkout set "$@"
  git -C "$dest" fetch -q --depth 1 origin "$sha"
  git -C "$dest" checkout -q FETCH_HEAD
  [[ $(git -C "$dest" rev-parse HEAD) = "$sha" ]] || die "$repo is not at $sha"
}

# ---- the apps ----------------------------------------------------------------------------------------------------------------

prepare_visits() {
  step "visits: a Worker with a KV binding"
  mkdir -p "$WORK/visits/src"
  cat > "$WORK/visits/wrangler.jsonc" <<'EOF'
{
  "name": "visits",
  "main": "src/index.js",
  "compatibility_date": "2026-11-18",
  "kv_namespaces": [{ "binding": "KV", "id": "kv_07eda0cba339cb78383f6b8d" }],
}
EOF
  cat > "$WORK/visits/src/index.js" <<'EOF'
export default {
  async fetch(request, env) {
    const visits = Number((await env.KV.get("visits")) ?? "0") + 1;
    await env.KV.put("visits", String(visits));
    return new Response(`Visit ${visits}.`);
  },
};
EOF
}

prepare_examples() {
  step "fetch the examples at their pinned commits"
  fetch_at "$TEMPLATES_REPO" "$TEMPLATES_SHA" "$WORK/src/templates" vite-react-template durable-chat-template
  fetch_at "$HONO_REPO" "$HONO_SHA" "$WORK/src/hono" durable-objects
  # Each app sits in a folder named for its Wrangler name, which is also its NAME.localhost host.
  cp -R "$WORK/src/templates/vite-react-template" "$WORK/apps/vite-react-template"
  cp -R "$WORK/src/templates/durable-chat-template" "$WORK/apps/durable-chat-template"
  cp -R "$WORK/src/hono/durable-objects" "$WORK/apps/durable-objects-counter"

  step "vite-react-template: npm ci && npm run build"
  ( cd "$WORK/apps/vite-react-template" && npm ci --no-audit --no-fund && npm run build )
  [[ -d $WORK/apps/vite-react-template/dist/client ]] || die "vite-react-template: the build left no dist/client (its assets directory)"

  step "durable-chat-template: npm ci, then its own esbuild command with --minify"
  (
    cd "$WORK/apps/durable-chat-template"
    npm ci --no-audit --no-fund
    command_line=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("wrangler.json", "utf8")).build.command)')
    echo "build.command: $command_line --minify"
    PATH="$PWD/node_modules/.bin:$PATH" bash -c "$command_line --minify"
  )
  [[ -f $WORK/apps/durable-chat-template/public/dist/index.js ]] || die "durable-chat-template: the esbuild command left no public/dist/index.js"

  step "durable-objects: its dependencies, and the wrangler.jsonc that stands for its wrangler.toml"
  (
    cd "$WORK/apps/durable-objects-counter"
    # No lockfile upstream: hono is pinned to HONO_VERSION (inside the example's ^4.2.4 range) without editing its package.json.
    npm install --omit=dev --ignore-scripts --no-audit --no-fund --no-save "hono@${HONO_VERSION}"
    cat > wrangler.jsonc <<'EOF'
{
  "name": "durable-objects-counter",
  "main": "src/index.ts",
  "compatibility_date": "2024-05-01",
  "durable_objects": { "bindings": [{ "name": "COUNTERS", "class_name": "Counter" }] },
  "migrations": [{ "tag": "v1", "new_classes": ["Counter"] }],
}
EOF
  )
}

# A WebSocket round trip against the chat room, over a plain TCP socket (a Host header of our own, no resolver, no Node version needed
# beyond `node:net`): the upgrade is accepted, the room greets with the saved messages, and a message sent comes back broadcast.
chat_websocket() {
  cat > "$WORK/chat-ws.mjs" <<'EOF'
import { createHash, randomBytes } from "node:crypto";
import net from "node:net";

const [host, port, path] = process.argv.slice(2);
const key = randomBytes(16).toString("base64");
const sent = JSON.stringify({ type: "add", id: "gate-1", user: "gate", role: "user", content: "hello from the release gate" });
const fail = (why) => { console.error(`websocket: ${why}`); process.exit(1); };
const timer = setTimeout(() => fail("timed out after 120 s"), 120000);

function frame(text) { // a masked text frame, as a client sends it
  const body = Buffer.from(text);
  const mask = randomBytes(4);
  const head = body.length < 126 ? Buffer.from([0x81, 0x80 | body.length]) : Buffer.from([0x81, 0x80 | 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([head, mask, Buffer.from(body.map((b, i) => b ^ mask[i % 4]))]);
}

let buf = Buffer.alloc(0);
let upgraded = false;
let greeted = false;
const socket = net.connect(Number(port), "127.0.0.1", () => {
  socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
});
socket.on("error", (e) => fail(String(e)));
socket.on("close", () => fail("closed before the round trip finished"));
socket.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (!upgraded) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const head = buf.subarray(0, end).toString();
    if (!/^HTTP\/1\.1 101 /.test(head)) fail(`the upgrade was refused: ${head.split("\r\n")[0]}`);
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    if (!head.toLowerCase().includes(`sec-websocket-accept: ${accept}`.toLowerCase())) fail("Sec-WebSocket-Accept is wrong");
    upgraded = true;
    buf = buf.subarray(end + 4);
  }
  for (;;) { // the server's frames are unmasked text frames
    if (buf.length < 2) return;
    const op = buf[0] & 15;
    let len = buf[1] & 127, at = 2;
    if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
    else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
    if (buf.length < at + len) return;
    const payload = buf.subarray(at, at + len).toString();
    buf = buf.subarray(at + len);
    if (op === 8) fail("the server closed the socket");
    if (op !== 1) continue;
    if (!greeted) {
      if (JSON.parse(payload).type !== "all") fail(`the room's first message is not the saved messages: ${payload.slice(0, 200)}`);
      greeted = true;
      socket.write(frame(sent));
    } else if (payload === sent) {
      clearTimeout(timer);
      console.log("websocket round trip ok");
      socket.removeAllListeners("close");
      socket.destroy();
      process.exit(0);
    }
  }
});
EOF
  node "$WORK/chat-ws.mjs" "durable-chat-template.localhost" "$PORT" "/parties/chat/gate-room"
}

# ---- the gate ----------------------------------------------------------------------------------------------------------------

if [[ ${GATE_PREPARE_ONLY:-} = 1 ]]; then
  prepare_visits
  prepare_examples
  echo; echo "release gate: the apps are prepared in $WORK/apps (GATE_PREPARE_ONLY=1: no install, no serve)"
  exit 0
fi

step "install sproutd $VERSION with install.sh from $REPO@$REF, as a user does"
if command -v bun >/dev/null 2>&1; then echo "note: a bun is on PATH ($(command -v bun)); sproutd compiles with its own, which is what is tested"; fi
curl -fsSL --proto '=https' --proto-redir '=https' "https://raw.githubusercontent.com/$REPO/$REF/scripts/install.sh" | SPROUTD_VERSION="$VERSION" sh
command -v sproutd >/dev/null 2>&1 || die "the installer left no sproutd on PATH ($HOME/.local/bin)"

step "sproutd --version"
expect "sproutd --version" "$(sproutd --version)" "sproutd $VERSION"

prepare_visits
prepare_examples

step "visits: sproutd serve ./visits, curl twice"
start_server serve-visits --state "$WORK/state-visits" --listen "127.0.0.1:$PORT" "$WORK/visits"
expect "visits, first request" "$(req visits /)" "Visit 1."
expect "visits, second request" "$(req visits /)" "Visit 2."
stop_server

step "the real apps: sproutd serve --experimental ./apps"
start_server serve-apps --experimental --state "$WORK/state-apps" --listen "127.0.0.1:$PORT" "$WORK/apps"
grep -q 'serving 3 app(s)' "$SERVER_LOG" || die "expected 3 apps to be served: $(grep -m1 'serving' "$SERVER_LOG")"

expect "vite-react-template GET /api/" "$(req vite-react-template /api/)" '{"name":"Cloudflare"}'
vite_page=$(req vite-react-template /)
[[ $vite_page == *'<div id="root">'* ]] || die "vite-react-template GET / is not its page: ${vite_page:0:200}"
echo "ok: vite-react-template GET / is its page"

chat_page=$(req durable-chat-template /)
[[ $chat_page == *'<title>Chat!</title>'* ]] || die "durable-chat-template GET / is not the chat page: ${chat_page:0:200}"
echo "ok: durable-chat-template GET / is the chat page"
chat_websocket

expect "durable-objects /increment?name=A, first" "$(req durable-objects-counter '/increment?name=A')" "Durable Object 'A' count: 1"
expect "durable-objects /increment?name=A, second" "$(req durable-objects-counter '/increment?name=A')" "Durable Object 'A' count: 2"
stop_server

echo
echo "release gate: PASSED for sproutd $VERSION"
