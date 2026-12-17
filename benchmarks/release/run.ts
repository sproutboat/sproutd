// Run the release stages in order, one fresh `bun bench.ts` process per trial, engines interleaved (A B A B).
//
//   bun run.ts PAYLOAD RESULTS_DIR --profile full|smoke [--trials N] [--stages sizes,mem,...] [--app-set synthetic|survey] [--force]
//        [--survey-step 5] [--survey-caps 768M,1536M,3072M]
//
// `full` is the published run: 3 trials by default (`--trials N` overrides; ramp follows it, soak stays 1 hour per engine),
// 100 cold samples, 1,000 apps for wake and idle, 1,536M and 3,072M density ladders.
// `smoke` runs every stage at small sizes so the harness itself can be verified in minutes.
//
// With `--app-set survey` the density ladders are the real apps, one ladder per cap (768M, 1536M, 3072M by default;
// `--survey-caps` overrides, `--survey-step` sets the step, default 5), each starting at the whole set and stepping down.
// The ladder costs roughly (set size - reachable count) / step trials per engine per cap, so the 66-app set is a few
// dozen density trials, not the 3,004-program full run.
//
// The density ladder is fixed before the run: an engine "keeps N apps awake in a cap" when 3 of 3 trials pass (every answer
// correct, no OOM kill in the scope). Start at the step below, go up while 3 of 3 pass, down while they do not; the result is
// the highest step with 3 of 3, and the step above is reported with its k of 3. Steps: 50 apps at 1,536M and 100 at 3,072M.
//
// Every trial appends one JSON row to RESULTS_DIR/<stage>.jsonl. A stage that already has rows is skipped; `--force` reruns.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, hostname, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { PINS } from "./versions.ts";
import { appendJsonl, assertBox, readJsonl } from "./lib.ts";
import { ladderStage, surveyLadders, surveyMemCounts } from "./ladders.ts";
import { SCHEMA_VERSION, parseTrials, sha256File } from "./schema.ts";

const [payloadArg, resultsArg] = process.argv.slice(2);
if (!payloadArg || !resultsArg) throw new Error("usage: bun run.ts PAYLOAD RESULTS_DIR --profile full|smoke [--stages a,b] [--force]");
const arg = (n: string, d = "") => {
  const i = process.argv.indexOf(n);
  return i < 0 ? d : (process.argv[i + 1] ?? d);
};
const profile = arg("--profile", "full");
if (!["full", "smoke"].includes(profile)) throw new Error("--profile full|smoke");
const appSet = arg("--app-set", process.env.BENCH_APP_SET || "synthetic");
if (!["synthetic", "survey"].includes(appSet)) throw new Error("--app-set synthetic|survey");
const runTrials = parseTrials(profile, arg("--trials", process.env.BENCH_TRIALS || ""));
const survey = appSet === "survey";
const payload = resolve(payloadArg);
const results = resolve(resultsArg);
mkdirSync(results, { recursive: true });
const BENCH = join(import.meta.dir, "bench.ts");
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

type Ladder = { cap: string; step: number; start: Record<string, number> };
const P = profile === "full"
  ? {
      trials: 3,
      coldSamples: 100,
      wakeCount: 1_000,
      idle: { count: 100, secs: 60, reap: undefined as number | undefined },
      idleReaped: { count: 1_000, secs: 60, reap: 1_000 },
      mem: [1, 100, 1_000],
      ladders: [
        { cap: "1536M", step: 50, start: { sproutd: 950, workerd: 550 } },
        { cap: "3072M", step: 100, start: { sproutd: 1_900, workerd: 1_100 } },
      ] as Ladder[],
      vk0Ladders: [
        { cap: "1536M", step: 50, start: { sproutd: 1_000 } },
        { cap: "3072M", step: 100, start: { sproutd: 2_000 } },
      ] as Ladder[],
      load: { rounds: 3, secs: 10 },
      noisySecs: 10,
      noisyWide: { burners: "1,4,8", ballastMib: 96, ballastLimitMb: 128 },
      cpu: { warmup: 5, requests: 40 },
    }
  : {
      trials: 1,
      coldSamples: 10,
      wakeCount: 40,
      idle: { count: 20, secs: 10, reap: undefined as number | undefined },
      idleReaped: { count: 40, secs: 10, reap: 1_000 },
      mem: [1, 20, 50],
      ladders: [{ cap: "768M", step: 10, start: { sproutd: 40, workerd: 20 } }] as Ladder[],
      vk0Ladders: [{ cap: "768M", step: 10, start: { sproutd: 50 } }] as Ladder[],
      load: { rounds: 1, secs: 3 },
      noisySecs: 4,
      noisyWide: { burners: "1,4", ballastMib: 64, ballastLimitMb: 128 },
      cpu: { warmup: 2, requests: 10 },
    };
