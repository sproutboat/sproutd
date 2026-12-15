#!/bin/sh
# The release's checksums file as JSON on stdout: the SHA-256 and size of every sproutd-*.tar.gz in DIST (the runtime tarballs and the
# compile kits of every architecture). scripts/install.sh checks each download against it (sproutd-VERSION-checksums.json).
#
#   scripts/release-checksums.sh DIST VERSION TAG REPOSITORY COMMIT
set -eu
[ $# -eq 5 ] || { echo "usage: scripts/release-checksums.sh DIST VERSION TAG REPOSITORY COMMIT" >&2; exit 2; }
dist=$1 version=$2 tag=$3 repo=$4 commit=$5
cd "$dist"
set -- sproutd-*.tar.gz
[ -f "$1" ] || { echo "release-checksums: no sproutd-*.tar.gz in $dist" >&2; exit 1; }
# Collected first, so that a failure of sha256sum or stat stops the script (a failure inside a pipeline's first command would not).
lines=$(for f in "$@"; do printf '%s\t%s\t%s\n' "$f" "$(sha256sum "$f" | cut -d' ' -f1)" "$(stat -c %s "$f")"; done)
printf '%s\n' "$lines" | jq -Rn --arg version "$version" --arg tag "$tag" --arg repo "$repo" --arg commit "$commit" \
  '{schema: 1, version: $version, tag: $tag, repository: $repo, commit: $commit,
    assets: ([inputs | split("\t") | {key: .[0], value: {sha256: .[1], size: (.[2] | tonumber)}}] | from_entries)}'
