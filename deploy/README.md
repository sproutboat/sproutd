# Running sproutd under systemd, and the adapter

How sproutd runs as a service, and the one door a supervisor uses to reach its admin socket. The
adapter and host agent are `api-rs` (crate `sproutd-api`, Apache-2.0). A control plane can build its own
agent binary on the same crate.

| File | What it is |
|---|---|
| `systemd/sproutd.service` | the daemon: own user, `sandbox open` (rlimits only, no cgroup or uid split), `ProtectSystem=strict` |
| `sproutd.conf` | the daemon's config: apps are not listed here, a supervisor deploys them |
| `systemd/sproutd-api.service` | the adapter, as the same user, with no capabilities and no network: one static Rust binary, no Bun on the host |
| `api-rs/` | the adapter and host agent, crate `sproutd-api` (tokio, hyper, serde_json, sha2), Apache-2.0; `BEHAVIOUR.md` is its contract, `AGENT.md` the agent's |
| `adapter/` | the black-box test of the `sproutd-api` binary (`adapter.test.ts`, run against the built binary) and the fake admin socket the tests share (`fake-admin.ts`) |

## Install by hand

```sh
useradd --system --no-create-home --shell /usr/sbin/nologin sproutd
groupadd --system sproutd-api                        # who may talk to the adapter
usermod -aG sproutd-api sproutboat-control           # the operator's user
install -d /opt/sproutd/generation/native-host /etc/sproutd
install -m755 native-host /opt/sproutd/generation/native-host/       # from `bun build/build.ts`
install -m644 module-a.so libsprout-native.so /opt/sproutd/generation/native-host/
cp deploy/sproutd.conf /etc/sproutd/sproutd.conf
openssl rand -hex 32 > /etc/sproutd/adapter.token
chown root:sproutd-api /etc/sproutd/adapter.token && chmod 640 /etc/sproutd/adapter.token
cp deploy/systemd/sproutd.service /etc/systemd/system/ && systemctl daemon-reload
systemctl enable --now sproutd                        # the adapter is installed next
```

The daemon's own config is `sproutd.conf`; the egress settings and the rest of the
directives are in `docs/operations.md` and `docs/bindings.md`. In the open build it says
`sandbox open`: every app runs as the daemon's user, confined by rlimits only.

### The adapter (no Bun on the host)

The adapter's contract is the open crate's `api-rs/BEHAVIOUR.md`. It is a static musl binary
(`x86_64` and `aarch64`), built locally:

```sh
cd deploy/api-rs && cargo build --locked --release --target x86_64-unknown-linux-musl    # or aarch64-...
install -d /opt/sproutd/bin
install -m755 target/x86_64-unknown-linux-musl/release/sproutd-api /opt/sproutd/bin/sproutd-api
cp deploy/systemd/sproutd-api.service /etc/systemd/system/ && systemctl daemon-reload
systemctl enable --now sproutd-api
```

The Rust adapter's D1 and R2 data routes (`api-rs/AGENT.md`, section 7) need one more thing, and not for the agent: `sproutd.conf`
names the same binary as `data-helper /opt/sproutd/bin/sproutd-api`. For each request the agent asks sproutd (admin verb `data-exec`) for a
short-lived helper that sproutd's fork server starts **as the app's own uid**, with no capability and confined; the agent unit gets no
capability and no write access to STATE. The binary and its directories must be readable and executable by the app uids (`/opt/sproutd`,
0755). The verb lives in `native-host`, so a host with it is a new generation of the host binary.

Everything else in "Install by hand" is the same: the user, the `sproutd-api` group, the token file, the socket path, the
state directory and the environment (`SPROUTD_ADAPTER_*`, `SPROUTD_STATE`, `SPROUTD_ADMIN_SOCKET`). The edge asset tier adds `SPROUTD_AGENT_ASSETS_DIR` (default `$SPROUTD_ADAPTER_STATE/assets`) and `SPROUTD_AGENT_EDGE_ROUTES` (default `<assets dir>/routes.json`, written only while the directory exists or the variable is set), described in `api-rs/AGENT.md` section 6.

## What the adapter enforces

The admin socket stays 0600 and owned by `sproutd`; the adapter is the only other thing that can open it.

