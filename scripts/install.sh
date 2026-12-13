#!/bin/sh
# Install sproutd, the open-source Workers-compatible runtime (Linux x86-64).
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --prefix DIR
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --version 2026.12.10    (pin a release instead of the latest)
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --no-bun     (serve-only: no compiler)
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --service    (a systemd user service that serves a folder of apps)
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --uninstall-service
# Docs: https://sproutboat.com/docs/get-started/sproutd
#
# Installs the newest FINAL release of sproutboat/sproutd, found when the script runs (nothing in this file names a version; a
# release candidate is a GitHub pre-release and is never the latest). --version X or SPROUTD_VERSION=X pins one instead.
# Downloads the daemon and the compile kit from the GitHub release over https, checks both against the
# release's published SHA-256 files, downloads the pinned Bun the kit compiles with from Bun's own GitHub
# release and checks it against its pinned SHA-256, and installs them under PREFIX (default ~/.local):
#   PREFIX/share/sproutd/<version>/{daemon,kit,bun}   PREFIX/share/sproutd/current -> <version>
#   PREFIX/bin/sproutd -> current/daemon/bin/sproutd, the front command: it compiles a project with the kit when its
#   source changed, with current/bun/bun (sproutd's own Bun, never put on PATH), and runs the daemon,
#   current/daemon/sproutd. The binaries need glibc Linux x86-64 (not Alpine/musl, not NixOS without nix-ld).
# Needs curl, tar and unzip (not unzip with --no-bun). No sudo, no telemetry. Nothing is written outside PREFIX and a
# temp directory (and, with --service, the unit file in ~/.config/systemd/user).
#
# --service also installs and starts a systemd USER unit, sproutd.service, that runs
#   PREFIX/share/sproutd/current/daemon/bin/sproutd serve PREFIX/share/sproutd/apps --state PREFIX/share/sproutd/state --listen 127.0.0.1:8787
# (--listen [HOST:]PORT sets the address, and a re-run without it keeps the installed unit's), with its logs in the journal. A service is serve-only: --with-bun adds the
# compiler. Run it again to upgrade: the apps and the state stay, and the unit restarts when something changed. The unit
# stops at logout and does not start at boot until linger is on: the installer tries `loginctl enable-linger` as you, and
# if that is refused it prints the one line that needs sudo (it never runs sudo). --uninstall-service stops and removes the
# unit and keeps the apps, the state and the install. Needs a Linux with systemd as PID 1 and a user manager (an ssh login has
# one), and a user that is not root.
#
#   --version X                           same as SPROUTD_VERSION=X (the flag wins)
#   SPROUTD_VERSION=<YYYY.MM.DD[.N][-rc.K]>|latest  release to install (default and `latest`: the newest final release, looked up on
#                                         GitHub when the script runs, never a release candidate)
#   SPROUTD_DOWNLOAD_BASE=<url>           directory that holds the release files, for a mirror (default: the GitHub release
#                                         download URL of the version). A mirror is not asked what is latest: it needs a version.
#   SPROUTD_NO_BUN=1                      same as --no-bun: no Bun, so no compiling; apps compiled already still serve
#   SPROUTD_BUN_DOWNLOAD_BASE=<url>       directory that holds bun-linux-x64.zip, for a mirror (default: Bun's GitHub release)
#   SPROUTD_ALLOW_HTTP=1                  TEST HATCH: with SPROUTD_DOWNLOAD_BASE / SPROUTD_BUN_DOWNLOAD_BASE, allow plain http
#   SPROUTD_GITHUB_WEB=<url>, SPROUTD_GITHUB_API=<url>   TEST HATCHES: stand-ins for https://github.com and https://api.github.com
#                                         (plain http only with SPROUTD_ALLOW_HTTP=1)
#   SPROUTD_SYSTEMD_DIR=<dir>             TEST HATCH: the directory whose presence says systemd is PID 1 (default /run/systemd/system)
set -eu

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

