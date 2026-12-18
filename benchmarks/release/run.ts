// Run the release stages in order, one fresh `bun bench.ts` process per trial, engines interleaved (A B A B).
//
//   bun run.ts PAYLOAD RESULTS_DIR --profile full|smoke [--trials N] [--stages sizes,mem,...] [--app-set synthetic|survey] [--force]
//        [--survey-step 5] [--survey-caps 768M,1536M,3072M]
//   bun run.ts CANDIDATE_PAYLOAD CANDIDATE_RESULTS --base-payload BASE_PAYLOAD --base-results BASE_RESULTS ...   # three-arm
//
// `full` is the published run: 3 trials by default (`--trials N` overrides; ramp follows it, soak stays 1 hour per engine),
// 100 cold samples, 1,000 apps for wake and idle, 1,536M and 3,072M density ladders.
// `smoke` runs every stage at small sizes so the harness itself can be verified in minutes.
//
// Three-arm same-box mode (`--base-payload`/`--base-results`): the candidate directory is this results argument, the base
// directory gets the previous sproutd release measured from its own payload. Both sproutd trees and the shared pinned
// workerd reference are interleaved per trial (arm order rotated across trials); workerd rows are written from the
// candidate payload and copied into the base directory at the end, so each directory is a complete same-box schema 2
// record (base: old sproutd + workerd; candidate: new sproutd + workerd). No pin changes between arms.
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
import { SCHEMA_VERSION, parseTrials } from "./schema.ts";
import { rotatedArms, runRampSoak } from "./stages-run.ts";
import { writeChecksums } from "./finalize.ts";

const [payloadArg, resultsArg] = process.argv.slice(2);
if (!payloadArg || !resultsArg) throw new Error("usage: bun run.ts PAYLOAD RESULTS_DIR --profile full|smoke [--stages a,b] [--force] [--base-payload P --base-results D]");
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
const basePayloadArg = arg("--base-payload", process.env.BENCH_BASE_PAYLOAD || "");
const baseResultsArg = arg("--base-results", process.env.BENCH_BASE_RESULTS || "");
if (Boolean(basePayloadArg) !== Boolean(baseResultsArg)) throw new Error("three-arm mode needs both --base-payload and --base-results");
const threeArm = Boolean(basePayloadArg && baseResultsArg);
if (threeArm && survey) throw new Error("three-arm same-box mode supports --app-set synthetic only");
if (threeArm && (resolve(basePayloadArg) === payload || resolve(baseResultsArg) === results))
  throw new Error("three-arm mode needs distinct base and candidate payload/results paths");
const basePayload = threeArm ? resolve(basePayloadArg) : "";
const baseResults = threeArm ? resolve(baseResultsArg) : "";
mkdirSync(results, { recursive: true });
if (threeArm) mkdirSync(baseResults, { recursive: true });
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
if (process.argv.includes("--force"))
  for (const dir of threeArm ? [results, baseResults] : [results])
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) rmSync(join(dir, f), { force: true });

// ---------- run metadata: the page's "Hardware and versions" section is generated from this ----------
const git = (a: string[]) => Bun.spawnSync(["git", "-C", join(import.meta.dir, "../.."), ...a]).stdout.toString().trim();
const readBuild = (file: string) => {
  if (!file || !existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  return text ? JSON.parse(text.slice(text.indexOf("{"))) : undefined;
};
const candidateBuildFile = process.env.BENCH_CANDIDATE_BUILD_JSON || join(payload, "..", "gen", "build.json");
const build = readBuild(candidateBuildFile);
const requiredEnv = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`three-arm mode needs ${name} (set by up.ts/remote.sh so provenance is never blank)`);
  return value;
};
const sourceCommit = threeArm
  ? requiredEnv("BENCH_CANDIDATE_COMMIT")
  : process.env.BENCH_SOURCE_COMMIT || git(["rev-parse", "HEAD"]);
const sourceDirty = threeArm
  ? false
  : process.env.BENCH_SOURCE_DIRTY
    ? process.env.BENCH_SOURCE_DIRTY === "1"
    : git(["status", "--porcelain"]).length > 0;
