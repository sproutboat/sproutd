# Release benchmarks: one command, one box, deleted afterwards

The release benchmark compares sproutd (open mode, `sproutd serve`) with pinned workerd on one rented Hetzner box. One command
creates the box, builds and compiles the runtime there, runs every stage, copies the results back, and deletes the box — also
when a stage fails. A run whose harness started is never deleted before its results are on disk; teardown is retried and
verified, never a single best-effort delete. Nothing is left running and nothing is stopped-only.

```sh
# from the repository root, once:
bun install --frozen-lockfile
(cd benchmarks/release/alchemy && bun install --frozen-lockfile)

# the one command (a full run: about 2 to 2.5 hours, about EUR 0.25 at list price)
HCLOUD_TOKEN=... bun benchmarks/release/up.ts

# more repeats for variance: --trials N (full default 3, smoke default 1; ramp uses the same count)
HCLOUD_TOKEN=... bun benchmarks/release/up.ts --trials 5

# three-arm same-box run: previous release + new release sproutd + shared pinned workerd, trials 5
HCLOUD_TOKEN=... bun benchmarks/release/up.ts --trials 5 --base-ref v2026.12.14 --candidate-ref v2026.12.18

# smaller sizes, every stage, about 15 minutes: what the harness itself is verified with
HCLOUD_TOKEN=... bun benchmarks/release/up.ts --profile smoke
HCLOUD_TOKEN=... bun benchmarks/release/up.ts --profile smoke --base-ref v2026.12.14 --candidate-ref v2026.12.18

# what it would create, without creating anything (reads the Hetzner project, so a read-only token is enough)
HCLOUD_TOKEN=... bun benchmarks/release/up.ts --plan
```

`up.ts` packs the committed tree of this checkout (`git archive HEAD` in `tarball.ts`, so results, `node_modules`, Alchemy state
and every untracked file are not in it) and refuses to start from a dirty tree: a modified or untracked path means the run would
not match the recorded commit, and an untracked `.env` or key file is exactly what must never reach a rented box. It hands the
tarball and the parameters to the Alchemy stack (`alchemy/stack.ts`), and prints where the results landed. The token is used by the
local Alchemy process only; it never reaches the box. The packer is `tarball.ts` (`packCheckout`), and the root `.gitignore`
keeps `.env*` and `.dev.vars*` out of git in the first place.

### Three-arm same-box path (`--base-ref` / `--candidate-ref`)

`--base-ref` enables the three-arm same-box mode: the previous sproutd release ref, the new sproutd release ref (default
`HEAD`) and the pinned workerd reference share one box, toolchain, workload and pins. The harness tarball is this checkout
(HEAD, schema 2 scripts); each release ref is packed as its own committed tree by `packRef` (`git archive <ref>`), extracted
to its own directory on the box, and built/compiled with its release tree's own `build/build.ts` and
`build/a21/scan-dynamic-compatibility.ts` (both must report `matchesExpected: true`). The two sproutd arms and the shared
workerd reference are interleaved per trial with the arm order rotated (`base`, `candidate`, `workerd`; then rotated by
trial). Workerd runs once per trial from the candidate payload, and those raw rows are copied into both release result
directories so each directory is a complete schema 2 record: `<run>/results/base` (previous sproutd + shared workerd) and
`<run>/results/candidate` (new sproutd + shared workerd). Each carries its own `run.json` (release commit, generation ABI,
archive SHA-256, box identity, three-arm block), raw `*.jsonl`, `timings.jsonl`, `SHA256SUMS`, `finished.json`,
`summary.*` and logs (`run.log`, `build.json`, `build.log`, `scan.log`, `specs.json`). `up.ts` also writes
`<run>/three-arm.json` beside the tarballs. `--base-ref` refuses `--engine rivet`, `--app-set survey`, a missing ref and a
base/candidate pair that resolves to the same commit. `bun benchmarks/release/scorecard.ts --base <run>/results/base
--candidate <run>/results/candidate ...` reads the two directories directly; the same-box check refuses different boxes,
runs or workerd versions.

## What runs, in order

