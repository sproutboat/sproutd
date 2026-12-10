// Distinct-program density, in bun (it replaces test/bench-distinct.py): N different apps in sproutd versus the same N in workerd.
//
//   prepare CANDIDATE OUT     (any host) extract workerd fixtures + oracle from a packed candidate
//   run OUT WORKERD RESULT.json [--counts 50,76] [--repeats 3] [--runtimes sproutd,workerd-direct]
//       [--requests 5000] [--concurrency 32] [--store 1] [--memory-max 768M]   (Linux, cgroup v2, systemd --user)
//
// Runtimes: sproutd (the positional bench mode), sproutd-cgroup (the same with --cgroup), workerd, workerd-direct, and, for storage S12, the host in `serve` mode with a
// sproutd.conf: sproutd-serve (cgroup on, path routing, no capture) and sproutd-serve-capture (the same plus `owner-lock on`, `capture-default d1,store,do-sql,gate,group`,
// a `store-gate` and a fake store in this process that confirms every position at once, and a `capture-baseline required` line). Every request that is not a 200 with the expected body is recorded in the row (`wrong`: app, phase, status, body or exception, ms, time) with the fake store's own lateness (`capture.fakeStore`); `SB_BENCH_KEEP_LOG_DIR=DIR` keeps the host's stderr of a trial that failed or had one (storage S12d). Capture only touches an app that sets a
// compatibility date of 2026-10-22 or later (the gate: 2026-11-20): the corpus programs do not, so for capture to be exercised the payload must be one whose programs call
// `globalThis.__sbSetCompat("2026-11-20")` (a copy of test/corpus/density-workloads.json with that call put in front of each `body`). Both serve arms should run that payload, so
// the only difference between them is capture (the payload: `jq '.[0:1000] | map(if .body then .body = ("globalThis.__sbSetCompat(\"2026-11-20\");" + .body) else . end)' test/corpus/density-workloads.json`,
// scanned with --slim, packed and linked, then `prepare`). With `SB_BENCH_DROP_CACHE=1` the serve arms also report what the scope is charged after the page cache of the spool (and then of the apps' databases) is dropped with posix_fadvise(DONTNEED) once the trial is over: an upper bound of what a runtime that dropped them as it wrote them would save (`dropSpool`, `dropAll`). The row then also carries `capture`: spool directories and bytes, markers written, the store's asks.
//
// A trial passes when every request is correct and the scope saw no OOM kill
// (memory.events oom_kill = 0). The promotion gate is 950 apps at --memory-max 1536M
// (the archived Porffor upgrade notes, since 2026-10-24).
//
// --store 1 makes every sproutd app write and read one KV key (embedded SQLite) while
// warming, so idle memory includes an opened store. workerd fixtures stub storage.
//
// workerd runs one service per app either behind a router Worker ("workerd", two JS
// invocations per request) or with one socket per app ("workerd-direct", one).
//
// Every app is a different program: no fixture is replicated. Each trial owns a
// systemd --user scope with matched memory/CPU limits; all its processes count.
//
// The request plans use this repo's seeded PRNG rather than Python's Mersenne Twister, so a
// rerun of the old script does not draw the same sequence: the measurements are comparable,
// the individual requests are not the same ones.
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { hostname, machine, release, version } from "node:os";
import { join, resolve } from "node:path";
import { dlopen, FFIType } from "bun:ffi";

const MEMORY_MAX_DEFAULT = "768M";
let MEMORY_MAX = MEMORY_MAX_DEFAULT;
const FAILING = new Set([204, 205, 302, 303]); // Porffor gaps reproduced without sproutd; see compatibility proof
const SPREAD = Number(process.env.SB_BENCH_SPREAD ?? "0"); // seconds the capture-on arm paces the baseline passes over (default 0: no pacing)
const SERVE = ["sproutd-serve", "sproutd-serve-capture"]; // the host started as `serve CONF` (storage S12: capture on or off with the same payload)
const CGROUP = ["sproutd-cgroup", ...SERVE];

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const median = (v: number[]): number => {
  const s = [...v].sort((a, b) => a - b), n = s.length;
  return n % 2 ? s[n >> 1]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
};
export const pct = (v: number[], q: number): number => {
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.trunc(s.length * q))]!;
};
// The same small seeded PRNG as the other bun smokes.
export const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};

export type Program = { index: number; id: number | string; family: string; expected: string };
export type Row = Record<string, any>;
type Answer = { status: number; body: string; ms: number };