const cpuInfo = readFileSync("/proc/cpuinfo", "utf8");
const model = /model name\s*:\s*(.+)/.exec(cpuInfo)?.[1]?.trim();
// The box's own identity, so a result can be traced back to the server that produced it (the stack passes it, the local
// `.server.json` has the same id). Absent when run.ts is invoked by hand, which is what a resume does.
const serverId = Number(process.env.BENCH_SERVER_ID ?? "") || undefined;
const startedAt = new Date().toISOString();
const runStartMs = Date.now();
const repro = threeArm
  ? {
      checkout: "packCheckout() archives `git archive HEAD` (the schema 2 harness); each release tree is `git archive <ref>` and its SHA-256 is source.archiveSha256",
      command: `HCLOUD_TOKEN=... bun benchmarks/release/up.ts --profile ${profile} --trials ${runTrials} --base-ref ${process.env.BENCH_BASE_REF || "<base>"} --candidate-ref ${process.env.BENCH_CANDIDATE_REF || "<candidate>"}`,
      remote: "THREE_ARM=1 B=/srv/sproutd-bench BASE_SRC=/srv/sproutd-base CANDIDATE_SRC=/srv/sproutd-candidate bash benchmarks/release/remote.sh all",
      page: "bun benchmarks/release/page.ts <results-dir>",
    }
  : {
      checkout: "packCheckout() archives `git archive HEAD`; source.archiveSha256 is that tarball's SHA-256 when started through up.ts",
      command: `HCLOUD_TOKEN=... bun benchmarks/release/up.ts --profile ${profile} --trials ${runTrials}`,
      remote: "B=/srv/sproutd-bench SRC=$PWD bash benchmarks/release/remote.sh all",
      page: "bun benchmarks/release/page.ts <results-dir>",
    };
const hostInfo = { hostname: hostname(), kernel: release(), cpus: cpus().length, model, serverId, memoryGiB: Math.round(totalmem() / 2 ** 30) };
const commonRun: Record<string, unknown> = {
  schemaVersion: SCHEMA_VERSION,
  runId: process.env.BENCH_RUN_ID || undefined,
  startedAt,
  profile,
  appSet,
  trials: runTrials,
  pins: PINS,
  host: hostInfo,
  toolchain: {
    bun: Bun.spawnSync(["bun", "--version"]).stdout.toString().trim(),
    workerd: Bun.spawnSync(["workerd", "--version"]).stdout.toString().trim() || Bun.spawnSync(["workerd", "--version"]).stderr.toString().trim(),
    go: Bun.spawnSync(["go", "version"]).stdout.toString().trim(),
  },
};
const singleRun = {
  ...commonRun,
  source: {
    commit: sourceCommit,
    dirty: sourceDirty,
    archiveSha256: process.env.BENCH_TARBALL_SHA256 || null,
  },
  generation: build,
  repro,
};
let threeArmMeta: Record<string, unknown> | undefined;
if (threeArm) {
  const baseCommit = requiredEnv("BENCH_BASE_COMMIT");
  const candidateCommit = requiredEnv("BENCH_CANDIDATE_COMMIT");
  const baseArchive = requiredEnv("BENCH_BASE_ARCHIVE_SHA256");
  const candidateArchive = requiredEnv("BENCH_CANDIDATE_ARCHIVE_SHA256");
  const baseLabel = requiredEnv("BENCH_BASE_LABEL");
  const candidateLabel = requiredEnv("BENCH_CANDIDATE_LABEL");
  const baseBuildFile = process.env.BENCH_BASE_BUILD_JSON || "";
  const baseBuild = readBuild(baseBuildFile);
  if (!baseBuild) throw new Error(`three-arm mode: base generation build record not found at ${baseBuildFile || "(unset BENCH_BASE_BUILD_JSON)"}`);
  if (!build) throw new Error(`three-arm mode: candidate generation build record not found at ${candidateBuildFile}`);
  const harnessCommit = process.env.BENCH_HARNESS_COMMIT || sourceCommit;
  const harnessArchive = process.env.BENCH_HARNESS_ARCHIVE_SHA256 || process.env.BENCH_TARBALL_SHA256 || null;
  const armMeta = (ref: string, label: string, commit: string, archiveSha256: string) => ({ ref, label, commit, archiveSha256 });
  threeArmMeta = {
    base: armMeta(process.env.BENCH_BASE_REF || baseLabel, baseLabel, baseCommit, baseArchive),
    candidate: armMeta(process.env.BENCH_CANDIDATE_REF || candidateLabel, candidateLabel, candidateCommit, candidateArchive),
    sharedWorkerd: {
      version: PINS.workerd,
      date: PINS.workerdDate,
      source: "one pinned workerd reference measured per trial on this box; the same workerd rows are copied into both release directories",
    },
    harness: { commit: harnessCommit, archiveSha256: harnessArchive },
  };
  const harness = { commit: harnessCommit, archiveSha256: harnessArchive };
  const baseRun = {
    ...commonRun,
    source: { commit: baseCommit, dirty: false, archiveSha256: baseArchive },
    generation: baseBuild,
    repro,
    harness,
    threeArm: { role: "base", ...threeArmMeta },
  };
  const candidateRun = {
    ...commonRun,
    source: { commit: candidateCommit, dirty: false, archiveSha256: candidateArchive },
    generation: build,
    repro,
    harness,
    threeArm: { role: "candidate", ...threeArmMeta },
  };
  writeFileSync(join(baseResults, "run.json"), JSON.stringify(baseRun, null, 2) + "\n");
  writeFileSync(join(results, "run.json"), JSON.stringify(candidateRun, null, 2) + "\n");
  log("run", profile, `${runTrials} trial(s)`, `three-arm base ${baseLabel} ${baseCommit.slice(0, 12)} candidate ${candidateLabel} ${candidateCommit.slice(0, 12)}`, hostInfo.model, `${hostInfo.cpus} cpus`);
}
if (!threeArm) {
  writeFileSync(join(results, "run.json"), JSON.stringify(singleRun, null, 2) + "\n");
  log("run", profile, `${runTrials} trial(s)`, singleRun.source.commit.slice(0, 12), hostInfo.model, `${hostInfo.cpus} cpus`);
}

