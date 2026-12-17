// The one command: pack this checkout, let the Alchemy stack create one Hetzner box, run the benchmark, copy the results back,
// then delete the box and everything that came with it.
//
//   bun benchmarks/release/up.ts                       # full run, ccx33 in fsn1 (about 2.5 h, about EUR 0.25)
//   bun benchmarks/release/up.ts --profile smoke       # every stage at small sizes, about 20 min
//   bun benchmarks/release/up.ts --trials 5            # more repeats for the variance columns (default: full 3, smoke 1)
//   bun benchmarks/release/up.ts --engine rivet        # the separate single-box Rivet stack (alchemy/rivet-stack.ts)
//   bun benchmarks/release/up.ts --plan                # print what would be created; no box, no SSH, read-only token enough
//   HCLOUD_TOKEN=... bun benchmarks/release/up.ts --type ccx43 --location hel1
//
// Requires: HCLOUD_TOKEN (a Hetzner project token), `bun install --frozen-lockfile` in benchmarks/release/alchemy, and git.
//
// Teardown is results-first. A deploy that copied the results (or never started the harness) is always torn down; a deploy
// whose harness ran but whose results are not on this disk keeps the box and the Alchemy state, so the run can still be
// finished and nothing is deleted before the results are safe. `alchemy destroy` is retried and followed by a label sweep,
// because a process that is killed cannot run a finalizer. If this script itself dies, run
// `bun benchmarks/release/sweep.ts --label run=<run-id>` to see what is left and add `--yes` to delete it.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PINS, PRICE_EUR_PER_HOUR } from "./versions.ts";
import { parseTrials, sha256File } from "./schema.ts";
import { packCheckout } from "./tarball.ts";
import { KINDS, sweepByLabel, type SweepReport } from "./alchemy/hetzner.ts";
import { expiresAt, runSelector } from "./alchemy/labels.ts";
import { decideTeardown } from "./alchemy/teardown.ts";

const here = import.meta.dir;
const root = resolve(here, "../..");
const alchemyDir = join(here, "alchemy");
const cli = join(alchemyDir, "node_modules/alchemy/bin/alchemy.js");
const arg = (n: string, d = "") => {
  const i = process.argv.indexOf(n);
  return i < 0 ? d : (process.argv[i + 1] ?? d);
};
const plan = process.argv.includes("--plan");
const type = arg("--type", PINS.serverType);
const location = arg("--location", PINS.location);
const profile = arg("--profile", "full");
// `sproutd` is the measured engine (sproutd and workerd on one box); `rivet` runs the separate self-hosted Rivet stack in
// `alchemy/rivet-stack.ts`, with its own Alchemy stack name and state folder so the two can never destroy each other.
const engine = arg("--engine", "sproutd");
if (!["sproutd", "rivet"].includes(engine)) {
  console.error(`--engine must be sproutd or rivet, not ${JSON.stringify(engine)}`);
  process.exit(2);
}
if (!["full", "smoke"].includes(profile)) {
  console.error(`--profile must be full or smoke, not ${JSON.stringify(profile)}`);
  process.exit(2);
}
const limit = arg("--limit", profile === "smoke" ? "120" : "0");
const extra = arg("--extra", profile === "smoke" ? "0" : String(2));
const trialsArg = arg("--trials", process.env.BENCH_TRIALS || "");
try {
  if (trialsArg !== "") parseTrials(profile, trialsArg);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}
const trials = trialsArg;
const stages = arg("--stages", "");
const appSet = arg("--app-set", process.env.BENCH_APP_SET || "synthetic");
if (!["synthetic", "survey"].includes(appSet)) {
  console.error(`--app-set must be synthetic or survey, not ${JSON.stringify(appSet)}`);
  process.exit(2);
}
const runId = arg("--run-id", new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-"));
const timeoutMinutes = Number(arg("--timeout", profile === "smoke" ? "30" : "240"));
if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
  console.error("--timeout must be a positive number of minutes");
  process.exit(2);
}
const results = resolve(arg("--results", join(here, "results", runId)));
const stage = `bench-${runId}`.toLowerCase().slice(0, 40);
const selector = runSelector(runId); // rejects a run id that is not a legal Hetzner label value
const expires = expiresAt(Date.now(), timeoutMinutes);
const stackFile = engine === "rivet" ? "./rivet-stack.ts" : "./stack.ts";
const stackName = engine === "rivet" ? "SproutdRivetBench" : "SproutdReleaseBench";
const stateDir = join(alchemyDir, ".alchemy", "state", stackName, stage);
const commit = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"]).stdout.toString().trim();
// Recorded for the run, and it stays "0": a real run refuses a dirty tree below, so the box always gets a commit.
const dirty = Bun.spawnSync(["git", "-C", root, "status", "--porcelain"]).stdout.toString().trim().length > 0;