class FakeStore {
  /** The store's gate for one host (the protocol test/storage-s3-smoke.ts speaks): H 1, the read lease of shard 0 said every 0.5 s (a lease with no deadline is good for 2 s),
   * and D for every B at once. Counts what it was asked. */
  asks = 0;
  // How late the fake store's own lines were (storage S12d, F4): a late lease line could lapse the gate for every app at once, which would look like failed requests
  // that are not a runtime fault. max_gap_ms: the longest time between two lease lines (0.5 s apart); lapses: gaps over 2 s; max_reply_ms: the longest from reading a B
  // to having written its D.
  maxGapMs = 0;
  lapses = 0;
  maxReplyMs = 0;
  private server: Server;
  private timers = new Set<ReturnType<typeof setInterval>>();
  constructor(path: string) {
    this.server = createServer((socket) => {
      let last: number | null = null;
      const lease = setInterval(() => {
        if (socket.destroyed) return;
        socket.write("S 0 1\n");
        const now = performance.now();
        if (last !== null) { const gap = now - last; this.maxGapMs = Math.max(this.maxGapMs, gap); if (gap > 2000) this.lapses++; }
        last = now;
      }, 500);
      this.timers.add(lease);
      const stopLease = () => { clearInterval(lease); this.timers.delete(lease); };
      socket.on("close", stopLease);
      socket.on("error", stopLease);
      socket.write("H 1\nS 0 1\n");
      let buf = "";
      socket.on("data", (d) => {
        buf += d.toString();
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          const line = buf.slice(0, i), w = line.split(/\s+/);
          buf = buf.slice(i + 1);
          if (w.length === 3 && w[0] === "B") {
            const t0 = performance.now();
            this.asks++;
            socket.write(`D ${w[1]} ${w[2]}\n`);
            this.maxReplyMs = Math.max(this.maxReplyMs, performance.now() - t0);
          }
        }
      });
    });
    this.server.listen(path);
  }
  stop() { for (const t of this.timers) clearInterval(t); this.timers.clear(); this.server.close(); }
}

/** What capture left in the host's state directory: spools (STATE/ID.ltx), baseline markers, and the bytes under the spools. */
const captureReport = (state: string): { spoolDirs: number; spoolBytes: number; markers: number } => {
  const entries = existsSync(state) ? readdirSync(state) : [];
  const spools = entries.filter((n) => n.endsWith(".ltx"));
  let size = 0;
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      try { if (statSync(p).isFile()) size += statSync(p).size; else if (statSync(p).isDirectory()) walk(p); } catch { /* gone */ }
    }
  };
  for (const d of spools) walk(join(state, d));
  const markers = entries.filter((n) => existsSync(join(state, n, ".capture-baseline"))).length;
  return { spoolDirs: spools.length, spoolBytes: size, markers };
};

const prepare = (candidate: string, out: string): void => {
  mkdirSync(out);
  const manifest = JSON.parse(readFileSync(join(candidate, "manifest.json"), "utf8"));
  const specs = new Map<number | string, { body?: string }>(
    (JSON.parse(readFileSync(join(candidate, "workloads.json"), "utf8")) as { id: number | string; body?: string }[]).map((w) => [w.id, w] as [number | string, { body?: string }]));
  mkdirSync(join(out, "native"));
  mkdirSync(join(out, "workers"));
  // copy2, not copyFile: native-host must stay executable.
  const copy = (src: string, dest: string) => { copyFileSync(src, dest); chmodSync(dest, statSync(src).mode & 0o7777); };
  for (const name of ["native-host", "module-a.so", "libsprout-native.so"])
    copy(join(candidate, "native-host", name), join(out, "native", name));
  const programs: Program[] = [];
  for (const [slot, row] of (manifest.programs as { id: number; family: string }[]).entries()) {
    const body = specs.get(row.id)?.body;
    if (FAILING.has(row.id) || body === undefined) continue; // real apps: real-apps-smoke.ts checks those
    const source = readFileSync(join(candidate, `app-${slot}`, "worker.js"), "utf8");
    const marker = "const __sbUserHandlers = (() => {\n";
    const start = source.indexOf(marker) + marker.length;
    const end = source.indexOf("\nreturn __sbHandlers;\n})();", start);
    if (start < marker.length || end < 0) throw new Error(`app-${slot}: no __sbUserHandlers block`);
    // Same extraction as the historical workerd fixtures; host-only helpers stubbed.
    const worker = "globalThis.__forkInitCount=1;\nconst __forkReadToken=()=>\"\";\nconst __forkStorage=()=>({found:false});\n"
      + source.slice(start, end) + "\nexport default __sbHandlers;\n";
    const index = programs.length;
    writeFileSync(join(out, "workers", `worker-${index}.js`), worker);
    copy(join(candidate, "native-host", `app-${slot}.so`), join(out, "native", `app-${index}.so`));
    const oracle = Bun.spawnSync(["bun", "-e", "globalThis.__sbSetCompat=()=>{};(async()=>{const r=await (async function(x){"
      + body + "})(11);process.stdout.write(await r.text())})()"], { stdout: "pipe", stderr: "pipe" });
    if (oracle.exitCode !== 0) throw new Error(`oracle ${row.id}: ${oracle.stderr.toString().slice(-300)}`);
    programs.push({ index, id: row.id, family: row.family, expected: oracle.stdout.toString() });
  }
  writeFileSync(join(out, "programs.json"), JSON.stringify({ candidate, abi: manifest.abi, programs }, null, 2));
  console.log(`${out} ${programs.length} distinct programs`);
};

