// Wonder-style bench on one Linux box (box-b): one serving CPU, 32 connections, handlers a/b/c, 1 or 64 tenants (one process each),
// rounds of 10 s with medians, CPU and memory per runtime, cold start = spawn to first 200.
//   bun wonder-bench.ts --base DIR --arm sb:TAG[,sb:TAG2,workerd,celld] --handlers a,b,c --tenants 1,64 --rounds 5 [--secs 10] [--cpus 1] [--client-cpus 2-3]
//   bun wonder-bench.ts --base DIR --arm ... --cold 30
// DIR holds: bin/{loadgen,workerd,celld}, gen-TAG/{native-host,module-a.so,libsprout-native.so}, so/TAG-{a,b}.so, wr/h{a,b}/{src/index.js,wrangler.jsonc}, tools-esbuild/node_modules/.bin/esbuild
// Every server runs in its own `systemd-run --user --scope` under taskset on --cpus; CPU per request is the scope's cpu.stat delta.
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync, symlinkSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const one = (n: string, d = "") => { const i = argv.indexOf("--" + n); return i < 0 ? d : argv[i + 1] ?? d; };
const BASE = resolve(one("base", "."));
const arms = one("arm").split(",").filter(Boolean);
const handlers = one("handlers", "a,b,c").split(",");
const tenantsList = one("tenants", "1").split(",").map(Number);
const rounds = Number(one("rounds", "5")), secs = Number(one("secs", "10")), warmSecs = one("warm", "2");
const cpus = one("cpus", "1"), clientCpus = one("client-cpus", "2-3");
const coldN = Number(one("cold", "0"));
const outFile = one("out", "");
const mem = one("memory-max", "4G");
const conns = Number(one("c", "32"));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const read = (p: string) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2) : NaN; };
const log = (o: unknown) => { const l = JSON.stringify(o); console.log(l); if (outFile) writeFileSync(outFile, l + "\n", { flag: "a" }); };

const HEADERS12 = [
  "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Language: en-US,en;q=0.9", "Accept-Encoding: gzip, deflate, br",
  "User-Agent: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36", "Cache-Control: no-cache", "Pragma: no-cache",
  "Referer: https://example.com/start", "Cookie: session=abc123; theme=dark; lang=en", "X-Request-Id: 0d3b1f4c-7a4b-4e0e-9a4c-52a7d1f6e001",
  "X-Forwarded-For: 203.0.113.7", "DNT: 1", "Upgrade-Insecure-Requests: 1",
];

type Server = { name: string; targets: string[]; unit: string; root: string; pid: number; stop: () => void };
let counter = 0;
const scratchRoot = join(BASE, "run");
mkdirSync(scratchRoot, { recursive: true });

function scope(cmd: string[], cwd: string, tag: string): { unit: string; child: ReturnType<typeof spawn>; stderr: () => string; stdoutFirst: Promise<string> } {
  const unit = `wb-${process.pid}-${counter++}-${tag}`;
  const child = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", `MemoryMax=${mem}`, "-p", "MemorySwapMax=0",
    "taskset", "-c", cpus, ...cmd], { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, PATH: `${BASE}/tools-esbuild/node_modules/.bin:${process.env.PATH}` } });
  let stderr = "";
  child.stderr!.on("data", (d) => { stderr += d; });
  const stdoutFirst = new Promise<string>((done) => { child.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 30000); });
  return { unit, child, stderr: () => stderr, stdoutFirst };
}
// systemd-run moves its own process into the scope and then execs: wait until /proc/PID/cgroup names the unit.
const cgroupOf = (pid: number, unit: string) => {
  for (let i = 0; i < 400; i++) {
    const l = read(`/proc/${pid}/cgroup`).trim().split("::").pop() ?? "";
    if (l.includes(unit)) { let p = join("/sys/fs/cgroup", l); if (p.endsWith("/host")) p = resolve(p, ".."); return p; }
    Bun.sleepSync(10);
  }
  throw new Error("scope " + unit + " never appeared");
};
const stopUnit = (unit: string) => { spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" }); };

async function get(port: number, host: string, path: string, timeoutMs = 3000): Promise<{ status: number; body: string }> {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), timeoutMs);
  try { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { host }, signal: c.signal }); return { status: r.status, body: (await r.text()).slice(0, 120) }; }
  catch { return { status: 0, body: "" }; } finally { clearTimeout(t); }
}
const PATH_OF: Record<string, string> = { a: "/", b: "/hello?name=world", c: "/hello?name=world" };
const appOf = (h: string) => (h === "a" ? "a" : "b");