# The systemd user manager of this login, or a refusal (and nothing created). Sets XDG_RUNTIME_DIR when a login left it unset. The
# state of the whole system (is-system-running: "degraded" is common and harmless) is not asked, only that the user manager answers.
need_user_systemd() {
  [ "$(id -u)" != 0 ] || die "run this as the user that will own the apps, not as root: the service is a systemd user unit, and nothing here needs root."
  [ -d "${SPROUTD_SYSTEMD_DIR:-/run/systemd/system}" ] && command -v systemctl >/dev/null 2>&1 ||
    die "--service needs systemd (as PID 1) and this system does not have it. Run sproutd under your own supervisor instead: sproutd serve DIR --state DIR."
  if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then XDG_RUNTIME_DIR=/run/user/$(id -u); export XDG_RUNTIME_DIR; fi
  systemctl --user show-environment >/dev/null 2>&1 ||
    die "systemd has no user manager for this login. Log in again with ssh (su and sudo -u do not start one), or ask an administrator to run: sudo loginctl enable-linger $(id -un)"
}

# --listen [HOST:]PORT: the part after the last colon is a port; nothing that systemd or a shell would read in a word.
valid_listen() {
  case $1 in "" | *[!]A-Za-z0-9.:*_[-]*) return 1 ;; esac
  case ${1##*:} in "" | *[!0-9]*) return 1 ;; esac
  return 0
}

# Is linger on for this user? Tries to turn it on as the user (many systems allow it), and never uses sudo. Prints nothing; the
# caller reads the answer.
linger_on() {
  lu=$(id -un)
  case $(loginctl show-user "$lu" -p Linger 2>/dev/null) in Linger=yes) return 0 ;; esac
  loginctl --no-ask-password enable-linger "$lu" </dev/null >/dev/null 2>&1 || :
  case $(loginctl show-user "$lu" -p Linger 2>/dev/null) in Linger=yes) return 0 ;; esac
  return 1
}

# Where the unit file goes: the user's systemd directory.
unit_path() {
  uc=${XDG_CONFIG_HOME:-${HOME:+$HOME/.config}}
  [ -n "$uc" ] || return 1
  printf '%s/systemd/user/sproutd.service\n' "$uc"
}

uninstall_service() {
  [ "$(uname -s)" = Linux ] || die "sproutd runs on Linux only, and this is $(uname -s)."
  need_user_systemd
  unit=$(unit_path) || die "HOME is not set"
  if [ ! -e "$unit" ]; then say "No sproutd service is installed ($unit does not exist). Nothing changed."; return 0; fi
  # stop first (the daemon drains for up to 15 s), then forget the unit; each step tolerates the one before it having been done.
  systemctl --user disable --now sproutd.service >/dev/null 2>&1 || :
  rm -f "$unit"
  systemctl --user daemon-reload >/dev/null 2>&1 || :
  systemctl --user reset-failed sproutd.service >/dev/null 2>&1 || :
  say "Stopped and removed the sproutd service ($unit)."
  say "Kept: the install (${prefix:-~/.local}/share/sproutd), the apps and the state. Run the installer with --service to start it again."
}

