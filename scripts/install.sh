#!/bin/sh
# Install sproutd, the open-source Workers-compatible runtime (Linux x86-64).
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --prefix DIR
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --no-bun     (serve-only: no compiler)
# Docs: https://sproutboat.com/docs/get-started/sproutd
#
# Downloads the daemon and the compile kit from the GitHub release over https, checks both against the
# release's published SHA-256 files, downloads the pinned Bun the kit compiles with from Bun's own GitHub
# release and checks it against its pinned SHA-256, and installs them under PREFIX (default ~/.local):
#   PREFIX/share/sproutd/<version>/{daemon,kit,bun}   PREFIX/share/sproutd/current -> <version>
#   PREFIX/bin/sproutd -> current/daemon/bin/sproutd, the front command: it compiles a project with the kit when its
#   source changed, with current/bun/bun (sproutd's own Bun, never put on PATH), and runs the daemon,
#   current/daemon/sproutd. The binaries need glibc Linux x86-64 (not Alpine/musl, not NixOS without nix-ld).
# Needs curl, tar and unzip (not unzip with --no-bun). No sudo, no telemetry. Nothing is written outside PREFIX and a
# temp directory.
#
#   SPROUTD_VERSION=<YYYY.MM.DD[.N][-rc.K]>|latest  release to install (default: the pinned version below; latest is the newest
#                                         final release, never a release candidate)
#   SPROUTD_DOWNLOAD_BASE=<url>           directory that holds the release files, for a mirror (default: the
#                                         GitHub release download URL of the version)
#   SPROUTD_NO_BUN=1                      same as --no-bun: no Bun, so no compiling; apps compiled already still serve
#   SPROUTD_BUN_DOWNLOAD_BASE=<url>       directory that holds bun-linux-x64.zip, for a mirror (default: Bun's GitHub release)
#   SPROUTD_ALLOW_HTTP=1                  TEST HATCH: with SPROUTD_DOWNLOAD_BASE / SPROUTD_BUN_DOWNLOAD_BASE, allow plain http
set -eu

DEFAULT_VERSION=2026.12.10.2
REPO=sproutboat/sproutd
# The Bun the compile kit runs on: oven-sh/bun bun-v1.4.5, asset bun-linux-x64.zip, its SHA-256 as the release's
# SHASUMS256.txt gives it.
BUN_VERSION=1.4.5
BUN_ZIP=bun-linux-x64.zip
BUN_SHA256=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb

die() { printf 'sproutd install: %s\n' "$*" >&2; exit 1; }
# A version is the UTC date it shipped, plus .N (N = 1, 2, ...) for a later release on the same day, plus -rc.K (K = 1, 2, ...) for
# a release candidate: YYYY.MM.DD[.N][-rc.K]. N and K are positive integers without leading zeros.
date_version() {
  dv=$1
  case $dv in
    *-rc.*)
      case ${dv#*-rc.} in "" | 0* | *[!0-9]*) return 1 ;; esac
      dv=${dv%%-rc.*}
      ;;
  esac
  case $dv in
    [0-9][0-9][0-9][0-9].[0-9][0-9].[0-9][0-9]) return 0 ;;
    [0-9][0-9][0-9][0-9].[0-9][0-9].[0-9][0-9].[1-9]*) case ${dv#????.??.??.} in *[!0-9]*) return 1 ;; esac; return 0 ;;
  esac
  return 1
}

say() { printf '%s\n' "$*"; }

# How to install unzip here, by /etc/os-release ID and ID_LIKE (SPROUTD_OS_RELEASE: TEST HATCH, another os-release file).
unzip_hint() {
  f=${SPROUTD_OS_RELEASE:-/etc/os-release}
  ids=$(sed -n 's/^ID\(_LIKE\)\{0,1\}=//p' "$f" 2>/dev/null | tr -d '"\047' | tr '\n' ' ') || ids=
  case " $ids " in
    *" debian "* | *" ubuntu "*) echo "sudo apt install unzip" ;;
    *" fedora "* | *" rhel "* | *" centos "*) echo "sudo dnf install unzip" ;;
    *" arch "*) echo "sudo pacman -S unzip" ;;
    *" suse "* | *" opensuse "* | *" sles "*) echo "sudo zypper install unzip" ;;
    *) echo "install unzip with your package manager" ;;
  esac
}