/** One GET with a fresh connection, as the Python harness made each time. */
export const get = (port: number, path: string): Promise<Answer> => {
  const t0 = performance.now();
  return new Promise((done) => {
    let settled = false;
    const finish = (a: Answer) => { if (!settled) { settled = true; done(a); } };
    const req = request({ host: "127.0.0.1", port, path, timeout: 5000, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => finish({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), ms: performance.now() - t0 }));
    });
    req.on("timeout", () => { req.destroy(); finish({ status: 0, body: "TimeoutError: timed out", ms: performance.now() - t0 }); });
    req.on("error", (e: Error) => finish({ status: 0, body: `${e.name}: ${e.message}`, ms: performance.now() - t0 }));
    req.end();
  });
};

const ROLLUP = ["Rss", "Pss", "Shared_Clean", "Shared_Dirty", "Private_Clean", "Private_Dirty", "Anonymous"];
const rollup = (pid: number): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const l of readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").split("\n")) {
    const at = l.indexOf(":");
    if (at < 0) continue;
    const k = l.slice(0, at);
    if (ROLLUP.includes(k)) out[k] = parseInt(l.slice(at + 1).trim().split(/\s+/)[0]!, 10);
  }
  return out;
};

export const sample = (cgroup: string): Row => {
  let pss = 0, procs = 0;
  const workers: [number, Record<string, number>][] = [], others: [number, Record<string, number>][] = [];
  const read = (f: string): string => { try { return readFileSync(f, "utf8"); } catch { return ""; } }; // an app cgroup is removed when its worker is reaped
  const files = [join(cgroup, "cgroup.procs"),
    ...(existsSync(cgroup) ? readdirSync(cgroup).map((n) => join(cgroup, n, "cgroup.procs")).filter((f) => existsSync(f)) : [])];
  for (const f of files) {
    for (const pidText of read(f).split(/\s+/)) {
      if (!pidText) continue;
      const pid = Number(pidText);
      let r: Record<string, number>;
      try { r = rollup(pid); } catch { continue; }
      pss += r.Pss ?? 0;
      procs++;
      (f.slice(0, f.lastIndexOf("/")).split("/").at(-1)!.startsWith("app-") ? workers : others).push([pid, r]);
    }
  }
  const row: Row = { pssKiB: pss, processes: procs, cgroupBytes: parseInt(read(join(cgroup, "memory.current")), 10) };
  // What the scope is charged for besides what PSS sees (page cache, kernel memory): memory.stat of the scope, hierarchical.
  const STAT = ["anon", "file", "kernel", "slab", "slab_reclaimable", "file_mapped", "file_dirty", "file_writeback", "shmem", "pagetables", "kernel_stack", "sock", "active_file", "inactive_file"];
  const stat: Record<string, number> = {};
  for (const l of read(join(cgroup, "memory.stat")).split("\n")) {
    const [k, v] = l.split(" ");
    if (k && v !== undefined && STAT.includes(k)) stat[k] = parseInt(v, 10);
  }
  row.memoryStatBytes = stat;
  // Per process, anonymous against file-backed: the page cache (file pages charged to the
  // scope) has read as density before, so the rows keep both apart. Workers are the pids in
  // the app-* cgroups (sproutd-cgroup); the host and the fork server (template) sit in host/.
  if (workers.length) {
    const statOf = (key: string) => {
      const v = workers.map(([, r]) => r[key] ?? 0).sort((a, b) => a - b);
      return { median: v[v.length >> 1]!, mean: Math.round(v.reduce((a, b) => a + b, 0) / v.length), min: v[0]!, max: v.at(-1)! };
    };
    const totals: Record<string, number> = {};
    for (const k of ROLLUP) totals[k] = workers.reduce((a, [, r]) => a + (r[k] ?? 0), 0);
    row.workers = { count: workers.length, anonymousKiB: statOf("Anonymous"), privateDirtyKiB: statOf("Private_Dirty"),
      privateCleanKiB: statOf("Private_Clean"), sharedCleanKiB: statOf("Shared_Clean"), sharedDirtyKiB: statOf("Shared_Dirty"),
      totalsKiB: totals };
    const parents: Record<number, number> = {};
    for (const [pid] of others) {
      try { const st = readFileSync(`/proc/${pid}/stat`, "utf8"); parents[pid] = parseInt(st.slice(st.lastIndexOf(")") + 2).split(/\s+/)[1]!, 10); }
      catch { parents[pid] = 0; }
    }
    row.hostProcesses = others.map(([pid, r]) => ({ pid, role: Object.values(parents).includes(parents[pid] ?? 0) ? "fork-server" : "host", ...r }));
  }
  const apps = existsSync(cgroup) ? readdirSync(cgroup).filter((n) => /^app-.*/.test(n)).map((n) => join(cgroup, n, "memory.current")).filter((f) => existsSync(f)) : [];
  if (apps.length) row.appCgroupBytes = apps.map(read).filter((t) => t).map((t) => parseInt(t, 10)).sort((a, b) => a - b);
  if (apps.length) row.hostCgroupBytes = parseInt(read(join(cgroup, "host", "memory.current")), 10);
  row.memoryEvents = Object.fromEntries(read(join(cgroup, "memory.events")).split("\n").filter((l) => l.includes(" ")).map((l) => l.split(" ") as [string, string]));
  if (existsSync(join(cgroup, "memory.peak"))) row.peakBytes = parseInt(read(join(cgroup, "memory.peak")), 10);
  return row;
};