const ENGINES = ["sproutd", "workerd"] as const;

assertBox();
const fileOf = (stage: string) => join(results, `${stage}.jsonl`);
const done = (stage: string) => !process.argv.includes("--force") && existsSync(fileOf(stage));
if (process.argv.includes("--force")) for (const f of readdirSync(results).filter((f) => f.endsWith(".jsonl"))) rmSync(join(results, f), { force: true });

// ---------- run metadata: the page's "Hardware and versions" section is generated from this ----------
const git = (a: string[]) => Bun.spawnSync(["git", "-C", join(import.meta.dir, "../.."), ...a]).stdout.toString().trim();
const buildFile = join(payload, "..", "gen", "build.json");
const buildText = existsSync(buildFile) ? readFileSync(buildFile, "utf8") : "";
const build = buildText ? JSON.parse(buildText.slice(buildText.indexOf("{"))) : undefined;
const sourceCommit = process.env.BENCH_SOURCE_COMMIT || git(["rev-parse", "HEAD"]);
const sourceDirty = process.env.BENCH_SOURCE_DIRTY ? process.env.BENCH_SOURCE_DIRTY === "1" : git(["status", "--porcelain"]).length > 0;
const cpuInfo = readFileSync("/proc/cpuinfo", "utf8");
const model = /model name\s*:\s*(.+)/.exec(cpuInfo)?.[1]?.trim();
// The box's own identity, so a result can be traced back to the server that produced it (the stack passes it, the local
// `.server.json` has the same id). Absent when run.ts is invoked by hand, which is what a resume does.
const serverId = Number(process.env.BENCH_SERVER_ID ?? "") || undefined;
const startedAt = new Date().toISOString();
const runStartMs = Date.now();
const run = {
  schemaVersion: SCHEMA_VERSION,
  runId: process.env.BENCH_RUN_ID || undefined,
  startedAt,
  profile,
  appSet,
  trials: runTrials,
  pins: PINS,
  host: { hostname: hostname(), kernel: release(), cpus: cpus().length, model, serverId, memoryGiB: Math.round(totalmem() / 2 ** 30) },
  toolchain: {
    bun: Bun.spawnSync(["bun", "--version"]).stdout.toString().trim(),
    workerd: Bun.spawnSync(["workerd", "--version"]).stdout.toString().trim() || Bun.spawnSync(["workerd", "--version"]).stderr.toString().trim(),
    go: Bun.spawnSync(["go", "version"]).stdout.toString().trim(),
  },
  source: {
    commit: sourceCommit,
    dirty: sourceDirty,
    archiveSha256: process.env.BENCH_TARBALL_SHA256 || null,
  },
  generation: build,
  repro: {
    checkout: "packCheckout() archives `git archive HEAD`; source.archiveSha256 is that tarball's SHA-256 when started through up.ts",
    command: `HCLOUD_TOKEN=... bun benchmarks/release/up.ts --profile ${profile} --trials ${runTrials}`,
    remote: "B=/srv/sproutd-bench SRC=$PWD bash benchmarks/release/remote.sh all",
    page: "bun benchmarks/release/page.ts <results-dir>",
  },
};
writeFileSync(join(results, "run.json"), JSON.stringify(run, null, 2) + "\n");
log("run", profile, `${runTrials} trial(s)`, run.source.commit.slice(0, 12), run.host.model, `${run.host.cpus} cpus`);

