# Release benchmark methodology

This is the methodology behind `benchmarks/release/` and the public `/docs/benchmarks` page. It describes what the
harness measures, how repeats are summarized, which labels every published number must carry, and how a release's run
is checked against the previous one. The harness code and `SCHEMA.md` are the source for the field names.

## Question and scope

The primary question is how many small Worker-style apps one Linux box can keep awake and how much memory and idle CPU
they cost, comparing sproutd (open mode, `sandbox open`, rlimits only, `boot lazy`, default `versions-keep 10`) with a
pinned workerd on the same box. Secondary rows measure cold start, wake from sleep, throughput on one hot app, noisy
neighbours, 18 CPU-heavy workloads, idle cost, artifact sizes, ramp and soak.

Not measured on this page: TLS, storage, cost per request, many busy apps, managed-platform behaviour. Ratios of
measured numbers to allocated caps are never published. workerd's Dynamic Worker loader is labelled as its nearest
equivalent to a reaped sproutd app, not as the same mechanism.

## Hardware, versions and pinning

One rented Hetzner `ccx33` in `fsn1` (8 dedicated vCPUs, 32 GiB) per run, created and deleted by one command. `versions.ts`
is the single pin file: Bun 1.4.4, workerd `1.20261203.1` (compatibility date 2026-11-01), Go 1.22.2, Ubuntu 24.04 and
the CPU layout. Go, Bun and workerd are downloaded from their publishers and checked against SHA-256, and `check-pins.ts`
refuses a box with a different Bun, workerd or Go. `up.ts` packs `git archive HEAD`, refuses a dirty tree, and records the
tarball SHA-256 in `run.json`.

Every server runs in its own `systemd-run --user --scope` with `MemoryMax`, `MemorySwapMax=0` and `CPUQuota`, pinned with
`taskset` to CPU 2 (sibling left idle); clients run on CPUs 4 to 7 and the driver on 0 to 1. The harness reads back
`memory.max` and `memory.swap.max` and refuses a run whose cap was not applied. Both engines run on the same box, one at a
time, with the same apps (the density corpus handlers, or the survey set; workerd receives the same body as a plain module
Worker), the same memory caps and the same client. The expected answer for every synthetic program is computed by Bun in
`prepare`, never trusted from either engine.

Changing any pin is a benchmark change: bump workerd and say the date in the result, do not silently update it between
engines. Docker/container packages, cloud provider pricing and kernel drift are recorded in the manifest, not assumed.

## Stages and timing

`run.ts` runs stages in order with engines interleaved A B A B and one fresh `bench.ts` process per trial. The one-command
entry is `up.ts`; `remote.sh` runs the same steps by hand. Each remote step and each stage writes a wall-clock row to
`results/timings.jsonl` (`startedAt`, `finishedAt`, `durationMs`, exit code). The `compile` step is the deploy/compile cost
(specs, scan, pack, dynamic apps); `build` is the generation build. Density rows split `serverReadyMs` (spawn to server
ready) from `warmAppsMs` and keep `readyMs` for the whole warm-up. Cold rows are spawn to the first correct answer, one
app, no scope.

`--trials N` overrides the repeat count (full default 3, smoke default 1; ramp uses the same count, soak stays at its
explicit 1 hour per engine). Each trial is a separate process; a stage that already has rows is skipped, and `--force`
re-runs. The full stage list and profile sizes are in `README.md` and `run.ts`.

## Aggregation and variance

