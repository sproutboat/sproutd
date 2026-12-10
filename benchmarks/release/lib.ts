// Shared helpers for the release benchmark. Linux only: cgroup v2, a systemd user manager, /proc.
//
// The harness never starts a server outside its own scope (except the cold-start stage, where the scope's own start would be
// measured) and never stops a process it did not start: every scope has a unit name under `sbrel-`, and only that unit is
// stopped.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PINS } from "./versions.ts";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const read = (p: string) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
export const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return NaN;
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
/** Nearest-rank percentile (q in 0..1) of an unsorted list, no trimming. */
export const pct = (a: number[], q: number) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]! : NaN;
};
export const round = (n: number, d = 2) => (Number.isFinite(n) ? +n.toFixed(d) : n);
export const option = (args: string[], name: string, fallback = "") => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : (args[i + 1] ?? fallback);
};
export const appendJsonl = (file: string, row: unknown) => writeFileSync(file, JSON.stringify(row) + "\n", { flag: "a" });
export const readJsonl = (file: string): any[] =>
  existsSync(file) ? read(file).split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
export const ensureDir = (p: string) => (mkdirSync(p, { recursive: true }), p);

type Probe = { out: string; err: string; exit: number };

/** stdout, stderr and the exit code. A toolchain failure (Go's unreadable cwd, a download) is stderr-only. */
function probe(cmd: string[]): Probe {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { out: r.stdout?.toString().trim() ?? "", err: r.stderr?.toString().trim() ?? "", exit: r.exitCode ?? 1 };
}

/**
 * A failed pin check names the exit code and stderr. Empty stdout used to read as "not installed", which hid
 * `go version` exiting 1 with the reason only on stderr.
 */
export function formatProbeFailure(message: string, result: { exit: number; err: string }) {
  const extra = [`exit ${result.exit}`, result.err && `stderr: ${result.err}`].filter(Boolean).join("; ");
  return `${message} (${extra})`;
}

function failProbe(message: string, probe: Probe): never {
  throw new Error(formatProbeFailure(message, probe));
}

/** Fail early, and in words, when the box or the toolchain is not the one the results say they were measured on. */
export function assertBox() {
  if (process.platform !== "linux") throw new Error("the benchmark runs on Linux x86-64 only");
  if (process.arch !== "x64") throw new Error(`this box is ${process.arch}; the published run is x86-64`);
  const bun = probe(["bun", "--version"]);
  if (bun.out !== PINS.bun) failProbe(`Bun is ${bun.out}, the benchmark pins ${PINS.bun}`, bun);
  const go = probe(["go", "version"]);
  if (!go.out.includes(`go${PINS.go} `)) failProbe(`Go is ${go.out || "not installed"}, the benchmark pins ${PINS.go}`, go);
  const wd = probe(["workerd", "--version"]);
  if (!wd.out.includes(PINS.workerd) && !wd.out.includes(PINS.workerdDate))
    failProbe(`workerd is ${JSON.stringify(wd.out)}, the benchmark pins ${PINS.workerd} (${PINS.workerdDate})`, wd);
  const user = probe(["systemctl", "--user", "show-environment"]);
  if (user.exit !== 0)
    failProbe("no systemd user manager: enable lingering for this user (loginctl enable-linger $USER) and set XDG_RUNTIME_DIR", user);
}

/** One GET with a timeout; never throws. `host` sets the Host header (sproutd routes apps by it). */
export async function get(url: string, timeoutMs = 10_000, host?: string): Promise<{ status: number; body: string; ms: number }> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const r = await fetch(url, { signal: c.signal, headers: host ? { host } : undefined });
    const body = await r.text();
    return { status: r.status, body, ms: performance.now() - t0 };
  } catch (e) {
    return { status: 0, body: String(e).slice(0, 200), ms: performance.now() - t0 };
  } finally {
    clearTimeout(t);
  }
}

export type Scope = { unit: string; child: ChildProcess; stderr: () => string; firstLine: Promise<string> };
/** Start a command in its own systemd user scope with a memory cap, pinned with taskset, CPU quota 100% per pinned CPU. */
export function scope(command: string[], opts: { cwd: string; tag: string; memoryMax: string; cpus: string; tasksMax?: number }): Scope {
  const unit = `sbrel-${process.pid}-${Date.now()}-${opts.tag}`;
  const props = ["-p", `MemoryMax=${opts.memoryMax}`, "-p", "MemorySwapMax=0", "-p", `TasksMax=${opts.tasksMax ?? 16384}`, "-p", `CPUQuota=${cpuList(opts.cpus).length * 100}%`];
  const child = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, ...props, "taskset", "-c", opts.cpus, ...command], {
    cwd: opts.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let stderr = "";
  child.stderr!.on("data", (d) => {
    stderr = (stderr + d).slice(-200_000);
  });
  let buf = "";
  const firstLine = new Promise<string>((done) => {
    child.stdout!.on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i >= 0) done(buf.slice(0, i));
    });
    child.on("close", () => done(buf));
  });
  return { unit, child, stderr: () => stderr, firstLine };
}
export const stopUnit = (unit: string) => spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });
/** The scope's cgroup directory, once systemd-run has moved itself in. */
export function cgroupOf(pid: number, unit: string): string {
  for (let i = 0; i < 500; i++) {
    const l = read(`/proc/${pid}/cgroup`).trim().split("::").pop() ?? "";
    if (l.includes(unit)) {
      let p = join("/sys/fs/cgroup", l);
      while (!p.endsWith(".scope")) p = join(p, "..");
      return p;
    }
    Bun.sleepSync(10);
  }
  throw new Error(`scope ${unit} never appeared`);
}
/** Refuse a run whose cap was not applied: a number is only meaningful if the wall is real. */
export function checkCap(cg: string, memoryMax: string) {
  const want = /^(\d+)([KMG])$/.exec(memoryMax);
  const bytes = want ? Number(want[1]) * { K: 1024, M: 1 << 20, G: 1 << 30 }[want[2] as "K" | "M" | "G"] : NaN;
  const got = Number(read(join(cg, "memory.max")).trim());
  if (got !== bytes) throw new Error(`memory.max is ${read(join(cg, "memory.max")).trim()}, wanted ${memoryMax}`);
  if (read(join(cg, "memory.swap.max")).trim() !== "0") throw new Error("memory.swap.max is not 0");
}

