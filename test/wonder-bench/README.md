# Wonder-style bench

Reproduces the method Wonder (a Rust JS engine for the edge) published: one serving thread, 32 connections, three handlers, 64 tenants one process each, medians of
5 rounds, cold start as spawn to first 200. It runs Sproutboat generations, workerd and celld on one Linux box with the same driver and the same load generator.
Results and caveats are in the archived bench data.

- Handlers: `a` = `new Response("ok")`, `b` = parse `request.url` and `Response.json({ path, name })`, `c` = `b` with 12 request headers the handler does not read (the
  load generator sends them). Sources: `apps/hello-a`, `apps/hello-b`; workerd and celld run the same two files (`wr/ha`, `wr/hb`).
- `wonder-bench.ts` is the driver, `loadgen/` the closed-loop load generator (Go, raw HTTP/1.1 keep-alive; `GOOS=linux GOARCH=amd64 go build -o bin/loadgen`),
  `stages.sh` runs the stages under the box's bench lock, `pairs.ts` compares arms round by round (an A/B on a noisy box is a paired comparison),
  `twoapps.ts` checks that two different apps on one host each answer with their own handler (the dispatch shim caches the handler per worker),
  `buildapps.sh` compiles the two apps against a generation.
- Layout on the box (`--base DIR`): `bin/{loadgen,workerd,celld}`, `gen-TAG/{native-host,module-a.so,libsprout-native.so}`, `so/TAG-{a,b}.so`, `wr/h{a,b}/{src/index.js,wrangler.jsonc}`,
  `tools-esbuild/node_modules/.bin/esbuild` (celld builds a Worker project with esbuild). Arms: `sb:TAG`, `workerd`, `celld`.
- Every server runs in its own `systemd-run --user --scope` (MemoryMax, `Delegate=yes`) under `taskset` on `--cpus` (default 1); the load generator on `--client-cpus` (2-3).
  CPU per request is the scope's `cpu.stat` delta over the run. With one tenant the arms run side by side and rotate per round; with 64 tenants one arm at a time.
  PSS and the scope's `memory.peak` are sampled in the middle of the load, not after it; each round also records the idle share of the server's and the client's CPUs.
- `--inspect [--inspect-secs N] [--perf PREFIX]` runs one load per arm, prints the per-thread CPU split and (with `--perf`, root through `sudo -n perf`) writes flat
  profiles of the worker and the host. Build the generation without `-s` in `build/a21/build-native-host.ts` for symbols (a temporary edit, not committed).
- `--cold N` spawns the server N times per arm (interleaved) and times process spawn to the first 200 on a raw socket (sproutd also: the first request of a second tenant on a
  live host, the wake). It spawns the binary directly, no systemd scope, so sproutd runs with `cgroup off` there. celld runs as `celld dev` (a local object store; it builds the
  project with esbuild at start): production `celld --bucket` needs an object store.