| Stage | What it measures | Full profile |
| --- | --- | --- |
| `sizes` | engine binary, runtime libraries, one app module, workerd binary, one Worker source | once |
| `mem` | memory of 1, 100 and 1,000 apps awake under a 4 GiB cap (no pressure) | 3 trials |
| `ladder-*` | apps awake in 1,536 MiB and 3,072 MiB; the pre-registered rule is every trial passes (3 of 3 by default) | steps of 50 / 100 |
| `cold` | spawn the server to the first correct answer, one app; p50/p95/p99 | 100 spawns x 3 |
| `wake` | a reaped sproutd app woken by a request; workerd's nearest is a Dynamic Worker loaded per request; p50/p95/p99 | 1,000 apps x 3 |
| `load` | one hot app, 32 keep-alive connections: a trivial route and a heavier route; p50/p95/p99 and error rate | 3 x 10 s x 3 |
| `noisy` | hello timed while four clients run `fib(30)` on another app on the same core; p50/p95/p99 | 10 s x 3 |
| `noisy-wide` | hello timed while N apps run `fib(30)` on the same core (N = 1, 4, 8), or while one app holds its memory limit | 10 s x 3 |
| `cpu` | 18 CPU-heavy workloads from study 117, one request at a time, every answer checked | 5 warm-up + 40 x 3 |
| `idle` | 100 awake but idle apps for 60 s; sproutd also with 1,000 asleep apps | 3 trials |
| `load2` | the two routes with the server on two physical cores | 3 x 10 s x 3 |
| variants | `mem` and ladders with `versions-keep 0`; workerd with a bare one-line Worker | 3 trials |

Three options of `bench.ts` are for runs by hand and are not in `run.ts`'s profiles; none changes a row unless it is given (fields in `SCHEMA.md`):

- `idle --hot N [--hot-conns C]` (sproutd with `--reap-ms`): while N of the apps, spread evenly over the list, are driven closed-loop by `loadgen` by Host header, the other apps stay asleep; the CPU and memory window is taken under that load and the row gains `hot` (throughput, p50, p95, p99, max, and whether the rest stayed asleep).
- `idle --cpu-split`: the window's CPU as the main process (the frontend) and everything else in the scope.
- `wake --first-timeline`: one line per first request (request index, app, start offset, latency) in a `.tsv` next to the results file, and the ten slowest in the row.

Every server runs in its own `systemd-run --user --scope` with `MemoryMax` and `MemorySwapMax=0`, pinned with `taskset` to CPU 2
(its hyperthread sibling left idle); clients run on CPUs 4 to 7. The harness reads `memory.max` back and refuses a run whose cap
is not in place. Every answer is compared with the answer Bun computed from the same handler body.

## Time and cost

The published run took about 110 minutes: about 70 minutes to compile about 3,000 programs on 8 vCPUs, about 34 minutes for the
stages, about 6 minutes for the variants, plus setup and the generation build. A `ccx33` (8 dedicated vCPUs, 32 GiB, Falkenstein)
was used. At the list price used for the estimate (`ccx33` about EUR 0.083/h plus EUR 0.0008/h for the IPv4), a 2.5-hour run is
about **EUR 0.21**; confirm the price in the console, because the bill is the elapsed time. The Alchemy stack prints its own
elapsed time and estimate at the end. The box is billed until it is deleted, which is why `up.ts` destroys it after the results
are copied instead of stopping it.

The smoke profile compiles 120 programs and cuts every stage to small sizes (1 trial, 10 cold samples, 40 apps for wake, a
768 MiB ladder, 10 CPU requests). It exists to verify the harness, not to publish numbers.

## How to read the results

`benchmarks/release/results/<run-id>/` contains:

- `results/run.json` — `schemaVersion`, `runId`, `trials`, host (CPU model, kernel, memory, Hetzner server id), pins,
  observed Bun/workerd/go versions, git commit and dirty flag, checkout tarball SHA-256, the generation's digests with
  `matchesExpected`, and the `repro` commands. In three-arm mode the two complete directories sit at `results/base/` and
  `results/candidate/` and each manifest adds `harness` and a `threeArm` block (role, base/candidate refs, labels, commits,
  archive SHA-256s, shared workerd version).
- `results/<stage>.jsonl` — one JSON row per trial/round/step, the raw data. Every row has `schema`, timing
  (`startedAt`, `finishedAt`, `durationMs`), p95 where it is computed, and explicit error fields. `status: passed` means
  every answer was correct and the scope saw no OOM kill; `server-killed`, `incorrect`, `oom-killed` and `error` are all
  failures with their evidence attached.
- `results/timings.jsonl` — wall-clock rows for each remote step (setup, build, compile/deploy, payload, run, summary) and
  each stage.
