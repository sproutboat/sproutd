// The Rivet client stage: one stage per invocation, run ON the app-serving node, pinned to the client cores
// (`taskset -c 4-7`), against the pool's own actor. RIVET.md, "What a run still needs", asks for exactly this.
//
//   taskset -c 4-7 bun client.ts routes  --unit <unit> --route hello --rounds 3 --secs 10 --conns 32 --trial 1
//   taskset -c 4-7 bun client.ts ramp    --unit <unit> --route hello --ladder 32,64,128 --step-secs 10 --trial 1
//   taskset -c 4-7 bun client.ts cold    --unit <unit> --samples 100 --trial 1 --out results/rivet.jsonl
//   taskset -c 4-7 bun client.ts density --unit <unit> --count 1000 [--restart] --trial 1
//   taskset -c 4-7 bun client.ts cpu     --unit <unit> --warmup 5 --requests 40 --trial 1
//
// `routes` and `ramp` drive test/wonder-bench/loadgen (the Go closed-loop generator the sproutd/workerd route rows use)
// through the engine's own gateway; `cold`, `density` and `cpu` use the RivetKit client. `alchemy/rivet-stack.ts` copies
// this file and what it imports, builds the load generator, installs Bun and writes `<unit app dir>/run-client.sh`, which
// sets `SB_UNIT` and `SB_LOADGEN` and applies `taskset`:
//
//   <unit app dir>/run-client.sh routes --route hello --secs 10
//
// Endpoint, token, namespace and pool are read from the node unit's own environment file (`<unit app dir>/env`), so the
// token never appears in a command line, a row or a log. Phase 1 runs the engine, the node and the client on one box
// (RIVET.md); the node's cgroup (`/sys/fs/cgroup/system.slice/<unit>`) is the measurement target.
//
// Row shape: the same stage names and JSON keys as `bench.ts` (so `summarize.ts` reads them with the other engines),
// plus `engine: "rivet"`, `unit`, `actorType`, and the label RIVET.md's fairness rules ask for: "N actor instances, one
// actor type" against sproutd's "N compiled apps".
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createClient } from "rivetkit/client";
import type { registry } from "./bench-app.ts";
import { W } from "../specs.ts";
import { PINS } from "../versions.ts";
import { appendJsonl, cpuList, cpuUsec, option, pct, read, round, sample, sleep } from "../lib.ts";

/** Stateless handle to one actor instance. `fetch` goes to the actor's `/request` route; `resolve` is the actor id the
 *  engine gateway path needs (`/gateway/<actorId>@<token>/request/...`, RivetKit client 3.0.x). */
type Handle = { fetch: (input: string, init?: RequestInit) => Promise<Response>; resolve: () => Promise<string> };
type Accessor = { getOrCreate: (key?: string | string[]) => Handle };

const args = process.argv.slice(2);
const cmd = args[0] ?? "";
const opt = (n: string, d = "") => option(args, "--" + n, d);
const flag = (n: string) => args.includes("--" + n);

const unit = opt("unit", process.env.SB_UNIT ?? "");
if (!unit) throw new Error("--unit <systemd unit> is required (the stack's run-client.sh sets SB_UNIT)");
const appDir = opt("app-dir", `/opt/${unit}`);
// `systemctl` accepts `rivet-bench`, the cgroup directory is `rivet-bench.service`. Getting this wrong reads nothing and
// reports 0 memory and 0 CPU per request instead of failing, so accept either and check the directory before measuring.
const unitName = unit.includes(".") ? unit : `${unit}.service`;
const cgroup = opt("cgroup", `/sys/fs/cgroup/system.slice/${unitName}`);
const actorType = opt("actor", "bench");
const trial = Number(opt("trial", "0"));
const out = opt("out", "results/rivet.jsonl");
mkdirSync(dirname(out), { recursive: true });