const freePort = (port = 0): Promise<number> => new Promise((done, fail) => {
  const s = createServer();
  s.once("error", fail);
  s.listen(port, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => done(p)); });
});

const warmPageCache = (out: string, workerd: string): { files: number; bytes: number } => {
  // A cached file page is charged to the cgroup that first reads it, and it stays charged
  // there. Unwarmed, the trial scope paid for whichever payload pages were not already
  // cached (about 130 MiB of app modules at n=1000, 2026-10-21), so the result depended on
  // which generation ran before. Reading every payload file here, in the bench's own
  // cgroup, charges them outside the scope; the scope then pays only for what it dirties.
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir).sort()) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p); else if (statSync(p).isFile()) found.push(p);
    }
  };
  walk(out);
  const files = [...found, workerd];
  let size = 0;
  for (const p of files) size += statSync(p).size;
  return { files: files.length, bytes: size };
};

export const pool = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); }
  }));
  return out;
};

const waitExit = async (proc: Bun.Subprocess, ms: number) => { await Promise.race([proc.exited, sleep(ms)]); };

const firstLine = (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader();
  let buf = "";
  return new Promise((done, fail) => {
    (async () => {
      try {
        for (;;) {
          const { value, done: atEnd } = await reader.read();
          if (atEnd) { fail(new Error("stdout closed")); return; }
          buf += new TextDecoder().decode(value);
          const i = buf.indexOf("\n");
          if (i >= 0) { done(buf.slice(0, i)); return; }
        }
      } catch (e) { fail(e); }
    })();
  });
};