// ---------- arms ----------
type Arm = {
  id: "sproutd" | "workerd" | "base" | "candidate";
  engine: "sproutd" | "workerd";
  payload: string;
  resultsDir: string;
};
const arms: Arm[] = threeArm
  ? [
      { id: "base", engine: "sproutd", payload: basePayload, resultsDir: baseResults },
      { id: "candidate", engine: "sproutd", payload, resultsDir: results },
      { id: "workerd", engine: "workerd", payload, resultsDir: results },
    ]
  : [
      { id: "sproutd", engine: "sproutd", payload, resultsDir: results },
      { id: "workerd", engine: "workerd", payload, resultsDir: results },
    ];
const sproutdArms = arms.filter((a) => a.engine === "sproutd");
const workerdArm = arms.find((a) => a.engine === "workerd")!;
const outOf = (arm: Arm, stage: string) => join(arm.resultsDir, `${stage}.jsonl`);
const underDir = (path: string, dir: string) => path === dir || path.startsWith(dir + "/");

function bench(cmd: string, out: string, ...extra: (string | number)[]) {
  // The driver is the client for density, cold, wake, CPU and idle: pinned off the server's core (2) and its sibling (3).
  const armPayload = threeArm && underDir(out, baseResults) ? basePayload : payload;
  const argv = ["taskset", "-c", PINS.clientCpus, process.execPath, BENCH, cmd, armPayload, "--out", out, ...extra.map(String)];
  const r = Bun.spawnSync(argv, { stdio: ["ignore", "inherit", "inherit"] });
  if (r.exitCode !== 0) log("exit", r.exitCode, cmd, extra.join(" "));
}

const programsIn = (payloadDir: string) =>
  JSON.parse(readFileSync(join(payloadDir, "programs.json"), "utf8")).programs.filter((p: { family: string }) => !p.family.startsWith("bench-")).length;