/** A systemd `EnvironmentFile` (the provider writes `KEY='value'`): read the node's own RIVET_* values, print none. */
function environmentFile(path: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of read(path).split("\n")) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replaceAll(`'""'`, "'").replaceAll("\\n", "\n");
    env[m[1]!] = value;
  }
  return env;
}
const fileEnv = environmentFile(`${appDir}/env`);
const env = (name: string) => process.env[name] ?? fileEnv[name] ?? "";
const endpoint = env("RIVET_ENDPOINT");
const token = env("RIVET_TOKEN");
const namespace = env("RIVET_NAMESPACE");
const pool = env("RIVET_POOL");
if (!endpoint || !token || !namespace || !pool) throw new Error(`${appDir}/env is missing RIVET_ENDPOINT, RIVET_TOKEN, RIVET_NAMESPACE or RIVET_POOL`);

type Registry = typeof registry;
const client = createClient<Registry>({ endpoint, token, namespace, poolName: pool, devtools: false });
const bench = (client as unknown as Record<string, Accessor | undefined>)[actorType];
if (!bench) throw new Error(`the actor program has no '${actorType}' actor`);

// ---------- rows and requests ----------
const base = () => ({ engine: "rivet", unit: "actor instance", actorType });
const write = (row: unknown) => appendJsonl(out, row);

/**
 * One request through the gateway to the actor, timed. `/proof?w=<workload>&x=11` is what `bench-app.ts` answers.
 * The race is the wall: the RivetKit client's own retry loop can outlive the abort signal when the control plane is
 * unreachable, and a hung client would hang the whole stage instead of failing it.
 */
