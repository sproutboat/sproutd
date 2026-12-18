// One Alchemy stack for one release benchmark run: declare the Hetzner box, then (in an Action, so a plan never runs it)
// run the harness over SSH and copy the results back. Deleting the box is `up.ts`'s job (`alchemy destroy` in a finally),
// because the stack program is evaluated during plan too and must stay read-only there.
//
//   bun benchmarks/release/up.ts [--type ccx33] [--location fsn1] [--profile full]      # the one command
//   HCLOUD_TOKEN=... bun benchmarks/release/up.ts --plan                                # plan: no SSH, no box
//   BENCH_DRY_RUN=1 bun node_modules/alchemy/bin/alchemy.js plan ./stack.ts --stage plan --no-input   # what it would create
//
// Why an Action: Alchemy evaluates the stack program for `plan` and `deploy` alike, and inside it every resource property is
// a lazy Output (the Server does not exist yet). SSH work in the program itself therefore fails during planning and never
// protects a real box. `RunBench` captures `ipv4`, `privateKey` and `id` and runs only at apply, after the Server exists.
//
// The run is results-first: every failure path copies whatever the box produced before the error reaches `up.ts`, and
// `up.ts` keeps the box when the results were not copied. See benchmarks/release/README.md, "If the command dies".
import * as Alchemy from "alchemy";
import * as Hetzner from "@alchemy.run/hetzner";
import type { SshClient } from "@alchemy.run/hetzner";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PINS, PRICE_EUR_PER_HOUR } from "../versions.ts";
import { expiresAt, labelsFor } from "./labels.ts";
import { cloudInit } from "./cloud-init.ts";