- `results/summary.json` / `results/summary.md` — structured and tabular summaries. Every cell is the median of the trials,
  with the lowest and highest in brackets.
- `results/SHA256SUMS` — hashes of `run.json`, `finished.json` and every `*.jsonl`.
- `run.log` — the harness log (setup, build, compile, every stage line), `build.json` / `scan.log` — build and compile evidence.

The full field list is in `SCHEMA.md`; the methodology, variance definitions, labels and per-release regression check are in
`METHODOLOGY.md`. `bun benchmarks/release/compare.ts BASE RESULTS [--threshold 5] [--json]` compares two runs per metric
and engine and flags regressions outside the threshold while keeping noisy cells visible.

The unit that survives scrutiny is **apps awake per box**, not memory per app: workerd's large fixed cost matters less on a
bigger box, and sproutd's saved module copies are page cache. The page should lead with the density rows, put the losses
(CPU-heavy, idle CPU, wake tail) in the same first screen, label every row with its `versions-keep`, and never divide a measured
number by an allocated one.

`bun benchmarks/release/page.ts RESULTS_DIR` writes `RESULTS_DIR/BENCHMARKS.md` from that directory's `run.json` and stage
rows. Box type, versions, pins, app set, load shape and durations are read from the run. Each measured number is the median
of the repeats; the spread and the noisy mark are defined in `stats.ts`. Pass a Rivet results directory as a second argument
to put it in the same tables. A results directory that only holds `results/run.json` is accepted too.

## Pins and fairness

`versions.ts` is the single source: Bun 1.4.4, workerd `1.20261203.1` (compatibility date 2026-11-01), Go 1.22.2, Ubuntu 24.04,
the 8-vCPU CPU layout, and the CPU stage's raised per-request limits (30,000 ms CPU, 1,024 MiB memory). Go, Bun and workerd are
downloaded from their publishers and checked against a SHA-256 in `versions.ts` (not installed with apt); `check-pins.ts` refuses
a box with a different Bun, workerd or Go.

The separate Rivet stack (`RIVET.md`) is pinned with it: engine `rivetdev/engine:3.0.3`, RivetKit `3.0.0` (the release
`@alchemy.run/rivet@2.0.0-beta.87` installs on the node, and the client on the node resolves that same copy) and Alchemy plus its
Hetzner and Rivet providers `2.0.0-beta.87`. The numbers are recorded in `PINS.rivet`; `alchemy/rivet-stack.ts` still carries its
own literals and is wired to them when the Rivet run joins the harness (S8). A run ships only committed files: `up.ts` refuses a
dirty tree, and `.env*` / `.dev.vars*` are ignored at the repository root, so a local credential file is neither committed nor
packed.

Fairness rules, fixed before the run:

- **Same box, same core, same limits.** Both engines run on the same machine, one at a time, with the same memory caps, the same
  one-core pinning, and the same client cores. The sproutd side is open mode (`sandbox open`, rlimits only) with `boot lazy` and
  the default `versions-keep` (10); the variants say when they use 0.
- **Same apps.** The handlers come from sproutd's density corpus (`test/corpus/density-workloads.json`); workerd gets the same
  handler body as a plain module Worker. The 18 CPU workloads are study 117's programs, unchanged. No answer is trusted: Bun
  computes the expected answer for every program. A second app set, `--app-set survey` (`BENCH_APP_SET=survey`), swaps the
  corpus for the 66 real apps the memory survey measured on both engines, read from a prepared tree; see
  `appsets/survey/README.md` for the contract, the pins and what that mode does and does not check.
- **Same client.** Density, cold, wake, CPU and idle use the Bun driver; routes and the noisy neighbour use the Go closed-loop
  load generator in `test/wonder-bench/loadgen`. The client is pinned off the server's core.
- **The rule is fixed before the run.** An engine keeps N apps awake in a cap when every trial at that count passes (3 of 3 in
  the default full profile; `--trials N` uses N of N). The step above is reported with its own score.
- **What is not comparable is labelled.** The wake row compares a reaped process with a Dynamic Worker loader that keeps what it
  loads. workerd's bare one-line Worker has no sproutd counterpart. Nothing here measures TLS, storage, cost, or many busy apps.

## Running it without Alchemy

On a Linux x86-64 box you already own, with the pinned toolchain installed and a lingering `systemd --user`:

```sh
B=/srv/sproutd-bench SRC=$PWD bash benchmarks/release/remote.sh all
```

