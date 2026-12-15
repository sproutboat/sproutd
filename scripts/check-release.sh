#!/bin/sh
# Check the release files of one architecture, as release.yml and ci.yml pack them.
#
#   scripts/check-release.sh DIST VERSION [ARCH]
#
#   DIST     the directory holding sproutd-VERSION-linux-ARCH.tar.gz and the compile kit, each with its .sha256 file
#   VERSION  the release version (the tag without the v)
#   ARCH     x64 or arm64 (default: the one SPROUTD_TARGET names, x64 without it)
#
# It checks the checksums, that the runtime tarball unpacks to the layout the installer expects and that its daemon is built for ARCH,
# that the front command answers `--version`, that the licence files are there and not empty, and that the kit's manifest names every file
# it holds, carries the target of ARCH, and holds no daemon. The check for names that must not appear in a public kit needs a secret and
# stays in release.yml. Exits non-zero on the first failure, with the reason on stderr.
set -eu

[ $# -ge 2 ] || { echo "usage: scripts/check-release.sh DIST VERSION [x64|arm64]" >&2; exit 2; }
dist=$1
version=$2
arch=${3:-}
if [ -z "$arch" ]; then
  case ${SPROUTD_TARGET:-x86_64-linux-gnu.2.31} in aarch64-linux-gnu.2.31) arch=arm64 ;; *) arch=x64 ;; esac
fi
case $arch in
  x64) kit=sproutd-kit-$version; target=x86_64-linux-gnu.2.31; machine=62 ;;
  arm64) kit=sproutd-kit-$version-linux-arm64; target=aarch64-linux-gnu.2.31; machine=183 ;;
  *) echo "check-release: ARCH is x64 or arm64, not '$arch'" >&2; exit 2 ;;
esac
name=sproutd-$version-linux-$arch
fail() { echo "check-release ($arch): $*" >&2; exit 1; }

dist=$(CDPATH='' cd -- "$dist" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/sproutd-check.XXXXXX")
trap 'rm -rf "$work"' EXIT
cd "$dist"

test -s "$name.tar.gz" || fail "$name.tar.gz is missing"
sha256sum -c "$name.tar.gz.sha256" >/dev/null || fail "$name.tar.gz does not match its .sha256 file"
tar -xzf "$name.tar.gz" -C "$work"
d=$work/$name
test -x "$d/sproutd" || fail "the sproutd symlink does not resolve to an executable"
test -x "$d/native-host" || fail "native-host is missing"
test -x "$d/bin/sproutd" || fail "the front command bin/sproutd is missing"
sh -n "$d/bin/sproutd" || fail "bin/sproutd does not parse"
test "$("$d/bin/sproutd" --version)" = "sproutd $version" || fail "bin/sproutd --version is not 'sproutd $version'"
for f in module-a.so module-b.so libsprout-native.so; do test -f "$d/$f" || fail "$f is missing"; done
# The ELF header says what the daemon is built for: e_machine 62 is x86-64, 183 is aarch64.
got=$(od -An -tu2 -j18 -N2 "$d/native-host" | tr -d ' ')
test "$got" = "$machine" || fail "native-host is built for ELF machine $got, not $machine ($arch)"
for f in LICENSE NOTICE THIRD-PARTY.md; do test -s "$d/$f" || fail "the runtime tarball lacks $f"; done

test -s "$kit.tar.gz" || fail "$kit.tar.gz is missing"
sha256sum -c "$kit.tar.gz.sha256" >/dev/null || fail "$kit.tar.gz does not match its .sha256 file"
tar -xzf "$kit.tar.gz" -C "$work"
k=$work/$kit
test -x "$k/compile" || fail "the kit's compile entry is missing"
for f in LICENSE NOTICE THIRD-PARTY.md; do test -f "$k/$f" || fail "the kit lacks $f"; done
test -d "$k/porffor" || fail "the kit lacks porffor/"
test "$(jq -r '.target' "$k/manifest.json")" = "$target" || fail "the kit's manifest target is not $target"
test "$(jq -r '.version' "$k/manifest.json")" = "$version" || fail "the kit's manifest version is not $version"
( cd "$k" && find . -type f | sed 's|^\./||' | sort ) > "$work/packed.txt"
{ jq -r '.files | keys[]' "$k/manifest.json"; echo manifest.json; } | sort -u > "$work/named.txt"
diff -u "$work/named.txt" "$work/packed.txt" >&2 || fail "the compile kit holds a file its manifest does not name"
# A `! cmd` line never stops a `set -e` shell, so this is an `if`.
if tar -tzf "$kit.tar.gz" | grep -E 'native-host/(native-host|module-b\.so|libsprout-native\.so)$' >&2; then fail "the compile kit carries the daemon or its libraries"; fi
echo "check-release ($arch): $name.tar.gz and $kit.tar.gz are good ($(wc -l < "$work/packed.txt") files in the kit)"