main() {
  prefix=${HOME:+$HOME/.local}
  with_bun=1
  [ "${SPROUTD_NO_BUN:-}" = 1 ] && with_bun=0
  while [ $# -gt 0 ]; do
    case $1 in
      --prefix) [ $# -ge 2 ] || die "--prefix needs a directory"; prefix=$2; shift 2 ;;
      --prefix=*) prefix=${1#--prefix=}; shift ;;
      --no-bun) with_bun=0; shift ;;
      -h|--help) say "usage: install.sh [--prefix DIR] [--no-bun]   (default prefix: ~/.local; --no-bun: serve-only, no compiler)"; exit 0 ;;
      *) die "unknown option $1" ;;
    esac
  done
  case $prefix in /*) ;; *) die "pass an absolute --prefix DIR (HOME is not set, or the path is relative)" ;; esac

  [ "$(uname -s)" = Linux ] || die "sproutd runs on Linux x86-64 only, and this is $(uname -s) $(uname -m)."
  case $(uname -m) in x86_64|amd64) ;; *) die "sproutd runs on Linux x86-64 only, and this is Linux $(uname -m). ARM is planned for a later release." ;; esac
  for t in curl tar tr sed; do command -v "$t" >/dev/null 2>&1 || die "$t is required"; done
  # unzip unpacks the Bun the compiler runs on (busybox's, when that is what the system has). Checked before anything is
  # downloaded or created; a serve-only install (--no-bun) does not need it.
  if [ "$with_bun" = 1 ]; then
    if command -v unzip >/dev/null 2>&1; then unzip_to() { unzip -q -o "$1" -d "$2"; }
    elif command -v busybox >/dev/null 2>&1 && busybox --list 2>/dev/null | grep -qx unzip; then unzip_to() { busybox unzip -q -o "$1" -d "$2"; }
    else die "unzip is required to unpack the Bun sproutd compiles with. Install it: $(unzip_hint), then run this again (or install serve-only, with no compiler: --no-bun)"; fi
  fi
  if command -v sha256sum >/dev/null 2>&1; then sha() { sha256sum "$1" | cut -d' ' -f1; }
  elif command -v shasum >/dev/null 2>&1; then sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
  else die "sha256sum or shasum is required to check the download"; fi

  ver=${SPROUTD_VERSION:-$DEFAULT_VERSION}
  if [ "$ver" = latest ]; then
    ver=$(curl -fsSL --proto '=https' --proto-redir '=https' "https://api.github.com/repos/$REPO/releases/latest" |
      tr ',' '\n' | sed -n 's/.*"tag_name" *: *"v\{0,1\}\([^"]*\)".*/\1/p' | head -n 1) || ver=
    # GitHub's latest release is never a pre-release; refuse one anyway rather than install a candidate by accident.
    case $ver in *-rc.*) die "the latest release is '$ver', a release candidate: pass SPROUTD_VERSION=<version> to install one on purpose" ;; esac
  fi
  date_version "$ver" || die "'$ver' is not a sproutd version (expected YYYY.MM.DD, YYYY.MM.DD.N, or either with -rc.K)"

  base=${SPROUTD_DOWNLOAD_BASE:-https://github.com/$REPO/releases/download/v$ver}; base=${base%/}; proto='=https'
  case $base in
    https://*) ;;
    http://*) [ -n "${SPROUTD_DOWNLOAD_BASE:-}" ] && [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http URL: sproutd installs over https only"; proto='=http,https' ;;
    *) die "the download URL must start with https://" ;;
  esac
  bun_base=${SPROUTD_BUN_DOWNLOAD_BASE:-https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION}; bun_base=${bun_base%/}; bun_proto='=https'
  case $bun_base in
    https://*) ;;
    http://*) [ -n "${SPROUTD_BUN_DOWNLOAD_BASE:-}" ] && [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http URL: sproutd installs over https only"; bun_proto='=http,https' ;;
    *) die "the Bun download URL must start with https://" ;;
  esac

  # The daemon and Bun are glibc programs: they start through the glibc loader, which musl systems (Alpine) and NixOS
  # without nix-ld do not have.
  if [ ! -e /lib64/ld-linux-x86-64.so.2 ] || { command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; }; then
    die "sproutd needs glibc Linux x86-64, and this system has no glibc loader (/lib64/ld-linux-x86-64.so.2): Alpine and other musl systems, and NixOS without nix-ld, are not supported."
  fi

  tmp=$(mktemp -d "${TMPDIR:-/tmp}/sproutd-install.XXXXXX") || die "cannot make a temp directory"
  stage=
  trap 'rm -rf "$tmp" ${stage:+"$stage"}' EXIT
  trap 'exit 1' INT TERM HUP

  tgz=sproutd-$ver-linux-x64.tar.gz; kit=sproutd-kit-$ver.tar.gz; sums=sproutd-$ver-checksums.json
  say "Downloading sproutd $ver ..."
  for f in "$tgz" "$tgz.sha256" "$kit" "$kit.sha256" "$sums"; do
    curl -fsSL --proto "$proto" --proto-redir '=https' -o "$tmp/$f" "$base/$f" || die "could not download $base/$f"
  done
  if [ "$with_bun" = 1 ]; then
    say "Downloading Bun $BUN_VERSION (the compiler runs on it; it stays inside sproutd's folder) ..."
    curl -fsSL --proto "$bun_proto" --proto-redir '=https' -o "$tmp/$BUN_ZIP" "$bun_base/$BUN_ZIP" || die "could not download $bun_base/$BUN_ZIP"
  fi

  # Each tarball must match its .sha256 file (hash and file name) and the checksums file. Nothing is installed before this passes.
  json=$(tr -d ' \n\r\t' < "$tmp/$sums")
  for f in "$tgz" "$kit"; do
    got=$(sha "$tmp/$f"); want=; name=; read -r want name < "$tmp/$f.sha256" || :
    [ "${name#\*}" = "$f" ] && [ "$want" = "$got" ] || die "checksum mismatch for $f (.sha256 file). Nothing was installed."
    pinned=$(printf '%s' "$json" | sed -n "s/.*\"$f\":{\"sha256\":\"\([0-9a-f]\{64\}\)\".*/\1/p")
    [ "$pinned" = "$got" ] || die "checksum mismatch for $f (checksums file). Nothing was installed."
  done
  if [ "$with_bun" = 1 ]; then
    [ "$(sha "$tmp/$BUN_ZIP")" = "$BUN_SHA256" ] || die "checksum mismatch for $BUN_ZIP (Bun $BUN_VERSION). Nothing was installed."
    say "Checked the downloads against the release checksums and Bun's pinned checksum."
  else
    say "Checked both downloads against the release checksums."
  fi

  share=$prefix/share/sproutd; dest=$share/$ver; bin=$prefix/bin
  mkdir -p "$share" "$bin" || die "cannot create $share and $bin"
  stage=$(mktemp -d "$share/.stage.XXXXXX") || die "cannot write to $share"
  chmod 755 "$stage"; mkdir "$stage/daemon" "$stage/kit"
  tar -xzf "$tmp/$tgz" -C "$stage/daemon" --strip-components=1 || die "could not unpack $tgz"
  tar -xzf "$tmp/$kit" -C "$stage/kit" --strip-components=1 || die "could not unpack $kit"
  [ -x "$stage/daemon/sproutd" ] && [ -x "$stage/daemon/bin/sproutd" ] && [ -f "$stage/kit/compile" ] || die "the release files do not have the expected layout"
  if [ "$with_bun" = 1 ]; then
    mkdir "$tmp/bunzip" "$stage/bun"
    unzip_to "$tmp/$BUN_ZIP" "$tmp/bunzip" || die "could not unpack $BUN_ZIP"
    [ -f "$tmp/bunzip/bun-linux-x64/bun" ] || die "$BUN_ZIP does not have the expected layout"
    mv "$tmp/bunzip/bun-linux-x64/bun" "$stage/bun/bun"; chmod 755 "$stage/bun/bun"
    got=$("$stage/bun/bun" --version 2>/dev/null) || got=
    [ "$got" = "$BUN_VERSION" ] || die "the downloaded Bun does not run here (expected $BUN_VERSION, got '${got:-nothing}'): sproutd needs glibc Linux x86-64"
  fi
  rm -rf "$dest"; mv "$stage" "$dest"; stage=
  ln -sfn "$dest" "$share/current"
  ln -sf "$share/current/daemon/bin/sproutd" "$bin/sproutd"

  say "Installed sproutd $ver in $dest"
  case ":${PATH:-}:" in *":$bin:"*) ;; *) say; say "$bin is not on your PATH. Add it:"; say "  export PATH=\"$bin:\$PATH\"" ;; esac
  say
  if [ "$with_bun" = 1 ]; then
    say "Next: write an app (a wrangler.jsonc and a handler) and serve it. sproutd compiles it first, with its own Bun"
    say "(nothing else to install; the first compile downloads Zig). A start with unchanged source compiles nothing."
  else
    say "Installed serve-only (--no-bun): sproutd serves apps compiled already (sproutd build elsewhere, then copy the output)."
    say "To compile here, re-run the installer without --no-bun, or pass --use-system-bun to use a Bun $BUN_VERSION+ on PATH."
  fi
  say
  if [ "$with_bun" = 1 ]; then say "  sproutd serve ./hello"; else say "  sproutd serve ./release      (a folder of apps from sproutd build --out)"; fi
  say "  curl http://hello.localhost:8787/"
  say
  say "Docs: https://sproutboat.com/docs/get-started/sproutd"
}

main "$@"