The three-arm path is `THREE_ARM=1 B=/srv/sproutd-bench SRC=/srv/sproutd BASE_SRC=/srv/sproutd-base
CANDIDATE_SRC=/srv/sproutd-candidate` with the release metadata environment variables `up.ts` sets (`BASE_COMMIT`,
`CANDIDATE_COMMIT`, labels, archive SHA-256s, `HARNESS_COMMIT`, `HARNESS_ARCHIVE_SHA256`, `BENCH_BASE_*`/`BENCH_CANDIDATE_*`);
steps are `setup`, `build-base`, `compile-base`, `payload-base`, `build-candidate`, `compile-candidate`,
`payload-candidate`, `run`, `summary`, `finalize`, or `all`. `finalize.ts` merges the shared remote timings into both
directories and writes `SHA256SUMS` over manifests, raw rows and evidence; the single-arm `summary`/`all` path uses the same
finalize step so `SHA256SUMS` also matches after the summary timing row is appended.

or step by step (`setup`, `build`, `compile`, `payload`, `run`, `summary`). `PROFILE=smoke LIMIT=120 EXTRA=0` gives the small
run; `TRIALS=5` overrides repeats. `APP_SET=survey SURVEY_APPS=/srv/sproutd-bench/memsurvey-apps` runs the memory, apps-per-box and cold-start stages on the
survey's real apps instead (the tree has to be prepared first, per `appsets/survey/README.md`); its density stage is one ladder
per cap (768M, 1536M, 3072M, `--survey-caps` to change them) starting at the whole set and stepping down by five
(`--survey-step`), so "apps per box" is a row for the real apps at each cap. The steps keep an existing
generation, pack or payload, so a rerun resumes instead of rebuilding.

The harness's own tests need no token and no box: `cd benchmarks/release/alchemy && bun test` covers the argument handling
(bad `--profile`, `--timeout`, no token), the Alchemy plan through the offline Hetzner stub, the summary over fixture rows, and
process sampling against a fake `/proc`. `bun test benchmarks/release/test` covers the stage helpers, the repeat stats, the
page generator and the release scorecard builder, on synthetic fixtures.

## Release-over-release scorecard

After a release is published, run the same-box sproutd vs workerd benchmark with the pinned current workerd/wrangler
reference alongside the previous sproutd release and the new sproutd release, plus the compatibility rerun. The three
arms share one box, workload, pins and versions. Then build the public scorecard from the fresh result directories and a
measured inputs JSON:

```sh
bun benchmarks/release/scorecard.ts --base PREVIOUS_RESULTS --candidate NEW_RESULTS \
  --inputs scorecard-inputs.json --out sproutd-scorecard.json
```

The scorecard schema, generator, site data/components and section images carry the workerd baseline/column beside the
previous and new sproutd values; every runtime row requires a finite workerd baseline from the same-box new-release
directory, while compiler/platform/compatibility rows carry `workerd` only when comparable. The inputs JSON carries the
measured Compiler/toolchain, Platform and Compatibility rows plus the metadata described in `SCHEMA.md` (date, hardware,
trials, both commits/generations/ABIs, reference toolchain, methodology and raw data URLs). Runtime rows come from the
result directories (throughput, p50/p95/p99, error rate, CPU geomean, idle PSS, cold start, wake and apps per box). The command
fails closed on any missing value; it never emits a pending scorecard. Keep the stand-alone alpha 26 to alpha 28
compiler gains on their own card and separate post. Copy the output to `sproutboat-site`
`web/src/data/sproutd-scorecard.json`, update the main site benchmark data/docs page from the same fresh run, and render
the section images with `bun social/make-scorecard.ts` in the site repo. See `METHODOLOGY.md` for the release sequence.

## Rivet

Self-hosted Rivet is stood up by its own official Alchemy guide, in a separate stack, and its numbers are not part of the
one-command comparison. `RIVET.md` says exactly how, with versions, topology and what "fair" would mean; the short answer is that
a fair Rivet run is three Servers (control plane, edge, node pool), not one box, and its actors are a different unit from a
compiled app.

## Limits of this page

One run on one host on one day. workerd moves most weekdays, so a rerun on a newer workerd is a new snapshot, not a correction.
The host is a shared cloud VM; absolute numbers move a few percent between trials, and the tables show the spread. The page does
not claim a cost per request or a ratio between a measured number and a documented allocation.