if (!existsSync(cli)) {
  console.error(`Alchemy is not installed in ${alchemyDir}: run \`bun install --frozen-lockfile\` there first.`);
  process.exit(2);
}
if (!process.env.HCLOUD_TOKEN) {
  console.error("HCLOUD_TOKEN is not set. A plan reads the Hetzner project, and the box cannot be created or deleted without it.");
  process.exit(2);
}

// The checkout the box gets: the committed tree only (`git archive HEAD`, via tarball.ts), because the run has to be
// reproducible from the commit it records. A dirty tree is refused rather than packed: an untracked `.env` or key file is
// exactly what must never ship. A plan packs nothing: it is read-only, ships no tarball and must work from any checkout state.
const tarball = join(results, "checkout.tgz");
let tarballSha256 = "";
mkdirSync(results, { recursive: true });
if (!plan) {
  try {
    const packed = packCheckout({ root, out: tarball });
    tarballSha256 = sha256File(packed.tarball);
    console.log(
      `checkout: ${packed.files} committed files, ${(packed.bytes / 1e6).toFixed(1)} MB -> ${packed.tarball} (commit ${packed.commit.slice(0, 12)}, sha256 ${tarballSha256.slice(0, 16)}…)`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
console.log(`run ${runId}: ${type} in ${location}, profile ${profile}${engine === "rivet" ? "" : `, limit ${limit}, extra ${extra}, apps ${appSet}`}${stages ? `, stages ${stages}` : ""} (engine ${engine})`);
console.log(`labels: ${selector} (expires ${expires})`);
const eur = ((PRICE_EUR_PER_HOUR[type] ?? PRICE_EUR_PER_HOUR.ccx33!) + 0.0008) * (profile === "smoke" ? 0.25 : 2.5);
console.log(`estimate: about EUR ${eur.toFixed(2)} at list price for ${profile === "smoke" ? "about 0.25" : "about 2.5"} h (the bill is the elapsed time)`);

const env = {
  ...process.env,
  HCLOUD_TOKEN: process.env.HCLOUD_TOKEN,
  BENCH_RUN_ID: runId,
  BENCH_SERVER_TYPE: type,
  BENCH_LOCATION: location,
  BENCH_PROFILE: profile,
  BENCH_LIMIT: limit,
  BENCH_EXTRA: extra,
  BENCH_TRIALS: trials,
  BENCH_STAGES: stages,
  BENCH_RIVET_STAGES: stages || "routes,ramp",
  BENCH_ENGINE: engine,
  BENCH_APP_SET: appSet,
  BENCH_TARBALL: tarball,
  BENCH_TARBALL_SHA256: tarballSha256,
  BENCH_RESULTS_DIR: results,
  BENCH_TIMEOUT_MINUTES: String(timeoutMinutes),
  BENCH_EXPIRES: expires,
  BENCH_SOURCE_COMMIT: commit,
  BENCH_SOURCE_DIRTY: dirty ? "1" : "0",
  BENCH_DRY_RUN: plan ? "1" : "0",
};

// `plan` does not take `--yes` (it is read-only and rejects the flag), while deploy and destroy need it: with
// `--no-input`, an unanswered approval is a decline.
const alchemy = (command: "plan" | "deploy" | "destroy") =>
  Bun.spawn(
    ["bun", cli, command, stackFile, "--stage", stage, ...(command === "plan" ? ["--no-input"] : ["--yes", "--no-input"])],
    {
      cwd: alchemyDir,
      env,
      stdio: ["inherit", "inherit", "inherit"],
    },
  ).exited;

const deployCode = await alchemy(plan ? "plan" : "deploy");
if (plan) {
  if (deployCode !== 0) console.error(`plan failed (exit ${deployCode})`);
  process.exit(deployCode);
}

// What the local run knows about itself. `.harness-started` is written before the harness is launched; `.results-copied`
// only after a verified copy. Both are written by the stack's Action, never by this script.
const harnessStarted = existsSync(join(results, ".harness-started"));
const resultsCopied = existsSync(join(results, ".results-copied"));
const decision = decideTeardown({ harnessStarted, resultsCopied });

const count = (report: SweepReport) => KINDS.reduce((n, kind) => n + report.remaining[kind].length, 0);
const describeLeft = (report: SweepReport) =>
  KINDS.flatMap((kind) => report.remaining[kind].map((item) => `  ${kind} ${item.id} ${item.name ?? ""}${item.status ? ` (${item.status})` : ""}`));

/** `alchemy destroy` with bounded retries; a partial destroy is continued by the next attempt. */
async function destroyStage(attempts = 3): Promise<number> {
  let code = 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    console.log(`teardown: alchemy destroy (attempt ${attempt + 1}/${attempts})`);
    code = await alchemy("destroy");
    if (code === 0) return 0;
    if (attempt < attempts - 1) {
      console.error(`teardown: destroy exited ${code}; retrying in ${5 * 2 ** attempt}s (Alchemy state is kept)`);
      await Bun.sleep(5_000 * 2 ** attempt);
    }
  }
  return code;
}

let exitCode = deployCode;

if (!decision.destroy) {
  // The harness may have produced results this disk does not have. Deleting the box now would throw them away, so keep it,
  // keep the Alchemy state that can still reach it, and say exactly what is running and how to finish.
  const listed = await sweepByLabel(selector, { yes: false });
  console.error(`\n${decision.reason}`);
  for (const line of describeLeft(listed)) console.error(line);
  console.error(`  results so far: ${results}`);
  console.error(`  state kept:     ${stateDir}`);
  console.error(`  list:           HCLOUD_TOKEN=... bun benchmarks/release/sweep.ts --label run=${runId}`);
  console.error(`  delete anyway:  HCLOUD_TOKEN=... bun benchmarks/release/sweep.ts --label run=${runId} --yes`);
  process.exit(exitCode === 0 ? 1 : exitCode);
}

// Results are safe (or the harness never ran): delete the box, then sweep for anything the destroy could not see — a lost
// state folder, a primary IP the server kept, a resource from a previous failed attempt with the same run id.
const destroyCode = await destroyStage();
const sweep = await sweepByLabel(selector, {
  yes: true,
  log: (line) => console.log(`sweep: ${line}`),
});
const left = count(sweep);
if (destroyCode !== 0 || left > 0 || sweep.failed.length > 0) {
  console.error(`\nteardown incomplete: destroy exit ${destroyCode}, ${left} resource(s) still listed${sweep.failed.length ? `, ${sweep.failed.length} delete(s) failed` : ""}`);
  if (left > 0) console.error(describeLeft(sweep).join("\n"));
  for (const failure of sweep.failed) console.error(`  ${failure.what}: ${failure.reason}`);
  console.error(`  Alchemy state kept: ${stateDir}`);
  console.error(`  retry the sweep:    HCLOUD_TOKEN=... bun benchmarks/release/sweep.ts --label run=${runId} --yes`);
  process.exit(exitCode === 0 ? 1 : exitCode);
}
console.log(`teardown: ${sweep.deleted.length} resource(s) deleted by the sweep; nothing labeled ${selector} is left`);

if (exitCode !== 0) {
  console.error(`run failed (exit ${exitCode}); partial results, if any, are in ${results}`);
  process.exit(exitCode);
}
const summary = join(results, "results", "summary.md");
console.log(`\nresults: ${results}${existsSync(summary) ? `\nsummary: ${summary}` : ""}`);
if (existsSync(summary)) console.log("\n" + readFileSync(summary, "utf8").split("\n").slice(0, 12).join("\n"));