const env = (name: string, fallback = "") => process.env[name] ?? fallback;
const runId = env("BENCH_RUN_ID", new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-"));
const serverType = env("BENCH_SERVER_TYPE", PINS.serverType);
const location = env("BENCH_LOCATION", PINS.location);
const profile = env("BENCH_PROFILE", "full");
const limit = env("BENCH_LIMIT", "0");
const extra = env("BENCH_EXTRA", "2");
const trials = env("BENCH_TRIALS");
const stages = env("BENCH_STAGES");
const appSet = env("BENCH_APP_SET", "synthetic");
const dryRun = env("BENCH_DRY_RUN") === "1";
const tarball = env("BENCH_TARBALL");
const tarballSha256 = env("BENCH_TARBALL_SHA256");
const baseTarball = env("BENCH_BASE_TARBALL");
const baseTarballSha256 = env("BENCH_BASE_TARBALL_SHA256");
const candidateTarball = env("BENCH_CANDIDATE_TARBALL");
const candidateTarballSha256 = env("BENCH_CANDIDATE_TARBALL_SHA256");
const threeArm = Boolean(baseTarball || candidateTarball);
const baseCommit = env("BENCH_BASE_COMMIT");
const candidateCommit = env("BENCH_CANDIDATE_COMMIT");
const baseLabel = env("BENCH_BASE_LABEL");
const candidateLabel = env("BENCH_CANDIDATE_LABEL");
const baseRef = env("BENCH_BASE_REF", baseLabel);
const candidateRef = env("BENCH_CANDIDATE_REF", candidateLabel);
const resultsDir = resolve(env("BENCH_RESULTS_DIR", join(import.meta.dir, "..", "results", runId)));
const timeoutMinutes = Number(env("BENCH_TIMEOUT_MINUTES", "240"));
const sshRetries = Number(env("BENCH_SSH_RETRIES", "6"));
const expires = env("BENCH_EXPIRES") || expiresAt(Date.now(), timeoutMinutes);
if (!["full", "smoke"].includes(profile)) throw new Error("BENCH_PROFILE must be full or smoke");
if (!["synthetic", "survey"].includes(appSet)) throw new Error("BENCH_APP_SET must be synthetic or survey");
if (threeArm) {
  if (!baseCommit || !candidateCommit || !baseLabel || !candidateLabel)
    throw new Error("three-arm mode needs BENCH_BASE_COMMIT/CANDIDATE_COMMIT and labels");
  if (!dryRun && (!baseTarball || !candidateTarball || !baseTarballSha256 || !candidateTarballSha256))
    throw new Error("three-arm deploy needs BENCH_BASE_TARBALL/CANDIDATE_TARBALL and their archive SHA-256s");
  if (appSet !== "synthetic") throw new Error("three-arm same-box mode supports BENCH_APP_SET=synthetic only");
}

const estimate = (ms: number) => {
  const h = ms / 3_600_000;
  const eur = h * ((PRICE_EUR_PER_HOUR[serverType] ?? PRICE_EUR_PER_HOUR.ccx33!) + 0.0008);
  return { hours: +h.toFixed(2), eur: +eur.toFixed(2) };
};

/** A single failed `ssh` is a typed error, not a defect: every call retries a bounded number of times before it surfaces. */
const isSshError = (error: unknown) => (error as { _tag?: string } | null)?._tag === "Hetzner.SshError";
const retrySsh = <A, R>(effect: Effect.Effect<A, Hetzner.SshError, R>) =>
  effect.pipe(Effect.retry({ while: isSshError, times: sshRetries, schedule: Schedule.exponential("5 seconds") }));

/** ssh, retried on a network blip. A harness that has already started is detached; retrying a read is safe. */
const sh = (ssh: SshClient, cmd: string) => retrySsh(ssh.exec(cmd));

/** Poll until `check` is true, or die with what was being waited for. */
const waitFor = <R>(what: string, timeoutMs: number, check: Effect.Effect<boolean, Hetzner.SshError, R>) =>
  Effect.gen(function* () {
    const t0 = Date.now();
    while (!(yield* check)) {
      if (Date.now() - t0 > timeoutMs)
        return yield* Effect.die(new Error(`timed out after ${Math.round(timeoutMs / 60_000)} min waiting for ${what}`));
      yield* Effect.sleep("10 seconds");
    }
  });

/** Copy results/, run.log and the build/scan logs back as one tar (base64 over SSH stdout), then unpack locally. */
const copyResults = (ssh: SshClient, dir: string) =>
  Effect.gen(function* () {
    mkdirSync(dir, { recursive: true });
    // In three-arm mode each complete release directory (results/base, results/candidate) already carries its logs;
    // the single-arm layout keeps its logs beside results/ at the top level.
    const members = threeArm ? "results run.log three-arm" : "results run.log build.json scan.log specs.json";
    const b64 = yield* sh(
      ssh,
      `cd /srv/sproutd-bench && tar -czf - ${members} 2>/dev/null | base64 -w0 || true`,
    );
    const tar = join(dir, "remote.tgz");
    writeFileSync(tar, Buffer.from(b64.stdout.replace(/\s+/g, ""), "base64"));
    const x = Bun.spawnSync(["tar", "-xzf", tar, "-C", dir]);
    if (x.exitCode !== 0) return yield* Effect.die(new Error(`unpacking results failed: ${x.stderr.toString().slice(0, 300)}`));
    // The marker is what lets up.ts tell "the results are safe, delete the box" from "keep it".
    writeFileSync(join(dir, ".results-copied"), new Date().toISOString());
    return dir;
  });

interface RunInput {
  readonly runId: string;
  readonly profile: string;
  readonly limit: string;
  readonly extra: string;
  readonly trials: string;
  readonly stages: string;
  readonly appSet: string;
  readonly tarball: string;
  readonly tarballSha256: string;
  readonly timeoutMinutes: number;
  readonly resultsDir: string;
  readonly sourceCommit: string;
  readonly sourceDirty: string;
}

const runBench = (
  input: RunInput,
  captured: {
    ipv4: Effect.Effect<string | undefined>;
    privateKey: Effect.Effect<unknown>;
    serverId: Effect.Effect<number>;
  },
) =>
  Effect.gen(function* () {
    if (env("BENCH_TEST_MARKER")) writeFileSync(env("BENCH_TEST_MARKER"), "the action body ran\n");
    if (!input.tarball || !existsSync(input.tarball))
      return yield* Effect.die(new Error(`BENCH_TARBALL is not a file: ${input.tarball || "(unset)"}`));
    const host = yield* captured.ipv4;
    if (!host) return yield* Effect.die(new Error("the server has no public IPv4 address, so the harness cannot be reached"));
    const serverId = yield* captured.serverId;
    const privateKey = yield* captured.privateKey;
    const ssh = yield* Hetzner.Ssh({ LogicalId: "BenchBox", ipv4: host, privateKey } as unknown as Hetzner.Server);
    const started = Date.now();

    mkdirSync(input.resultsDir, { recursive: true });
    writeFileSync(
      join(input.resultsDir, ".server.json"),
      JSON.stringify({ runId: input.runId, serverId, ipv4: host, profile: input.profile, expires }, null, 2) + "\n",
    );
    console.log(`server ${serverId} at ${host}; waiting for cloud-init ...`);

    return yield* Effect.gen(function* () {
      yield* waitFor(
        "cloud-init",
        20 * 60_000,
        sh(ssh, "test -f /srv/sproutd-bench/ready && echo yes || echo no").pipe(
          Effect.map((r) => r.stdout.trim() === "yes"),
        ),
      );

      yield* retrySsh(ssh.scp(input.tarball, "/srv/sproutd-bench/src.tgz"));
      yield* sh(ssh, "tar -xzf /srv/sproutd-bench/src.tgz -C /srv/sproutd && chown -R bench:bench /srv/sproutd && echo extracted");
      if (threeArm) {
        yield* retrySsh(ssh.scp(baseTarball, "/srv/sproutd-bench/src-base.tgz"));
        yield* retrySsh(ssh.scp(candidateTarball, "/srv/sproutd-bench/src-candidate.tgz"));
        yield* sh(
          ssh,
          "mkdir -p /srv/sproutd-base /srv/sproutd-candidate && tar -xzf /srv/sproutd-bench/src-base.tgz -C /srv/sproutd-base && tar -xzf /srv/sproutd-bench/src-candidate.tgz -C /srv/sproutd-candidate && chown -R bench:bench /srv/sproutd-base /srv/sproutd-candidate && echo extracted-release-trees",
        );
      }

      // Detached, so a dropped SSH connection does not kill a two-hour run. `run.exit` is the only success signal.
      const threeEnv = threeArm
        ? ` THREE_ARM=1 BASE_SRC=/srv/sproutd-base CANDIDATE_SRC=/srv/sproutd-candidate BASE_COMMIT=${baseCommit} CANDIDATE_COMMIT=${candidateCommit} BASE_LABEL=${baseLabel} CANDIDATE_LABEL=${candidateLabel} BASE_REF=${baseRef} CANDIDATE_REF=${candidateRef} BASE_ARCHIVE_SHA256=${baseTarballSha256} CANDIDATE_ARCHIVE_SHA256=${candidateTarballSha256} HARNESS_COMMIT=${input.sourceCommit} HARNESS_ARCHIVE_SHA256=${input.tarballSha256}`
        : "";
      const inner = `runuser -u bench -- env HOME=/home/bench XDG_RUNTIME_DIR=/run/user/$(id -u bench) B=/srv/sproutd-bench SRC=/srv/sproutd BENCH_RUN_ID=${input.runId} PROFILE=${input.profile} LIMIT=${input.limit} EXTRA=${input.extra} APP_SET=${input.appSet}${input.trials ? ` TRIALS=${input.trials}` : ""}${input.stages ? ` STAGES=${input.stages}` : ""} BENCH_SOURCE_COMMIT=${input.sourceCommit} BENCH_SOURCE_DIRTY=${input.sourceDirty} BENCH_SERVER_ID=${serverId} BENCH_TARBALL_SHA256=${input.tarballSha256}${threeEnv} bash /srv/sproutd/benchmarks/release/remote.sh all > /srv/sproutd-bench/run.log 2>&1; echo $? > /srv/sproutd-bench/run.exit`;
      // Written before the launch, not after: if this process dies between the `nohup` and the next line, a marker that is
      // already on disk keeps the box (the conservative side — a spurious keep costs a manual sweep, a missing one loses
      // the run). `up.ts` reads it after deploy.
      writeFileSync(join(input.resultsDir, ".harness-started"), new Date().toISOString());
      yield* sh(ssh, `rm -f /srv/sproutd-bench/run.exit; nohup bash -c '${inner}' </dev/null >/dev/null 2>&1 & echo started`);
      console.log(`harness launched; log: /srv/sproutd-bench/run.log (timeout ${input.timeoutMinutes} min)`);

      let lastTail = "";
      const t0 = Date.now();
      for (;;) {
        const exit = (yield* sh(ssh, "cat /srv/sproutd-bench/run.exit 2>/dev/null || true")).stdout.trim();
        if (exit) {
          console.log((yield* sh(ssh, "tail -c 1200 /srv/sproutd-bench/run.log || true")).stdout);
          if (exit !== "0") return yield* Effect.die(new Error(`harness exited ${exit}`));
          break;
        }
        if (Date.now() - t0 > input.timeoutMinutes * 60_000) {
          const tail = (yield* sh(ssh, "tail -c 1200 /srv/sproutd-bench/run.log || true")).stdout;
          return yield* Effect.die(new Error(`harness did not finish in ${input.timeoutMinutes} min; last log:\n${tail}`));
        }
        const tail = (yield* sh(ssh, "tail -c 300 /srv/sproutd-bench/run.log 2>/dev/null || true")).stdout.trim();
        if (tail && tail !== lastTail) console.log(tail.split("\n").pop());
        lastTail = tail;
        yield* Effect.sleep("30 seconds");
      }

      const dir = yield* copyResults(ssh, input.resultsDir);
      const cost = estimate(Date.now() - started);
      console.log(`results: ${dir}\nserver ${serverId} up ${cost.hours} h, about EUR ${cost.eur} at list price`);
      return { runId: input.runId, serverId, ipv4: host, results: dir, hours: cost.hours, estimateEur: cost.eur };
    }).pipe(
      // Results first, teardown second: whatever failed (a non-zero harness exit, a timeout, an SSH blip that outlasted the
      // retries), give the copy one more bounded attempt before the error reaches up.ts.
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (existsSync(join(input.resultsDir, ".harness-started"))) {
            const copied = yield* copyResults(ssh, input.resultsDir).pipe(
              Effect.as(true),
              Effect.catchCause((copyCause) => {
                console.error(`could not copy the results back: ${String(copyCause).slice(0, 500)}`);
                return Effect.succeed(false);
              }),
            );
            if (!copied) console.error("results were not copied: up.ts will keep the box instead of deleting it");
          }
          return yield* Effect.failCause(cause);
        }),
      ),
    );
  });

