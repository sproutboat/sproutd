// Design 048, stage 1b: measuring copies of a busy app on a Linux host, with a real compiled app (test/fixtures/copies-app) under the Cloud's own layout (uids, a
// delegated cgroup, app-cpu-max 100: one core a worker). Copies off against on, A B A B, on the h2h's routes and a pure-JavaScript one.
//   [taskset -c CLIENT_CPUS] bun test/copies-bench.ts RUNTIME_DIR copies-app.so --daemon-cpus 0-1 --out DIR [--only cells,cold,memory] [--json FILE] [--rounds 2]
// The daemon runs as a systemd unit pinned to --daemon-cpus (the unit's affinity is what \`auto\` counts: 2 cpus = box-a's 2 vCPU, 3 = the widest this box allows
// beside a client); the client runs where this script runs, so pin it to the other cpus. Needs sudo and systemd, and the bench lock of the box (the caller's flock).
//   cells    /cpu, /json, / and /html at c=1 and c=10, 1,000 requests after a warm-up of 100 (the ramp is paid there: the cold cell shows it), off and on, A B A B
//   cold     after the app is asleep, 10 concurrent /cpu requests, repeated: what the first burst costs before any copy exists
//   memory   per copy: anon and file memory of each leaf, the worker's smaps_rollup (private dirty, PSS), idle and under load, and how long a copy takes to start
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string, fallback = "") => { const i = args.indexOf("--" + name); return i < 0 ? fallback : args[i + 1] ?? fallback; };
const runtime = resolve(args[0] ?? ""), appSo = resolve(args[1] ?? "");
if (process.platform !== "linux" || !existsSync(join(runtime, "native-host")) || !existsSync(appSo)) { console.error("usage: bun test/copies-bench.ts RUNTIME_DIR copies-app.so --daemon-cpus 0-1 [--out DIR] [--only cells,cold,memory] [--rounds 2]"); process.exit(2); }
const daemonCpus = flag("daemon-cpus", "0-1");
const only = flag("only") ? flag("only").split(",") : ["cells", "cold", "memory"];
const rounds = Number(flag("rounds", "2"));
const outDir = resolve(flag("out", "."));
const requests = Number(flag("requests", "1000"));
// The h2h's /cpu (20 rounds) is ~1 ms here (SHA-NI) against 17 to 24 on box-a's Skylake, which has none: 400 rounds stand in for the no-SHA-NI cost.
const HEAVY_CPU = "/cpu?rounds=" + flag("cpu-rounds", "400"), HEAVY_JSON = "/json?rounds=" + flag("json-rounds", "30");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const now = () => performance.now();
const BASE = 165536;
const tag = `${process.pid}`;
const scratch = join("/tmp", `sb-copies-bench-${tag}`);
const unit = `sb-copies-bench-${tag}`;
rmSync(scratch, { recursive: true, force: true });
mkdirSync(join(scratch, "rt"), { recursive: true });
chmodSync(scratch, 0o755); chmodSync(join(scratch, "rt"), 0o755);
for (const f of ["native-host", "libsprout-native.so", "module-a.so"]) { copyFileSync(join(runtime, f), join(scratch, "rt", f)); chmodSync(join(scratch, "rt", f), f === "native-host" ? 0o755 : 0o644); }
copyFileSync(appSo, join(scratch, "app.so")); chmodSync(join(scratch, "app.so"), 0o644);
mkdirSync(outDir, { recursive: true });
const result: Record<string, any> = { host: { nproc: os.availableParallelism(), cpu: os.cpus()[0]?.model, kernel: os.release(), daemonCpus }, started: new Date().toISOString() };