const programsAvailable = programsIn(payload);
const availableOf = (arm: Arm) => (threeArm && arm.payload === basePayload ? programsIn(basePayload) : programsAvailable);
// The survey set is 66-84 apps, not 3,004: one ladder per cap, starting at the whole set and stepping down, and the memory
// stage takes sizes the set actually has. Workerd's per-app footprint decides how many fit in a cap, so no step is assumed.
// The step and the caps are flags so a verification run (a few apps, not 66) keeps more than one step.
const surveyCaps = arg("--survey-caps") ? arg("--survey-caps").split(",").map((s) => s.trim()).filter(Boolean) : undefined;
const ladders: Ladder[] = survey ? surveyLadders(programsAvailable, { caps: surveyCaps, step: Number(arg("--survey-step", "5")), engines: ENGINES }) : P.ladders;
const memCounts = survey ? surveyMemCounts(programsAvailable) : P.mem;
function ladder(stage: string, l: Ladder, targetArms: readonly Arm[] = arms, extra: string[] = []) {
  for (const arm of targetArms) {
    const out = outOf(arm, stage);
    const available = availableOf(arm);
    const passes = (n: number) => readJsonl(out).filter((r) => r.engine === arm.engine && r.count === n && r.status === "passed").length;
    const tried = (n: number) => readJsonl(out).filter((r) => r.engine === arm.engine && r.count === n).length;
    const runStep = (n: number) => {
      if (n > available) return false; // no more programs to compile: the step above is out of reach, not a failure
      while (tried(n) < runTrials) bench("density", out, "--engine", arm.engine, "--count", n, "--memory-max", l.cap, "--trial", tried(n), ...extra);
      return passes(n) === runTrials;
    };
    let n = l.start[arm.engine]!;
    if (runStep(n)) {
      while (runStep(n + l.step)) n += l.step;
      log(stage, threeArm ? `${arm.engine}(${arm.id})` : arm.engine, "max", n, "next step", n + l.step, n + l.step > available ? "(no programs left)" : `${passes(n + l.step)}/${tried(n + l.step)}`);
    } else {
      while (n - l.step > 0 && !runStep(n - l.step)) n -= l.step;
      log(stage, threeArm ? `${arm.engine}(${arm.id})` : arm.engine, "max", n - l.step, "next step", n, `${passes(n)}/${tried(n)}`);
    }
  }
}