const cloudInitDoc = cloudInit();

export default Alchemy.Stack(
  "SproutdReleaseBench",
  { providers: Hetzner.providers() as any, state: Alchemy.localState() as any },
  Effect.gen(function* () {
    const server = yield* Hetzner.Server("BenchBox", {
      name: `sproutd-bench-${runId}`.toLowerCase().slice(0, 63),
      serverType,
      image: PINS.image,
      location,
      labels: labelsFor({ runId, profile, expires }),
      userData: cloudInitDoc,
    });

    if (dryRun) {
      // `up.ts --plan` sets BENCH_DRY_RUN=1: print what a deploy would do and stop before any SSH. (A `deploy` with this
      // flag would still create the Server; up.ts never does that, it passes the flag only to `alchemy plan`.)
      const plan = {
        runId,
        serverType,
        location,
        image: PINS.image,
        profile,
        limit,
        extra,
        trials: trials || "default",
        stages: stages || "all",
        appSet,
        ...(threeArm
          ? {
              threeArm: {
                base: { ref: baseRef, label: baseLabel, commit: baseCommit, tarballSha256: baseTarballSha256 },
                candidate: { ref: candidateRef, label: candidateLabel, commit: candidateCommit, tarballSha256: candidateTarballSha256 },
                sharedWorkerd: PINS.workerd,
              },
            }
          : {}),
        labels: labelsFor({ runId, profile, expires }),
        cloudInitBytes: cloudInitDoc.length,
        providerVersions: { alchemy: "2.0.0-beta.87", hetzner: "2.0.0-beta.87" },
        order: threeArm
          ? [
              "create server",
              "extract schema 2 harness and both release trees",
              "build + compile + payload each release tree on the box (Action, apply only)",
              "run paired/interleaved three-arm stages and copy complete result directories",
              "alchemy destroy",
            ]
          : ["create server", "run the harness (Action, apply only)", "copy results", "alchemy destroy"],
        deleteOnExit: ["server", "its primary IPs", "deploy SSH key"],
      };
      console.log("dry run:", JSON.stringify(plan, null, 2));
      return plan;
    }

    // The Action reads the Server's attributes as captured Outputs at apply time. The private key is a capture, not an
    // input, so it never lands in the Action's persisted state.
    const run = Alchemy.Action(
      "RunBench",
      Effect.gen(function* () {
        const ipv4 = yield* server.ipv4;
        const privateKey = yield* server.privateKey;
        const serverId = yield* server.id;
        return (input: RunInput) => runBench(input, { ipv4, privateKey: privateKey as Effect.Effect<unknown>, serverId });
      }),
    );

    return yield* run({
      runId,
      profile,
      limit,
      extra,
      trials,
      stages,
      appSet,
      tarball,
      tarballSha256,
      timeoutMinutes,
      resultsDir,
      sourceCommit: env("BENCH_SOURCE_COMMIT", "unknown"),
      sourceDirty: env("BENCH_SOURCE_DIRTY", "0"),
    });
  }) as any,
);