export const pidsOf = (root: string): number[] => {
  const out: number[] = [];
  const walk = (d: string) => {
    for (const p of read(join(d, "cgroup.procs")).split("\n").filter(Boolean)) out.push(Number(p));
    try {
      for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(join(d, e.name));
    } catch {
      /* gone */
    }
  };
  walk(root);
  return [...new Set(out)];
};
const ROLLUP = ["Rss", "Pss", "Pss_Anon", "Pss_File", "Shared_Clean", "Shared_Dirty", "Private_Clean", "Private_Dirty", "Anonymous"] as const;
type Rollup = Record<(typeof ROLLUP)[number], number>;
export function rollup(pid: number, procRoot = "/proc"): Rollup | null {
  const t = read(join(procRoot, String(pid), "smaps_rollup"));
  if (!t) return null;
  const r = {} as Rollup;
  for (const k of ROLLUP) r[k] = Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(t)?.[1] ?? 0);
  return r;
}
const ppid = (pid: number, procRoot = "/proc") => {
  const st = read(join(procRoot, String(pid), "stat"));
  return st ? Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[1]) : 0;
};
const kib2mib = (k: number) => round(k / 1024, 1);
const b2mib = (b: number) => round(b / 1048576, 1);
/**
 * Memory of everything in a scope. PSS splits shared pages fairly between processes; memory.stat separates anonymous memory
 * from page cache (file), because cached file pages charged to the scope have read as "density" before.
 * Processes are classed: the scope's main process (host / workerd), its direct children (sproutd's fork server), and the rest
 * (workers).
 */
export function sample(cg: string, mainPid?: number, procRoot = "/proc") {
  const pids = pidsOf(cg);
  const rows: { pid: number; ppid: number; r: Rollup }[] = [];
  for (const pid of pids) {
    const r = rollup(pid, procRoot);
    if (r) rows.push({ pid, ppid: ppid(pid, procRoot), r });
  }
  const sum = (k: keyof Rollup, f = rows) => f.reduce((a, x) => a + x.r[k], 0);
  const st: Record<string, number> = {};
  for (const l of read(join(cg, "memory.stat")).split("\n")) {
    const [k, v] = l.split(" ");
    if (k && ["anon", "file", "kernel", "shmem", "file_mapped", "pagetables", "slab", "sock", "kernel_stack"].includes(k)) st[k] = b2mib(Number(v));
  }
  let main = mainPid;
  if (main === undefined) {
    const inScope = new Set(rows.map((x) => x.pid));
    main = rows.find((x) => !inScope.has(x.ppid))?.pid;
  }
  const forkServers = rows.filter((x) => x.ppid === main);
  const forkSet = new Set(forkServers.map((x) => x.pid));
  const workers = rows.filter((x) => forkSet.has(x.ppid));
  const workerAnon = workers.map((x) => x.r.Anonymous).sort((a, b) => a - b);
  const events = Object.fromEntries(read(join(cg, "memory.events")).split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]));
  return {
    processes: rows.length,
    pssMiB: kib2mib(sum("Pss")),
    pssAnonMiB: kib2mib(sum("Pss_Anon")),
    pssFileMiB: kib2mib(sum("Pss_File")),
    rssMiB: kib2mib(sum("Rss")),
    anonymousMiB: kib2mib(sum("Anonymous")),
    privateDirtyMiB: kib2mib(sum("Private_Dirty")),
    cgroupCurrentMiB: b2mib(Number(read(join(cg, "memory.current")).trim() || 0)),
    cgroupPeakMiB: b2mib(Number(read(join(cg, "memory.peak")).trim() || 0)),
    memoryStatMiB: st,
    workers: workers.length,
    workerAnonKiB: workers.length ? { median: median(workerAnon), min: workerAnon[0], max: workerAnon[workerAnon.length - 1] } : undefined,
    memoryEvents: events,
  };
}
export const cpuUsec = (cg: string) => Number(/usage_usec (\d+)/.exec(read(join(cg, "cpu.stat")))?.[1]) || 0;

/** Read every file under the payload once, so its pages are cached and charged to this process's cgroup, not a trial's scope. */
export function warmPageCache(paths: string[]) {
  let bytes = 0,
    files = 0;
  const walk = (p: string) => {
    const entries = readdirSafe(p);
    if (entries) for (const e of entries) walk(join(p, e));
    else if (existsSync(p)) {
      bytes += readFileSync(p).length;
      files++;
    }
  };
  for (const p of paths) walk(p);
  return { files, bytes };
}
function readdirSafe(p: string): string[] | null {
  try {
    return readdirSync(p);
  } catch {
    return null;
  }
}
/** Is the port free on 127.0.0.1? */
export function portFree(port: number): boolean {
  try {
    const s = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    s.stop(true);
    return true;
  } catch {
    return false;
  }
}
/** "2" -> [2], "4-7" -> [4,5,6,7] */
export const cpuList = (spec: string) =>
  spec.split(",").flatMap((x) => {
    const [a, b] = x.split("-").map(Number);
    return b === undefined ? [a!] : Array.from({ length: b - a! + 1 }, (_, i) => a! + i);
  });
