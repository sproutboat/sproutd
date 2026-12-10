// B7: per-app CPU limits, against test/fixtures/cpu-app.js compiled with build/compile-app.ts (host side only).
//   bun test/cpu-limits-smoke.ts RUNTIME_DIR APP.so                       the checks
//   bun test/cpu-limits-smoke.ts RUNTIME_DIR APP.so --measure [--cpu-max off|N] [--secs S] [--spinners K] [--conns C] [--cores N]
//                                                                         one noisy-neighbour run, one JSON line (the p50/p99 of a normal app beside K busy apps)
//   bun test/cpu-limits-smoke.ts RUNTIME_DIR APP.so --density N [--cpu-max off|N]
//                                                                         N copies of the app, each woken once (16 at a time): cold-start p50/p99 and the host scope's memory, one JSON line
// Linux, cgroup v2, systemd --user. Checks that `cgroup on` gives every worker cgroup cpu.max (50000 100000 by default) and the host group a
// cpu.weight of 1000, that `app-cpu-max off` gives neither, that K apps hammered with answered busy requests (the shape that reset the old budget on
// every reply) stay under their quota with the neighbour's p99 low, and that without `cgroup on` the rolling budget alone stops them.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1]! : fallback; };
const [runtimeArg, moduleArg] = argv;
if (!runtimeArg || !moduleArg) { console.error("usage: bun test/cpu-limits-smoke.ts RUNTIME_DIR APP.so [--measure ...]"); process.exit(2); }
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const measureOnly = argv.includes("--measure"), densityOnly = argv.includes("--density");
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok, detail: detail.slice(0, 300) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Running = { port: number; root: string; admin: (line: string) => Promise<string>; stop: () => void };
let counter = 0;
async function start(extra: string[], apps: string[], cgroup: boolean): Promise<Running> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-cpu-limits-${process.pid}-${counter++}`);
  mkdirSync(scratch, { recursive: true });
  for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
  writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", ...(cgroup ? ["cgroup on"] : []), "admin admin.sock", ...extra,
    ...apps.flatMap((a) => [`app ${a} ${module}`, `host ${a} ${a}.localhost`]), ""].join("\n"));
  const unit = `sb-cpu-limits-${process.pid}-${counter}`;
  const host = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=2G", "-p", "MemorySwapMax=0",
    join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let stderr = "";
  host.stderr!.on("data", (d) => { stderr += d; });
  const first = await new Promise<string>((done) => { host.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
  if (!first.startsWith("{")) throw new Error(`the host did not start: ${stderr.slice(0, 300)}`);
  const cg = readFileSync(`/proc/${host.pid}/cgroup`, "utf8").trim().split("::").pop()!;
  const own = join("/sys/fs/cgroup", cg);
  const root = own.endsWith("/host") ? resolve(own, "..") : own;
  return {
    port: JSON.parse(first).port, root,
    admin: (line) => new Promise<string>((done) => {
      const s = net.connect(join(scratch, "admin.sock"));
      let data = "";
      s.on("data", (d) => { data += d; }).on("end", () => done(data.trim())).on("error", (e) => done(String(e)));
      s.end(line + "\n");
    }),
    stop: () => { spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" }); rmSync(scratch, { recursive: true, force: true }); },
  };
}
function get(port: number, app: string, path: string, agent: http.Agent): Promise<{ status: number; ms: number }> {
  return new Promise((done) => {
    const t = performance.now();
    const r = http.get({ host: "127.0.0.1", port, path, headers: { Host: `${app}.localhost:${port}` }, agent, timeout: 40000 }, (res) => {
      res.resume(); res.on("end", () => done({ status: res.statusCode ?? 0, ms: performance.now() - t }));
    });
    r.on("error", () => done({ status: 0, ms: performance.now() - t })).on("timeout", () => r.destroy());
  });
}
const workerGroups = (root: string) => existsSync(root) ? readdirSync(root).filter((n) => /^app-\d+-\d+$/.test(n)) : [];
const read = (path: string) => { try { return readFileSync(path, "utf8").trim(); } catch { return ""; } };
const stat = (path: string) => Object.fromEntries(read(path).split("\n").map((l) => l.split(" ")).filter((p) => p.length === 2).map(([k, v]) => [k!, Number(v)])) as Record<string, number>;
const pct = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]! : NaN;

// One noisy-neighbour run: K spinner apps, each hit by C connections that loop on `/spin?n=SPIN` (answered), and a normal app probed 50 times a second.
async function noisy(run: Running, spinners: string[], conns: number, secs: number, spinMs = 50) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
  await get(run.port, "good", "/", agent); for (const s of spinners) await get(run.port, s, "/", agent);
  const cpu = new Map<string, { usage: number; throttled: number; periods: number }>();
  const sample = () => { for (const g of workerGroups(run.root)) { const s = stat(join(run.root, g, "cpu.stat")); if (s.usage_usec !== undefined) cpu.set(g, { usage: s.usage_usec, throttled: s.nr_throttled ?? 0, periods: s.nr_periods ?? 0 }); } };
  let stop = false;
  const codes: Record<number, number> = {};
  const attack = async (app: string) => { while (!stop) { const r = await get(run.port, app, `/spin?n=${spinMs}`, agent); codes[r.status] = (codes[r.status] ?? 0) + 1; if (r.status === 0 || r.status === 503) await sleep(20); } };
  const attackers = spinners.flatMap((s) => Array.from({ length: conns }, () => attack(s)));
  await sleep(1500);  // let every busy worker start
  const lat: number[] = [], bad: Record<number, number> = {};
  const t0 = performance.now(), sampler = setInterval(sample, 250);
  while (performance.now() - t0 < secs * 1000) { const r = await get(run.port, "good", "/", agent); lat.push(r.ms); if (r.status !== 200) bad[r.status] = (bad[r.status] ?? 0) + 1; await sleep(20); }
  clearInterval(sampler); sample(); stop = true; await Promise.all(attackers); agent.destroy();
  const total = [...cpu.values()].reduce((a, c) => a + c.usage, 0) / 1e6, throttled = [...cpu.values()].reduce((a, c) => a + c.throttled, 0);
  lat.sort((a, b) => a - b);
  return { secs, probes: lat.length, p50: +pct(lat, 0.5).toFixed(2), p99: +pct(lat, 0.99).toFixed(2), max: +lat[lat.length - 1]!.toFixed(2), neighbourErrors: bad,
    spinnerCoresAvg: +(total / secs).toFixed(2), nrThrottled: throttled, spinnerResponses: codes };
}

try {
  if (densityOnly) {
    const n = Number(flag("--density", "200")), cpuMax = flag("--cpu-max", "default");
    const ids = Array.from({ length: n }, (_, i) => `d${i}`);
    const run = await start(cpuMax === "default" ? ["boot lazy"] : [`app-cpu-max ${cpuMax}`, "boot lazy"], ids, true);
    try {
      const agent = new http.Agent({ keepAlive: true, maxSockets: 16 });
      const lat: number[] = [], next = { i: 0 };
      await Promise.all(Array.from({ length: 16 }, async () => { for (let i = next.i++; i < n; i = next.i++) lat.push((await get(run.port, ids[i]!, "/", agent)).ms); }));
      await sleep(1000);
      const mem = Number(read(join(run.root, "memory.current"))), apps = workerGroups(run.root).length;
      const anon = workerGroups(run.root).reduce((a, g) => a + (stat(join(run.root, g, "memory.stat")).anon ?? 0), 0);
      lat.sort((a, b) => a - b);
      console.log(JSON.stringify({ density: n, cpuMax, awake: apps, coldP50: +pct(lat, 0.5).toFixed(2), coldP99: +pct(lat, 0.99).toFixed(2), scopeMemMiB: +(mem / 1048576).toFixed(1), appsAnonMiB: +(anon / 1048576).toFixed(1), perAppAnonKiB: +(anon / 1024 / Math.max(1, apps)).toFixed(0) }));
      agent.destroy();
    } finally { run.stop(); }
    process.exit(0);
  }
  if (measureOnly) {
    const cpuMax = flag("--cpu-max", "default"), secs = Number(flag("--secs", "10")), k = Number(flag("--spinners", "3")), c = Number(flag("--conns", "4"));
    const spinners = Array.from({ length: k }, (_, i) => `spin${i}`);
    const run = await start(cpuMax === "default" ? [] : [`app-cpu-max ${cpuMax}`], ["good", ...spinners], true);
    try { console.log(JSON.stringify({ cpuMax, spinners: k, conns: c, ...(await noisy(run, spinners, c, secs)) })); } finally { run.stop(); }
    process.exit(0);
  }
  // 1. defaults with `cgroup on`: half a core per app, the host group weighs 10x
  {
    const run = await start([], ["a", "b"], true);
    try {
      const agent = new http.Agent({ keepAlive: true });
      await get(run.port, "a", "/", agent); await get(run.port, "b", "/", agent);
      const groups = workerGroups(run.root), maxes = groups.map((g) => read(join(run.root, g, "cpu.max")));
      check("every worker cgroup gets cpu.max of half a core by default", groups.length >= 2 && maxes.every((m) => m === "50000 100000"), maxes.join(" | "));
      check("the host group weighs 1000, an app's default is 100", read(join(run.root, "host", "cpu.weight")) === "1000" && read(join(run.root, groups[0]!, "cpu.weight")) === "100", `${read(join(run.root, "host", "cpu.weight"))} ${read(join(run.root, groups[0]!, "cpu.weight"))}`);
      agent.destroy();
    } finally { run.stop(); }
  }
  // 2. `app-cpu-max off`: none of it
  {
    const run = await start(["app-cpu-max off"], ["a"], true);
    try {
      const agent = new http.Agent({ keepAlive: true });
      await get(run.port, "a", "/", agent);
      const g = workerGroups(run.root)[0]!;
      check("app-cpu-max off leaves cpu.max at max and the host weight alone", read(join(run.root, g, "cpu.max")).startsWith("max") && read(join(run.root, "host", "cpu.weight")) === "100", `${read(join(run.root, g, "cpu.max"))} ${read(join(run.root, "host", "cpu.weight"))}`);
      agent.destroy();
    } finally { run.stop(); }
  }
  // 3. a different quota
  {
    const run = await start(["app-cpu-max 25"], ["a"], true);
    try {
      const agent = new http.Agent({ keepAlive: true });
      await get(run.port, "a", "/", agent);
      check("app-cpu-max 25 writes 25000 100000", read(join(run.root, workerGroups(run.root)[0]!, "cpu.max")) === "25000 100000", read(join(run.root, workerGroups(run.root)[0]!, "cpu.max")));
      agent.destroy();
    } finally { run.stop(); }
  }
  // 4. noisy neighbours under the default quota (--quick stops before the load sections)
  if (!argv.includes("--quick")) {
    const spinners = ["spin0", "spin1", "spin2"];
    const run = await start([], ["good", ...spinners], true);
    try {
      const r = await noisy(run, spinners, 4, 8);
      check("busy apps that answer every request stay under their quota", r.spinnerCoresAvg <= spinners.length * 0.5 * 1.15 + 0.1, JSON.stringify(r));
      check("the kernel throttled them", r.nrThrottled > 0, String(r.nrThrottled));
      check("the neighbour's p99 stays under 50 ms and it never fails", r.p99 < 50 && Object.keys(r.neighbourErrors).length === 0, `p50 ${r.p50} p99 ${r.p99} ${JSON.stringify(r.neighbourErrors)}`);
      check("a throttled app is slowed, not killed", !r.spinnerResponses[503], JSON.stringify(r.spinnerResponses));
    } finally { run.stop(); }
  }
  // 5. the rolling budget alone (no cgroup): answered busy requests reach it, a quiet neighbour never does
  if (!argv.includes("--quick")) {
    const run = await start(["app-cpu-max 50"], ["good", "spin0"], false);
    try {
      const r = await noisy(run, ["spin0"], 4, 6, 100);
      check("without a cgroup the rolling budget stops a busy app that answers every request", (r.spinnerResponses[503] ?? 0) > 0, JSON.stringify(r.spinnerResponses));
      check("and the quiet neighbour is untouched", Object.keys(r.neighbourErrors).length === 0, JSON.stringify(r.neighbourErrors));
    } finally { run.stop(); }
    const off = await start([], ["good", "spin0"], false);
    try {
      const r = await noisy(off, ["spin0"], 4, 4, 100);
      check("with no app-cpu-max and no cgroup nothing changes (no budget kills)", !r.spinnerResponses[503], JSON.stringify(r.spinnerResponses));
    } finally { off.stop(); }
  }
  // 6. a worker that never answers still trips its own cpu-ms budget
  {
    const run = await start(["limits loop cpu-ms 300"], ["loop"], true);
    try {
      const agent = new http.Agent({ keepAlive: true });
      const r = await get(run.port, "loop", "/loop", agent);
      check("a loop that never answers still trips cpu-ms", r.status === 503 && r.ms < 3000, `${r.status} after ${r.ms.toFixed(0)} ms`);
      agent.destroy();
    } finally { run.stop(); }
  }
} catch (e) {
  check("the smoke ran", false, String(e));
}
console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
process.exit(checks.every((c) => c.ok) ? 0 : 1);
