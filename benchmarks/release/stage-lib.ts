// Shared pieces of the ramp (S5) and soak (S6) stages: a streaming load-generator runner, the pure maths (ladder parsing, the
// stop rule, least-squares slope) and the /proc probes the soak samples. No server is started here; bench.ts passes the
// helpers it already has in a `Ctx`, so these stages reuse its engine start-up and stay in their own files.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { cpuList, pidsOf, read, round } from "./lib.ts";

/** What a stage needs from a running server (a structural subset of bench.ts's Server). */
export type Srv = {
  engine: string;
  port: number;
  pid: number;
  cg?: string;
  child: { exitCode: number | null; signalCode: unknown };
  stderr: () => string;
  stop: () => Promise<void>;
  url: (app: string) => string;
  host: (app: string) => string | undefined;
};
export type Prog = { index: number | string; expected: string };
export type Ctx = {
  engine: string;
  trial: number;
  out: string;
  route: string;
  program: Prog;
  serverCpus: string;
  clientCpus: string;
  loadgenDir: string;
  // s is bench.ts's Server, a superset of Srv
  /** bench.ts's start(): one app in a fresh scope, memory cap 4G. */
  startApp: (route: string) => Promise<Srv>;
  waitReady: (s: any, app: string, path: string) => Promise<{ body: string }>;
  ask: (s: any, app: string, path: string) => Promise<{ status: number; body: string }>;
};
export const PATH_HOT = "/proof?x=11";

export const optNum = (args: string[], name: string, d: number) => {
  const i = args.indexOf(name);
  const v = i < 0 ? d : Number(args[i + 1]);
  if (!Number.isFinite(v)) throw new Error(`${name} needs a number`);
  return v;
};

// ---------- pure helpers (unit-tested in test/stage-lib.test.ts) ----------

/** "32,64,128" -> [32, 64, 128]; ascending, positive integers, no repeats. */
export function parseLadder(spec: string): number[] {
  const v = spec.split(",").map((x) => x.trim()).filter(Boolean).map(Number);
  if (!v.length) throw new Error("empty ladder");
  for (let i = 0; i < v.length; i++) {
    if (!Number.isFinite(v[i]) || v[i]! <= 0 || !Number.isInteger(v[i])) throw new Error(`bad ladder step ${JSON.stringify(spec.split(",")[i])}`);
    if (i > 0 && v[i]! <= v[i - 1]!) throw new Error("ladder must increase");
  }
  return v;
}

export type StepResult = { ok: number; bad: number; errors: number; dropped: number; p99: number };
/** Share of attempts that failed: bad status, transport errors, and (open loop) arrivals the client could not even queue. */
export const errorPct = (r: Pick<StepResult, "ok" | "bad" | "errors" | "dropped">) => {
  const attempts = r.ok + r.bad + r.errors + r.dropped;
  return attempts ? round((100 * (r.bad + r.errors + r.dropped)) / attempts, 3) : 100;
};
/** The stop rule: a reason (the step is still reported) or undefined. maxP99Ms 0 turns the latency limit off. */
export function stopReason(r: StepResult, maxErrorPct: number, maxP99Ms: number): string | undefined {
  const e = errorPct(r);
  if (r.ok === 0) return `no successful request (${e}% errors)`;
  if (e > maxErrorPct) return `errors ${e}% > ${maxErrorPct}%`;
  if (maxP99Ms > 0 && r.p99 > maxP99Ms) return `p99 ${r.p99} ms > ${maxP99Ms} ms`;
  return undefined;
}

