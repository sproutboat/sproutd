// Durable Object eviction soak and measurements (plan 018): one app at a memory limit, one object per org, many orgs.
//   bun test/do-evict-soak.ts RUNTIME_DIR APP.so --profile touch|cost|wake [--objects 5000] [--memory-mb 32] [--concurrency 8]
//        [--conf "limits soak do-idle-ms 300"]... [--idle-wait-ms N] [--out FILE.json]
// Linux, cgroup v2, systemd --user. RUNTIME_DIR holds native-host, libsprout-native.so and module-a.so; APP.so is
// test/fixtures/soak-org-app compiled with build/compile-app.ts. The whole daemon runs in a capped scope (MemoryMax=512M).
// The app is named `soak` and answers soak.localhost. Profiles (phase 0 measurements; the gate profiles A to K join them in phase 4):
//   touch  every org once, in order: where does the worker die or stall (the negative control of E6)?
//   cost   the memory an idle instance costs: anon of the worker at 0, 100 and 1,000 instances of the Empty class, then of Org
//   wake   the latency of an object's first call (construct, schema check, SQLite open) against its second
// The gate profiles (plan 018 E1 to E5, --objects 5000 --memory-mb 32, an app at the eviction date):
//   A  skewed: --seconds at --rate requests a second, 20 hot orgs take 80%, the rest spread over every org
//   B  sweep: every org once, round robin, three rounds: every request is a wake
//   C  alarm storm: every org's alarm due in the same second, with profile A's traffic running; every rollup must run
//   D  quiet: nothing for 30 s after profile A: no object awake, no open object database, no -wal or -shm file, anon near the idle floor
//   K  kill: profile A with the worker SIGKILLed (its recorded pid) at three moments; every acknowledged event must be there afterwards
// Each also reports per-request latency (hot orgs and cold ones, by the wake the app reports), the counters of `objects soak` and
// the worker cgroup's memory every 100 ms (peak, anon, file, oom_kill).
// Exit 0 when the profile ran; the measurements are printed and written as JSON.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import http from "node:http";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const option = (name: string, fallback: number) => { const i = args.indexOf(name); return i < 0 ? fallback : Number(args.splice(i, 2)[1]); };
const text = (name: string, fallback: string) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const many = (name: string) => { const out: string[] = []; for (let i = args.indexOf(name); i >= 0; i = args.indexOf(name)) out.push(args.splice(i, 2)[1]); return out; };
const objects = option("--objects", 5000), memoryMb = option("--memory-mb", 32), concurrency = option("--concurrency", 8), seconds = option("--seconds", 60), rate = option("--rate", 200), hotOrgs = option("--hot", 20);
const profile = text("--profile", "touch"), outFile = text("--out", ""), extraConf = many("--conf"), extraEnv = many("--env");
const [runtimeArg, moduleArg] = args;
if (!runtimeArg || !moduleArg) { console.error("usage: bun test/do-evict-soak.ts RUNTIME_DIR APP.so --profile touch|cost|wake [--objects N] [--memory-mb N] [--concurrency N] [--conf LINE]... [--out FILE]"); process.exit(2); }
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const results: Record<string, unknown> = { profile, objects, memoryMb, concurrency };
const mib = (n: number) => +(n / 1048576).toFixed(2);

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-soak-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", "admin admin.sock", `app soak ${module}`, "host soak soak.localhost",
  ...(memoryMb === 32 ? [] : [`limits soak memory-mb ${memoryMb}`]), ...extraConf, ""].join("\n"));
