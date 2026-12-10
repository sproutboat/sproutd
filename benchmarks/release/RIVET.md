# Rivet: how a fair self-hosted run is stood up, and why it is a separate stack

**Verdict: phase 1 stands Rivet up on ONE box, through `bun benchmarks/release/up.ts --engine rivet`.** One Server of the same
type as the sproutd/workerd box runs the engine container, the RivetKit node and the load-generating client. Its unit is an
*actor instance in a shared Bun process*, not a compiled app in its own process. That difference is real and `summarize.ts`
prints it next to any Rivet table (`## How the Rivet numbers were measured`). The stack was verified by hand on a boat
`--type large` box (8 vCPU/16 GiB, 2026-12-08): engine + node + gateway answered `hello` and `json5000`, and the Go load
generator produced rows in the same shape as sproutd/workerd. It has **not** produced published numbers yet; a `ccx33` run
with `--engine rivet` is what produces them.

## The guide and the versions

- Guide: <https://alchemy.run/rivet/hetzner> — "Run a Rivet control plane and pools of nodes on Hetzner Cloud Servers". Read
  2026-12-07; the Alchemy repository commit read the same day is `1e170dfdd9be05475bc1f233c1d7378d56aefeb6`.
- Announcement: <https://rivet.dev/changelog/2026-11-24-self-host-rivet-on-any-cloud-with-alchemy> (2026-11-24).
- Control-plane reference: <https://rivet.dev/docs/deploy/self-host/control-plane/> (read 2026-12-07): one `rivetdev/engine`
  container per instance, one local disk each, one object-storage bucket for durability, nodes that dial out. "There is no
  database to run and no message bus."

Pinned (the resources in `alchemy/rivet-stack.ts`, the packages in `alchemy/package.json`):

| Piece | Version / choice | Why |
| --- | --- | --- |
| Alchemy, `@alchemy.run/hetzner`, `@alchemy.run/rivet` | `2.0.0-beta.87` | the Alchemy line this harness was built and tested on |
| Engine | `rivetdev/engine:3.0.3` via `PINS.rivet.engine` | the release Rivet's own benchmark used; the tag exists on Docker Hub |
| rivetkit | `3.0.0` | **the engine speaks envoy protocol v8 and rejects v11**: rivetkit `3.1.2` fails the node handshake with `unsupported envoy protocol` and every gateway call 500s. `alchemy/package.json` pins `3.0.0`; the stack installs from that lock and points `benchmarks/release` at the same `node_modules` |
| Node runtime | Bun `1.4.4` (`PINS.bun`), systemd unit | the rest of the harness runs this Bun, and RivetKit runs on it; the guide's Node 26 unit is not used here |
| Node Server | `ccx33` in `fsn1` (parameters) | the same app-serving box as the sproutd/workerd run; in phase 1 it is the only box |
| Engine, edge, network, volume | the engine container on the node's own host network | phase 1 puts the whole deployment on one box (see "What differs from the guide") |

