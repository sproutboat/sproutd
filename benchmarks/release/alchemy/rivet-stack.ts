// Self-hosted Rivet on ONE box, measured against the same box the sproutd/workerd run uses. Phase 1 is a single server:
// the engine container, the RivetKit node and the load-generating client all live on the one `PINS.serverType` Server.
// That is what makes the numbers comparable to sproutd/workerd (which also run on one box); Rivet's own Alchemy guide
// deploys a control plane, an edge and a node pool as separate Servers, and RIVET.md says exactly what is dropped here.
//
//   bun benchmarks/release/up.ts --engine rivet [--type ccx33] [--location fsn1] [--profile smoke]
//
// The deployment is the manual one verified on a real box (2026-12-08):
//   - Docker runs `rivetdev/engine:<PINS.rivet.engine>` with `--network host`; its HTTP API on :6420 IS the gateway
//     (`/gateway/<actorId>@<token>/request/...`). There is no edge, no Caddy and no sslip.io name: the client is local.
//   - The engine is not ready the moment the container starts (~10-60 s until `/metadata` answers 200), so the stack waits.
//   - The node is a systemd unit running `bun rivet/node.ts` with `CPUAffinity=2` (the app core, RIVET.md rule 7); the
//     client stage is `taskset -c 4-7`.
//   - `rivetkit` must be 3.0.0. The engine speaks envoy protocol v8; rivetkit 3.1.2 speaks v11 and gets `unsupported
//     envoy protocol`. `alchemy/package.json` pins 3.0.0 and `benchmarks/release` resolves it by symlink.
//
// The run is results-first, exactly like `stack.ts`: every failure path copies whatever the box produced before the error
// reaches `up.ts`, and `up.ts` keeps the box when the results were not copied. `.harness-started` is written before the
// client launches; `.results-copied` only after a verified copy.
import * as Alchemy from "alchemy";
import * as Hetzner from "@alchemy.run/hetzner";
import type { SshClient } from "@alchemy.run/hetzner";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PINS, PRICE_EUR_PER_HOUR } from "../versions.ts";
import { expiresAt, labelsFor } from "./labels.ts";