/** Least-squares slope of y against t (t in seconds), returned per HOUR; undefined with fewer than 3 points or no spread. */
export function slopePerHour(points: { t: number; y: number }[]): number | undefined {
  const p = points.filter((x) => Number.isFinite(x.y));
  if (p.length < 3) return undefined;
  const n = p.length, mt = p.reduce((a, x) => a + x.t, 0) / n, my = p.reduce((a, x) => a + x.y, 0) / n;
  let num = 0, den = 0;
  for (const x of p) {
    num += (x.t - mt) * (x.y - my);
    den += (x.t - mt) ** 2;
  }
  return den === 0 ? undefined : round((num / den) * 3600, 3);
}
const med = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2) : NaN;
};
/** Start, end (medians of the first and last `edge` points after `skipSecs`), their difference, the maximum and the slope per hour. */
export function growth(points: { t: number; y: number }[], skipSecs: number, edge = 6) {
  const p = points.filter((x) => x.t >= skipSecs && Number.isFinite(x.y));
  if (!p.length) return { n: 0 } as { n: number; start?: number; end?: number; delta?: number; max?: number; perHour?: number };
  const start = med(p.slice(0, edge).map((x) => x.y)), end = med(p.slice(-edge).map((x) => x.y));
  return { n: p.length, start: round(start, 2), end: round(end, 2), delta: round(end - start, 2), max: round(Math.max(...p.map((x) => x.y)), 2), perHour: slopePerHour(p) };
}

// ---------- probes ----------

export const nofile = (pid: number) => {
  const m = /^Max open files\s+(\S+)\s+(\S+)/m.exec(read(`/proc/${pid}/limits`));
  return m ? { soft: m[1] === "unlimited" ? Infinity : Number(m[1]), hard: m[2] === "unlimited" ? Infinity : Number(m[2]) } : undefined;
};
export const portRange = () => read("/proc/sys/net/ipv4/ip_local_port_range").trim().split(/\s+/).map(Number) as [number, number];
/** Open fds and threads over every process of a scope. */
export function fdsAndThreads(cg: string) {
  let fds = 0, threads = 0;
  for (const pid of pidsOf(cg)) {
    try {
      fds += readdirSync(`/proc/${pid}/fd`).length;
    } catch {
      /* gone */
    }
    threads += Number(/^Threads:\s+(\d+)/m.exec(read(`/proc/${pid}/status`))?.[1] ?? 0);
  }
  return { fds, threads };
}
export const statCpu = () => {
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
export const busyPct = (a: Map<number, [number, number]>, b: Map<number, [number, number]>, cpus: string) => {
  let idle = 0, tot = 0;
  for (const id of cpuList(cpus)) {
    idle += b.get(id)![0] - a.get(id)![0];
    tot += b.get(id)![1] - a.get(id)![1];
  }
  return tot ? round(100 - (100 * idle) / tot, 1) : NaN;
};

// ---------- the load generator, streaming ----------

export type LoadFlags = { conns: number; secs: number; warm: number; rate?: number; interval?: number };
export type LoadHandle = { pid: number; kill: () => void; done: Promise<{ summary: any; windows: any[] }> };
/**
 * Run test/wonder-bench/loadgen once, pinned to the client CPUs. Window lines (`-interval`) are handed to `onWindow` as they
 * arrive; the last line is the summary. `kill()` signals only this child, by its recorded PID.
 */
export function runLoadgen(ctx: Pick<Ctx, "clientCpus" | "loadgenDir">, s: Srv, app: string, path: string, f: LoadFlags, onWindow?: (w: any) => void): LoadHandle {
  const target = s.engine === "sproutd" ? `127.0.0.1:${s.port}|${app}.localhost` : s.url(app).replace("http://", "");
  const argv = ["-c", String(ctx.clientCpus), join(ctx.loadgenDir, "loadgen"), "-c", String(f.conns), "-d", `${f.secs}s`, "-warm", `${f.warm}s`, "-path", path, "-target", target];
  if (f.rate) argv.push("-rate", String(f.rate));
  if (f.interval) argv.push("-interval", `${f.interval}s`);
  const lg = spawn("taskset", argv, { stdio: ["ignore", "pipe", "inherit"] });
  const windows: any[] = [];
  let buf = "", last: any;
  const line = (l: string) => {
    if (!l.trim()) return;
    let j: any;
    try {
      j = JSON.parse(l);
    } catch {
      return;
    }
    if (j.interval !== undefined) {
      windows.push(j);
      onWindow?.(j);
    } else last = j;
  };
  lg.stdout!.on("data", (d) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      line(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });
  const done = new Promise<{ summary: any; windows: any[] }>((res, rej) =>
    lg.on("close", (code, sig) => {
      line(buf);
      if (last) res({ summary: last, windows });
      else rej(new Error(`loadgen ended (${code ?? sig}) without a summary`));
    }),
  );
  return { pid: lg.pid!, kill: () => lg.kill("SIGTERM"), done };
}
