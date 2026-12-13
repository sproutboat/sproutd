#!/usr/bin/env bash
# Real-systemd checks for `scripts/install.sh --service`, run by hand on a throwaway Linux x86-64 machine (a VM) as a normal
# user with a systemd user manager (an ssh login has one). It installs two real public releases from GitHub, so it needs
# network. Nothing here is run by CI: the unit tests in test/install-script.test.ts cover the same logic with a fake systemd.
#
#   test/install-service-vm.sh basic          install, re-run, upgrade, listen, stop, uninstall   (no sudo)
#   test/install-service-vm.sh logout         linger on, then off: does the service survive a logout?   (needs sudo)
#   test/install-service-vm.sh before-reboot  install with linger on, then reboot the machine yourself
#   test/install-service-vm.sh after-reboot   after the reboot: the service is up with no login
#
# INSTALLER=PATH   the install.sh to test (default: scripts/install.sh next to this file)
# OLD=VERSION      the older release the upgrade starts from (default 2026.12.10); the newer is the installer's default.
# It writes under ~/.local and ~/.config/systemd/user, and removes the unit at the end of `basic`.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
INSTALLER=${INSTALLER:-$HERE/../scripts/install.sh}
OLD=${OLD:-2026.12.10}
SHARE=$HOME/.local/share/sproutd
PORT=8787
fails=0