const read = (p: string) => { try { return readFileSync(p, "utf8").trim(); } catch { return ""; } };
// The copies words go in CONFIG.d/NAME.copies (design 048: a generation before it never reads that file); the app's flag comes with a deploy once the daemon is up.
function daemonConf(lines: string[]) {
  const knob = (l: string) => /^(app|host)-copies-/.test(l);
  writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}/rt`, `state ${scratch}/state`, "port 0", `admin ${scratch}/admin.sock`, "reap-ms 600000", "boot lazy", "cgroup on", `uids ${BASE}`,
    "app-cpu-max 100", ...lines.filter((l) => !knob(l)), `app so ${scratch}/app.so`, "host so so.localhost", ""].join("\n"));
  mkdirSync(join(scratch, "sproutd.conf.d"), { recursive: true });
  writeFileSync(join(scratch, "sproutd.conf.d/copies.copies"), lines.filter(knob).map((l) => l + "\n").join(""), { mode: 0o644 });
}
let port = 0, mainPid = 0, root = "";
async function startDaemon(lines: string[]) {
  spawnSync("sudo", ["-n", "rm", "-rf", "--one-file-system", join(scratch, "state")], { stdio: "ignore" });  // the tenants own what is in it
  rmSync(join(scratch, "stdout.log"), { force: true });
  daemonConf(lines);
  const user = execFileSync("id", ["-un"]).toString().trim();
  execFileSync("sudo", ["-n", "systemd-run", `--unit=${unit}`, "--collect", "-p", `User=${user}`, "-p", "Delegate=yes",
    "-p", "AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_CHOWN", "-p", "CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_CHOWN", "-p", "NoNewPrivileges=yes",
    "-p", `WorkingDirectory=${scratch}`, "-p", `StandardOutput=file:${scratch}/stdout.log`, "-p", `StandardError=file:${scratch}/stderr.log`,
    "taskset", "-c", daemonCpus, join(scratch, "rt/native-host"), "serve", join(scratch, "sproutd.conf")], { stdio: "ignore" });
  port = 0;
  for (let i = 0; i < 150 && !port; i++) { const m = /"port":(\d+)/.exec(read(join(scratch, "stdout.log"))); if (m) port = Number(m[1]); else await sleep(100); }
  if (!port) throw new Error("the daemon did not start: " + read(join(scratch, "stderr.log")).slice(-600));
  mainPid = Number(execFileSync("systemctl", ["show", "-p", "MainPID", "--value", unit]).toString().trim());
  root = (/^0::(.*)$/m.exec(read(`/proc/${mainPid}/cgroup`))?.[1] ?? "").replace(/\/host$/, "");
  const deployed = await admin(`deploy so ${scratch}/app.so copies=1`);
  if (!deployed.startsWith("ok ")) throw new Error("deploy copies=1: " + deployed);
}
function stopDaemon() { spawnSync("sudo", ["-n", "systemctl", "stop", unit], { stdio: "ignore" }); }
const admin = (cmd: string) => new Promise<string>((resolve) => {
  let buf = "", done = false;
  const finish = () => { if (done) return; done = true; s.destroy(); resolve(buf.trim()); };
  const s = net.createConnection(join(scratch, "admin.sock"), () => { s.write(cmd + "\n"); s.end(); });
  s.on("data", (d) => (buf += d)); s.on("end", finish); s.on("error", () => finish());
});
const kv = (reply: string) => Object.fromEntries(reply.split(" ").filter((w) => w.includes("=")).map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]));
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
type Rec = { status: number; ms: number; copy: string; body: string };
const request = (path: string, method = "GET") => new Promise<Rec>((resolve) => {
  const start = now(), rec: Rec = { status: 0, ms: 0, copy: "", body: "" };
  const req = http.request({ host: "127.0.0.1", port, path, method, headers: { Host: `so.localhost:${port}` }, agent, timeout: 60000 }, (res) => {
    rec.status = res.statusCode ?? 0; rec.copy = (res.headers["x-copy"] as string) || "";
    res.on("data", (c) => { if (rec.body.length < 300) rec.body += c; }); res.on("end", () => { rec.ms = now() - start; resolve(rec); }); res.on("error", () => { rec.status = 0; rec.ms = now() - start; resolve(rec); });
  });
  req.on("error", () => { rec.ms = now() - start; resolve(rec); }); req.on("timeout", () => { req.destroy(); });
  req.end();
});
async function drive(path: string, total: number, concurrency: number) {
  const recs: Rec[] = []; let issued = 0;
  const t = now();
  await Promise.all(Array.from({ length: concurrency }, async () => { while (issued < total) { issued++; recs.push(await request(path)); } }));
  return { recs, wall: now() - t };
}
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0; };
function summarize(recs: Rec[], wall: number) {
  const ok = recs.filter((r) => r.status === 200), ms = ok.map((r) => r.ms);
  const bodies = new Set(ok.map((r) => r.body));
  return { n: recs.length, ok: ok.length, failed: recs.length - ok.length, p50: +pct(ms, 50).toFixed(1), p90: +pct(ms, 90).toFixed(1), p99: +pct(ms, 99).toFixed(1), max: +Math.max(0, ...ms).toFixed(1), rps: +(ok.length / (wall / 1000)).toFixed(1), workers: new Set(ok.map((r) => r.copy)).size, distinctBodies: bodies.size };
}
async function untilIdle(maxMs = 60000) { for (const end = now() + maxMs; now() < end;) { const c = kv(await admin("copies so")); if (c.running === "0" && c.starting === "0") return true; await sleep(250); } return false; }
const route = (path: string) => path;

try {
  const CELLS: [string, number][] = [["/cpu", 1], ["/cpu", 10], [HEAVY_CPU, 1], [HEAVY_CPU, 10], [HEAVY_JSON, 1], [HEAVY_JSON, 10], ["/", 1], ["/", 10], ["/html", 1], ["/html", 10]];
  const modes: Record<string, string[]> = { off: ["app-copies-max 1"], on: ["app-copies-max auto", "host-copies-max auto"] };
  if (only.includes("cells")) {
    result.cells = {};
    for (let round = 1; round <= rounds; round++) for (const mode of ["off", "on"] as const) {
      await startDaemon(modes[mode]);
      const info = kv(await admin("copies so"));
      result.host.copiesMax = info.max; result.host.hostMax = info["host-max"];
      for (const [path, c] of CELLS) {
        const key = `${path} c=${c}`;
        await untilIdle();
        const warm = await drive(route(path), 100, c);
        const m = await drive(route(path), path === "/" || path === "/html" ? requests * 2 : requests, c);
        const copies = kv(await admin("copies so"));
        const row = { round, mode, ...summarize(m.recs, m.wall), warmFailed: warm.recs.filter((r) => r.status !== 200).length, peak: Number(copies.peak), spawned: Number(copies.spawned), threadClock: copies["thread-clock"] };
        ((result.cells[key] ??= {})[mode] ??= []).push(row);
        console.log(`round ${round} ${mode.padEnd(3)} ${key.padEnd(12)} p50 ${String(row.p50).padStart(7)} p99 ${String(row.p99).padStart(7)} rps ${String(row.rps).padStart(6)} workers ${row.workers} peak ${row.peak} failed ${row.failed}`);
      }
      stopDaemon(); await sleep(1500);
    }
  }
  if (only.includes("cold")) {
    result.cold = {};
    for (const mode of ["off", "on"] as const) {
      await startDaemon([...modes[mode], "reap-ms 3000"]);
      const lat: number[] = [], failed: number[] = [], workers: number[] = [];
      for (let i = 0; i < 20; i++) {
        await sleep(5000);  // the app sleeps (reap-ms 3000) and any copy has retired
        await untilIdle(20000);
        const burst = await Promise.all(Array.from({ length: 10 }, () => request(HEAVY_CPU)));
        const ok = burst.filter((r) => r.status === 200);
        lat.push(...ok.map((r) => r.ms)); failed.push(burst.length - ok.length); workers.push(new Set(ok.map((r) => r.copy)).size);
      }
      result.cold[mode] = { bursts: 20, p50: +pct(lat, 50).toFixed(1), p90: +pct(lat, 90).toFixed(1), p99: +pct(lat, 99).toFixed(1), max: +Math.max(...lat).toFixed(1), failed: failed.reduce((a, b) => a + b, 0), meanWorkers: +(workers.reduce((a, b) => a + b, 0) / workers.length).toFixed(2) };
      console.log(`cold ${mode}: ${JSON.stringify(result.cold[mode])}`);
      stopDaemon(); await sleep(1500);
    }
  }
  if (only.includes("memory")) {
    await startDaemon(["app-copies-max 4", "host-copies-max 3", "app-copies-life-ms 60000", "app-copies-idle-ms 60000"]);
    const uidOf = (pid: number) => Number(/^Uid:\s+(\d+)/m.exec(read(`/proc/${pid}/status`))?.[1] ?? -1);
    const cg = (pid: number) => (/^0::(.*)$/m.exec(read(`/proc/${pid}/cgroup`))?.[1] ?? "");
    const stat = (g: string) => { const t = read(`/sys/fs/cgroup${g}/memory.stat`); const f = (k: string) => Number(new RegExp(`^${k} (\\d+)`, "m").exec(t)?.[1] ?? 0); return { current: Number(read(`/sys/fs/cgroup${g}/memory.current`)), peak: Number(read(`/sys/fs/cgroup${g}/memory.peak`)), anon: f("anon"), file: f("file"), shmem: f("shmem"), kernel: f("kernel"), pagetables: f("pagetables"), file_mapped: f("file_mapped") }; };
    // a tenant's process is not dumpable: its /proc files are root's, so smaps_rollup is read through sudo
    const smaps = (pid: number) => { const r = spawnSync("sudo", ["-n", "cat", `/proc/${pid}/smaps_rollup`]); if (r.error || r.status !== 0) throw new Error(`smaps_rollup of ${pid} unreadable: ${r.error?.message ?? r.stderr?.toString().slice(0, 100)}`); const t = r.stdout?.toString() ?? ""; const f = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+) kB`, "m").exec(t)?.[1] ?? 0); return { rss: f("Rss"), pss: f("Pss"), pss_anon: f("Pss_Anon"), pss_file: f("Pss_File"), shared_clean: f("Shared_Clean"), shared_dirty: f("Shared_Dirty"), private_clean: f("Private_Clean"), private_dirty: f("Private_Dirty") }; };
    const pidsOf = async () => { const c = kv(await admin("copies so")); const list = (await admin("list")).split("\n").find((l) => l.startsWith("app so ")) ?? ""; const primary = Number(/pid:(\d+)/.exec(list)?.[1] ?? 0); return { primary, extra: (c.pids ?? "").split(",").filter((p) => p && p !== "-").map(Number), c }; };
    const snapshot = async (label: string) => { const { primary, extra, c } = await pidsOf(); const rows: any[] = []; for (const [i, pid] of [primary, ...extra].entries()) rows.push({ copy: i, pid, uid: uidOf(pid), cgroup: cg(pid).replace(root, ""), ...stat(cg(pid)), smaps: smaps(pid) }); return { label, copies: c, rows }; };
    await request("/");
    result.memory = { snapshots: [], notes: {} };
    result.memory.snapshots.push(await snapshot("primary alone, after its first request"));
    // load until 3 extra copies exist, noting how long each takes to start
    const stop = { v: false }; const loops: Promise<void>[] = [];
    for (let i = 0; i < 12; i++) loops.push((async () => { while (!stop.v) await request(HEAVY_JSON); })());
    let first = false;
    for (const end = now() + 30000; now() < end;) {
      const running = Number(kv(await admin("copies so")).running);
      if (running >= 1 && !first) { first = true; result.memory.snapshots.push(await snapshot("a copy has just started (its first milliseconds under load)")); }
      if (running >= 3) break;
      await sleep(first ? 100 : 5);
    }
    await sleep(5000);
    result.memory.snapshots.push(await snapshot("under load (12 clients on /json), 3 extra copies"));
    const c = kv(await admin("copies so"));
    result.memory.notes.copySpawn = { spawned: c.spawned, "spawn-ms-last": c["spawn-ms-last"], "spawn-ms-avg": c["spawn-ms-avg"], "spawn-ms-max": c["spawn-ms-max"] };
    stop.v = true; await Promise.all(loops);
    await sleep(1500);
    result.memory.snapshots.push(await snapshot("after the load, copies still idle (not yet retired)"));
    // the root memory.stat of the app group and of the whole unit
    result.memory.unit = stat(root);
    stopDaemon(); await sleep(1000);
    // a copy's leaves are removed on retire: kernel memory of an empty app group is nil
  }
} catch (e: any) {
  console.error("FAILED", e?.stack ?? e); result.error = String(e?.stack ?? e);
}
stopDaemon();
spawnSync("sudo", ["-n", "rm", "-rf", "--one-file-system", scratch], { stdio: "ignore" });
result.finished = new Date().toISOString();
const file = flag("json", join(outDir, `copies-bench-${daemonCpus.replace(/[^0-9-]/g, "_")}.json`));
writeFileSync(file, JSON.stringify(result, null, 2));
console.log("wrote " + file);
process.exit(result.error ? 1 : 0);
