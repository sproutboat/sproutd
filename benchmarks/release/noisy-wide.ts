// S9, the noisy neighbour widened: hello timed while *other apps* on the same core are busy, one row per neighbour kind.
//
// The `noisy` stage answers "what does one burner app with four clients do to hello"; this one answers the question the review
// asks next: what do N burner apps do, and what does an app holding memory do. Each configuration is its own server, one
// engine at a time, and its own row in noisy-wide.jsonl, with the same hello probe and the same `idle`/`busy` shape as `noisy`:
//
//   cpu-1, cpu-4, cpu-8   N burner apps, each one connection looping fib(30) (`/proof?x=14`): N processes beside hello
//   mem-1                 a ballast app that allocates --ballast-mib once, keeps the reference and answers every request,
//                         under a --ballast-limit per-app memory limit
//
// The hello app and every neighbour run in one memory scope on one pinned core, as in `noisy`; the clients run on the client
// CPUs. `idle` is hello before the neighbours are doing anything (the CPU apps loaded but idle, the ballast not yet asked).
// The memory neighbour starts holding after the idle window, so its row's `busy` is hello beside a *resident* allocation;
// `neighbourKilled` says whether its own per-app limit took it down. For sproutd that limit is real, so the row shows what an
// app at its ceiling does to its neighbours; workerd has no per-app limit and ignores it, which is the comparison. A row is
// not `passed` when hello answered wrongly, when a CPU neighbour stopped answering, or when the server died; the ballast may
// be killed by its own limit, which the row records rather than counts as a failure.
//
//   bun bench.ts noisy-wide PAYLOAD --engine E --trial T --out noisy-wide.jsonl [--secs 10] [--burners 1,4,8]
//        [--ballast-mib 96] [--ballast-limit 128] [--memory-max 4G]
import { appendJsonl, pct, round } from "./lib.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { parseLadder, runLoadgen } from "./stage-lib.ts";

export const HELLO_PATH = "/proof?x=11";
/** fib(30), the burner the `noisy` stage uses (fib's body is fib(x + 16)). */
export const BURN_PATH = "/proof?x=14";
export const HELLO_APP = "hello";
export const BALLAST_APP = "ballast";
export const BURN_PREFIX = "fib";

export type WideProgram = { index: number | string; expected?: string };
export type WidePrograms = { hello: WideProgram; fib27: WideProgram; ballast: WideProgram };

export type Neighbour = { kind: "cpu"; burners: number; label: string } | { kind: "memory"; ballastMib: number; label: string };

/** The configurations one trial measures: the CPU ladder, then the memory-pressure app. Ascending, no repeats. */
export function neighbourConfigs(burners: number[], ballastMib: number): Neighbour[] {
  if (!burners.length) throw new Error("no CPU neighbour to measure");
  if (!Number.isInteger(ballastMib) || ballastMib < 1) throw new Error(`--ballast-mib must be a positive integer, not ${ballastMib}`);
  return [...burners.map((n) => ({ kind: "cpu" as const, burners: n, label: `cpu-${n}` })), { kind: "memory", ballastMib, label: "mem-1" }];
}

/** `--burners 1,4,8` -> [1, 4, 8]; the same rules as every other ladder (ascending positive integers, no repeats). */
export function burnerCounts(spec: string): number[] {
  try {
    return parseLadder(spec);
  } catch (e) {
    throw new Error(`--burners: ${(e as Error).message}`);
  }
}

/**
 * The apps a configuration starts: hello, then one app per CPU neighbour (the same program under distinct names, so the
 * processes are distinct), or the ballast app. Names come back with the list, because the sproutd config and the load
 * generator route by name.
 */
export function neighbourApps(n: Neighbour, p: WidePrograms): { apps: [string, WideProgram][]; hot: string[]; ballast: string | null } {
  if (n.kind === "cpu") {
    const hot = Array.from({ length: n.burners }, (_, i) => `${BURN_PREFIX}${i + 1}`);
    return { apps: [[HELLO_APP, p.hello], ...hot.map((name) => [name, p.fib27] as [string, WideProgram])], hot, ballast: null };
  }
  return { apps: [[HELLO_APP, p.hello], [BALLAST_APP, p.ballast]], hot: [], ballast: BALLAST_APP };
}

/** The ballast's request: `x` is the MiB it allocates and holds, so the row says what the pressure was. */
export const ballastPath = (mib: number) => `/proof?x=${mib}`;

/** n, p50, p99, max of a latency list: the `idle`/`busy` shape the `noisy` rows already use. */
export function stats(v: number[]) {
  return {
    n: v.length,
    p50: v.length ? round(pct(v, 0.5), 3) : NaN,
    p95: v.length ? round(pct(v, 0.95), 3) : NaN,
    p99: v.length ? round(pct(v, 0.99), 3) : NaN,
    max: v.length ? round(Math.max(...v), 2) : NaN,
  };
}

// ---------- the stage ----------
export type WideSrv = {
  engine: string;
  port: number;
  cg?: string;
  child: { exitCode: number | null; signalCode: unknown };
  url: (app: string) => string;
  stop: () => Promise<void>;
};
export type WideCtx = {
  engine: string;
  trial: number;
  out: string;
  secs: number;
  memoryMax: string;
  programs: WidePrograms;
  configs: Neighbour[];
  /** bench.ts's start(): one server, several apps, one scope. `appLimits` are sproutd's per-app limits (workerd ignores them). */
  start: (apps: [string, WideProgram][], opts: { memoryMax: string; appLimits?: Record<string, { memoryMb?: number }> }) => Promise<WideSrv>;
  waitReady: (s: WideSrv, app: string, path: string) => Promise<{ body: string }>;
  ask: (s: WideSrv, app: string, path: string) => Promise<{ status: number; body: string; ms: number }>;
  sampleScope: (s: WideSrv) => { cgroupCurrentMiB?: number; cgroupPeakMiB?: number; memoryEvents?: Record<string, string> };
  clientCpus: string;
  loadgenDir: string;
  ballastLimitMb: number;
};