# The systemd user unit, started or restarted as needed. Uses main's share, ver, listen, bin, with_bun and changed.
install_service() {
  unit=$(unit_path) || die "HOME is not set"
  apps=$share/apps; state=$share/state
  if [ "$listen_given" = 0 ] && [ -f "$unit" ]; then
    kept=$(sed -n 's/^ExecStart=.* --listen \([^ ]*\)$/\1/p' "$unit")
    if [ -n "$kept" ] && valid_listen "$kept"; then listen=$kept; fi
  fi
  mkdir -p "${unit%/*}" "$apps" "$state" || die "cannot create the unit directory, $apps and $state"
  chmod 700 "$state"
  # ExecStart goes through current, so an upgrade is a new current and a restart. KillMode=mixed: SIGTERM goes to the daemon
  # alone, which drains its own workers (5 s of delay and up to 10 s of drain, see docs/operations.md); what is left after
  # TimeoutStopSec is killed. Restart=on-failure with a pause, so a taken port does not spin.
  want=$(cat <<EOF
[Unit]
Description=sproutd, the Workers-compatible runtime
Documentation=https://sproutboat.com/docs/get-started/sproutd
After=network.target

[Service]
Type=simple
ExecStart=$share/current/daemon/bin/sproutd serve $apps --state $state --listen $listen
Restart=on-failure
RestartSec=2
KillMode=mixed
TimeoutStopSec=20
SyslogIdentifier=sproutd

[Install]
WantedBy=default.target
EOF
)
  if [ -f "$unit" ] && [ "$(cat "$unit")" = "$want" ]; then :
  else
    printf '%s\n' "$want" > "$unit.new" && mv "$unit.new" "$unit" || die "cannot write $unit"
    changed=1
  fi
  systemctl --user daemon-reload || die "systemctl --user daemon-reload failed"
  systemctl --user enable sproutd.service >/dev/null 2>&1 || die "could not enable the unit: see systemctl --user status sproutd"
  if systemctl --user is-active --quiet sproutd.service; then
    if [ "$changed" = 1 ]; then say "Restarting sproutd ..."; systemctl --user restart sproutd.service || die "could not restart the service: see journalctl --user -u sproutd"
    else say "The service is running and nothing changed."; fi
  else
    say "Starting sproutd ..."; systemctl --user start sproutd.service || die "could not start the service: see journalctl --user -u sproutd"
  fi
  probe=${listen%:*}; port=${listen##*:}
  case $probe in '*' | 0.0.0.0 | '::' | '[::]') probe=127.0.0.1 ;; esac
  n=0
  until curl -fsS -o /dev/null --max-time 2 "http://$probe:$port/ready" 2>/dev/null; do
    n=$((n + 1))
    [ "$n" -le 60 ] || die "the service started but does not answer on $probe:$port yet (a start compiles first when the compiler is installed): see journalctl --user -u sproutd"
    sleep 1
  done
  say "sproutd $ver is serving on $listen (systemd user service sproutd.service)."
  say
  say "  apps    $apps      one folder for each app (sproutd serve watches it)"
  say "  state   $state     the apps' data and the operator socket"
  say "  unit    $unit"
  say
  say "  systemctl --user status sproutd"
  say "  journalctl --user -u sproutd -f"
  say "  sproutd status --state $state"
  say
  if linger_on; then say "Linger is on: the service keeps running after you log out and starts at boot."
  else
    say "The service stops when you log out and does not start at boot until linger is on for this user. This installer never"
    say "uses sudo; run this once, as a user that has it:"
    say
    say "  sudo loginctl enable-linger $(id -un)"
  fi
  say
  if [ "$with_bun" = 1 ]; then say "The compiler is installed too, so source dropped into $apps is compiled."
  else say "Serve-only: apps must be compiled already (sproutd build elsewhere, then copy the output into $apps). --with-bun adds the compiler."; fi
  say "To remove the service and keep everything else: re-run this installer with --uninstall-service."
  say
  say "Docs: https://sproutboat.com/docs/get-started/sproutd"
}

# The version of the newest final release of REPO, asked of GitHub now. Prints it, or dies saying why.
# The answer comes from the redirect of https://github.com/REPO/releases/latest: GitHub points it at the newest release that is
# not a pre-release and not a draft, so a release candidate is never it. That is a web page and not the API, so it has no
# rate limit of 60 requests an hour per address (a shared office, CI or NAT address hits that), and it needs no token. Only the
# Location header is read, nothing is followed. If it gives no answer, the API's releases/latest is asked, which says the same
# in JSON, and its rate-limit answer gets its own message.
latest_version() {
  web=${SPROUTD_GITHUB_WEB:-https://github.com}; web=${web%/}
  api=${SPROUTD_GITHUB_API:-https://api.github.com}; api=${api%/}
  gproto='=https'
  for u in "$web" "$api"; do
    case $u in
      https://*) ;;
      http://*) [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http GitHub URL: sproutd looks up its release over https only"; gproto='=http,https' ;;
      *) die "the GitHub URL must start with https://" ;;
    esac
  done
  lv=
  out=$(curl -sS --connect-timeout 15 --max-time 30 --proto "$gproto" -o /dev/null -w '%{http_code} %{redirect_url}' "$web/$REPO/releases/latest" 2>/dev/null) || out=
  wcode=${out%% *}; loc=${out#* }
  case $loc in */releases/tag/*) lv=${loc##*/releases/tag/}; lv=${lv#v} ;; esac
  if [ -z "$lv" ]; then
    out=$(curl -sS --connect-timeout 15 --max-time 30 --proto "$gproto" -H 'Accept: application/vnd.github+json' -w '\n%{http_code}' "$api/repos/$REPO/releases/latest" 2>/dev/null) || out=
    acode=$(printf '%s\n' "$out" | sed -n '$p')
    case $acode in
      200) lv=$(printf '%s\n' "$out" | tr ',' '\n' | sed -n 's/.*"tag_name" *: *"v\{0,1\}\([^"]*\)".*/\1/p' | sed -n '1p') ;;
      403 | 429) die "GitHub is rate-limiting this address (the release page answered ${wcode:-nothing}, the API answered $acode), so the latest release cannot be looked up. Wait a while, or pass --version X to install one without the lookup (releases: https://github.com/$REPO/releases)." ;;
      404) die "github.com/$REPO has no published release to install (the API answered 404). Pass --version X if you know one." ;;
      "" | 000) die "cannot reach GitHub ($web) to look up the latest release. Check the network and any proxy, or pass --version X to install one without the lookup (releases: https://github.com/$REPO/releases)." ;;
      *) die "GitHub answered HTTP $acode when asked for the latest release. Try again, or pass --version X to install one without the lookup." ;;
    esac
    [ -n "$lv" ] || die "GitHub's answer for the latest release has no tag_name. Pass --version X to install one without the lookup."
  fi
  printf '%s\n' "$lv"
}