The node program is `../rivet/node.ts` (start the registry) over `../rivet/bench-app.ts`: one actor type (`bench`), one
instance per key, `onRequest` dispatching to the same 18 handler bodies as `specs.ts` (`?w=<workload>&x=11`). The bodies are
compiled with `new Function` when the node starts; the handler source is identical, the compilation moment is not (sproutd
compiles ahead of time, workerd's V8 compiles at run time).

## The single-box deployment

Everything is in `alchemy/rivet-stack.ts`, one `Hetzner.Server` and one `Alchemy.Action`:

1. **Engine**: `docker run -d --network host` with the provider's own environment —
   `RIVET__AUTH__ADMIN_TOKEN`, `RIVET__STORAGE__LOG_DIRECTORY=/var/lib/rivet`,
   `RIVET__OBJECT_STORAGE__PRIMARY__FILE_SYSTEM__PATH=/var/lib/rivet/objects`, `RIVET__TELEMETRY__ENABLED=false`,
   `RIVET__API_PEER__ADVERTISE_ADDRESS=<private ip or 127.0.0.1>:6421`. Its HTTP API on `:6420` **is** the gateway:
   there is no edge, no Caddy and no `sslip.io` name, because the client is on the same box.
2. **Wait for readiness**: the container starts in seconds but answers `/metadata` only after the storage/log tablets are
   placed — about 10 s on a warm volume and up to a minute on a fresh one. The stack polls
   `GET /metadata` (200) before starting the node; starting earlier gets `overloaded`/`routing_unavailable`.
3. **Pool and namespace**: `PUT /pools/bench` with `Content-Type: application/json` and `{}` auto-creates the pool
   (and the `default` namespace) on a fresh engine. A bodyless PUT is 415 (`PoolRequest` requires JSON; every field defaults).
4. **Node**: `/opt/rivet-bench/env` carries `RIVET_ENDPOINT`, `RIVET_TOKEN`, `RIVET_NAMESPACE`, `RIVET_POOL`; a systemd unit
   runs `bun <checkout>/rivet/node.ts` with `CPUAffinity=2` (the app core) and restarts it. The stack fails unless
   `systemctl show -p CPUAffinity` reads `2`.
5. **Client**: the Go generator from `test/wonder-bench/loadgen` is built on the box, and `run-client.sh` applies
   `taskset -c 4-7` once. `routes`/`ramp` call `GET /gateway/<actorId>@<token>/request/proof?w=...`; `cold`, `density` and
   `cpu` use the RivetKit client. No token is ever on a command line, in a row or in a log.
6. **Results-first**: `.harness-started` is written before the stages launch, and every failure path copies `results/` and
   `run.log` back before the error reaches `up.ts`; `.results-copied` only after a verified copy. `up.ts` keeps the box when
   the copy is missing.

```sh
cd benchmarks/release/alchemy
bun install --frozen-lockfile          # pins rivetkit 3.0.0; the stack symlinks benchmarks/release/node_modules at it
cd ../..
HCLOUD_TOKEN=... bun benchmarks/release/up.ts --engine rivet --type ccx33 --location fsn1 --profile smoke
# results: benchmarks/release/results/<run id>/results/{load,ramp,....}.jsonl, copied back before alchemy destroy
```

`--engine rivet` selects `alchemy/rivet-stack.ts` and the `SproutdRivetBench` state folder, so it can never destroy the
sproutd stack. Stages are chosen with `--stages routes,ramp` (default `routes,ramp`); `cold`, `routes-heavy` and `cpu` also
exist. `--plan` prints the single-box plan and touches nothing.

## What differs from Rivet's Alchemy guide

The guide deploys a control plane (engine Server + Volume), a private Network, a Load Balancer, an edge Server (Caddy at
`https://<ip>.sslip.io`) and a pool of node Servers, each a separate resource. Phase 1 keeps the engine's own semantics and
drops the infrastructure that exists to spread a deployment across machines:

| Guide | Phase 1 | Why |
| --- | --- | --- |
| Engine Server + 20 GB Volume | engine container on the node box, volume `/var/lib/rivet` on the box's disk | one box, one price; the run deletes it |
| Edge Server (Caddy, sslip.io, HTTPS) | none: the client calls `127.0.0.1:6420` | the client is on the same box; TLS and DNS add nothing to measure |
| Load Balancer | none | one engine, one node, one address |
| Private Network | none; engine advertises loopback or the box's private IP | nothing else needs to reach it |
| Node pool Servers | one systemd unit, `CPUAffinity=2` | one node, one app core, the same pinning as sproutd/workerd |
| Node 26 (`setup_26.x`) | Bun `1.4.4` | the harness's runtime, and RivetKit runs on it |
| `rivetkit` whatever the provider installs | `3.0.0` exactly | the engine is v8-only; `3.1.2` sends v11 |

The engine still uses its own HTTP API and its own `/gateway/...` route shape; only the transport in front of it is gone.

## What "fair" would mean

The comparison is only fair with all of these written down next to the row:

1. **Same app-serving box, and in phase 1 the only box.** The whole deployment (engine, node, client) runs on one `ccx33` in
   `fsn1`, the same type as the sproutd/workerd box. Do not put a three-server node number beside a one-box number.
2. **Same applications.** The same 18 handler bodies from study 117. For density, N actor keys of the `hello` actor; the
   corpus's 1,000 distinct bodies cannot all be packed into one actor class without one class per body. Label the row: "N
   **actor instances**, one actor type" against "N **compiled apps**".
3. **Same CPU and memory wall.** The node process is pinned to CPU 2 (`CPUAffinity=2`) and its sibling is idle; the client
   runs on CPUs 4-7 on the same server. Measure the node's cgroup/PSS, not the whole deployment, and state that the engine
   lives on the same box but outside that cgroup.
4. **Same limits.** The engine and RivetKit defaults; no raised per-request CPU or memory limits unless sproutd and workerd
   get the same. Actor sleep timeout is the RivetKit default (30 s); state a run's `sleepTimeout` if changed.
5. **A cold start is an actor start.** It includes scheduling, actor storage creation and framework startup (Rivet's own
   definition). It is not comparable to sproutd spawning a process or workerd starting an isolate; keep it in its own row.
6. **A noisy neighbour is a shared event loop.** One CPU-heavy actor blocks every other actor on that node. That is the
   model, not a bug; print it as a result with the caveat, not as a failure.
7. **Client location, and which client.** The client is on the node's own box on the client cores. `routes` and `ramp` use
   the **same Go closed-loop generator** as the sproutd/workerd route rows, through the engine's gateway, so the row is
   directly comparable; `cold`, `density` and `cpu` use the RivetKit client and say so.

## Rows

Every row carries `engine: "rivet"`, `unit: "actor instance"`, the actor type, and the label the fairness rules ask for:

- `cold` is an **actor start**, its own row.
- `routes`/`load` is `hello` and a heavier body (`json5000`, one of the 18), 32 connections, with both CPU sets' busy
  percentages and the actor's cgroup charge.
- `ramp` is the S5 closed-loop ladder (`ramp` rows plus a final `ramp-end`), one actor already warm, through the gateway.
- `density` is "N **actor instances**, one actor type" (the `hello` body), with the node's PSS and cgroup charge before,
  idle, after traffic and after 3 s of silence, under the engine's and RivetKit's defaults.
- `cpu` is the same 18 bodies, one actor start per case, every answer checked against the one Bun computes on the node.

`summarize.ts` reads the same stage files as the other engines and adds `## How the Rivet numbers were measured` whenever a
`rivet` row is present (unit, cold start, shared event loop, single-box topology, gateway shape, engine cost on the same box).

## Still open

1. A published `--engine rivet` run on a `ccx33`; the manual box proved the deployment and the row shape, not the numbers.
2. The engine's CPU, memory and disk are host totals, not the node cgroup's; a run that wants the whole deployment's cost must
   add the engine container's cgroup, which the current rows do not do.
3. `rivetkit` is pinned to `3.0.0` because of the engine's envoy protocol v8. Moving to a newer engine and client is a
   deliberate upgrade with a re-run, not a version bump.