For every metric `page.ts` computes one number per trial (the median of that trial's rounds when a trial has rounds), then
`stat()` over trials:

- `median` is the reported cell number; `min` and `max` are printed in brackets; `n` is the trial count.
- `mean`, sample `sd` (n-1), coefficient of variation `cv = sd / |median|`, `q1`, `q3`, `iqr` and `spread =
  (max - min) / |median|` are recorded in the structured stat and exposed by `compare.ts --json`.
- A cell is marked `noisy` when `spread > 25%` (strictly above); one trial is never noisy; a median of 0 is noisy when the
  repeats differ. The rule lives in `stats.ts` and `noisyRuleText()` prints the same words on the page.
- A failed trial is not folded into the median. Its count and status are shown beside the cell; for `load` rounds, the
  page states how many rounds per engine were excluded and how many errors, bad statuses or wrong bodies they carried.
- Density ladders keep the fixed rule: an engine keeps N apps awake in a cap when every trial at that count passed
  (3 of 3 in the default full profile); the step above is reported with its own score. With `--trials 5` the rule is 5 of
  5 consistently, and the page prints `n`.
- Wake and cold rows report `p50`, `p95` and `p99` (with `max` for wake); wake-from-sleep p50/p95 are first-class page
  metrics. CPU rows add `p95` beside `p50`, min and max. Latency error rates are explicit (`errorPct`, `wrongCount`,
  `neighbourErrorPct`, `load.errorPct`).

Longer runs than 3 trials are for variance estimates on the summary page or a release comparison, not a way to change
the rule mid-run.

## Every hero number carries its label

A number shown on the site or docs page must carry the run date (UTC), the engine versions (sproutd generation or commit
and workerd release), the box/profile and app set, `versions-keep` where relevant, the sample size `n` and the spread
(`min-max` plus `noisy` when marked). The page generator reads all of these from `run.json`, the rows and the metric
stat; hand-typed versions or figures are avoided. The site's runtime comparison JSON is a separate schema 1 artifact
from the CLI v0.60.0 comparison and must not be mixed with a sproutd release run.

## Reproducibility and raw evidence

- `run.json` records pins, observed toolchain versions, host identity, source commit, checkout tarball SHA-256, generation
  digests and the exact commands.
- Raw rows are JSONL, one row per trial/round/step, with row timing and error evidence.
- `sizes` hashes the pinned binaries and built app module; `SHA256SUMS` covers `run.json`, `finished.json` and every
  `*.jsonl` in the results directory. `checkout.tgz` sits beside `results/`.
- Results are only published from a clean committed tree. A developer rerun on newer workerd is a new snapshot, not a
  correction of an older one.

## Regression tracking per release

`bun benchmarks/release/compare.ts BASE_RESULTS CANDIDATE_RESULTS [--threshold 5] [--json]` reads both directories with
the page's own metric builders and emits per-metric, per-engine deltas with regression flags (worse beyond the threshold
in the metric's direction) and noisy flags; the JSON carries each run's date, commit, workerd version, profile and trial
count. Use it after each release or performance pass on the same pinned box and toolchain, and attach the comparison to
the release notes rather than editing old published tables. A single shared cloud VM moves a few percent, so treat
changes inside the noise band and flagged noisy cells as unresolved until a repeat confirms them.

## Post-alpha28 / next-release run plan

1. Land the harness schema/methodology changes on public `sproutboat/sproutd` and sync the alpha 28 generation (the
   private archive requal already qualified generation `95408437`; the public tree must build the same expected digests
   before a public benchmark run).
2. After the release tag is cut, start from the tagged commit on a clean tree, confirm `bun install --frozen-lockfile`
   and the Alchemy install, then run `up.ts --plan` to confirm box type/location and that nothing is created.
3. Run the same-box sproutd vs workerd benchmark with the pinned current workerd/wrangler reference alongside the
   previous sproutd release and the new sproutd release, on a quiet `ccx33`/`fsn1` box with `HCLOUD_TOKEN` kept local:
   `up.ts --profile full --trials N --base-ref v2026.12.14 --candidate-ref v2026.12.18` (owner count at least 5 where
   practical). The three-arm same-box path packs the schema 2 harness checkout plus both release trees (`packRef`),
   builds and compiles each release tree with its own toolchain on one box against one pinned workerd reference, and
   rotates the three arms per trial without changing pins. Complete schema 2 result directories (`run.json`, raw rows,
   `timings.jsonl`, `SHA256SUMS`, logs) are written at `results/<run>/results/base/` (previous sproutd + shared workerd
   rows) and `results/<run>/results/candidate/` (new sproutd + the same workerd rows), each with release commit, generation
   ABI, archive SHA-256, box identity, harness commit and `threeArm` block. Keep release commits, generations, workerd
   version and results/logs paired, then delete the box. Do not run on production hosts or during concurrent
   requalification. Run the compatibility corpus rerun on the new release on disposable Boat VMs or the same helper path,
   keeping the 077 differential harness and its pins.
4. Verify the copied results: `matchesExpected: true`, clean `SHA256SUMS`, `timings.jsonl` has every remote step and stage,
   raw `wake`/`cold` rows contain p95, error rates are zero or explained, and `bun benchmarks/release/page.ts RESULTS_DIR`
   reproduces `BENCHMARKS.md`. Run `compare.ts` against the previous published run; record deltas and noisy cells. Do not
   mix old 9 Dec numbers with new-release claims.
5. Build the release scorecard data with `bun benchmarks/release/scorecard.ts --base PREVIOUS_RESULTS --candidate NEW_RESULTS
   --inputs scorecard-inputs.json --out sproutd-scorecard.json` (`SCHEMA.md`). The scorecard schema, generator, site page
   data and section images carry the workerd baseline/column beside previous/new sproutd; every runtime row requires a
   finite workerd baseline from the new-release results directory (same box and pinned workerd as the previous release
   directory), and the generator fails closed without it. The inputs carry the measured Compiler and toolchain, Platform
   and Compatibility rows and the metadata (date, hardware, trials, both commits, generations and ABIs, reference
   toolchain, methodology and raw data URLs). Stand-alone alpha 26 to alpha 28 compiler gains stay their
   own card and separate post; the main benchmark is sproutd vs workerd, with primary claims where sproutd wins (apps per
   box and density at 1.5 GiB, cold start/wake, memory, deploy) and plain honesty where workerd wins (CPU-heavy latency),
   all on the same box/workload/versions. Use the same-box noise band for `inputs.noise.rps`; a throughput delta inside
   the band is marked `withinNoise` and shown as `no change`. The command writes only a complete published file. Copy it
   to `sproutboat-site` `web/src/data/sproutd-scorecard.json`, update the main site benchmark data and docs benchmark
   page from the same fresh results directory, run the site build/checks, then render the four section images with
   `bun social/make-scorecard.ts` (refuses pending data). Keep every number's date/version/n/source label generated from
   the manifests; do not use old or placeholder figures. Release posts keep the existing numbers rule.
6. Archive the raw results directories (or their checksums and locations) with the release record, plus the scorecard
   inputs JSON and generated scorecard, so the next release can rerun `compare.ts` without re-deriving cells.
