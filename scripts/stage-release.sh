#!/bin/sh
# Pack the runtime tarball of a release from a built generation, and its checksum.
#
#   scripts/stage-release.sh GENERATION_DIR VERSION [OUT_DIR]
#
#   GENERATION_DIR  the build's output directory (`bun run build out/ci` writes out/ci/generation/native-host/)
#   VERSION         the release's date version, YYYY.MM.DD[.N][-rc.K] (the tag without the v)
#   OUT_DIR         where the tarball and its .sha256 go (default: the current directory)
#
# The architecture is the one the generation was built for, named as the build names it: SPROUTD_TARGET (build/deps.ts), default
# x86_64-linux-gnu.2.31. The tarball is sproutd-VERSION-linux-x64.tar.gz or sproutd-VERSION-linux-arm64.tar.gz and holds one flat
# directory of the same name: the daemon as native-host and as `sproutd` (the name that selects the serve front door), its runtime
# libraries, bin/sproutd (the front command, scripts/sproutd), VERSION, and the licence files. release.yml and ci.yml both call it, so
# a pull request packs what a release packs. It prints the tarball's path.
set -eu

[ $# -ge 2 ] && [ $# -le 3 ] || { echo "usage: scripts/stage-release.sh GENERATION_DIR VERSION [OUT_DIR]" >&2; exit 2; }
gen=$1
version=$2
out=${3:-.}

case $version in
  [0-9][0-9][0-9][0-9].[0-9][0-9].[0-9][0-9] | [0-9][0-9][0-9][0-9].[0-9][0-9].[0-9][0-9].[1-9]* | [0-9][0-9][0-9][0-9].[0-9][0-9].[0-9][0-9]-rc.[1-9]* | [0-9][0-9][0-9][0-9].[0-9][0-9].[0-9][0-9].[1-9]*-rc.[1-9]*) ;;
  *) echo "stage-release: '$version' is not a date version (YYYY.MM.DD[.N][-rc.K])" >&2; exit 2 ;;
esac
case ${SPROUTD_TARGET:-x86_64-linux-gnu.2.31} in
  x86_64-linux-gnu.2.31) arch=x64 ;;
  aarch64-linux-gnu.2.31) arch=arm64 ;;
  *) echo "stage-release: SPROUTD_TARGET=$SPROUTD_TARGET is not x86_64-linux-gnu.2.31 or aarch64-linux-gnu.2.31" >&2; exit 2 ;;
esac

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
host=$gen/generation/native-host
for f in native-host module-a.so module-b.so libsprout-native.so; do
  [ -f "$host/$f" ] || { echo "stage-release: $host/$f is missing: run bun run build first" >&2; exit 1; }
done
mkdir -p "$out"
out=$(CDPATH='' cd -- "$out" && pwd)

name=sproutd-$version-linux-$arch
work=$(mktemp -d "${TMPDIR:-/tmp}/sproutd-stage.XXXXXX")
trap 'rm -rf "$work"' EXIT
dir=$work/$name
mkdir "$dir" "$dir/bin"
cp "$host/native-host" "$dir/native-host"
ln -s native-host "$dir/sproutd"
cp "$root/scripts/sproutd" "$dir/bin/sproutd"
chmod 755 "$dir/bin/sproutd" "$dir/native-host"
printf '%s\n' "$version" > "$dir/VERSION"   # what `sproutd --version` prints
cp "$host/module-a.so" "$host/module-b.so" "$host/libsprout-native.so" "$dir/"
# The binaries embed BearSSL, Porffor (MIT), Monocypher (BSD-2-Clause) and others, and link uWebSockets (Apache-2.0): their notices
# must travel with the binaries.
cp "$root/LICENSE" "$root/NOTICE" "$root/THIRD-PARTY.md" "$dir/"
chmod 644 "$dir/LICENSE" "$dir/NOTICE" "$dir/THIRD-PARTY.md"
tar -czf "$out/$name.tar.gz" -C "$work" "$name"
( cd "$out" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256" )
printf '%s\n' "$out/$name.tar.gz"
