#!/bin/bash
# buildapps.sh GEN_DIR TAG [CLI_MAIN_TS]: compile apps/hello-a and apps/hello-b against a built generation (GEN_DIR is out/.../generation) -> so/TAG-{a,b}.so.
# The CLI (sproutboat-cli, with node_modules/@sproutboat/{toolchain,runtime,wire} linked to the packages checkout the generation was built from)
# writes the generated source (--emit-only); build/compile-app.ts links it. Run from the sproutd checkout.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
G=$1 TAG=$2 CLI=${3:-../sproutboat-cli/src/main.ts}
# the build below runs from inside proj/, so a relative CLI path must be made absolute (from the sproutd checkout) first
[[ $CLI == /* ]] || CLI=$(cd "$(dirname "$CLI")" && pwd)/$(basename "$CLI")
mkdir -p "$HERE/so" "$HERE/proj"
for n in a b; do
  d=$HERE/proj/$TAG-$n; rm -rf "$d"; mkdir -p "$d"; cp -R "$HERE/apps/hello-$n/." "$d/"
  printf '{"name":"hello-%s","main":"src/index.js","compatibility_date":"2026-11-01"}\n' "$n" > "$d/sproutboat.jsonc"
  (cd "$d" && bun "$CLI" build "$d" --standalone --emit-only > /dev/null)
  bun build/compile-app.ts "$G" "$d" "$HERE/so/$TAG-$n.so" --name "hello-$n" | tail -1
done