async function startSb(tag: string, h: string, n: number): Promise<Server> {
  const dir = join(scratchRoot, `sb-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const gen = join(BASE, `gen-${tag}`);
  for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(gen, f), join(dir, f));
  const so = join(BASE, "so", `${tag}-${appOf(h)}.so`);
  const lines = ["runtime .", "state apps", "port 0", "cgroup on", "app-cpu-max 100", "boot lazy"];
  for (let i = 0; i < n; i++) lines.push(`app t${i} ${so}`, `host t${i} t${i}.localhost`);
  writeFileSync(join(dir, "sproutd.conf"), lines.join("\n") + "\n");
  const s = scope([join(gen, "native-host"), "serve", join(dir, "sproutd.conf")], dir, "sb");
  const first = await s.stdoutFirst;
  if (!first.startsWith("{")) { stopUnit(s.unit); throw new Error("sproutd did not start: " + s.stderr().slice(0, 300)); }
  const port = JSON.parse(first).port as number;
  const root = cgroupOf(s.child.pid!, s.unit);
  const targets = Array.from({ length: n }, (_, i) => `127.0.0.1:${port}|t${i}.localhost`);
  return { name: "sb:" + tag, targets, unit: s.unit, root, pid: s.child.pid!, stop: () => { stopUnit(s.unit); rmSync(dir, { recursive: true, force: true }); } };
}

function workerdConfig(dir: string, port: number, h: string) {
  copyFileSync(join(BASE, "wr", "h" + appOf(h), "src/index.js"), join(dir, "worker.js"));
  writeFileSync(join(dir, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [ (name = "main", worker = .w) ],
  sockets = [ (name = "http", address = "127.0.0.1:${port}", http = (), service = "main") ]
);
const w :Workerd.Worker = (
  modules = [ (name = "worker", esModule = embed "worker.js") ],
  compatibilityDate = "2026-11-01",
);
`);
}
async function startWorkerd(h: string, n: number, portBase: number): Promise<Server> {
  const dir = join(scratchRoot, `wd-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) { const d = join(dir, "t" + i); mkdirSync(d); workerdConfig(d, portBase + i, h); }
  const launcher = n === 1 ? [join(BASE, "bin/workerd"), "serve", join(dir, "t0/config.capnp")]
    : ["bash", "-c", `for i in $(seq 0 ${n - 1}); do ${join(BASE, "bin/workerd")} serve ${dir}/t$i/config.capnp & done; wait`];
  const s = scope(launcher, dir, "wd");
  const targets = Array.from({ length: n }, (_, i) => `127.0.0.1:${portBase + i}`);
  const server: Server = { name: "workerd", targets, unit: s.unit, root: cgroupOf(s.child.pid!, s.unit), pid: s.child.pid!, stop: () => { stopUnit(s.unit); rmSync(dir, { recursive: true, force: true }); } };
  return server;
}
async function startCelld(h: string, n: number, portBase: number): Promise<Server> {
  const dir = join(scratchRoot, `cd-${process.pid}-${counter++}`);
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) {
    const d = join(dir, "t" + i, "src"); mkdirSync(d, { recursive: true });
    copyFileSync(join(BASE, "wr", "h" + appOf(h), "src/index.js"), join(d, "index.js"));
    writeFileSync(join(dir, "t" + i, "wrangler.jsonc"), `{"name":"hello-t${i}","main":"src/index.js","compatibility_date":"2026-11-01"}\n`);
  }
  const celld = join(BASE, "bin/celld");
  const launcher = n === 1 ? [celld, "dev", join(dir, "t0"), "--port", String(portBase)]
    : ["bash", "-c", `for i in $(seq 0 ${n - 1}); do ${celld} dev ${dir}/t$i --port $((${portBase}+i)) > ${dir}/t$i.log 2>&1 & done; wait`];
  const s = scope(launcher, dir, "cd");
  const targets = Array.from({ length: n }, (_, i) => `127.0.0.1:${portBase + i}`);
  return { name: "celld", targets, unit: s.unit, root: cgroupOf(s.child.pid!, s.unit), pid: s.child.pid!, stop: () => { stopUnit(s.unit); rmSync(dir, { recursive: true, force: true }); } };
}
async function startArm(arm: string, h: string, n: number): Promise<Server> {
  const portBase = arm === "workerd" ? 21000 : 22000;
  const s = arm.startsWith("sb:") ? await startSb(arm.slice(3), h, n) : arm === "workerd" ? await startWorkerd(h, n, portBase) : await startCelld(h, n, portBase);
  // ready: every target answers 200 (this also boots every tenant's worker)
  const deadline = Date.now() + 120000;
  for (const t of s.targets) {
    const [addr, host] = t.split("|"); const port = Number(addr!.split(":")[1]);
    for (;;) {
      const r = await get(port, host ?? addr!, PATH_OF[h]!);
      if (r.status === 200) { if (t === s.targets[0]) log({ check: arm, handler: h, body: r.body }); break; }
      if (Date.now() > deadline) { s.stop(); throw new Error(`${arm}: ${t} not ready (${r.status})`); }
      await sleep(50);
    }
  }
  return s;
}

const pidsOf = (root: string): number[] => {
  const out: number[] = [];
  const walk = (d: string) => { for (const p of read(join(d, "cgroup.procs")).split("\n").filter(Boolean)) out.push(Number(p)); try { for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(join(d, e.name)); } catch { /* gone */ } };
  walk(root); return [...new Set(out)];
};
const cpuUsec = (root: string) => Number(/usage_usec (\d+)/.exec(read(join(root, "cpu.stat")))?.[1]) || 0;
function memory(root: string) {
  let pss = 0, anon = 0, rss = 0, n = 0;
  for (const pid of pidsOf(root)) {
    const t = read(`/proc/${pid}/smaps_rollup`); if (!t) continue; n++;
    pss += Number(/^Pss:\s+(\d+)/m.exec(t)?.[1] ?? 0); anon += Number(/^Anonymous:\s+(\d+)/m.exec(t)?.[1] ?? 0); rss += Number(/^Rss:\s+(\d+)/m.exec(t)?.[1] ?? 0);
  }
  const st = read(join(root, "memory.stat"));
  const mb = (k: number) => +(k / 1024).toFixed(1);
  return { procs: n, pssMiB: mb(pss), anonMiB: mb(anon), rssMiB: mb(rss), cgAnonMiB: +(Number(/^anon (\d+)/m.exec(st)?.[1] ?? 0) / 1048576).toFixed(1), cgFileMiB: +(Number(/^file (\d+)/m.exec(st)?.[1] ?? 0) / 1048576).toFixed(1), cgCurrentMiB: +(Number(read(join(root, "memory.current")).trim() || 0) / 1048576).toFixed(1) };
}
const cpuList = (spec: string) => spec.split(",").flatMap((p) => { const [a, b] = p.split("-").map(Number); return b === undefined ? [a!] : Array.from({ length: b - a! + 1 }, (_, i) => a! + i); });
const statCpu = () => { const m = new Map<number, [number, number]>(); for (const l of read("/proc/stat").split("\n")) { const f = l.split(/\s+/); const mm = /^cpu(\d+)$/.exec(f[0] ?? ""); if (mm) { const v = f.slice(1).map(Number); m.set(Number(mm[1]), [v[3]! + (v[4] ?? 0), v.reduce((q, x) => q + x, 0)]); } } return m; };
const idlePct = (a: Map<number, [number, number]>, b: Map<number, [number, number]>, ids: number[]) => { let i = 0, t = 0; for (const id of ids) { i += b.get(id)![0] - a.get(id)![0]; t += b.get(id)![1] - a.get(id)![1]; } return t ? +(100 * i / t).toFixed(1) : NaN; };
type LoadRes = { rps: number; p50: number; p99: number; ok: number; bad: number; errors: number; all: number; cpuUs: number; serverIdlePct: number; clientIdlePct: number; memMid: ReturnType<typeof memory>; peakMiB: number };
// The loadgen runs beside this process; while it runs, the middle of the measured window is sampled: PSS and the scope's peak memory
// (under load, not after it), and the idle share of the server's and the client's CPUs (idle server CPU means the client is the limit).
async function load(s: Server, h: string, secsN: number, warm: string): Promise<LoadRes> {
  const args = ["-c", String(conns), "-d", secsN + "s", "-warm", warm + "s", "-path", PATH_OF[h]!];
  if (h === "c") for (const x of HEADERS12) args.push("-H", x);
  for (const t of s.targets) args.push("-target", t);
  const c0 = cpuUsec(s.root);
  const lg = spawn("taskset", ["-c", clientCpus, join(BASE, "bin/loadgen"), ...args], { stdio: ["ignore", "pipe", "inherit"] });
  let outp = ""; lg.stdout!.on("data", (d) => { outp += d; });
  const done = new Promise<void>((r) => lg.on("close", () => r()));
  const w = Number(warm) * 1000;
  let st0: ReturnType<typeof statCpu> | undefined, st1: ReturnType<typeof statCpu> | undefined, memMid: ReturnType<typeof memory> | undefined;
  setTimeout(() => { st0 = statCpu(); }, w + 500);
  setTimeout(() => { memMid = memory(s.root); }, w + secsN * 500);
  setTimeout(() => { st1 = statCpu(); }, w + secsN * 1000 - 500);
  await done;
  const c1 = cpuUsec(s.root);
  const j = JSON.parse(outp.trim().split("\n").pop()!);
  const peak = Number(read(join(s.root, "memory.peak")).trim() || 0) / 1048576;
  return { rps: j.rps, p50: j.p50ms, p99: j.p99ms, ok: j.ok, bad: j.badStatus, errors: j.errors, all: j.all, cpuUs: j.all ? (c1 - c0) / j.all : NaN,
    serverIdlePct: st0 && st1 ? idlePct(st0, st1, cpuList(cpus)) : NaN, clientIdlePct: st0 && st1 ? idlePct(st0, st1, cpuList(clientCpus)) : NaN, memMid: memMid ?? memory(s.root), peakMiB: +peak.toFixed(1) };
}

async function throughput() {
  for (const n of tenantsList) for (const h of handlers) {
    // one tenant: the arms run together and interleave per round; 64 tenants: one arm at a time (memory)
    const groups = n === 1 ? [arms] : arms.map((a) => [a]);
    for (const group of groups) {
      const servers = new Map<string, Server>();
      try {
        for (const a of group) servers.set(a, await startArm(a, h, n));
        await sleep(1500);
        const idle = new Map(group.map((a) => [a, memory(servers.get(a)!.root)]));
        const res = new Map<string, LoadRes[]>(group.map((a) => [a, []]));
        for (let r = 0; r < rounds; r++) {
          const order = group.map((_, i) => group[(i + r) % group.length]!);
          for (const a of order) { const m = await load(servers.get(a)!, h, secs, warmSecs); res.get(a)!.push(m); log({ round: r, arm: a, handler: h, tenants: n, ...m }); }
        }
        for (const a of group) {
          const rs = res.get(a)!;
          log({ summary: true, arm: a, handler: h, tenants: n, rounds: rs.length, rpsMedian: Math.round(med(rs.map((x) => x.rps))), rpsAll: rs.map((x) => Math.round(x.rps)), p50ms: +med(rs.map((x) => x.p50)).toFixed(3), p99ms: +med(rs.map((x) => x.p99)).toFixed(3),
            cpuUsPerReqMedian: +med(rs.map((x) => x.cpuUs)).toFixed(1), errors: rs.reduce((q, x) => q + x.errors + x.bad, 0), serverIdlePct: +med(rs.map((x) => x.serverIdlePct)).toFixed(1), clientIdlePct: +med(rs.map((x) => x.clientIdlePct)).toFixed(1),
            peakMiB: Math.max(...rs.map((x) => x.peakMiB)), memIdle: idle.get(a), memServingMid: { pssMiB: +med(rs.map((x) => x.memMid.pssMiB)).toFixed(1), anonMiB: +med(rs.map((x) => x.memMid.anonMiB)).toFixed(1), procs: rs[0]!.memMid.procs, cgAnonMiB: +med(rs.map((x) => x.memMid.cgAnonMiB)).toFixed(1), cgFileMiB: +med(rs.map((x) => x.memMid.cgFileMiB)).toFixed(1) } });
        }
      } finally { for (const s of servers.values()) s.stop(); await sleep(1500); }
    }
  }
}

// --inspect: one load run per arm, with the per-thread CPU (processor, share) of the scope sampled over one second in the middle.
function threadTicks(root: string) {
  const out = new Map<string, { comm: string; ticks: number; psr: number }>();
  for (const pid of pidsOf(root)) { try { for (const tid of readdirSync(`/proc/${pid}/task`)) {
    const t = read(`/proc/${pid}/task/${tid}/stat`); const m = /^\d+ \((.*)\) (.*)$/.exec(t.trim()); if (!m) continue; const f = m[2]!.split(" ");
    out.set(pid + "/" + tid, { comm: m[1]!, ticks: Number(f[11]) + Number(f[12]), psr: Number(f[36]) });
  } } catch { /* gone */ } }
  return out;
}
async function inspect() {
  const h = handlers[0]!;
  for (const a of arms) {
    const s = await startArm(a, h, tenantsList[0]!);
    try {
      const args = ["-c", String(conns), "-d", one("inspect-secs", "8") + "s", "-warm", "1s", "-path", PATH_OF[h]!];
      if (h === "c") for (const x of HEADERS12) args.push("-H", x);
      for (const t of s.targets) args.push("-target", t);
      const lg = spawn("taskset", ["-c", clientCpus, join(BASE, "bin/loadgen"), ...args], { stdio: ["ignore", "pipe", "inherit"] });
      let outp = ""; lg.stdout!.on("data", (d) => { outp += d; }); const lgDone = new Promise<void>((r) => lg.on("close", () => r()));
      await sleep(2000);
      await sleep(1000);
      const c0 = cpuUsec(s.root), a0 = threadTicks(s.root); await sleep(1000); const c1 = cpuUsec(s.root), a1 = threadTicks(s.root);
      const rows = [...a1].map(([k, v]) => ({ id: k, comm: v.comm, psr: v.psr, pct: (v.ticks - (a0.get(k)?.ticks ?? v.ticks)) })).filter((r) => r.pct > 0).sort((x, y) => y.pct - x.pct).slice(0, 8);
      log({ inspect: a, handler: h, scopeCpuPct: +((c1 - c0) / 10000).toFixed(1), threads: rows });
      const perfBase = one("perf");
      if (perfBase) {
        // the worker is the busy process that is not the host's main one; profile it alone (user symbols are the point)
        const worker = rows.map((r) => Number(r.id.split("/")[0])).find((p) => p !== s.pid);
        const tag = `${perfBase}-${a.replace(/[^a-z0-9]/gi, "_")}-${h}`;
        for (const [who, pid] of [["worker", worker], ["host", s.pid]] as const) {
          if (!pid) continue;
          const data = `${tag}-${who}.data`;
          spawnSync("sudo", ["-n", "perf", "record", "-F", "9999", "-e", "cpu-clock", "-p", String(pid), "-o", data, "--", "sleep", "4"], { stdio: "ignore" });
          const r = spawnSync("sudo", ["-n", "perf", "report", "--force", "-i", data, "--stdio", "--no-children", "--sort", "dso,sym", "-g", "none"], { encoding: "utf8", maxBuffer: 200_000_000 });
          writeFileSync(`${tag}-${who}.flat.txt`, r.stdout || r.stderr);
          rmSync(data, { force: true });
        }
      }
      await lgDone;
      log({ inspectLoad: a, out: outp.trim().split("\n").pop() });
    } finally { s.stop(); await sleep(1000); }
  }
}

import net from "node:net";
type Cold = { child: ReturnType<typeof spawn>; port: number | Promise<number>; host: string; dir: string; stop: () => void };
function spawnCold(arm: string, tag: string, withApps: number): Cold {
  const dir = join(scratchRoot, `cold-${process.pid}-${counter++}`);
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, PATH: `${BASE}/tools-esbuild/node_modules/.bin:${process.env.PATH}` };
  let cmd: string[], port: number | Promise<number>, host = "127.0.0.1";
  if (arm.startsWith("sb:")) {
    const gen = join(BASE, `gen-${arm.slice(3)}`);
    for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(gen, f), join(dir, f));
    const so = join(BASE, "so", `${arm.slice(3)}-a.so`);
    // cgroup off here: without a systemd scope the host cannot delegate a cgroup, and a scope around only this arm would add its own spawn time
    const lines = ["runtime .", "state apps", "port 0", "boot lazy"];
    for (let i = 0; i < withApps; i++) lines.push(`app t${i} ${so}`, `host t${i} t${i}.localhost`);
    writeFileSync(join(dir, "sproutd.conf"), lines.join("\n") + "\n");
    cmd = [join(gen, "native-host"), "serve", join(dir, "sproutd.conf")]; port = 0; host = "t0.localhost";
  } else if (arm === "workerd") {
    port = 21500 + (counter % 400); workerdConfig(dir, port, "a"); cmd = [join(BASE, "bin/workerd"), "serve", join(dir, "config.capnp")];
  } else {
    port = 22500 + (counter % 400);  // a port of its own each spawn: a killed process's socket must not delay the next
    mkdirSync(join(dir, "src")); copyFileSync(join(BASE, "wr/ha/src/index.js"), join(dir, "src/index.js"));
    writeFileSync(join(dir, "wrangler.jsonc"), '{"name":"hello-cold","main":"src/index.js","compatibility_date":"2026-11-01"}\n');
    cmd = [join(BASE, "bin/celld"), "dev", dir, "--port", String(port)];
  }
  const child = spawn("taskset", ["-c", cpus, ...cmd], { cwd: dir, stdio: ["ignore", "pipe", "ignore"], detached: true, env });
  if (arm.startsWith("sb:")) port = new Promise<number>((res, rej) => { child.stdout!.once("data", (d) => res(JSON.parse(String(d)).port)); setTimeout(() => rej(new Error("sproutd printed no port in 15 s")), 15000); });
  else child.stdout!.resume();
  return { child, port, host, dir, stop: () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } rmSync(dir, { recursive: true, force: true }); } };
}
// One raw request, retried on connection errors until a 200 arrives; resolves with the time of the first 200.
function firstOk(port: number, host: string, t0: number, limitMs = 60000): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (performance.now() - t0 > limitMs) return reject(new Error("cold timeout"));
      const sock = net.connect(port, "127.0.0.1");
      let buf = "", next = false;
      // one retry per attempt, whichever of error and close comes first; a refused connect retries after 1 ms
      const retry = (ms: number) => { if (next) return; next = true; sock.destroy(); setTimeout(attempt, ms); };
      // a server that accepts but never answers raises no error or close: time the socket out so the cold-timeout check is reached
      sock.setTimeout(Math.max(1, limitMs - (performance.now() - t0)), () => retry(1));
      sock.on("connect", () => sock.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      // resolve on the status line: a server that keeps the connection open after "Connection: close" must not hold the clock
      sock.on("data", (d) => { buf += d; if (buf.length >= 12) { if (/^HTTP\/1\.1 200/.test(buf)) { next = true; sock.destroy(); resolve(performance.now() - t0); } else retry(5); } });
      sock.on("error", () => retry(1));
      sock.on("close", () => retry(buf === "" ? 1 : 5));
    };
    attempt();
  });
}
async function cold() {
  const ts: Record<string, number[]> = Object.fromEntries(arms.map((a) => [a, []]));
  const wake: Record<string, number[]> = Object.fromEntries(arms.filter((a) => a.startsWith("sb:")).map((a) => [a, []]));
  for (let i = 0; i < coldN; i++) for (const arm of arms.map((_, k) => arms[(k + i) % arms.length]!)) {
    let ms = NaN;
    const t0 = performance.now();
    const c = spawnCold(arm, "a", 1);
    try { const p = typeof c.port === "number" ? c.port : await c.port; ms = await firstOk(p, c.host, t0); } catch (e) { log({ coldError: arm, i, error: String(e) }); } finally { c.stop(); }
    ts[arm]!.push(ms);
    log({ cold: arm, i, ms: +ms.toFixed(2) });
    // sproutd also: the host is already up and serving one tenant; the first request to a second tenant is the wake (worker fork from the template)
    if (arm.startsWith("sb:")) {
      const c2 = spawnCold(arm, "a", 2);
      try {
        const p = typeof c2.port === "number" ? c2.port : await c2.port;
        await firstOk(p, "t0.localhost", performance.now());
        await sleep(200);
        const t1 = performance.now(); const w = await firstOk(p, "t1.localhost", t1);
        wake[arm]!.push(w); log({ wake: arm, i, ms: +w.toFixed(2) });
      } catch (e) { log({ wakeError: arm, i, error: String(e) }); } finally { c2.stop(); }
    }
    await sleep(300);
  }
  const summ = (v0: number[]) => { const v = v0.filter((x) => !Number.isNaN(x)).sort((x, y) => x - y); if (!v.length) return { n: 0 }; return { n: v.length, medianMs: +med(v).toFixed(2), minMs: +v[0]!.toFixed(2), p90Ms: +v[Math.floor(v.length * 0.9)]!.toFixed(2) }; };
  let empty = false;
  for (const a of arms) { const s = summ(ts[a]!); empty ||= s.n === 0; log({ coldSummary: a, ...s }); }
  for (const a of Object.keys(wake)) { const s = summ(wake[a]!); empty ||= s.n === 0; log({ wakeSummary: a, ...s }); }
  // an arm with no successful sample is a failed stage: exit nonzero so stages.sh records it
  if (empty) process.exitCode = 1;
}

log({ start: new Date().toISOString(), host: execFileSync("uname", ["-r"]).toString().trim(), arms, handlers, tenantsList, rounds, secs, cpus, clientCpus, conns });
if (argv.includes("--inspect")) await inspect(); else if (coldN > 0) await cold(); else await throughput();