- **Authentication.** Every call needs `Authorization: Bearer <token>` (constant-time compare against the
  token file). The socket is mode 0660, group `sproutd-api`: only that group can open it at all.
- **Per-owner scoping.** Project calls name an owner (`X-Sb-Owner`) and a project. The sproutd app id is
  derived from the two (`<project>_<12 hex of sha256(owner)>`) and never taken from the caller, so a caller can
  reach only the apps of the owner it names. `tail` subscribes to that owner's derived ids and drops any event
  whose `app` is not one of them. The adapter trusts the supervisor about *which* owner is acting; it
  guarantees an owner cannot reach another owner's app.
- **Verbs.** deploy, rollback, versions, limits, hosts, secrets, logs, tail, remove (and `purge` with
  `?purge=1`), plus operator-scope `health` and `apps`. No `egress-allow`, `uids`, `handover` or anything else.
  Arguments are validated; a name or path with whitespace never reaches the line protocol, so it cannot become a
  second command.
- **Files.** The adapter writes the module and the secrets file, so the caller needs no write access to
  sproutd's directories. Secrets files are content-addressed (`secrets/<id>/<sha16>.env`, mode 0600) because
  sproutd's version index stores the *path* and `rollback` re-reads it; files no stored version names are removed.

## Secrets file format

`secrets ID FILE` is read by the fork server before it drops to the app's uid (so the file can be 0600 and owned by
the daemon user). Two formats, told apart by the first line:

- **v2** (first line exactly `#sproutd-secrets-v2`): `NAME=VALUE` lines where a value escapes backslash, newline and
  carriage return as `\\`, `\n` and `\r`. Any other escape, or a trailing lone backslash, makes the file bad. The adapter writes
  this format, so any value works except one holding a NUL byte.
- **original** (no header): raw bytes up to the newline, no quoting, no escapes: a value keeps spaces, `=`, `#` and `\r`, a
  backslash is a backslash, and a newline in a value cannot be carried. Existing files keep working unchanged.

Both: names match `[A-Za-z_][A-Za-z0-9_]*`; `SB_*` and `SPROUTBOAT_*` are host-owned. A bad file fails the app **closed**: the
worker exits 125, so a deploy answers `error rejected; app not added` (or `previous worker retained` over a live app) and
nothing is served. At most 64 KiB. `test/secrets-smoke.ts` checks all of this on a real daemon.

Non-ASCII values: a UTF-8 value reaches the app as Latin-1-decoded text (`é` arrives as `Ã©`), also when the file is given
to sproutd directly. That is the runtime's `__sbEnv` (sproutboat/packages, `native-fetch-prelude.js`), not this host or the adapter.

## API (HTTP over the adapter socket)

```
GET    /v1/health                         operator   {ok, apps}
GET    /v1/apps                           operator   every sproutd app, to find orphans
GET    /v1/projects/:p                    owner      {exists, state, hosts, activeVersion, versions, limits}
POST   /v1/projects/:p/deploy             owner      multipart: module, [secrets JSON], [limits JSON], [expectedVid]
POST   /v1/projects/:p/rollback           owner      {vid, secrets}   sproutd's verb when the secrets match, else a redeploy of the stored module
PUT    /v1/projects/:p/secrets            owner      {secrets}        redeploys the active module only if they changed
PUT    /v1/projects/:p/hosts              owner      {hosts: [...]}   set, not add
PUT    /v1/projects/:p/limits             owner      {memoryMb, cpuMs, wallMs}
GET    /v1/projects/:p/logs?lines=N       owner
GET    /v1/tail?projects=a,b              owner      ndjson stream of log, request and exception events
DELETE /v1/projects/:p[?purge=1]          owner
```

Tests:

```sh
cd deploy/api-rs && cargo test --locked                   # the crate's tests (unit and API, fake admin socket)
cd deploy/api-rs && cargo build --locked --release
SPROUTD_ADAPTER_BIN=$PWD/deploy/api-rs/target/release/sproutd-api bun test deploy/adapter
                                                          # adapter.test.ts against the Rust binary (skipped without SPROUTD_ADAPTER_BIN)
bun deploy/api-rs/bench/measure.ts <binary> [runs]    # startup and RSS
```
