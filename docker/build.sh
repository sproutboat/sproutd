#!/bin/sh
# Build one of the sproutd images from a release's files.
#
#   docker/build.sh VARIANT DIST VERSION ARCH [docker build options...]
#
#   VARIANT  slim (serve only, docker/slim.Dockerfile) or full (with the compiler, docker/full.Dockerfile)
#   DIST     a directory holding the release's files for ARCH: sproutd-VERSION-linux-ARCH.tar.gz, and for full the compile kit
#            (sproutd-kit-VERSION.tar.gz for x64, sproutd-kit-VERSION-linux-arm64.tar.gz for arm64). scripts/stage-release.sh and
#            build/kit.ts write them. The image holds exactly those bytes.
#   VERSION  the release version (YYYY.MM.DD[.N][-rc.K]); it goes into the image's version label
#   ARCH     x64 or arm64: the image's platform is linux/amd64 or linux/arm64
#
# Everything after ARCH goes to `docker buildx build` as it is: --tag NAME, --load, --output type=image,push-by-digest=true,..., and so on.
# The build downloads Bun for the full image (from Bun's GitHub release, checked against the SHA-256 that scripts/install.sh pins).
# On a machine of the other architecture the full image's package step runs under emulation (CI builds each architecture on its own runner).
#
# Layer digests: the build passes SOURCE_DATE_EPOCH, a fixed time. With `rewrite-timestamp=true` on the image output (release.yml sets it) every file
# time later than it is set to it, so the same files make the same layer in every build and an upgrade pulls only the layers whose files changed.
# Without that output option the build still works and the layers just carry the build's own times. Keep the value as it is: a new one changes every
# layer that holds a file newer than it, once.
set -eu

[ $# -ge 4 ] || { echo "usage: docker/build.sh slim|full DIST VERSION x64|arm64 [docker build options...]" >&2; exit 2; }
variant=$1; dist=$2; version=$3; arch=$4
shift 4

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
case $arch in
  x64) platform=linux/amd64; kit=sproutd-kit-$version.tar.gz; bun_zip=bun-linux-x64.zip; bun_pin=BUN_SHA256_X64 ;;
  arm64) platform=linux/arm64; kit=sproutd-kit-$version-linux-arm64.tar.gz; bun_zip=bun-linux-aarch64.zip; bun_pin=BUN_SHA256_ARM64 ;;
  *) echo "docker/build.sh: ARCH is x64 or arm64, not '$arch'" >&2; exit 2 ;;
esac
tarball=sproutd-$version-linux-$arch.tar.gz
case $variant in slim | full) ;; *) echo "docker/build.sh: VARIANT is slim or full, not '$variant'" >&2; exit 2 ;; esac
[ -f "$dist/$tarball" ] || { echo "docker/build.sh: $dist/$tarball is missing" >&2; exit 1; }
if [ "$variant" = full ]; then [ -f "$dist/$kit" ] || { echo "docker/build.sh: $dist/$kit is missing" >&2; exit 1; }; fi

epoch=1795392000
revision=${GITHUB_SHA:-$(git -C "$root" rev-parse HEAD 2>/dev/null || echo unknown)}
ctx=$(mktemp -d "${TMPDIR:-/tmp}/sproutd-image.XXXXXX")
trap 'rm -rf "$ctx"' EXIT
cp "$dist/$tarball" "$ctx/$tarball"

set -- --platform "$platform" --file "$root/docker/$variant.Dockerfile" \
  --build-arg "SPROUTD_TARBALL=$tarball" --build-arg "VERSION=$version" --build-arg "REVISION=$revision" --build-arg "SOURCE_DATE_EPOCH=$epoch" "$@"
if [ "$variant" = full ]; then
  cp "$dist/$kit" "$ctx/$kit"
  # The Bun pin is read from the installer, so the image and the installer can never use different Bun builds.
  bun_version=$(sed -n 's/^BUN_VERSION=//p' "$root/scripts/install.sh")
  bun_sha=$(sed -n "s/^$bun_pin=//p" "$root/scripts/install.sh")
  [ -n "$bun_version" ] && [ -n "$bun_sha" ] || { echo "docker/build.sh: no Bun pin in scripts/install.sh" >&2; exit 1; }
  set -- --build-arg "SPROUTD_KIT_TARBALL=$kit" --build-arg "BUN_VERSION=$bun_version" --build-arg "BUN_ZIP=$bun_zip" --build-arg "BUN_SHA256=$bun_sha" "$@"
fi
docker buildx build "$@" "$ctx"
