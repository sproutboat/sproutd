# Ramp and soak stages (phase 1, S5 and S6)

Two stages of the release benchmark, for sproutd and workerd on the same box with the client on its own cores (the hot-app
stage's pinning). They run from `run.ts` after the others (`--stages ramp,soak` for just these) and write rows as they go.

## Ramp (`ramp.ts`): how the engine behaves as load grows

One engine, one hot app, `route` hello or heavy, the server on one core. One fresh load-generator process per step.

- **Closed loop** (`--mode closed`): a ladder of connections, `32,64,128,256,512,1024` in the full profile (`--ramp-ladder`).
  Each connection waits for its answer before sending the next request.
- **Open loop** (`--mode open`): arrivals on a fixed schedule, whatever the server does. The latency of a request counts from its
  scheduled time, so a queue shows up in p50 and p99 (no coordinated omission). The rates are fractions (25, 50, 75, 90, 100,
  110, 125 %) of what a closed-loop probe with 32 connections measured on that engine, so each engine is stepped through its
  own knee. The connection pool is 256; arrivals that find no free slot in a 100,000-deep queue count as `dropped` errors.
- **Per step row** (`kind: "ramp"`): `conns`, `rate`, `offeredRps`, `rps`, `p50`, `p99`, `p999`, `max`, `ok`, `bad`, `errors`,
  `dropped`, `errorPct`, `cpuUsPerReq`, `serverBusyPct`, `clientBusyPct`, `clientSaturated`, scope PSS (`mem`), the scope's `fdsMid` and `threadsMid` read in the middle of the step (connections open),
  the server's and the client's `nofile` limit and the ephemeral port range, and `bodyAfter` (the app still gives the right answer).
- **Stop rule**: after a step, stop the ladder when more than `--max-error-pct` (1) of the attempts failed (bad status, transport
  error, dropped arrival), when p99 is above `--max-p99-ms` (1000; 0 turns it off), when no request succeeded, or when the
  server died. The row that tripped the rule is kept and carries `stop`. A final `ramp-end` row says `done` or `error`.
- `clientSaturated` is set when the client cores average 85 % busy or more: that step measured the load generator.
- Loopback ports: 1,024 connections use about 1,024 of the 28,000 ephemeral ports (`32768-60999`), and the client's
  `nofile` limit is the shell's: `run.ts` is started after `ulimit -n 65536` (`remote.sh` does it).

## Soak (`soak.ts`): does it stay steady for an hour

One engine, one hot app (heavy by default, a real app), steady load for `--soak-secs` (3600 in the full profile, 120 in smoke).

- **Load**: open loop at half the lower engine's best clean closed-loop rate from the ramp rows (`--soak-rate auto`), so both
  engines do the same work and neither is saturated; with no ramp rows it falls back to closed loop with 32 connections.
  `--soak-rate N` fixes the rate, `--soak-rate 0` forces closed loop.
- **Samples** (`soak-sample`) every 10 s: PSS, PSS anon, PSS file, RSS, `Anonymous`, scope charge (current, anon, file from
  `memory.stat`), open fds and threads over every process of the scope, process and worker counts. One at time 0, before load.
- **Windows** (`soak-window`) per minute: requests, rps, p50, p99, p99.9, max and errors, from the generator's histogram.
- **Final row** (`soak`): status, totals, and for each metric the start and end (medians of the first and last six samples
  after the warm-up), the delta, the maximum and the least-squares slope per hour; for latency the first, last and worst
  window p99 and the p99 and rps slopes. The first 10 % of the run (at least one window) is left out of the slopes.
- **A run under 30 minutes is a harness check** (`shortRun: true`); the summary says so.
- **Failure**: a dead server, or 3 windows in a row above 50 % errors, ends the soak; only the load generator this stage
  started (recorded PID) is signalled. The rows already written stay, and the final row carries the status.
- **Resume**: a unit with rows and no final row moves to `soak.partial.jsonl` and runs again; a finished unit is skipped.

## Load generator

`test/wonder-bench/loadgen` gained `-rate N` (open loop), `-queue N` and `-interval 60s` (one JSON line per window before the
summary line). Without them it behaves as before: closed loop, every latency kept, the same keys. With them it keeps a
log-linear histogram (under 1 % error) instead of a slice, so an hour of requests does not grow in memory.

## Cost

The full profile adds about an hour for the ramp (18 s per step with warm-up, 6 closed and 8 open steps, 2 routes, 3 trials,
2 engines) and 2 x 1 h for the soak. Drop them from a run with `--stages` if the box is rented by the hour.
