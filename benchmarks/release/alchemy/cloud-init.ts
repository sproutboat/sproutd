// First boot of the benchmark box: a dedicated `bench` user with lingering (the harness runs servers in systemd user scopes),
// and the pinned toolchain. Nothing secret is here: no token, key or repository. The stack copies the checkout over SSH after
// this finishes.
//
// Go, Bun and workerd are exact versions downloaded from their own publishers and checked against a SHA-256 in `versions.ts`,
// never apt (`golang-go` in 24.04 is unversioned from the benchmark's point of view). A checksum mismatch stops this script, so
// `/srv/sproutd-bench/ready` never appears and the stack reports the wait instead of running on the wrong toolchain.
import { PINS } from "../versions.ts";

export const cloudInit = () => `#!/bin/bash
set -euo pipefail
exec > /var/log/sproutd-bench-cloud-init.log 2>&1

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq build-essential ca-certificates curl git jq unzip xz-utils util-linux

id bench >/dev/null 2>&1 || useradd -m -s /bin/bash bench
loginctl enable-linger bench
mkdir -p /srv/sproutd /srv/sproutd-bench /srv/sproutd-bench/results
chown -R bench:bench /srv/sproutd /srv/sproutd-bench

# fetch URL SHA256 DEST: download and verify, or fail with the artifact named.
fetch() {
  curl -fsSL --retry 3 -o "$3" "$1"
  echo "$2  $3" | sha256sum -c --status - || { echo "checksum mismatch: $1" >&2; exit 1; }
}

# Go ${PINS.go}, the official tarball, on /usr/local/bin as Debian's golang-go would be (the harness needs no login shell).
if ! /usr/local/go/bin/go version 2>/dev/null | grep -q "go${PINS.go} "; then
  fetch https://go.dev/dl/go${PINS.go}.linux-amd64.tar.gz ${PINS.goSha256} /tmp/go.tgz
  rm -rf /usr/local/go
  tar -C /usr/local -xzf /tmp/go.tgz
  ln -sf /usr/local/go/bin/go /usr/local/bin/go
  ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt
fi

# Bun ${PINS.bun}, the GitHub release zip, as the bench user, which also owns the build cache.
if ! /home/bench/.bun/bin/bun --version 2>/dev/null | grep -qx "${PINS.bun}"; then
  fetch https://github.com/oven-sh/bun/releases/download/bun-v${PINS.bun}/bun-linux-x64.zip ${PINS.bunSha256} /tmp/bun.zip
  rm -rf /tmp/bun && mkdir -p /tmp/bun
  unzip -q /tmp/bun.zip -d /tmp/bun
  install -d -o bench -g bench /home/bench/.bun/bin
  install -o bench -g bench -m 0755 /tmp/bun/bun-linux-x64/bun /home/bench/.bun/bin/bun
fi

# workerd ${PINS.workerd}, the Linux x64 npm package's binary, direct from the registry (no bun add, no system Node).
if ! workerd --version 2>&1 | grep -q "${PINS.workerdDate}"; then
  fetch https://registry.npmjs.org/@cloudflare/workerd-linux-64/-/workerd-linux-64-${PINS.workerd}.tgz ${PINS.workerdSha256} /tmp/workerd.tgz
  rm -rf /tmp/workerd && mkdir -p /tmp/workerd
  tar -xzf /tmp/workerd.tgz -C /tmp/workerd package/bin/workerd
  install -m 0755 /tmp/workerd/package/bin/workerd /usr/local/bin/workerd
fi

# The harness and the build find these without a login shell.
printf 'export PATH=/home/bench/.bun/bin:/usr/local/go/bin:/usr/local/bin:$PATH\\n' > /etc/profile.d/sproutd-bench.sh
chmod 0644 /etc/profile.d/sproutd-bench.sh
touch /srv/sproutd-bench/ready
`;