const stages = arg("--stages", survey ? "sizes,mem,ladders,cold" : "sizes,mem,ladders,cold,wake,load,noisy,noisy-wide,cpu,idle,load2,load-bare,mem-vk0,ladders-vk0,ramp,soak");
for (const stage of stages.split(",")) {
  log("stage", stage);
  const stageStartedAt = new Date().toISOString();
  const stageStartedMs = performance.now();
  try {
    if (stage === "sizes") {
      if (!done(stage)) {
        if (threeArm) for (const arm of sproutdArms) bench("sizes", outOf(arm, stage));
        else bench("sizes", fileOf(stage));
      }
    } else if (stage === "mem") {
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++)
        for (const n of memCounts)
          for (const arm of rotatedArms(arms, t)) bench("density", outOf(arm, stage), "--engine", arm.engine, "--count", n, "--memory-max", "4G", "--trial", t);
    } else if (stage === "ladders") {
      for (const l of ladders) if (!done(ladderStage(l.cap))) ladder(ladderStage(l.cap), l);
    } else if (stage === "mem-vk0") {
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++)
        for (const n of P.mem)
          for (const arm of rotatedArms(sproutdArms, t))
            bench("density", outOf(arm, stage), "--engine", "sproutd", "--count", n, "--memory-max", "4G", "--trial", t, "--versions-keep", "0");
    } else if (stage === "ladders-vk0") {
      for (const l of P.vk0Ladders) if (!done(ladderStage(l.cap, true))) ladder(ladderStage(l.cap, true), l, sproutdArms, ["--versions-keep", "0"]);
    } else if (stage === "cold" || stage === "wake" || stage === "noisy" || stage === "noisy-wide" || stage === "cpu") {
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++)
        for (const arm of rotatedArms(arms, t))
          bench(
            stage,
            outOf(arm, stage),
            "--engine",
            arm.engine,
            "--trial",
            t,
            ...(stage === "cold"
              ? ["--samples", P.coldSamples]
              : stage === "wake"
                ? ["--count", P.wakeCount]
                : stage === "noisy"
                  ? ["--secs", P.noisySecs]
                  : stage === "noisy-wide"
                    ? ["--secs", P.noisySecs, "--burners", P.noisyWide.burners, "--ballast-mib", P.noisyWide.ballastMib, "--ballast-limit", P.noisyWide.ballastLimitMb]
                    : ["--warmup", P.cpu.warmup, "--requests", P.cpu.requests]),
          );
    } else if (stage === "load" || stage === "load2") {
      if (done(stage)) continue;
      const two = stage === "load2";
      for (const route of ["hello", "heavy"])
        for (let t = 0; t < runTrials; t++)
          for (const arm of rotatedArms(arms, t))
            bench(
              "load",
              outOf(arm, stage),
              "--engine",
              arm.engine,
              "--route",
              route,
              "--trial",
              t,
              "--rounds",
              P.load.rounds,
              "--secs",
              P.load.secs,
              ...(two ? ["--server-cpus", "2,6", "--client-cpus", "4-5"] : []),
            );
    } else if (stage === "load-bare") {
      // workerd with a one-line Worker, no app template: what the template costs workerd on the trivial route.
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++)
        bench("load", outOf(workerdArm, stage), "--engine", "workerd", "--route", "bare", "--trial", t, "--rounds", P.load.rounds, "--secs", P.load.secs);
    } else if (stage === "idle") {
      if (done(stage)) continue;
      for (let t = 0; t < runTrials; t++) {
        for (const arm of rotatedArms(arms, t))
          bench("idle", outOf(arm, stage), "--engine", arm.engine, "--count", P.idle.count, "--secs", P.idle.secs, "--trial", t);
        for (const arm of rotatedArms(sproutdArms, t))
          bench("idle", outOf(arm, stage), "--engine", "sproutd", "--count", P.idleReaped.count, "--secs", P.idleReaped.secs, "--reap-ms", P.idleReaped.reap, "--trial", t);
      }
    } else if (stage === "ramp" || stage === "soak") {
      // S5/S6: sizes, resume rule and the soak rate are in stages-run.ts; flags --ramp-* and --soak-* override the profile.
      const runArmList = arms.map((a) => ({
        id: a.id,
        engine: a.engine,
        fileOf: (s: string) => outOf(a, s),
      }));
      runRampSoak(stage, { profile: profile as "full" | "smoke", engines: arms.map((a) => a.engine), arms: runArmList, trials: runTrials, fileOf, bench, log });
    } else throw new Error("unknown stage " + stage);
  } finally {
    const timing = {
      schema: SCHEMA_VERSION,
      phase: "stage",
      stage,
      startedAt: stageStartedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Math.round(performance.now() - stageStartedMs)),
    };
    appendJsonl(join(results, "timings.jsonl"), timing);
    if (threeArm) appendJsonl(join(baseResults, "timings.jsonl"), timing);
  }
}

/** Copy the shared pinned workerd rows from the candidate directory into the base directory so both dirs are complete. */
function mirrorSharedWorkerd() {
  for (const f of readdirSync(results).filter((n) => n.endsWith(".jsonl") && n !== "timings.jsonl").sort()) {
    const workerdRows = readJsonl(join(results, f)).filter((r) => r.engine === "workerd");
    const baseFile = join(baseResults, f);
    const baseRows = existsSync(baseFile) ? readJsonl(baseFile).filter((r) => r.engine !== "workerd") : [];
    if (!baseRows.length && !workerdRows.length) continue;
    const merged = [...baseRows, ...workerdRows];
    writeFileSync(baseFile, merged.map((r) => JSON.stringify(r)).join("\n") + (merged.length ? "\n" : ""));
  }
}
if (threeArm) mirrorSharedWorkerd();

const finishedAt = new Date().toISOString();
const finished = {
  schemaVersion: SCHEMA_VERSION,
  startedAt,
  finishedAt,
  durationMs: Math.max(0, Date.now() - runStartMs),
  profile,
  trials: runTrials,
  stages,
};
writeFileSync(
  join(results, "finished.json"),
  JSON.stringify(threeArm ? { ...finished, threeArm: { role: "candidate" } } : finished, null, 2) + "\n",
);
if (threeArm) {
  writeFileSync(join(baseResults, "finished.json"), JSON.stringify({ ...finished, threeArm: { role: "base" } }, null, 2) + "\n");
  writeChecksums(baseResults, false);
}
writeChecksums(results, false);
log("done", stages);