function bench(cmd: string, out: string, ...extra: (string | number)[]) {
  // The driver is the client for density, cold, wake, CPU and idle: pinned off the server's core (2) and its sibling (3).
  const argv = ["taskset", "-c", PINS.clientCpus, process.execPath, BENCH, cmd, payload, "--out", out, ...extra.map(String)];
  const r = Bun.spawnSync(argv, { stdio: ["ignore", "inherit", "inherit"] });
  if (r.exitCode !== 0) log("exit", r.exitCode, cmd, extra.join(" "));
}

const programsAvailable = JSON.parse(readFileSync(join(payload, "programs.json"), "utf8")).programs.filter((p: { family: string }) => !p.family.startsWith("bench-")).length;
// The survey set is 66-84 apps, not 3,004: one ladder per cap, starting at the whole set and stepping down, and the memory
// stage takes sizes the set actually has. Workerd's per-app footprint decides how many fit in a cap, so no step is assumed.
// The step and the caps are flags so a verification run (a few apps, not 66) keeps more than one step.
const surveyCaps = arg("--survey-caps") ? arg("--survey-caps").split(",").map((s) => s.trim()).filter(Boolean) : undefined;
const ladders: Ladder[] = survey ? surveyLadders(programsAvailable, { caps: surveyCaps, step: Number(arg("--survey-step", "5")), engines: ENGINES }) : P.ladders;
const memCounts = survey ? surveyMemCounts(programsAvailable) : P.mem;
function ladder(stage: string, l: Ladder, engines: readonly string[] = ENGINES, extra: string[] = []) {
  const out = fileOf(stage);
  for (const engine of engines) {
    const passes = (n: number) => readJsonl(out).filter((r) => r.engine === engine && r.count === n && r.status === "passed").length;
    const tried = (n: number) => readJsonl(out).filter((r) => r.engine === engine && r.count === n).length;
    const runStep = (n: number) => {
      if (n > programsAvailable) return false; // no more programs to compile: the step above is out of reach, not a failure
      while (tried(n) < runTrials) bench("density", out, "--engine", engine, "--count", n, "--memory-max", l.cap, "--trial", tried(n), ...extra);
      return passes(n) === runTrials;
    };
    let n = l.start[engine]!;
    if (runStep(n)) {
      while (runStep(n + l.step)) n += l.step;
      log(stage, engine, "max", n, "next step", n + l.step, n + l.step > programsAvailable ? "(no programs left)" : `${passes(n + l.step)}/${tried(n + l.step)}`);
    } else {
      while (n - l.step > 0 && !runStep(n - l.step)) n -= l.step;
      log(stage, engine, "max", n - l.step, "next step", n, `${passes(n)}/${tried(n)}`);
    }
  }
}