async function request(handle: Handle, workload: string, x = 11, timeoutMs = 120_000) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  let wall: ReturnType<typeof setTimeout> | undefined;
  const t0 = performance.now();
  try {
    const response = await Promise.race([
      handle.fetch(`/proof?w=${encodeURIComponent(workload)}&x=${x}`, { signal: abort.signal }),
      new Promise<never>((_, fail) => {
        wall = setTimeout(() => fail(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    const body = await response.text();
    return { status: response.status, body, ms: performance.now() - t0 };
  } catch (e) {
    return { status: 0, body: String(e).slice(0, 200), ms: performance.now() - t0 };
  } finally {
    clearTimeout(timer);
    if (wall !== undefined) clearTimeout(wall);
  }
}

/** The expected answer of a handler body, computed here by Bun (a third engine), exactly as `bench.ts prepare` does. */
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const expectedOf = async (workload: string) => {
  const response: Response = await new AsyncFunction("x", W[workload]!)(11);
  return response.text();
};

// Per-CPU time from /proc/stat, so the routes row can say how busy the app core and the client cores were (bench.ts, same).
const statCpu = () => {
  const m = new Map<number, [number, number]>();
  for (const l of read("/proc/stat").split("\n")) {
    const f = l.split(/\s+/);
    const mm = /^cpu(\d+)$/.exec(f[0] ?? "");
    if (mm) {
      const v = f.slice(1).map(Number);
      m.set(Number(mm[1]), [v[3]! + (v[4] ?? 0), v.reduce((q, x) => q + x, 0)]);
    }
  }
  return m;
};
const busyPct = (a: Map<number, [number, number]>, b: Map<number, [number, number]>, ids: number[]) => {
  let idle = 0,
    tot = 0;
  for (const id of ids) {
    const x = a.get(id),
      y = b.get(id);
    if (!x || !y) continue;
    idle += y[0] - x[0];
    tot += y[1] - x[1];
  }
  return tot ? round(100 - (100 * idle) / tot, 1) : NaN;
};

const systemctl = (...a: string[]) => Bun.spawnSync(["systemctl", ...a]);
const unitActive = () => systemctl("is-active", "--quiet", unit).exitCode === 0;

// ---------- the gateway and the pinned Go load generator ----------
/** The engine's own gateway route for one actor (`/gateway/<actorId>@<token><path>`), tokened so no CLI token leaks. */
const gatewayPath = (actorId: string, workload: string) =>
  `/gateway/${encodeURIComponent(actorId)}@${encodeURIComponent(token)}/request/proof?w=${encodeURIComponent(workload)}&x=11`;

type LoadSummary = {
  ok: number;
  all?: number;
  badStatus: number;
  errors: number;
  secs: number;
  rps: number;
  c?: number;
  p50ms: number;
  p99ms: number;
  p999ms?: number;
  maxms?: number;
  targets?: number;
};
/** One run of test/wonder-bench/loadgen, pinned to the client cores, against the gateway on this box. Returns its summary. */
function loadgen(path: string, conns: number, secs: number, warm: number): LoadSummary {
  const bin = opt("loadgen", process.env.SB_LOADGEN ?? join(appDir, "loadgen"));
  const argv = ["taskset", "-c", PINS.clientCpus, bin, "-c", String(conns), "-d", `${secs}s`, "-warm", `${warm}s`, "-path", path, "-target", "127.0.0.1:6420"];
  const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`loadgen exited ${r.exitCode}: ${r.stderr.toString().trim().slice(0, 400)}`);
  const lines = r.stdout.toString().trim().split("\n").filter(Boolean);
  if (!lines.length) throw new Error("loadgen printed no summary");
  return JSON.parse(lines[lines.length - 1]!) as LoadSummary;
}

/** Restart the node once and let it rejoin its pool, so density starts from an idle node with no actors on it. */
async function restartUnit(waitMs: number) {
  const r = systemctl("restart", unit);
  if (r.exitCode !== 0) throw new Error(`systemctl restart ${unit}: ${r.stderr.toString().slice(0, 300)}`);
  for (let i = 0; i < 60 && !unitActive(); i++) await sleep(1000);
  await sleep(waitMs);
}

// ---------- cold: the first getOrCreate + fetch of a brand-new key, per sample ----------
// RIVET.md rule 5: a cold start is an actor start (scheduling, actor storage creation, framework startup). It is its own row
// and is not comparable to sproutd spawning a process or workerd starting an isolate.
async function cold() {
  const samples = Number(opt("samples", "100"));
  const ms: number[] = [];
  for (let i = 0; i < samples; i++) {
    const key = `cold-${trial}-${i}`;
    const t0 = performance.now();
    const handle = bench!.getOrCreate([key]);
    const r = await request(handle, "hello");
    if (r.status !== 200 || r.body !== "hello") throw new Error(`cold ${i}: ${r.status} ${r.body.slice(0, 100)}`);
    ms.push(performance.now() - t0);
  }
  const row = {
    kind: "cold",
    ...base(),
    label: "an actor start: scheduling, actor storage creation and framework startup",
    trial,
    samples,
    p50: round(pct(ms, 0.5)),
    p99: round(pct(ms, 0.99)),
    min: round(Math.min(...ms)),
    max: round(Math.max(...ms)),
    ms: ms.map((v) => round(v, 2)),
  };
  write(row);
  console.log("cold", trial, row.p50, row.p99, "ms over", samples, "actor starts");
}

// ---------- routes: one warm key, N keep-alive connections, through the engine's own gateway ----------
// The client is on the node's own box on the client cores (RIVET.md rule 7): a gateway call from a second server would add
// RTT. The generator is the harness's Go closed-loop loadgen, the same one sproutd/workerd use, so the row is directly
// comparable. Its `-path` is the gateway URL (`/gateway/<actorId>@<token>/request/proof?w=...`), not an app route.
async function routes() {
  const route = opt("route", "hello");
  const heavy = opt("heavy", "json5000");
  if (route !== "hello" && route !== "heavy") throw new Error("--route hello|heavy");
  const workload = route === "hello" ? "hello" : heavy;
  const expected = await expectedOf(workload);
  const conns = Number(opt("conns", "32"));
  const secs = Number(opt("secs", "10"));
  const rounds = Number(opt("rounds", "3"));
  const warmSecs = Number(opt("warm", "2"));
  const handle = bench!.getOrCreate([`routes-${trial}`]);
  const warm = await request(handle, workload);
  if (warm.status !== 200 || warm.body !== expected) throw new Error(`warm ${workload}: ${warm.status} ${warm.body.slice(0, 100)}`);
  const path = gatewayPath(await handle.resolve(), workload);
  for (let k = 0; k < rounds; k++) {
    const a = statCpu();
    const c0 = cpuUsec(cgroup);
    const j = await loadgen(path, conns, secs, warmSecs);
    const b = statCpu();
    const c1 = cpuUsec(cgroup);
    const check = await request(handle, workload);
    const requests = j.all ?? j.ok + j.badStatus + j.errors;
    const row = {
      kind: "load",
      ...base(),
      route,
      workload,
      trial,
      round: k,
      conns,
      secs: j.secs,
      elapsed: j.secs,
      serverCpus: PINS.serverCpus,
      rps: round(j.rps, 0),
      p50: round(j.p50ms, 3),
      p99: round(j.p99ms, 3),
      ok: j.ok,
      bad: j.badStatus,
      errors: j.errors,
      cpuUsPerReq: round((c1 - c0) / Math.max(1, requests), 1),
      serverBusyPct: busyPct(a, b, cpuList(PINS.serverCpus)),
      clientBusyPct: busyPct(a, b, cpuList(PINS.clientCpus)),
      bodyAfter: check.status === 200 && check.body === expected,
      mem: sample(cgroup).pssMiB,
    };
    write(row);
    console.log("load", route, workload, trial, k, row.rps, row.p50, row.p99, row.serverBusyPct, row.clientBusyPct);
  }
}

// ---------- ramp: closed-loop connections stepped up through the gateway until the stop rule trips ----------
// The S5 ramp shape (one row per step, `ramp-end` last) so `stages-summary.ts` renders it next to sproutd/workerd. The actor
// is already awake; each step is a fresh loadgen process with its own connections, and the same stop rule as `ramp.ts`.
async function ramp() {
  const route = opt("route", "hello");
  const heavy = opt("heavy", "json5000");
  const workload = route === "heavy" ? heavy : "hello";
  const expected = await expectedOf(workload);
  const ladder = opt("ladder", "32,64,128").split(",").map(Number);
  if (!ladder.length || ladder.some((n) => !Number.isInteger(n) || n < 1)) throw new Error("--ladder needs positive integers");
  const stepSecs = Number(opt("step-secs", "10"));
  const warmSecs = Number(opt("warm", "2"));
  const maxErr = Number(opt("max-error-pct", "1"));
  const maxP99 = Number(opt("max-p99-ms", "1000"));
  const handle = bench!.getOrCreate([`ramp-${trial}`]);
  const warm = await request(handle, workload);
  if (warm.status !== 200 || warm.body !== expected) throw new Error(`warm ${workload}: ${warm.status} ${warm.body.slice(0, 100)}`);
  const path = gatewayPath(await handle.resolve(), workload);
  // RIVET.md rule 6: an actor's handlers run on the node's shared event loop, so a busy actor is the noisy neighbour.
  const baseRow = { engine: "rivet", unit: "actor instance", actorType, route, trial, mode: "closed", stepSecs, label: "a shared event loop: every actor instance runs on the node's one event loop" };
  let stop: string | undefined;
  for (let i = 0; i < ladder.length && !stop; i++) {
    const conns = ladder[i]!;
    const a = statCpu();
    const c0 = cpuUsec(cgroup);
    const j = await loadgen(path, conns, stepSecs, warmSecs);
    const b = statCpu();
    const c1 = cpuUsec(cgroup);
    const check = await request(handle, workload);
    const requests = j.all ?? j.ok + j.badStatus + j.errors;
    const errorPct = requests ? round((100 * (j.badStatus + j.errors)) / requests, 3) : 100;
    const clientBusyPct = busyPct(a, b, cpuList(PINS.clientCpus));
    if (!j.ok) stop = `no successful request (${errorPct}% errors)`;
    else if (errorPct > maxErr) stop = `errors ${errorPct}% > ${maxErr}%`;
    else if (maxP99 > 0 && j.p99ms > maxP99) stop = `p99 ${j.p99ms} ms > ${maxP99} ms`;
    const row: Record<string, unknown> = {
      ...baseRow,
      kind: "ramp",
      step: i,
      conns,
      rate: null,
      offeredRps: null,
      rps: round(j.rps, 0),
      p50: j.p50ms,
      p99: j.p99ms,
      p999: j.p999ms ?? null,
      max: j.maxms ?? null,
      ok: j.ok,
      bad: j.badStatus,
      errors: j.errors,
      dropped: 0,
      errorPct,
      cpuUsPerReq: round((c1 - c0) / Math.max(1, requests), 1),
      serverBusyPct: busyPct(a, b, cpuList(PINS.serverCpus)),
      clientBusyPct,
      clientSaturated: clientBusyPct >= 85,
      mem: sample(cgroup).pssMiB,
      bodyAfter: check.status === 200 && check.body === expected,
      serverAlive: true,
    };
    if (stop) row.stop = stop;
    write(row);
    console.log("ramp", route, i, conns, row.rps, row.p50, row.p99, `err ${errorPct}%`, `srv ${row.serverBusyPct}%`, `cli ${clientBusyPct}%`, stop ?? "");
  }
  write({ ...baseRow, kind: "ramp-end", status: "done", steps: ladder.length, stop: stop ?? null });
}

// ---------- density: N actor instances of one actor type woken once, with the node's PSS and cgroup charge ----------
// RIVET.md rule 2: the corpus's 1,000 distinct bodies cannot all be packed into one actor class, so density uses the `hello`
// body and the row says "N actor instances, one actor type" against sproutd's "N compiled apps".
async function density() {
  const count = Number(opt("count", "1000"));
  if (!Number.isInteger(count) || count < 1) throw new Error("--count needs a positive integer");
  if (flag("restart")) await restartUnit(Number(opt("restart-wait-ms", "10000")));
  const row: any = {
    kind: "density",
    ...base(),
    label: `${count} actor instances, one actor type`,
    count,
    trial,
    // No memory cap and no raised limits: the engine's and RivetKit's defaults (RIVET.md rules 3 and 4). The engine itself
    // runs on this same box but outside the node's cgroup, so the numbers below are the node's alone.
    memoryMax: null,
    limits: "engine and RivetKit defaults",
    at: new Date().toISOString(),
  };
  let status: string | undefined;
  try {
    row.before = sample(cgroup);
    const handles = Array.from({ length: count }, (_, i) => bench!.getOrCreate([`density-${trial}-${i}`]));
    const bad: unknown[] = [];
    const one = async (i: number, phase: string) => {
      const r = await request(handles[i]!, "hello");
      const ok = r.status === 200 && r.body === "hello";
      if (!ok && bad.length < 200) bad.push({ app: i, phase, status: r.status, body: r.body.slice(0, 160), ms: round(r.ms, 1) });
      return { ok, ms: r.ms };
    };
    const t0 = performance.now();
    for (let i = 0; i < count; i++) await one(i, "wake");
    row.readyMs = round(performance.now() - t0, 0);
    // Every instance awake and idle: this is the density number (PSS of the node, and what its cgroup is charged).
    const idle = [];
    for (let i = 0; i < 3; i++) {
      await sleep(1000);
      idle.push(sample(cgroup));
    }
    row.idle = idle[2];
    const serial: number[] = [];
    for (let i = 0; i < count; i++) for (let k = 0; k < 2; k++) serial.push((await one(i, "serial")).ms);
    row.serialMs = { p50: round(pct(serial, 0.5), 3), p99: round(pct(serial, 0.99), 3) };
    // 5,000 requests over random instances, 32 at a time (the same plan as bench.ts's density stage).
    let seed = trial * 1000 + count;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed / 2147483648);
    const plan = Array.from({ length: 5000 }, () => Math.floor(rand() * count));
    const lat: number[] = [];
    let next = 0,
      correct = 0;
    const tl = performance.now();
    await Promise.all(
      Array.from({ length: 32 }, async () => {
        while (next < plan.length) {
          const r = await one(plan[next++]!, "load");
          lat.push(r.ms);
          correct += r.ok ? 1 : 0;
        }
      }),
    );
    const el = (performance.now() - tl) / 1000;
    row.load = { requests: plan.length, correct, reqPerSec: round(plan.length / el, 0), p50ms: round(pct(lat, 0.5), 2), p99ms: round(pct(lat, 0.99), 2) };
    row.afterTraffic = sample(cgroup);
    await sleep(3000);
    row.afterIdle = sample(cgroup);
    row.wrongCount = bad.length;
    row.wrong = bad.slice(0, 20);
    const oom = Number(row.afterIdle.memoryEvents.oom_kill ?? 0);
    // The unit's cgroup directory vanishes when its processes are gone, which is what an OOM-killed node leaves behind.
    status = !existsSync(cgroup) ? "server-killed" : correct !== plan.length ? "incorrect" : oom ? "oom-killed" : "passed";
  } catch (e) {
    status = "error";
    row.error = String(e).slice(0, 800);
    try {
      row.atError = sample(cgroup);
    } catch {}
  }
  row.status = status;
  write(row);
  console.log("density", count, trial, row.status, row.before?.pssMiB, row.idle?.pssMiB, row.idle?.cgroupCurrentMiB, row.afterIdle?.cgroupPeakMiB, row.load?.reqPerSec, row.error ?? "");
}

// ---------- cpu: the 18 study-117 bodies, one actor start per case, every answer checked against Bun's ----------
async function cpu() {
  const warmup = Number(opt("warmup", "5"));
  const requests = Number(opt("requests", "40"));
  const cases = Object.keys(W).filter((n) => n !== "hello");
  for (const name of cases) {
    const expected = await expectedOf(name);
    // One key per case: the first request also starts that actor, the way bench.ts's CPU stage boots one app per case.
    const handle = bench!.getOrCreate([`cpu-${trial}-${name}`]);
    const first = await request(handle, name);
    if (first.status !== 200 || first.body !== expected) throw new Error(`${name}: answer ${first.status} ${first.body.slice(0, 60)} != ${expected.slice(0, 60)}`);
    for (let i = 0; i < warmup; i++) {
      const r = await request(handle, name);
      if (r.status !== 200 || r.body !== expected) throw new Error(`${name}: changed answer during warm-up`);
    }
    const v: number[] = [];
    for (let i = 0; i < requests; i++) {
      const r = await request(handle, name);
      if (r.status !== 200 || r.body !== expected) throw new Error(`${name}: changed answer`);
      v.push(r.ms);
    }
    const row = { kind: "cpu", ...base(), trial, case: name, answer: expected.slice(0, 40), firstMs: round(first.ms, 2), p50: round(pct(v, 0.5), 2), min: round(Math.min(...v), 2), max: round(Math.max(...v), 2), requests, warmup };
    write(row);
    console.log("cpu", trial, name, row.p50, row.min, row.max);
  }
  const mem = sample(cgroup);
  appendJsonl(out.replace(/\.jsonl$/, "-memory.jsonl"), { kind: "cpu-memory", engine: "rivet", trial, pssMiB: mem.pssMiB, cgroupCurrentMiB: mem.cgroupCurrentMiB, processes: mem.processes });
}

// ---------- main ----------
if (cmd !== "cold" && !existsSync(cgroup)) throw new Error(`no cgroup at ${cgroup}: the unit is not running, or --cgroup is wrong`);
if (cmd === "cold") await cold();
else if (cmd === "routes") await routes();
else if (cmd === "ramp") await ramp();
else if (cmd === "density") await density();
else if (cmd === "cpu") await cpu();
else throw new Error("usage: client.ts cold|routes|ramp|density|cpu --unit <unit> [--trial T] [--out FILE]");
process.exit(0);