const trial = async (out: string, workerd: string, runtime: string, count: number, repeat: number, programs: Program[],
  requests: number, concurrency: number, storeOpt = false): Promise<Row> => {
  let fake: FakeStore | null = null; // the fake gate store of a capture trial (the --store option is storeOpt)
  const warmed = warmPageCache(out, workerd);
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-distinct-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(join(scratch, "state"), { recursive: true });
  const unit = `sb-distinct-${process.pid}-${runtime}-${count}-${repeat}`;
  const command: string[] = [];
  let endpoints: [number, string][] = [];
  let port = 0;
  if (runtime.startsWith("sproutd")) {
    for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(out, "native", name), join(scratch, name));
    for (let i = 0; i < count; i++) {
      symlinkSync(join(out, "native", `app-${i}.so`), join(scratch, `slot-${i}.so`));
      writeFileSync(join(scratch, `secrets-${i}.env`), ""); // the benchmark layout names secrets-N.env; the fork server (#126) refuses a named secrets file that is not a regular file
    }
    command.push(join(out, "native", "native-host"), String(count), "0", scratch, "--dynamic-template", ...(runtime === "sproutd-cgroup" ? ["--cgroup"] : []));
    if (SERVE.includes(runtime)) {
      const lines = [`runtime ${scratch}`, `state ${join(scratch, "state")}`, "port 0", "cgroup on", "path-routing on", `admin ${join(scratch, "admin.sock")}`];
      if (runtime === "sproutd-serve-capture") {
        fake = new FakeStore(join(scratch, "gate.sock"));
        lines.push("owner-lock on", `store-gate ${join(scratch, "gate.sock")}`, "store-shards 1",
          `capture-baseline required epoch 1 since ${SPREAD ? Math.floor(Date.now() / 1000) : 0} spread ${SPREAD}`, "capture-default d1,store,do-sql,gate,group");
      }
      for (let i = 0; i < count; i++) lines.push(`app ${i} ${join(scratch, `slot-${i}.so`)}`);
      writeFileSync(join(scratch, "sproutd.conf"), lines.join("\n") + "\n");
      command.length = 0;
      command.push(join(out, "native", "native-host"), "serve", join(scratch, "sproutd.conf"));
    }
  } else {
    for (let i = 0; i < count; i++) writeFileSync(join(scratch, `worker-${i}.js`), readFileSync(join(out, "workers", `worker-${i}.js`)));
    const services = Array.from({ length: count }, (_, i) =>
      `(name = "app${i}", worker = (modules = [(name = "worker.js", esModule = embed "worker-${i}.js")], compatibilityDate = "2026-09-01", `
      + `bindings = [(name = "BENCH_UPSTREAM", text = "http://127.0.0.1:18081")]))`);
    const bindings = Array.from({ length: count }, (_, i) => `(name = "APP${i}", service = "app${i}")`).join(",");
    writeFileSync(join(scratch, "router.js"), `export default {fetch(r,e){const u=new URL(r.url);const p=u.pathname.split("/");const i=p[1];u.pathname="/"+p.slice(2).join("/");return e["APP"+i].fetch(new Request(u,r));}};`);
    services.push(`(name = "router", worker = (modules = [(name = "router.js", esModule = embed "router.js")], compatibilityDate = "2026-09-01", bindings = [${bindings}]))`);
    let sockets: string;
    if (runtime === "workerd-direct") {
      // Below the ephemeral range so the client's own sockets cannot take them (an ephemeral pick collided at n=76).
      const ports: number[] = [];
      for (let i = 0; i < count; i++) ports.push(await freePort(21000 + i));
      sockets = ports.map((p, i) => `(name = "s${i}", address = "127.0.0.1:${p}", http = (), service = "app${i}")`).join(",");
      endpoints = ports.map((p) => [p, ""] as [number, string]);
    } else {
      port = await freePort();
      sockets = `(name = "http", address = "127.0.0.1:${port}", http = (), service = "router")`;
    }
    writeFileSync(join(scratch, "bench.capnp"), `using Workerd = import "/workerd/workerd.capnp"; const config :Workerd.Config = (services = [${services.join(",")}], sockets = [${sockets}]);`);
    command.push(workerd, "serve", join(scratch, "bench.capnp"));
  }
  const fakeForArm = fake;
  const store = storeOpt;
  const row: Row = { runtime, count, repeat, store, pageCacheWarmed: warmed };
  const stderrFd = openSync(join(scratch, "stderr.log"), "w");
  const proc = Bun.spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", `MemoryMax=${MEMORY_MAX}`, "-p", "MemorySwapMax=0",
    "-p", "CPUQuota=100%", "-p", "TasksMax=4096", ...(CGROUP.includes(runtime) ? ["-p", "Delegate=yes"] : []),
    "taskset", "-c", "1", ...command],
  { cwd: join(scratch, "state"), stdin: "ignore", stdout: "pipe", stderr: stderrFd, detached: true });
  try {
    const started = performance.now();
    if (runtime.startsWith("sproutd")) { port = JSON.parse(await firstLine(proc.stdout!)).port as number; }
    if (runtime !== "workerd-direct") endpoints = Array.from({ length: count }, (_, i) => [port, `/${i}`] as [number, string]);
    while ((await get(endpoints[0]![0], endpoints[0]![1] + "/runtime-app")).status !== 200) {
      if (performance.now() - started > 60000 || proc.exitCode !== null) throw new Error("startup failed: " + readFileSync(join(scratch, "stderr.log"), "utf8").slice(-500));
      await sleep(20);
    }
    let cgroup = join("/sys/fs/cgroup", readFileSync(`/proc/${proc.pid}/cgroup`, "utf8").trim().split("::").at(-1)!.replace(/^\//, ""));
    if (cgroup.endsWith("/host")) cgroup = join(cgroup, ".."); // sproutd-cgroup moved itself into ROOT/host
    if (cgroup.split("/").at(-1) !== unit + ".scope") throw new Error(String(cgroup));
    // Warm every app and prove it is the right, distinct program.
    for (const p of programs.slice(0, count)) {
      const [ep, prefix] = endpoints[p.index]!;
      const s = await get(ep, prefix + "/proof?x=11");
      const ident = (await get(ep, prefix + "/runtime-app")).body;
      if (s.status !== 200 || s.body !== p.expected || ident !== `proof-${p.id}`) throw new Error(`app ${p.index} wrong: ${s.status} ${s.body.slice(0, 80)} ${ident}`);
      if (store && runtime.startsWith("sproutd")) {
        const stored = await get(ep, prefix + `/runtime-store?value=v${p.index}`);
        if (stored.status !== 200 || stored.body !== `v${p.index}`) throw new Error(`app ${p.index} store: ${stored.status} ${stored.body}`);
      }
    }
    row.readyMs = performance.now() - started;
    const idle: Row[] = [];
    for (let i = 0; i < 3; i++) { await sleep(1000); idle.push(sample(cgroup)); }
    row.idle = idle.at(-1);
    // Every request that is not a 200 with the expected body is kept (storage S12d, F4): app, phase, status, the start of the body (or the exception), ms, and when
    // (seconds since the trial's traffic began), so a wrong answer can be told from a failed request and matched with the host's log.
    const bad: Row[] = [];
    const phase = ["serial"];
    let traffic0 = performance.now();
    const one = async (i: number): Promise<{ ok: boolean; ms: number; family: string }> => {
      const p = programs[i]!, [ep, prefix] = endpoints[i]!;
      const r = await get(ep, prefix + "/proof?x=11"), ok = r.status === 200 && r.body === p.expected;
      if (!ok) bad.push({ app: i, id: p.id, phase: phase[0], status: r.status, body: r.body.slice(0, 200), bodyLen: r.body.length,
        expectedLen: p.expected.length, ms: Math.round(r.ms * 10) / 10, atS: Math.round((performance.now() - traffic0) * 1000) / 1000, wall: Math.round(Date.now() / 1000) });
      return { ok, ms: r.ms, family: p.family };
    };
    // Sequential latency: no queueing, so this is per-request compute plus one IPC/HTTP hop.
    const SERIAL_SAMPLES = Number(process.env.SB_SERIAL_SAMPLES ?? "5");
    const serial = new Map<string, number[]>();
    for (let i = 0; i < count; i++) {
      for (let n = 0; n < SERIAL_SAMPLES; n++) {
        const r = await one(i);
        if (!serial.has(r.family)) serial.set(r.family, []);
        serial.get(r.family)!.push(r.ok ? r.ms : Infinity);
      }
    }
    row.familySerialMs = Object.fromEntries([...serial.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([f, v]) => [f, median(v)]));
    const r = rng(repeat * 1000 + count), plan = Array.from({ length: requests }, () => Math.floor(r() * count));
    phase[0] = "load";
    const t = (traffic0 = performance.now());
    const results = await pool(plan, concurrency, one);
    const elapsed = performance.now() - t, lat = results.map((x) => x.ms).sort((a, b) => a - b);
    const families = new Map<string, number[]>();
    for (const x of results) { if (!families.has(x.family)) families.set(x.family, []); families.get(x.family)!.push(x.ms); }
    row.familyMedianMs = Object.fromEntries([...families.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([f, v]) => [f, median(v)]));
    // Tail latency per family and per app under load (alpha 26 p99 review, 2026-11-27): the overall p99 sits in the heaviest family.
    row.familyLatencyMs = Object.fromEntries([...families.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([f, v]) => [f, { n: v.length, p50: pct(v, 0.5), p95: pct(v, 0.95), p99: pct(v, 0.99), max: Math.max(...v) }]));
    const apps = new Map<number, number[]>();
    for (let i = 0; i < plan.length; i++) { const app = plan[i]!; if (!apps.has(app)) apps.set(app, []); apps.get(app)!.push(results[i]!.ms); }
    row.appLatencyMs = Object.fromEntries([...apps.entries()].sort(([a], [b]) => a - b)
      .map(([i, v]) => [String(i), { family: programs[i]!.family, n: v.length, p50: pct(v, 0.5), p99: pct(v, 0.99), max: Math.max(...v) }]));
    row.slowest = results.map((x, i) => ({ app: plan[i]!, family: x.family, ms: x.ms })).sort((a, b) => b.ms - a.ms).slice(0, 30);
    row.throughput = { requests: results.length, concurrency, correct: results.filter((x) => x.ok).length, reqPerSec: results.length / (elapsed / 1000),
      p50ms: lat[lat.length >> 1], p95ms: lat[Math.trunc(lat.length * 0.95)], p99ms: lat[Math.trunc(lat.length * 0.99)] };
    row.afterTraffic = sample(cgroup);
    if (SERVE.includes(runtime)) row.capture = { on: fakeForArm !== null, asks: fakeForArm?.asks ?? 0, ...captureReport(join(scratch, "state")) };
    // Idle reclaim runs after 500 ms of quiet; this is the memory a parked app keeps.
    await sleep(3000);
    row.afterIdle = sample(cgroup);
    if (SERVE.includes(runtime) && SPREAD) {
      // SB_BENCH_SPREAD: the apps' passes are paced over this many seconds; every app is asked once more (a request that uses its KV store) after the spread, so the markers show whether each pass ran on a worker that stayed resident (review 093, N1)
      await sleep((SPREAD + 2) * 1000);
      phase[0] = "post-spread";
      for (let i = 0; i < count; i++) {
        const q = await get(endpoints[i]![0], endpoints[i]![1] + `/runtime-store?value=v${i}`); // a request that uses the app's store: the pass resumes at the next use of a captured file
        if (q.status !== 200 || q.body !== `v${i}`) bad.push({ app: i, phase: phase[0], status: q.status, body: q.body.slice(0, 200), ms: Math.round(q.ms * 10) / 10, atS: Math.round((performance.now() - traffic0) * 1000) / 1000, wall: Math.round(Date.now() / 1000) });
      }
      await sleep(3000);
    }
    if (SERVE.includes(runtime)) row.capture = { on: fakeForArm !== null, asks: fakeForArm?.asks ?? 0, ...captureReport(join(scratch, "state")) };
    if (fakeForArm !== null) row.capture.fakeStore = { maxLeaseGapMs: Math.round(fakeForArm.maxGapMs * 10) / 10, leaseLapses: fakeForArm.lapses, maxReplyMs: Math.round(fakeForArm.maxReplyMs * 10) / 10 };
    row.wrongCount = bad.length;
    row.wrong = bad.slice(0, 200);
    if (SERVE.includes(runtime) && process.env.SB_BENCH_DROP_CACHE) {
      const drop = (paths: string[]) => {
        const { symbols } = dlopen("libc.so.6", { posix_fadvise: { args: [FFIType.i32, FFIType.i64, FFIType.i64, FFIType.i32], returns: FFIType.i32 } });
        for (const p of paths) {
          try { const fd = openSync(p, "r"); symbols.posix_fadvise(fd, 0, 0, 4); closeSync(fd); } catch { /* not there */ }
        }
      };
      const state = join(scratch, "state");
      const walkAll = (dir: string, filter: (p: string) => boolean): string[] => {
        const out: string[] = [];
        const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); try { if (statSync(p).isDirectory()) walk(p); else if (filter(p)) out.push(p); } catch { /* gone */ } } };
        walk(dir);
        return out;
      };
      drop(walkAll(state, (p) => p.includes(".ltx/")));
      await sleep(500); row.dropSpool = sample(cgroup).memoryStatBytes;
      drop(walkAll(state, (p) => !p.includes(".ltx")));
      await sleep(500); row.dropAll = sample(cgroup).memoryStatBytes;
    }
    // The density gate (the archived Porffor upgrade notes) needs every request correct and no OOM kill in
    // the scope: on 2026-10-21 two 1,000-app trials served 5,000/5,000 with a worker
    // OOM-killed at the cap and respawned. memory.events counts for the scope's life.
    const oom = Number(row.afterIdle.memoryEvents.oom_kill ?? 0);
    row.status = row.throughput.correct !== results.length ? "incorrect" : oom ? "oom-killed" : "passed";
  } catch (e) {
    row.status = "error";
    row.error = String(e).slice(0, 1000);
  } finally {
    const keep = process.env.SB_BENCH_KEEP_LOG_DIR; // the host's stderr of a trial that did not pass, or had a wrong request, is kept there
    if (keep && (row.status !== "passed" || row.wrongCount)) {
      try {
        mkdirSync(keep, { recursive: true });
        const log = join(scratch, "stderr.log"), text = existsSync(log) ? readFileSync(log).subarray(-400000) : Buffer.alloc(0);
        const dest = join(keep, `${runtime}-${count}-${repeat}-${process.pid}.stderr.log`);
        writeFileSync(dest, text);
        row.hostLog = dest;
      } catch (e) { row.hostLog = `not kept: ${e}`; }
    }
    try { process.kill(-proc.pid!, "SIGTERM"); await waitExit(proc, 10000); }
    catch { try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* gone */ } }
    Bun.spawnSync(["systemctl", "--user", "stop", unit + ".scope"]);
    fakeForArm?.stop();
    closeSync(stderrFd);
    rmSync(scratch, { recursive: true, force: true });
  }
  return row;
};