export async function noisyWide(ctx: WideCtx) {
  const { engine, trial, out, secs } = ctx;
  for (const cfg of ctx.configs) {
    const { apps, hot, ballast } = neighbourApps(cfg, ctx.programs);
    const appLimits = ballast ? { [ballast]: { memoryMb: ctx.ballastLimitMb } } : undefined;
    const s = await ctx.start(apps, { memoryMax: ctx.memoryMax, appLimits });
    const path = cfg.kind === "cpu" ? BURN_PATH : ballastPath(cfg.ballastMib);
    const started = new Date().toISOString();
    const startedMs = performance.now();
    const row: Record<string, any> = {
      schema: SCHEMA_VERSION,
      kind: "noisy-wide",
      engine,
      trial,
      secs,
      neighbour: cfg.label,
      burners: cfg.kind === "cpu" ? cfg.burners : 0,
      ballastMib: cfg.kind === "memory" ? cfg.ballastMib : null,
      ballastLimitMb: cfg.kind === "memory" ? ctx.ballastLimitMb : null,
      memoryMax: ctx.memoryMax,
      at: started,
    };
    try {
      await ctx.waitReady(s, HELLO_APP, HELLO_PATH);
      for (const name of hot) await ctx.waitReady(s, name, path);
      // Idle: hello on the core with the others loaded but doing nothing. Boot is lazy, so the ballast has not allocated yet.
      row.memIdle = ctx.sampleScope(s);
      const idle = await timeHello(ctx, s, Math.max(1, secs / 2));
      row.idle = idle.stats;
      row.helloWrongIdle = idle.wrong;
      // The memory neighbour starts holding here, after the idle window, so `busy` is hello beside a resident allocation.
      if (ballast) {
        const a = await ctx.ask(s, ballast, path);
        row.ballastStatus = a.status;
        row.ballastAnswer = a.body.slice(0, 80);
      }
      // The neighbours run for the busy window: one connection each, so N CPU neighbours are N processes, not one process
      // with N clients (that is the `noisy` row). The ballast keeps its MiB and answers its own request.
      const before = ctx.sampleScope(s);
      const loads = (cfg.kind === "cpu" ? hot : [ballast!]).map((app) =>
        runLoadgen({ clientCpus: ctx.clientCpus, loadgenDir: ctx.loadgenDir }, s as any, app, path, { conns: 1, secs: secs + 2, warm: 0 }).done,
      );
      await new Promise((r) => setTimeout(r, 500));
      const busy = await timeHello(ctx, s, secs);
      const sums = await Promise.all(loads);
      const after = ctx.sampleScope(s);
      const done = sums.reduce((a, x) => a + Number(x.summary.all ?? 0), 0);
      const bad = sums.reduce((a, x) => a + Number(x.summary.badStatus ?? 0) + Number(x.summary.errors ?? 0), 0);
      row.busy = busy.stats;
      row.helloWrongBusy = busy.wrong;
      row.neighbourDone = done;
      row.neighbourBad = bad;
      row.neighbourErrorPct = done + bad > 0 ? round((100 * bad) / (done + bad), 3) : 100;
      row.neighbourPerSec = round(sums.reduce((a, x) => a + Number(x.summary.rps ?? 0), 0), 1);
      row.mem = { before: before.cgroupCurrentMiB, after: after.cgroupCurrentMiB, peak: after.cgroupPeakMiB };
      row.oomKills = Number(after.memoryEvents?.oom_kill ?? 0);
      // A hello that was answered wrongly, a CPU neighbour that stopped answering, or an OOM kill in the scope is a failure
      // with its evidence, not a latency row to average. The ballast may die at its own limit: recorded, not a failure.
      const died = s.child.exitCode !== null || s.child.signalCode !== null;
      const wrong = idle.wrong + busy.wrong;
      row.ballastKilled = ballast ? row.ballastStatus !== 200 : false;
      row.status = died ? "server-killed" : row.oomKills ? "oom-killed" : wrong ? "incorrect" : cfg.kind === "cpu" && bad ? "neighbour-failed" : "passed";
    } catch (e) {
      row.status = "error";
      row.error = String(e).slice(0, 800);
      try {
        row.atError = ctx.sampleScope(s);
      } catch {
        /* the scope is gone */
      }
    } finally {
      await s.stop();
    }
    row.finishedAt = new Date().toISOString();
    row.durationMs = Math.max(0, Math.round(performance.now() - startedMs));
    appendJsonl(out, row);
    console.log("noisy-wide", engine, trial, cfg.label, row.status, JSON.stringify(row.idle), JSON.stringify(row.busy), row.neighbourDone, row.neighbourBad, row.ballastStatus ?? "", row.error ?? "");
  }
}

/** Time hello on one server; a non-200 or a wrong body is counted, not thrown, so the row carries the evidence. */
async function timeHello(ctx: WideCtx, s: WideSrv, forSecs: number) {
  const v: number[] = [];
  let wrong = 0;
  const end = performance.now() + forSecs * 1000;
  while (performance.now() < end) {
    const r = await ctx.ask(s, HELLO_APP, HELLO_PATH);
    if (r.status !== 200 || r.body !== "hello") {
      wrong++;
      if (r.status === 0) break; // the server is gone: no more requests to time
      continue;
    }
    v.push(r.ms);
  }
  return { stats: stats(v), wrong };
}