const stages = arg("--stages", survey ? "sizes,mem,ladders,cold" : "sizes,mem,ladders,cold,wake,load,noisy,noisy-wide,cpu,idle,load2,load-bare,mem-vk0,ladders-vk0,ramp,soak");
for (const stage of stages.split(",")) {
  log("stage", stage);
  const stageStartedAt = new Date().toISOString();
  const stageStartedMs = performance.now();
  try {
    if (stage === "sizes") done(stage) || bench("sizes", fileOf(stage));
    else if (stage === "mem") {
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++) for (const n of memCounts) for (const e of t % 2 ? [...ENGINES].reverse() : ENGINES) bench("density", fileOf(stage), "--engine", e, "--count", n, "--memory-max", "4G", "--trial", t);
    } else if (stage === "ladders") {
      for (const l of ladders) if (!done(ladderStage(l.cap))) ladder(ladderStage(l.cap), l);
    } else if (stage === "mem-vk0") {
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++) for (const n of P.mem) bench("density", fileOf(stage), "--engine", "sproutd", "--count", n, "--memory-max", "4G", "--trial", t, "--versions-keep", 0);
    } else if (stage === "ladders-vk0") {
      for (const l of P.vk0Ladders) if (!done(ladderStage(l.cap, true))) ladder(ladderStage(l.cap, true), l, ["sproutd"], ["--versions-keep", "0"]);
    } else if (stage === "cold" || stage === "wake" || stage === "noisy" || stage === "noisy-wide" || stage === "cpu") {
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++)
        for (const e of t % 2 ? [...ENGINES].reverse() : ENGINES)
          bench(stage, fileOf(stage), "--engine", e, "--trial", t, ...(stage === "cold" ? ["--samples", P.coldSamples] : stage === "wake" ? ["--count", P.wakeCount] : stage === "noisy" ? ["--secs", P.noisySecs] : stage === "noisy-wide" ? ["--secs", P.noisySecs, "--burners", P.noisyWide.burners, "--ballast-mib", P.noisyWide.ballastMib, "--ballast-limit", P.noisyWide.ballastLimitMb] : ["--warmup", P.cpu.warmup, "--requests", P.cpu.requests]));
    } else if (stage === "load" || stage === "load2") {
      if (done(stage)) continue;
      const two = stage === "load2";
      for (const route of ["hello", "heavy"]) for (let t = 0; t < runTrials; t++)
        for (const e of t % 2 ? [...ENGINES].reverse() : ENGINES)
          bench("load", fileOf(stage), "--engine", e, "--route", route, "--trial", t, "--rounds", P.load.rounds, "--secs", P.load.secs, ...(two ? ["--server-cpus", "2,6", "--client-cpus", "4-5"] : []));
    } else if (stage === "load-bare") {
      // workerd with a one-line Worker, no app template: what the template costs workerd on the trivial route.
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++) bench("load", fileOf(stage), "--engine", "workerd", "--route", "bare", "--trial", t, "--rounds", P.load.rounds, "--secs", P.load.secs);
    } else if (stage === "idle") {
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++) {
        for (const e of t % 2 ? [...ENGINES].reverse() : ENGINES) bench("idle", fileOf(stage), "--engine", e, "--count", P.idle.count, "--secs", P.idle.secs, "--trial", t);
        bench("idle", fileOf(stage), "--engine", "sproutd", "--count", P.idleReaped.count, "--secs", P.idleReaped.secs, "--reap-ms", P.idleReaped.reap, "--trial", t);
      }
    } else if (stage === "ramp" || stage === "soak") {
      // S5/S6: sizes, resume rule and the soak rate are in stages-run.ts; flags --ramp-* and --soak-* override the profile.
      (await import("./stages-run.ts")).runRampSoak(stage, { profile: profile as "full" | "smoke", engines: ENGINES, trials: runTrials, fileOf, bench, log });
    } else throw new Error("unknown stage " + stage);
  } finally {
    appendJsonl(join(results, "timings.jsonl"), {
      schema: SCHEMA_VERSION,
      phase: "stage",
      stage,
      startedAt: stageStartedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Math.round(performance.now() - stageStartedMs)),
    });
  }
}
const finishedAt = new Date().toISOString();
writeFileSync(
  join(results, "finished.json"),
  JSON.stringify({ schemaVersion: SCHEMA_VERSION, startedAt, finishedAt, durationMs: Math.max(0, Date.now() - runStartMs), profile, trials: runTrials, stages }, null, 2) + "\n",
);
const checksumFiles = ["run.json", "finished.json", ...readdirSync(results).filter((f) => f.endsWith(".jsonl")).sort()];
const checksums = [...new Set(checksumFiles)].filter((f) => existsSync(join(results, f))).map((f) => `${sha256File(join(results, f))}  ${f}`);
writeFileSync(join(results, "SHA256SUMS"), checksums.join("\n") + "\n");
log("done", stages);