main() {
  prefix=${HOME:+$HOME/.local}
  with_bun=1; bun_flag=
  [ "${SPROUTD_NO_BUN:-}" = 1 ] && with_bun=0
  service=0 uninstall=0 listen=''; version_flag=''
  while [ $# -gt 0 ]; do
    case $1 in
      --prefix) [ $# -ge 2 ] || die "--prefix needs a directory"; prefix=$2; shift 2 ;;
      --prefix=*) prefix=${1#--prefix=}; shift ;;
      --no-bun) with_bun=0; bun_flag=no; shift ;;
      --with-bun) bun_flag=with; shift ;;
      --version) [ $# -ge 2 ] || die "--version needs a version (YYYY.MM.DD[.N][-rc.K]) or latest"; version_flag=$2; shift 2 ;;
      --version=*) version_flag=${1#--version=}; shift ;;
      --service) service=1; shift ;;
      --uninstall-service) uninstall=1; shift ;;
      --listen) [ $# -ge 2 ] || die "--listen needs [HOST:]PORT"; listen=$2; shift 2 ;;
      --listen=*) listen=${1#--listen=}; shift ;;
      -h|--help) say "usage: install.sh [--version X] [--prefix DIR] [--no-bun | --with-bun] [--service [--listen [HOST:]PORT]] [--uninstall-service]"
        say "  default: the newest final release, looked up on GitHub when this runs; --version X (or SPROUTD_VERSION=X) pins one"
        say "  default prefix: ~/.local; --no-bun: serve-only, no compiler"
        say "  --service: also install and start a systemd user service that serves PREFIX/share/sproutd/apps (serve-only unless --with-bun;"
        say "             listens on 127.0.0.1:8787 unless --listen says otherwise; run it again to upgrade)"
        say "  --uninstall-service: stop and remove that service, keep the apps and the state"
        exit 0 ;;
      *) die "unknown option $1" ;;
    esac
  done
  case $prefix in /*) ;; *) die "pass an absolute --prefix DIR (HOME is not set, or the path is relative)" ;; esac
  [ "$service$uninstall" != 11 ] || die "--service and --uninstall-service cannot be used together"
  [ -z "$listen" ] || [ "$service" = 1 ] || die "--listen is for --service (to listen elsewhere without a service: sproutd serve DIR --listen [HOST:]PORT)"
  [ -z "$listen" ] || valid_listen "$listen" || die "--listen takes [HOST:]PORT, such as 127.0.0.1:8787 or 0.0.0.0:8080"
  # No --listen: an upgrade keeps the address the installed unit has (install_service reads it), else 127.0.0.1:8787.
  listen_given=0; [ -z "$listen" ] || listen_given=1
  listen=${listen:-127.0.0.1:8787}; case $listen in *:*) ;; *) listen=127.0.0.1:$listen ;; esac
  # A service is serve-only by default: a server serves; --with-bun puts the compiler on it too.
  if [ "$service" = 1 ]; then
    case $bun_flag in with) with_bun=1 ;; *) with_bun=0 ;; esac
  elif [ "$bun_flag" = with ]; then with_bun=1; fi
  # A path goes into the unit file, so it must be one that systemd reads as it is written.
  case $prefix in *[!A-Za-z0-9_./+@:,-]*) [ "$service" = 0 ] || die "for --service the prefix may only have letters, digits and _ . / + @ : , - (it goes into a systemd unit): '$prefix'" ;; esac

  if [ "$uninstall" = 1 ]; then uninstall_service; return 0; fi

  [ "$(uname -s)" = Linux ] || die "sproutd runs on Linux x86-64 only, and this is $(uname -s) $(uname -m)."
  case $(uname -m) in x86_64|amd64) ;; *) die "sproutd runs on Linux x86-64 only, and this is Linux $(uname -m): sproutd has no ARM release yet." ;; esac
  [ "$service" = 0 ] || need_user_systemd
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

  # A mirror and the GitHub test hatch: plain http only with the test hatch. Checked before any lookup.
  base=${SPROUTD_DOWNLOAD_BASE:-}; base=${base%/}; proto='=https'
  case $base in
    "" | https://*) ;;
    http://*) [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http URL: sproutd installs over https only"; proto='=http,https' ;;
    *) die "the download URL must start with https://" ;;
  esac
  if [ -z "$base" ] && [ -n "${SPROUTD_GITHUB_WEB:-}" ]; then
    case $SPROUTD_GITHUB_WEB in
      https://*) ;;
      http://*) [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http URL: sproutd installs over https only"; proto='=http,https' ;;
      *) die "the GitHub URL must start with https://" ;;
    esac
  fi

  # The release: --version, else SPROUTD_VERSION, else the newest final release as GitHub says today.
  ver=${version_flag:-${SPROUTD_VERSION:-}}
  if [ -z "$ver" ] || [ "$ver" = latest ]; then
    [ -z "$base" ] || die "SPROUTD_DOWNLOAD_BASE (a mirror) cannot say which release is the latest: pass --version X"
    ver=$(latest_version) || exit 1
    # GitHub's latest release is never a pre-release; refuse one anyway rather than install a candidate by accident.
    case $ver in *-rc.*) die "the latest release is '$ver', a release candidate: pass --version <version> to install one on purpose" ;; esac
    date_version "$ver" || die "GitHub's latest release is tagged '$ver', which is not a sproutd version (YYYY.MM.DD[.N]). Pass --version X to install one."
    say "Latest release: $ver (looked up on GitHub just now; --version X installs another)"
  fi
  date_version "$ver" || die "'$ver' is not a sproutd version (expected YYYY.MM.DD, YYYY.MM.DD.N, or either with -rc.K)"

  [ -n "$base" ] || base=${SPROUTD_GITHUB_WEB:-https://github.com}/$REPO/releases/download/v$ver; base=${base%/}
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

  share=$prefix/share/sproutd; dest=$share/$ver; bin=$prefix/bin
  # A service re-run of a version that is installed completely changes nothing on disk: nothing is downloaded and the files a
  # running daemon uses are not replaced. (Other modes reinstall, as they always did.)
  reuse=0
  if [ "$service" = 1 ] && [ -x "$dest/daemon/sproutd" ] && [ -x "$dest/daemon/bin/sproutd" ] && [ -f "$dest/kit/compile" ] &&
    { [ "$with_bun" = 0 ] || [ -x "$dest/bun/bun" ]; }; then reuse=1; fi

  changed=0
  if [ "$reuse" = 0 ]; then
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
    changed=1
  else
    say "sproutd $ver is already installed in $dest (nothing downloaded)."
    if [ "$(readlink "$share/current" 2>/dev/null)" != "$dest" ]; then ln -sfn "$dest" "$share/current"; changed=1; fi
    mkdir -p "$bin" && ln -sf "$share/current/daemon/bin/sproutd" "$bin/sproutd"
  fi

  [ "$reuse" = 1 ] || say "Installed sproutd $ver in $dest"
  case ":${PATH:-}:" in *":$bin:"*) ;; *) say; say "$bin is not on your PATH. Add it:"; say "  export PATH=\"$bin:\$PATH\"" ;; esac
  say
  if [ "$service" = 1 ]; then install_service; return 0; fi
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