const env = (name: string, fallback = "") => process.env[name] ?? fallback;
const runId = env("BENCH_RUN_ID", new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-"));
const serverType = env("BENCH_SERVER_TYPE", PINS.serverType);
const location = env("BENCH_LOCATION", PINS.location);
const profile = env("BENCH_PROFILE", "full");
const stages = env("BENCH_RIVET_STAGES", "routes,ramp");
const tarball = env("BENCH_TARBALL");
const resultsDir = resolve(env("BENCH_RESULTS_DIR", join(import.meta.dir, "..", "results", runId)));
const timeoutMinutes = Number(env("BENCH_TIMEOUT_MINUTES", "120"));
const expires = env("BENCH_EXPIRES") || expiresAt(Date.now(), timeoutMinutes);
const engineImage = env("BENCH_RIVET_ENGINE", PINS.rivet.engine);
const dryRun = env("BENCH_DRY_RUN") === "1";

/** One box: the engine, the node and the client. Nothing here is a pool, a load balancer or a private network. */
const UNIT = "rivet-bench";
const APP = `/opt/${UNIT}`;
const SRC = "/srv/sproutd";
const RELEASE = `${SRC}/benchmarks/release`;
const BENCH_DIR = "/srv/sproutd-bench";
const q = (s: string) => JSON.stringify(s);

const VALID_STAGES = new Set(["cold", "routes", "routes-heavy", "ramp", "cpu"]);
for (const s of stages.split(",").map((x) => x.trim()).filter(Boolean))
  if (!VALID_STAGES.has(s)) throw new Error(`BENCH_RIVET_STAGES has an unknown stage ${JSON.stringify(s)}; want ${[...VALID_STAGES].join(", ")}`);

const estimate = (ms: number) => {
  const h = ms / 3_600_000;
  return { hours: +h.toFixed(2), eur: +(h * ((PRICE_EUR_PER_HOUR[serverType] ?? PRICE_EUR_PER_HOUR.ccx33!) + 0.0008)).toFixed(2) };
};

/** A single failed `ssh` is a typed error, not a defect: every call retries a bounded number of times before it surfaces. */
const isSshError = (error: unknown) => (error as { _tag?: string } | null)?._tag === "Hetzner.SshError";
const retrySsh = <A, R>(effect: Effect.Effect<A, Hetzner.SshError, R>) =>
  effect.pipe(Effect.retry({ while: isSshError, times: 6, schedule: Schedule.exponential("5 seconds") }));
/** ssh, retried on a network blip. A run that has already started is detached; retrying a read is safe. */
const sh = (ssh: SshClient, cmd: string) => retrySsh(ssh.exec(cmd));
const scp = (ssh: SshClient, local: string | Uint8Array, remote: string) => retrySsh(ssh.scp(local, remote));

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

/** Copy `results/` and the run log back as one tar (base64 over SSH stdout), then unpack locally. */
const copyResults = (ssh: SshClient, dir: string) =>
  Effect.gen(function* () {
    mkdirSync(dir, { recursive: true });
    const b64 = yield* sh(ssh, `cd ${BENCH_DIR} && tar -czf - results run.log 2>/dev/null | base64 -w0 || true`);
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
  readonly stages: string;
  readonly tarball: string;
  readonly timeoutMinutes: number;
  readonly resultsDir: string;
  readonly sourceCommit: string;
}

/** The client stages, in the stage-file names `summarize.ts` reads, so a Rivet results dir merges with the others. */
function stageScript(outDir: string): string {
  const lines = ["set -uo pipefail", `cd ${q(APP)}`, `OUT=${q(outDir)}`];
  const run = (cmd: string) => `echo "=== ${cmd}"; ./run-client.sh ${cmd} || echo "stage failed: ${cmd}" >&2`;
  for (const s of stages.split(",").map((x) => x.trim()).filter(Boolean)) {
    if (s === "cold") lines.push(run(`cold --samples 100 --trial 1 --out $OUT/cold.jsonl`));
    else if (s === "routes") lines.push(run(`routes --route hello --rounds 3 --secs 10 --conns 32 --trial 1 --out $OUT/load.jsonl`));
    else if (s === "routes-heavy") lines.push(run(`routes --route heavy --heavy json5000 --rounds 3 --secs 10 --conns 32 --trial 1 --out $OUT/load.jsonl`));
    else if (s === "ramp") lines.push(run(`ramp --route hello --ladder 32,64,128 --step-secs 10 --trial 1 --out $OUT/ramp.jsonl`));
    else if (s === "cpu") lines.push(run(`cpu --warmup 5 --requests 40 --trial 1 --out $OUT/cpu.jsonl`));
  }
  return lines.join("\n") + "\n";
}

const runBench = (
  input: RunInput,
  captured: {
    ipv4: Effect.Effect<string | undefined>;
    privateKey: Effect.Effect<unknown>;
    privateIps: Effect.Effect<string[] | undefined>;
    serverId: Effect.Effect<number>;
  },
) =>
  Effect.gen(function* () {
    const host = yield* captured.ipv4;
    if (!host) return yield* Effect.die(new Error("the Rivet box has no public IPv4 address"));
    const serverId = yield* captured.serverId;
    const privateKey = yield* captured.privateKey;
    const privateIps = yield* captured.privateIps;
    const ssh = yield* Hetzner.Ssh({ LogicalId: "RivetBox", ipv4: host, privateKey } as unknown as Hetzner.Server);
    const started = Date.now();
    // The token only ever reaches the box's own environment files: never a command line, a row or a log.
    const token = randomUUID().replaceAll("-", "");
    // The engine advertises its peer address like the provider does; one engine needs only itself, so loopback is enough.
    const peer = privateIps?.[0] ? `${privateIps[0]}:6421` : "127.0.0.1:6421";

    mkdirSync(input.resultsDir, { recursive: true });
    writeFileSync(
      join(input.resultsDir, ".server.json"),
      JSON.stringify({ runId: input.runId, serverId, ipv4: host, profile: input.profile, engine: "rivet", expires }, null, 2) + "\n",
    );
    console.log(`server ${serverId} at ${host}; preparing the single Rivet box ...`);

    return yield* Effect.gen(function* () {
      yield* sh(ssh, "true");

      // Docker (for the engine), the harness's Bun (node + client) and the pinned Go (the load generator). All idempotent.
      yield* sh(ssh, 
        [
          "set -euo pipefail",
          "export DEBIAN_FRONTEND=noninteractive",
          "if ! command -v docker >/dev/null 2>&1; then apt-get update -qq && apt-get install -y -qq docker.io; fi",
          "systemctl enable --now docker >/dev/null 2>&1 || true",
          `if ! /usr/local/bin/bun --version 2>/dev/null | grep -qx ${q(PINS.bun)}; then curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash -s -- ${q(`bun-v${PINS.bun}`)}; fi`,
          "/usr/local/bin/bun --version",
        ].join("\n"),
      );
      yield* sh(ssh, 
        [
          "set -euo pipefail",
          `if ! /usr/local/go/bin/go version 2>/dev/null | grep -q "go${PINS.go} "; then`,
          `  curl -fsSL -o /tmp/go.tgz https://go.dev/dl/go${PINS.go}.linux-amd64.tar.gz`,
          `  echo "${PINS.goSha256}  /tmp/go.tgz" | sha256sum -c --status -`,
          "  rm -rf /usr/local/go && tar -C /usr/local -xzf /tmp/go.tgz",
          "fi",
          "ln -sf /usr/local/go/bin/go /usr/local/bin/go",
        ].join("\n"),
      );

      // The checkout the run is reproducible from: the committed tree only (up.ts packs `git archive HEAD`).
      yield* scp(ssh, input.tarball, "/tmp/checkout.tgz");
      yield* sh(ssh, `set -euo pipefail; mkdir -p ${q(SRC)}; find ${q(SRC)} -mindepth 1 -maxdepth 1 -exec rm -rf {} +; tar -xzf /tmp/checkout.tgz -C ${q(SRC)}`);
      // `rivetkit@3.0.0` beside the node: the same resolution the manual run used, and the version the engine accepts.
      yield* sh(ssh, `cd ${q(`${RELEASE}/alchemy`)} && /usr/local/bin/bun install --frozen-lockfile`);
      yield* sh(ssh, `ln -sfn ${q(`${RELEASE}/alchemy/node_modules`)} ${q(`${RELEASE}/node_modules`)}`);

      // The node's environment file and the app dir the client stage runs from. The client lives in APP, so it resolves
      // `rivetkit/client` through a link to the release install (`bun install` ran in the checkout, not in /opt).
      yield* sh(ssh, `mkdir -p ${q(`${APP}/rivet`)} ${q(`${BENCH_DIR}/results`)}`);
      yield* sh(ssh, `ln -sfn ${q(`${RELEASE}/node_modules`)} ${q(`${APP}/node_modules`)}`);
      const envFile = [
        "RIVET_ENDPOINT='http://127.0.0.1:6420'",
        `RIVET_TOKEN='${token}'`,
        "RIVET_NAMESPACE='default'",
        "RIVET_POOL='bench'",
        "",
      ].join("\n");
      yield* scp(ssh, new TextEncoder().encode(envFile), `${APP}/env`);
      for (const f of ["lib.ts", "specs.ts", "versions.ts"]) yield* scp(ssh, join(resolve(import.meta.dir, ".."), f), `${APP}/${f}`);
      yield* scp(ssh, join(resolve(import.meta.dir, ".."), "rivet", "client.ts"), `${APP}/rivet/client.ts`);

      // The engine: host networking so :6420/:6421 are the box's own ports, the provider's exact environment, and the
      // pinned release. Starting it is fast; becoming ready is not, so the wait below is generous.
      yield* sh(ssh, 
        [
          "set -euo pipefail",
          "mkdir -p /var/lib/rivet/objects",
          "docker rm -f rivet-engine >/dev/null 2>&1 || true",
          `docker pull ${q(engineImage)}`,
          `docker run -d --name rivet-engine --network host --restart unless-stopped \\`,
          "  -v /var/lib/rivet:/var/lib/rivet \\",
          `  -e RIVET__AUTH__ADMIN_TOKEN=${q(token)} \\`,
          "  -e RIVET__STORAGE__LOG_DIRECTORY=/var/lib/rivet \\",
          "  -e RIVET__TELEMETRY__ENABLED=false \\",
          "  -e RIVET__OBJECT_STORAGE__PRIMARY__FILE_SYSTEM__PATH=/var/lib/rivet/objects \\",
          `  -e RIVET__API_PEER__ADVERTISE_ADDRESS=${q(peer)} \\`,
          `  ${q(engineImage)}`,
        ].join("\n"),
      );
      yield* waitFor(
        "the Rivet engine to answer /metadata",
        10 * 60_000,
        sh(ssh, `curl -fsS -o /dev/null -H ${q(`Authorization: Bearer ${token}`)} http://127.0.0.1:6420/metadata && echo yes || echo no`).pipe(
          Effect.map((r) => r.stdout.trim() === "yes"),
        ),
      );
      // PUT on a pool auto-creates it (and the default namespace) on a fresh engine.
      // Engine 3.0.3's public route extracts a JSON body (`PoolRequest`, every field defaulted), so a
      // bodyless PUT is 415. `{}` is a valid runner-pool config. GET /metadata and GET /pools/bench/nodes
      // have no body, so they do not need a Content-Type.
      yield* sh(
        ssh,
        `curl -fsS -X PUT -H ${q(`Authorization: Bearer ${token}`)} -H ${q("Content-Type: application/json")} -d ${q("{}")} http://127.0.0.1:6420/pools/bench >/dev/null`,
      );

      // The node: one RivetKit process, pinned to the app core, restarted by systemd, reading the same env file as the client.
      const unitFile = [
        "[Unit]",
        "Description=sproutd release benchmark: RivetKit node (bench)",
        "After=network-online.target docker.service",
        "Wants=network-online.target",
        "",
        "[Service]",
        "Type=simple",
        "CPUAffinity=2",
        `EnvironmentFile=${APP}/env`,
        `WorkingDirectory=${RELEASE}`,
        `ExecStart=/usr/local/bin/bun ${RELEASE}/rivet/node.ts`,
        "Restart=always",
        "RestartSec=1",
        "",
        "[Install]",
        "WantedBy=multi-user.target",
        "",
      ].join("\n");
      yield* scp(ssh, new TextEncoder().encode(unitFile), `/etc/systemd/system/${UNIT}.service`);
      yield* sh(ssh, 
        [
          "set -euo pipefail",
          "systemctl daemon-reload",
          `systemctl enable --now ${q(UNIT)}`,
          `systemctl restart ${q(UNIT)}`,
          `for i in $(seq 1 60); do systemctl is-active --quiet ${q(UNIT)} && break; sleep 2; done`,
          `affinity=$(systemctl show -p CPUAffinity --value ${q(UNIT)})`,
          `[ "$affinity" = "2" ] || { echo "CPUAffinity is '$affinity', not 2" >&2; exit 1; }`,
        ].join("\n"),
      );
      yield* waitFor(
        "a connected Rivet node in pool bench",
        5 * 60_000,
        sh(ssh, `curl -fsS -H ${q(`Authorization: Bearer ${token}`)} http://127.0.0.1:6420/pools/bench/nodes | grep -q '"connected":true' && echo yes || echo no`).pipe(
          Effect.map((r) => r.stdout.trim() === "yes"),
        ),
      );

      // The Go load generator, built on the box from the checkout, and the runner the stages use (taskset lives here, once).
      yield* sh(ssh, `cd ${q(`${SRC}/test/wonder-bench/loadgen`)} && /usr/local/go/bin/go build -o ${q(`${APP}/loadgen`)} .`);
      const runner = [
        "#!/bin/sh",
        "set -eu",
        `export SB_UNIT=${UNIT}`,
        `export SB_LOADGEN=${APP}/loadgen`,
        `cd ${APP}`,
        `exec taskset -c ${PINS.clientCpus} /usr/local/bin/bun rivet/client.ts "$@"`,
        "",
      ].join("\n");
      yield* scp(ssh, new TextEncoder().encode(runner), `${APP}/run-client.sh`);
      yield* sh(ssh, `chmod 0755 ${q(`${APP}/run-client.sh`)}`);
      yield* scp(ssh, new TextEncoder().encode(stageScript(`${BENCH_DIR}/results`)), "/tmp/rivet-stages.sh");
      yield* sh(ssh, "chmod 0755 /tmp/rivet-stages.sh");

      // Detached, so a dropped SSH connection does not kill the run. `.harness-started` is written first: if this process
      // dies between here and the next line, up.ts keeps the box (the conservative side).
      writeFileSync(join(input.resultsDir, ".harness-started"), new Date().toISOString());
      yield* sh(ssh, 
        `rm -f ${BENCH_DIR}/run.exit; nohup bash -c '/tmp/rivet-stages.sh > ${BENCH_DIR}/run.log 2>&1; echo $? > ${BENCH_DIR}/run.exit' </dev/null >/dev/null 2>&1 & echo started`,
      );
      console.log(`stages launched (${input.stages}); log: ${BENCH_DIR}/run.log (timeout ${input.timeoutMinutes} min)`);

      let lastTail = "";
      const t0 = Date.now();
      for (;;) {
        const exit = (yield* sh(ssh, `cat ${BENCH_DIR}/run.exit 2>/dev/null || true`)).stdout.trim();
        if (exit) {
          console.log((yield* sh(ssh, `tail -c 1600 ${BENCH_DIR}/run.log || true`)).stdout);
          if (exit !== "0") return yield* Effect.die(new Error(`the Rivet stages exited ${exit}`));
          break;
        }
        if (Date.now() - t0 > input.timeoutMinutes * 60_000) {
          const tail = (yield* sh(ssh, `tail -c 1600 ${BENCH_DIR}/run.log || true`)).stdout;
          return yield* Effect.die(new Error(`the Rivet stages did not finish in ${input.timeoutMinutes} min; last log:\n${tail}`));
        }
        const tail = (yield* sh(ssh, `tail -c 300 ${BENCH_DIR}/run.log 2>/dev/null || true`)).stdout.trim();
        if (tail && tail !== lastTail) console.log(tail.split("\n").pop());
        lastTail = tail;
        yield* Effect.sleep("20 seconds");
      }

      const dir = yield* copyResults(ssh, input.resultsDir);
      const cost = estimate(Date.now() - started);
      console.log(`results: ${dir}\nserver ${serverId} up ${cost.hours} h, about EUR ${cost.eur} at list price`);
      return { runId: input.runId, serverId, ipv4: host, results: dir, hours: cost.hours, estimateEur: cost.eur };
    }).pipe(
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

export default Alchemy.Stack(
  "SproutdRivetBench",
  { providers: Hetzner.providers() as any, state: Alchemy.localState() as any },
  Effect.gen(function* () {
    const server = yield* Hetzner.Server("RivetBox", {
      name: `sproutd-rivet-${runId}`.toLowerCase().slice(0, 63),
      serverType,
      image: PINS.image,
      location,
      labels: labelsFor({ runId, profile, expires }),
    });

    if (dryRun) {
      const plan = {
        runId,
        engine: "rivet",
        topology: "single box: engine container + RivetKit node + client stages",
        serverType,
        location,
        image: PINS.image,
        engineImage,
        rivetkit: PINS.rivet.rivetkit,
        profile,
        stages: stages || "routes,ramp",
        labels: labelsFor({ runId, profile, expires }),
        order: ["create one Server", "engine (docker, host net)", "RivetKit node (systemd, CPUAffinity=2)", "build loadgen", "run stages", "copy results", "alchemy destroy"],
        deleteOnExit: ["server", "its primary IPs", "deploy SSH key"],
        differsFromGuide: ["one Server, not control plane + edge + node pool", "no Load Balancer, no Volume, no private Network", "gateway is the engine's :6420, no sslip.io edge"],
      };
      console.log("dry run:", JSON.stringify(plan, null, 2));
      return plan;
    }

    const run = Alchemy.Action(
      "RunRivetBench",
      Effect.gen(function* () {
        const ipv4 = yield* server.ipv4;
        const privateKey = yield* server.privateKey;
        const privateIps = yield* server.privateIps;
        const serverId = yield* server.id;
        return (input: RunInput) => runBench(input, { ipv4, privateKey: privateKey as Effect.Effect<unknown>, privateIps, serverId });
      }),
    );

    return yield* run({
      runId,
      profile,
      stages,
      tarball,
      timeoutMinutes,
      resultsDir,
      sourceCommit: env("BENCH_SOURCE_COMMIT", "unknown"),
    });
  }) as any,
);