ok() { printf 'PASS %s\n' "$*"; }
bad() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }
check() { local what=$1; shift; if "$@"; then ok "$what"; else bad "$what"; fi; }
pid() { systemctl --user show sproutd -p MainPID --value; }
ready() { curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:${1:-$PORT}/ready"; }
# shellcheck disable=SC2120
wait_ready() { local n=0; while [ "$n" -lt 30 ]; do ready "$@" && return 0; n=$((n + 1)); sleep 1; done; return 1; }
install() { sh "$INSTALLER" --service "$@" 2>&1; }

basic() {
  # a clean slate: no unit, no install
  sh "$INSTALLER" --uninstall-service >/dev/null 2>&1
  rm -rf "$SHARE"

  SPROUTD_VERSION=$OLD install >/dev/null
  check "fresh install: the unit is active" systemctl --user is-active --quiet sproutd
  check "fresh install: /ready answers 200" ready
  check "the unit is enabled" systemctl --user is-enabled --quiet sproutd
  mkdir -p "$SHARE/apps/marker" && echo mine > "$SHARE/apps/marker/note"
  local tok p0 p1
  tok=$(sha256sum "$SHARE/state/admin.token" | cut -d' ' -f1)

  p0=$(pid)
  SPROUTD_VERSION=$OLD install >/dev/null
  p1=$(pid)
  check "a second run of the same version keeps the same process" test "$p0" = "$p1"

  install >/dev/null
  p1=$(pid)
  check "an upgrade restarts the unit (new process)" test "$p0" != "$p1"
  check "an upgrade moves current to the new version" test "$(readlink "$SHARE/current")" != "$SHARE/$OLD"
  check "an upgrade keeps the apps folder" test "$(cat "$SHARE/apps/marker/note")" = mine
  check "an upgrade keeps the state (same operator token)" test "$tok" = "$(sha256sum "$SHARE/state/admin.token" | cut -d' ' -f1)"
  check "after the upgrade /ready answers 200" wait_ready

  install --listen 0.0.0.0:8788 >/dev/null
  check "--listen changes the address" wait_ready 8788
  install >/dev/null
  check "a re-run without --listen keeps the installed address" grep -q -- '--listen 0.0.0.0:8788$' "$HOME/.config/systemd/user/sproutd.service"

  # stop: /ready goes 503 first, the stop takes the 5 s delay and ends in success, not a timeout or a kill
  local seen start end result
  seen=$( (for _ in $(seq 1 16); do curl -s -o /dev/null -w '%{http_code} ' --max-time 1 http://127.0.0.1:8788/ready; sleep 0.5; done) & start=$(date +%s); systemctl --user stop sproutd; end=$(date +%s); wait; echo "took=$((end - start))")
  result=$(systemctl --user show sproutd -p Result --value)
  check "stop: /ready answered 503 while draining ($seen)" test "${seen#*503}" != "$seen"
  check "stop: the result is success" test "$result" = success
  check "stop: it took 4 to 16 s" bash -c "t=${seen##*took=}; [ \"\$t\" -ge 4 ] && [ \"\$t\" -le 16 ]"

  install >/dev/null
  check "a stopped service is started again by a re-run" wait_ready 8788
  sh "$INSTALLER" --uninstall-service >/dev/null
  check "uninstall: the unit is gone" test ! -e "$HOME/.config/systemd/user/sproutd.service"
  check "uninstall: the service is not running" bash -c '! systemctl --user is-active --quiet sproutd'
  check "uninstall: apps, state and install are kept" test -f "$SHARE/apps/marker/note" -a -f "$SHARE/state/admin.token" -a -d "$SHARE/current"
  check "uninstall again says nothing is installed" bash -c "sh '$INSTALLER' --uninstall-service | grep -q 'No sproutd service'"
}

# Does the service survive the end of the user's last login? With linger on, yes; with it off, systemd stops the user manager
# and the service with it. A real login is needed (ssh to localhost with a throwaway key made here), and the script must run
# outside the user's own sessions and with sudo, so start it as a system unit:
#   sudo systemd-run --unit=sb-logout --collect --property=User=$USER --setenv=HOME=$HOME --setenv=XDG_RUNTIME_DIR=/run/user/$(id -u) \
#     --setenv=PATH=$PATH bash $PWD/test/install-service-vm.sh logout      then: sudo journalctl -u sb-logout
logout() {
  local u key shim lout; u=$(id -un); key=$HOME/.ssh/sb-logout-test; shim=$(mktemp -d)
  mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
  rm -f "$key" "$key.pub"; ssh-keygen -q -t ed25519 -N '' -f "$key" && cat "$key.pub" >> "$HOME/.ssh/authorized_keys"
  login() { ssh -i "$key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -o LogLevel=ERROR localhost "$@"; }
  # the same installer, with a loginctl that refuses enable-linger, to see what a user without the right to turn it on gets
  printf '#!/bin/sh\ncase "$*" in *enable-linger*) exit 1 ;; esac\nexec /usr/bin/loginctl "$@"\n' > "$shim/loginctl"; chmod +x "$shim/loginctl"

  login "sh '$INSTALLER' --uninstall-service" >/dev/null 2>&1
  sudo loginctl enable-linger "$u"
  login "sh '$INSTALLER' --service" >/dev/null
  # the login above has ended; no session is left
  sleep 6
  check "linger on: no session is left" test -z "$(loginctl list-sessions --no-legend | awk -v u="$u" '$3 == u')"
  check "linger on: the service still answers after the last login ended" ready
  check "linger on: the user manager state is lingering" test "$(loginctl show-user "$u" -p State --value)" = lingering

  # logind keeps the user manager for UserStopDelaySec (10 s) after the last session, and the daemon then drains for 5 s
  sudo loginctl disable-linger "$u"; sleep 25
  check "linger off, no session: the service is gone" bash -c '! curl -fsS -o /dev/null --max-time 2 http://127.0.0.1:8787/ready'
  lout=$(login "PATH='$shim':\$PATH sh '$INSTALLER' --service")
  check "linger off: the installer printed the sudo line and did not run it" bash -c "printf '%s' \"\$1\" | grep -q 'sudo loginctl enable-linger $u'" _ "$lout"
  check "linger off: still off after the installer" test "$(loginctl show-user "$u" -p Linger --value 2>/dev/null || echo no)" = no
  sleep 25
  check "linger off: the service stopped when the last login ended" bash -c '! curl -fsS -o /dev/null --max-time 2 http://127.0.0.1:8787/ready'
  check "linger off: the next login starts it again (the unit is enabled)" login 'for i in 1 2 3 4 5 6 7 8 9 10; do curl -fsS -o /dev/null --max-time 2 http://127.0.0.1:8787/ready && exit 0; sleep 1; done; exit 1'

  sudo loginctl enable-linger "$u"
  rest=$(grep -v "$(cut -d' ' -f2 "$key.pub")" "$HOME/.ssh/authorized_keys"); printf '%s\n' "$rest" > "$HOME/.ssh/authorized_keys"
  rm -f "$key" "$key.pub"; rm -rf "$shim"
}

before_reboot() {
  local u; u=$(id -un)
  install >/dev/null
  loginctl enable-linger "$u" 2>/dev/null || sudo loginctl enable-linger "$u"
  check "linger is on, the service is up; reboot now (sudo reboot), then run: $0 after-reboot" ready
}

after_reboot() {
  # no login has happened on this boot yet from this script's point of view: the service must be up on its own
  wait_ready && ok "after the reboot /ready answers with no login" || bad "after the reboot the service is not answering"
  check "after the reboot the unit is active" systemctl --user is-active --quiet sproutd
  check "after the reboot the apps folder is intact" test -d "$SHARE/apps"
}

case ${1:-} in
  basic) basic ;;
  logout) logout ;;
  before-reboot) before_reboot ;;
  after-reboot) after_reboot ;;
  *) echo "usage: $0 basic | logout | before-reboot | after-reboot" >&2; exit 2 ;;
esac
echo
if [ "$fails" = 0 ]; then echo "all checks passed"; else echo "$fails check(s) failed"; exit 1; fi