let unit = "", host: ReturnType<typeof spawn>, stderr = "", generation = 0, port = 0, root = "";
let agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
const startDaemon = async () => {
  unit = `sb-soak-${process.pid}-${generation++}`;
  host = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=768M", "-p", "MemorySwapMax=0",
    join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, ...Object.fromEntries(extraEnv.map((e) => e.split("=", 2) as [string, string])) } });
  host.stderr!.on("data", (d) => { stderr += d; });
  const first = await new Promise<string>((done) => { host.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
  if (!first.startsWith("{")) throw new Error(`the host did not start: ${stderr.slice(0, 300)}`);
  port = JSON.parse(first.split("\n")[0]).port as number;
  root = join("/sys/fs/cgroup", readFileSync(`/proc/${host.pid}/cgroup`, "utf8").trim().split("::").pop()!.replace(/^\//, ""));
  if (root.endsWith("/host")) root = root.slice(0, -5);
};
// Stops the scope this run started (by its unit name; nothing is matched by pattern).
const stopDaemon = () => { agent.destroy(); spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" }); };
interface Answer { status: number; text: string; ms: number; wakeUs: number; reopenUs: number; boots: number }
const send = (path: string) => new Promise<Answer>((done) => {
  const t0 = performance.now();
  const req = http.request({ host: "127.0.0.1", port, method: "GET", path, agent, headers: { Host: `soak.localhost:${port}` } }, (res) => {
    const parts: Buffer[] = [];
    res.on("data", (c) => parts.push(c)).on("end", () => done({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString(), ms: performance.now() - t0,
      wakeUs: Number(res.headers["x-sb-wake-us"] ?? 0), reopenUs: Number(res.headers["x-sb-reopen-us"] ?? 0), boots: Number(res.headers["x-sb-boots"] ?? 0) }));
  });
  req.setTimeout(30000, () => req.destroy(new Error("timeout")));
  req.on("error", (e) => done({ status: 0, text: String(e), ms: performance.now() - t0, wakeUs: 0, reopenUs: 0, boots: 0 }));
  req.end();
});
const pct = (v: number[], p: number) => { if (!v.length) return 0; const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const summary = (v: number[]) => ({ n: v.length, p50: +pct(v, 50).toFixed(3), p95: +pct(v, 95).toFixed(3), p99: +pct(v, 99).toFixed(3), max: +Math.max(0, ...v).toFixed(3) });

const workerGroups = () => readdirSync(root).filter((n) => /^app-0-\d+$/.test(n)).sort((a, b) => Number(a.split("-")[2]) - Number(b.split("-")[2]));
const keyed = (path: string) => Object.fromEntries(readFileSync(path, "utf8").trim().split("\n").map((l) => { const [k, v] = l.split(" "); return [k, Number(v)]; })) as Record<string, number>;
// memory.stat of the newest worker group (anon, file, shmem in bytes) with memory.current and peak.
const mem = () => {
  const g = workerGroups().pop();
  if (!g) return null;
  try {
    const d = join(root, g), st = keyed(join(d, "memory.stat"));
    return { group: g, current: Number(readFileSync(join(d, "memory.current"), "utf8")), peak: Number(readFileSync(join(d, "memory.peak"), "utf8").trim() || 0), anon: st.anon ?? 0, file: st.file ?? 0, shmem: st.shmem ?? 0,
      mapped: st.file_mapped ?? 0, dirty: st.file_dirty ?? 0, writeback: st.file_writeback ?? 0, slab: st.slab ?? 0, kernel: st.kernel ?? 0, pagetables: st.pagetables ?? 0 };
  } catch { return null; }
};
const memEvents = () => { try { return keyed(join(root, "memory.events")); } catch { return {}; } };
const oomKills = () => { try { return keyed(join(root, "memory.events")).oom_kill ?? 0; } catch { return -1; } };
const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sleep = quiet;
async function pool(total: number, work: (i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => { for (;;) { const i = next++; if (i >= total) return; await work(i); } }));
}

const admin = (line: string) => new Promise<string>((done) => { const s = net.connect(join(scratch, "admin.sock")); let data = ""; s.on("data", (d) => { data += d; }).on("end", () => done(data.trim())).on("error", (e) => done(String(e))); s.end(line + "\n"); });
const note = async () => { const t = await admin("objects soak"); return Object.fromEntries([...t.matchAll(/(\w+)=([\d,]+)/g)].map((m) => [m[1], m[2]])) as Record<string, string>; };
const files = () => { const out = { sqlite: 0, wal: 0, shm: 0 }; const walk = (d: string) => { let names: string[] = []; try { names = readdirSync(d); } catch { return; } for (const n of names) { const p = join(d, n); let st; try { st = statSync(p); } catch { continue; } if (st.isDirectory()) walk(p); else if (p.includes("/do-sql/")) { if (n.endsWith("-wal")) out.wal++; else if (n.endsWith("-shm")) out.shm++; else if (n.endsWith(".sqlite")) out.sqlite++; } } }; walk(join(scratch, "apps")); return out; };
const workerPid = () => { const g = workerGroups().pop(); if (!g) return 0; try { return Number(readFileSync(join(root, g, "cgroup.procs"), "utf8").trim().split("\n")[0]) || 0; } catch { return 0; } };

// The gate profiles. Returns what to report; throws nothing for a failed expectation (the caller reads the numbers).
async function gate(p: string) {
  const sent = new Map<number, number>();            // org -> acknowledged ingests
  const hot: number[] = [], cold: number[] = [], wakes: number[] = [], reopens: number[] = [];
  let ok = 0, failed = 0, firstError = "";
  const slow: { atS: number; ms: number; org: number; wakeMs: number }[] = [];  // requests over half a second: when, how long, and whether the object woke
  const samples: { t: number; current: number; anon: number; file: number; objects: number }[] = [];
  let peak = 0, maxAnon = 0, maxAwake = 0, maxSql = 0;
  const t0 = performance.now();
  const sampler = setInterval(() => { const m = mem(); if (!m) return; if (m.current > peak) peak = m.current; if (m.anon > maxAnon) maxAnon = m.anon; }, 100);
  const poller = setInterval(async () => { const n = await note(); const aw = Number(n.objects_awake ?? 0), sq = Number(n.do_sql_open ?? 0); if (aw > maxAwake) maxAwake = aw; if (sq > maxSql) maxSql = sq; const m = mem(); if (m && samples.length < 4000) samples.push({ t: Math.round(performance.now() - t0), current: mib(m.current), anon: mib(m.anon), file: mib(m.file), objects: aw }); }, 2000);
  const ingest = async (org: number) => {
    const a = await send(`/ingest/org-${org}`);
    if (a.ms > 500 && slow.length < 40) slow.push({ atS: +((performance.now() - t0) / 1000).toFixed(1), ms: Math.round(a.ms), org, wakeMs: +(a.wakeUs / 1000).toFixed(1) });
    if (a.status === 200) { ok++; sent.set(org, (sent.get(org) ?? 0) + 1); (a.wakeUs > 0 ? cold : hot).push(a.ms); if (a.wakeUs > 0) { wakes.push(a.wakeUs / 1000); reopens.push(a.reopenUs / 1000); } }
    else { failed++; if (!firstError) firstError = `${a.status} ${a.text.slice(0, 100)}`; }
  };
  const pick = () => (Math.random() < 0.8 ? Math.floor(Math.random() * hotOrgs) : Math.floor(Math.random() * objects));
  // Open loop at `rate` a second for `secs`, at most 64 in flight.
  const skewed = async (secs: number, onTick?: (elapsed: number) => void) => {
    const end = performance.now() + secs * 1000; let inflight = 0; const pending: Promise<void>[] = []; const every = 1000 / rate; let next = performance.now();
    while (performance.now() < end) {
      if (inflight < 64) { inflight++; pending.push(ingest(pick()).finally(() => { inflight--; })); }
      onTick?.(performance.now() - t0);
      next += every; const wait = next - performance.now(); if (wait > 0) await sleep(wait); else if (wait < -500) next = performance.now();
    }
    await Promise.all(pending);
  };
  const extra: Record<string, unknown> = {};
  if (p === "A") await skewed(seconds);
  if (p === "B") for (let round = 0; round < 3; round++) await pool(objects, ingest);
  if (p === "C") {
    // Every alarm due in the same second, with profile A's hot traffic running over the top.
    const at = Date.now() + 25000;
    await pool(objects, async (i) => { const r = await send(`/alarmat/org-${i}?at=${at}`); if (r.status !== 200) failed++; });
    extra.alarmDue = at;
    await skewed(Math.max(seconds, 60));
    const left = at + 30000 - Date.now(); if (left > 0) await sleep(left);
    let ran = 0, none = 0, twice = 0;
    await pool(objects, async (i) => { const r = await send(`/stats/org-${i}`); const s = JSON.parse(r.text || "{}"); if (s.runs >= 1) ran++; else none++; if (s.runs > 1) twice++; });
    extra.alarms = { ran, notRun: none, ranMoreThanOnce: twice };
  }
  if (p === "K") {
    const kills: { atS: number; pid: number }[] = []; const moments = [0.2, 0.5, 0.8].map((x) => x * seconds * 1000); let k = 0;
    await skewed(seconds, (elapsed) => { if (k < 3 && elapsed >= moments[k]) { const pid = workerPid(); if (pid > 1) { process.kill(pid, "SIGKILL"); kills.push({ atS: +(elapsed / 1000).toFixed(1), pid }); } k++; } });
    extra.kills = kills;
  }
  if (p === "D") {
    await skewed(Math.min(seconds, 30));
    const before = await note(); extra.afterTraffic = before;
    await sleep(30000);
    const m = mem(), after = await note();
    extra.quiet = { counters: after, anonMiB: m ? mib(m.anon) : null, fileMiB: m ? mib(m.file) : null, files: files(), idleFloorAnonMiB: (results.idleAtStart as { anon: number }).anon / 1048576 };
  }
  clearInterval(sampler); clearInterval(poller);
  // E1: every org's events are all there, none twice (total = events still held plus the ones rolled up). After a kill an unacknowledged
  // request may have committed: then only a missing acknowledged event is wrong.
  let wrong = 0, checked = 0; const bad: string[] = [];
  await pool(objects, async (i) => { const want = sent.get(i) ?? 0; if (!want) return; const r = await send(`/stats/org-${i}`); checked++; let got = -1; try { got = JSON.parse(r.text).total; } catch {} if (p === "K" ? got < want : got !== want) { wrong++; if (bad.length < 5) bad.push(`org-${i} want ${want} got ${got}`); } });
  const files2 = files();
  return { requests: { ok, failed, firstError }, correctness: { orgsChecked: checked, orgsWrong: wrong, examples: bad }, latencyMs: { hot: summary(hot), cold: summary(cold) }, wakeMs: summary(wakes), firstStatementMs: summary(reopens),
    memory: { peakMiB: mib(peak), maxAnonMiB: mib(maxAnon), oomKill: oomKills(), events: memEvents() }, counters: await note(), maxObjectsAwake: maxAwake, maxSqlOpen: maxSql, doSqlFiles: files2, seconds: +((performance.now() - t0) / 1000).toFixed(1), slow, samples: samples.filter((_, i) => i % 5 === 0), ...extra };
}

try {
  await startDaemon();
  const warm = await send("/");
  if (warm.status !== 200) throw new Error(`the app does not answer: ${warm.status} ${warm.text}`);
  const group0 = workerGroups().pop()!;
  results.idleAtStart = mem();

  if (profile === "touch") {
    // Every org once; stop at the first failed request (a dead or stalled worker) or the end. Sampled every 250 objects.
    const marks: unknown[] = [];
    let done = 0, failed = 0, firstFail = -1, lastFail = "", peak = 0;
    let lastMem: ReturnType<typeof mem> = null;
    const sampler = setInterval(() => { const m = mem(); if (m) { lastMem = m; if (m.current > peak) peak = m.current; } }, 50);
    const t0 = performance.now();
    await pool(objects, async (i) => {
      if (firstFail >= 0) return;
      const a = await send(`/ingest/org-${i}`);
      if (a.status === 200) done++; else { failed++; if (firstFail < 0) { firstFail = i; lastFail = `${a.status} ${a.text.slice(0, 120)}`; } }
      if (i % 100 === 0) { const m = mem(); marks.push({ i, anon: m ? mib(m.anon) : null, file: m ? mib(m.file) : null, mapped: m ? mib(m.mapped) : null, dirty: m ? mib(m.dirty) : null, writeback: m ? mib(m.writeback) : null, slab: m ? mib(m.slab) : null, current: m ? mib(m.current) : null }); }
    });
    clearInterval(sampler);
    const end = mem() ?? lastMem;
    results.touch = { requested: objects, answered: done, failed, firstFail, lastFail, seconds: +((performance.now() - t0) / 1000).toFixed(1), oomKill: oomKills(), peakMiB: mib(peak),
      workerRestarts: Number((workerGroups().pop() ?? group0).split("-")[2]) - Number(group0.split("-")[2]), end: end && { group: end.group, anon: mib(end.anon), file: mib(end.file), mapped: mib(end.mapped), dirty: mib(end.dirty), writeback: mib(end.writeback), slab: mib(end.slab), current: mib(end.current) }, marks };
  } else if (profile === "cost") {
    // Anon of the worker after N instances of one class, settled for 3 s so the quiet collection has run.
    const steps = [0, 100, 1000];
    const out: Record<string, unknown> = {};
    for (const cls of ["empty", "org"]) {
      const rows: { n: number; anon: number; file: number; current: number; answered: number }[] = [];
      let have = 0;
      for (const n of steps) {
        let answered = 0;
        await pool(n - have, async (i) => { const a = await send(`/${cls === "empty" ? "empty" : "ctor"}/${cls}-${have + i}`); if (a.status === 200) answered++; });
        have = n;
        await quiet(3000);
        const m = mem();
        rows.push({ n, answered: have === 0 ? 0 : answered, anon: m ? mib(m.anon) : -1, file: m ? mib(m.file) : -1, current: m ? mib(m.current) : -1 });
      }
      out[cls] = rows;
      // The Org run leaves its SQLite files on disk, which is page cache ("file"), not anon.
    }
    results.cost = out;
  } else if (profile === "wake") {
    // 1. create: every object's first call, which also creates its database file. 2. restart the daemon on the same state, so
    // no instance and no worker survives and every database already exists: the first call of each object is a wake (construct,
    // schema check, SQLite open of an existing file). 3. the second call finds it resident. All serial: a latency, not a queue.
    // 4. slot churn: K objects round robin (finding 25: with more hot objects than open-handle slots every call reopens).
    const created: number[] = [], cold: number[] = [], hot: number[] = [], wake: number[] = [], reopen: number[] = [];
    const serial = async (total: number, work: (i: number) => Promise<void>) => { for (let i = 0; i < total; i++) await work(i); };
    await serial(objects, async (i) => { const a = await send(`/ingest/org-${i}`); if (a.status === 200) created.push(a.ms); });
    stopDaemon(); await quiet(500); agent = new http.Agent({ keepAlive: true, maxSockets: 1 }); await startDaemon(); await send("/");
    await serial(objects, async (i) => { const a = await send(`/ingest/org-${i}`); if (a.status === 200) { cold.push(a.ms); wake.push(a.wakeUs / 1000); reopen.push(a.reopenUs / 1000); } });
    await serial(objects, async (i) => { const a = await send(`/ingest/org-${i}`); if (a.status === 200) hot.push(a.ms); });
    const churn: Record<string, unknown> = {};
    for (const k of [4, 8, 9, 16, 32]) {
      const lat: number[] = []; const until = performance.now() + 4000; let i = 0;
      while (performance.now() < until) { const a = await send(`/ingest/org-${i++ % k}`); if (a.status === 200) lat.push(a.ms); }
      churn[`k${k}`] = { reqPerSec: +(lat.length / 4).toFixed(0), ...summary(lat) };
    }
    results.wake = { created: summary(created), wakeCold: summary(cold), second: summary(hot), constructMs: summary(wake), firstStatementMs: summary(reopen), churn, end: (() => { const m = mem(); return m && { anon: mib(m.anon), file: mib(m.file) }; })() };
  } else if (["A", "B", "C", "D", "K"].includes(profile)) {
    results.gate = await gate(profile);
  } else throw new Error(`unknown profile ${profile}`);
  results.oomKill = oomKills();
} catch (e) {
  results.error = String(e);
  console.error(String(e));
} finally {
  try { results.workerLog = readFileSync(join(scratch, "apps/soak.log"), "utf8").split("\n").slice(-12).join("\n").slice(-1500); } catch {}
  stopDaemon();
  rmSync(scratch, { recursive: true, force: true });
  const json = JSON.stringify(results, null, 1);
  console.log(json);
  if (outFile) writeFileSync(outFile, json);
  process.exit(results.error ? 1 : 0);
}