const run = async (out: string, workerd: string, result: string, counts: number[], repeats: number, runtimes: string[],
  requests: number, concurrency: number, store = false): Promise<void> => {
  const programs = (JSON.parse(readFileSync(join(out, "programs.json"), "utf8")) as { programs: Program[] }).programs;
  try { Bun.spawnSync(["taskset", "-pc", "0", String(process.pid)]); } catch { /* not Linux */ } // load generator on cpu0, runtime pinned to cpu1
  if (Math.max(...counts) > programs.length) throw new Error(`${Math.max(...counts)} apps but ${programs.length} programs`);
  const trials: [string, number, number][] = [];
  for (const c of counts) for (let r = 0; r < repeats; r++) for (const rt of runtimes) trials.push([rt, c, r]);
  const r = rng(20261018);
  for (let i = trials.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [trials[i], trials[j]] = [trials[j]!, trials[i]!]; }
  const rows: Row[] = [];
  for (const [rt, c, rep] of trials) {
    rows.push(await trial(out, workerd, rt, c, rep, programs, requests, concurrency, store));
    const x = rows.at(-1)!;
    console.log(rt, c, rep, x.status, x.idle?.pssKiB ?? "None", Math.round(x.throughput?.reqPerSec ?? 0), x.error ?? "", "wrong", x.wrongCount ?? "-");
    writeFileSync(result, JSON.stringify({ host: { sysname: "Linux", nodename: hostname(), release: release(), version: version(), machine: machine() },
      workerd: Bun.spawnSync([workerd, "--version"], { stdout: "pipe" }).stdout.toString().trim(),
      limits: `MemoryMax=${MEMORY_MAX} MemorySwapMax=0 CPUQuota=100% taskset cpu1; client on remaining CPU`, runs: rows }, null, 2));
  }
  for (const c of counts) {
    for (const rt of runtimes) {
      const ok = rows.filter((x) => x.runtime === rt && x.count === c && x.status === "passed");
      if (!ok.length) continue;
      console.log(`${rt} n=${c} trials=${ok.length} idle PSS MiB median ${(median(ok.map((x) => x.idle.pssKiB)) / 1024).toFixed(2)} req/s median ${median(ok.map((x) => x.throughput.reqPerSec)).toFixed(0)}`);
      for (const f of Object.keys(ok[0]!.familyMedianMs)) {
        console.log(`  ${f}: median ms ${median(ok.map((x) => x.familyMedianMs[f])).toFixed(2)} serial ${median(ok.map((x) => x.familySerialMs[f])).toFixed(2)}`);
      }
    }
  }
  process.exit(rows.every((x) => x.status === "passed") ? 0 : 1);
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (k: string, d: string): string => { const i = args.indexOf(k); return i < 0 ? d : args[i + 1]!; };
  if (args[0] === "prepare") {
    prepare(resolve(args[1] ?? ""), resolve(args[2] ?? ""));
  } else {
    const a = args.slice(1);
    MEMORY_MAX = opt("--memory-max", MEMORY_MAX_DEFAULT);
    await run(resolve(a[0] ?? ""), resolve(a[1] ?? ""), resolve(a[2] ?? ""), opt("--counts", "50,76").split(",").map(Number),
      Number(opt("--repeats", "3")), opt("--runtimes", "sproutd,workerd-direct").split(","),
      Number(opt("--requests", "5000")), Number(opt("--concurrency", "32")), opt("--store", "0") === "1");
  }
}
