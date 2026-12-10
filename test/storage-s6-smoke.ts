// Storage stage S6 (design 029), the HOST ROLE against the REAL native host: the admin socket, the `S shard 0|1` lease lines and the worker's
// suspend and resume as src/native-host.cpp does them, with the stand-in runtime test/fixtures/s6-module.c, a TS fake of the STORE's side of the
// controller contract (029-s6-contract.md section 1: `C name`, `S`, `L`, `T` lines, the promotion hold that keeps `S shard 1` from the host until
// `A shard term`, `Z`) and the real `sproutd-hostrole run` in between. Until this ran, the host role had only met the store's fake-host example,
// which copies the host's reply formats from the C++ source.
//   bun test/storage-s6-smoke.ts NATIVE_HOST_DIR HOSTROLE_BIN       (Linux; native-host and proof/s6-module.so from
//                                                                    bun build/host-smoke-build.ts DIR s6-module; HOSTROLE_BIN is
//                                                                    the store crate: cargo build --release --bin sproutd-hostrole)
//   env: S6_SETTLE_MS (hostrole settle_ms, default 1000; only used for a worker whose pid `list` does not show), S6_KEEP=1 keeps the scratch directory
//   Needs the host's check() to stop a suspended app's worker once its last request is answered (see the A section); a host without it fails the
//   busy-worker checks and the host role then refuses to reseed (worker_wait_ms, 10 s here) instead of writing under a live worker.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const hostroleBin = resolve(process.argv[3] ?? "");
const fixture = join(dir, "proof/s6-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture) || !existsSync(hostroleBin)) {
  console.error("usage: bun test/storage-s6-smoke.ts NATIVE_HOST_DIR HOSTROLE_BIN (native-host and proof/s6-module.so in the dir)");
  process.exit(2);
}
const SETTLE_MS = Number(process.env.S6_SETTLE_MS ?? 1000);
const checks: { check: string; ok: boolean }[] = [];
const metrics: Record<string, unknown> = {};
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " " + detail.slice(0, 500)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const pending = (p: Promise<unknown>, ms = 400) => Promise.race([p.then(() => false), sleep(ms).then(() => true)]);
async function until(f: () => boolean | Promise<boolean>, ms: number, step = 10): Promise<number> {
  const t = now();
  while (now() - t < ms) {
    if (await f()) return now() - t;
    await sleep(step);
  }
  return -1;
}

// The shard of an app is the store's and the host role's function (shard by account: src/shard.h, the store's src/scan.rs). This smoke has no copy
// of it: it takes tagged ids (`smoke_<12 hex digits>`, the shape of a Cloud app id) and their shards, for 4 shards, from the vectors the store's
// tests generate (test/fixtures/shard-vectors.txt, checked against the real function by Rust, C++ and TypeScript).
const SHARDS = 4;
const SMOKE_IDS: [string, number][] = readFileSync(new URL("./fixtures/shard-vectors.txt", import.meta.url), "utf8")
  .split("\n")
  .filter((l) => /^smoke_[0-9a-f]{12}\t4\t\d+$/.test(l))
  .map((l) => l.split("\t") as [string, string, string])
  .map(([id, , shard]) => [id, Number(shard)]);
if (SMOKE_IDS.length < 8) throw new Error("test/fixtures/shard-vectors.txt has no smoke_ ids for 4 shards");
function shardOf(app: string): number {
  const e = SMOKE_IDS.find(([id]) => id === app);
  if (!e) throw new Error(`${app} is not one of the smoke ids of test/fixtures/shard-vectors.txt`);
  return e[1];
}
const appOf = (shard: number, n = 0) => {
  const id = SMOKE_IDS.filter(([, s]) => s === shard)[n]?.[0];
  if (!id) throw new Error(`no smoke id number ${n} for shard ${shard}`);
  return id;
};
const bytes = (n: number, seed: number) => {
  const b = Buffer.alloc(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
};
const alive = (pid: number) => {
  try {
    return !/^\d+ \(.*\) [ZX]/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const readOr = (p: string) => (existsSync(p) ? readFileSync(p) : null);

// ---- the fake store (the STORE's side of contract section 1) ---------------------------------------------------------------------------------
interface Shard {
  leading: boolean;
  term: number;
  lease: boolean;
  answered: number | null;
}
class FakeStore {
  shards: Shard[] = Array.from({ length: SHARDS }, () => ({ leading: false, term: 0, lease: false, answered: null }));
  /** `host` S lines override (no controller involved): used to wake a worker before the host role exists. */
  rawHost: (0 | 1)[] | null = null;
  /** B lines: "auto" answers D at once (when the shard is served), "hold" waits for release(). */
  mode: "auto" | "hold" = "auto";
  /** How long the store sits on an `A` before it counts it (to look at the files and the host in between). */
  holdAms = 0;
  followOnZ = true;
  received: string[] = [];
  /** [ms since start, event] */
  events: [number, string][] = [];
  asks: [string, number][] = [];
  private t0 = now();
  private conns: { s: net.Socket; ctl: boolean; first: boolean }[] = [];
  private ctl: net.Socket | null = null;
  private server?: net.Server;
  private timer?: ReturnType<typeof setInterval>;
  private firstL = new Map<string, number>();
  constructor(public path: string) {}
  private ev(e: string) {
    this.events.push([now() - this.t0, e]);
  }
  at(e: string) {
    return this.events.find((x) => x[1] === e)?.[0];
  }
  listen() {
    this.server = net.createServer((s) => {
      const c = { s, ctl: false, first: true };
      this.conns.push(c);
      s.write("H 1\n");
      let buf = "";
      s.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          this.line(c, line);
        }
      });
      s.on("close", () => {
        if (this.ctl === s) this.ctl = null;
        this.conns = this.conns.filter((x) => x !== c);
      });
      s.on("error", () => {});
    });
    this.server.listen(this.path);
    this.timer = setInterval(() => this.tick(), 100);
  }
  private line(c: { s: net.Socket; ctl: boolean; first: boolean }, line: string) {
    if (c.first) {
      c.first = false;
      if (line.startsWith("C ")) {
        c.ctl = true;
        this.ctl?.destroy();
        this.ctl = c.s;
        this.received.push(line);
        this.ev("C");
        return;
      }
    }
    const w = line.split(" ");
    if (!c.ctl) {
      if (w[0] !== "B") return;
      const [, app, pos] = w;
      this.asks.push([app, Number(pos)]);
      this.ev(`B ${app} ${pos}`);
      if (this.mode === "auto") this.answer(c.s, app, pos);
      return;
    }
    this.received.push(line);
    if (w[0] === "A") {
      const sh = Number(w[1]);
      const term = Number(w[2]);
      this.ev(`A ${sh} ${term}`);
      const apply = () => {
        const s = this.shards[sh];
        if (s.leading && s.term === term) s.answered = term;
      };
      if (this.holdAms > 0) setTimeout(apply, this.holdAms);
      else apply();
    } else if (w[0] === "Z" && w[1] === "*") {
      this.ev("Z *");
      const n = this.shards.filter((s) => s.leading).length;
      c.s.write(`Z ok ${n}\n`);
      if (this.followOnZ) for (const s of this.shards) if (s.leading) Object.assign(s, { leading: false, lease: false, answered: null });
    }
  }
  private serving(sh: number) {
    const s = this.shards[sh];
    return s.leading && s.lease && s.answered === s.term;
  }
  private answer(s: net.Socket, app: string, pos: string | number) {
    s.write(this.serving(shardOf(app)) ? `D ${app} ${pos}\n` : `F ${app} ${pos} deposed\n`);
  }
  /** Answer durable for the highest position asked of app so far. */
  release(app: string) {
    const pos = Math.max(0, ...this.asks.filter((a) => a[0] === app).map((a) => a[1]));
    for (const c of this.conns) if (!c.ctl) this.answer(c.s, app, pos);
  }
  private tick() {
    let toCtl = "";
    let toHost = "";
    this.shards.forEach((s, i) => {
      toCtl += `S ${i} ${s.lease ? 1 : 0}\nT ${i} ${s.leading ? "leader" : "follower"} ${s.term} ${s.leading ? "me" : "-"}\n`;
      if (s.leading && s.lease && s.answered !== s.term) {
        toCtl += `L ${i} ${s.term} 1\n`;
        if (!this.firstL.has(`${i}/${s.term}`)) {
          this.firstL.set(`${i}/${s.term}`, now());
          this.ev(`L ${i} ${s.term}`);
        }
      }
      const serve = this.rawHost ? this.rawHost[i] : this.serving(i) ? 1 : 0;
      toHost += `S ${i} ${serve}\n`;
      if (serve && !this.events.some((e) => e[1] === `hostS1 ${i} ${s.term} ${this.rawHost ? "raw" : ""}`)) this.ev(`hostS1 ${i} ${s.term} ${this.rawHost ? "raw" : ""}`);
    });
    this.ctl?.write(toCtl);
    for (const c of this.conns) if (!c.ctl && !c.first) c.s.write(toHost);
    for (const c of this.conns) if (!c.ctl && c.first) c.s.write(toHost); // a host never says anything first: it is told at once
  }
  lead(shard: number, term: number) {
    this.shards[shard] = { leading: true, term, lease: true, answered: null };
  }
  follow(shard: number, term: number) {
    this.shards[shard] = { leading: false, term, lease: false, answered: null };
  }
  lease(shard: number, on: boolean) {
    this.shards[shard].lease = on;
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    for (const c of this.conns) c.s.destroy();
    this.server?.close();
    rmSync(this.path, { force: true });
  }
}

// ---- the real native host ----------------------------------------------------------------------------------------------------------------------
interface Daemon {
  port: number;
  pid: number;
  scratch: string;
  state: string;
  adminSock: string;
  get(app: string, path: string): Promise<{ status: number; text: string; ms: number }>;
  admin(line: string): Promise<string>;
  list(): Promise<Map<string, string>>;
  stop(): Promise<void>;
  log(): string;
}
const root = join(process.env.TMPDIR ?? "/tmp", `sb-s6-${process.pid}`);
const kids: { kill(): void }[] = [];
async function startHost(label: string, apps: string[], store: FakeStore): Promise<Daemon> {
  const scratch = join(root, label);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  symlinkSync(fixture, join(scratch, "module-a.so"));
  for (const id of apps) writeFileSync(join(scratch, `${id}.so`), "");
  writeFileSync(
    join(scratch, "sproutd.conf"),
    [
      "runtime .",
      "state apps",
      "port 0",
      "path-routing on",
      "admin admin.sock",
      "owner-lock on",
      `store-gate ${store.path}`,
      `store-shards ${SHARDS}`,
      "store-gate-fail-ms 5000",
      ...apps.flatMap((id) => [`app ${id} ${id}.so`, `capture-scope ${id} d1,gate`]),
      "",
    ].join("\n"),
  );
  const host = Bun.spawn([join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
  kids.push({ kill: () => host.kill() });
  let stderr = "";
  new Response(host.stderr).text().then((t) => (stderr = t));
  const first = await Promise.race([host.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())), sleep(15000).then(() => "")]);
  if (!first.startsWith("{")) {
    host.kill();
    throw new Error("the host did not start: " + stderr.slice(0, 400));
  }
  const port = JSON.parse(first.split("\n")[0]).port as number;
  const adminSock = join(scratch, "admin.sock");
  const admin = (line: string) =>
    new Promise<string>((done) => {
      const s = net.connect(adminSock);
      let data = "";
      s.on("data", (d) => (data += d)).on("end", () => done(data.trim())).on("error", (e) => done(String(e)));
      s.end(line + "\n");
    });
  return {
    port,
    pid: host.pid,
    scratch,
    state: join(scratch, "apps"),
    adminSock,
    get: async (app, path) => {
      const t = now();
      const r = await fetch(`http://127.0.0.1:${port}/${app}${path}`).catch((e) => new Response(String(e), { status: 599 }));
      return { status: r.status, text: (await r.text()).trim(), ms: now() - t };
    },
    admin,
    async list() {
      const m = new Map<string, string>();
      for (const l of (await admin("list")).split("\n")) {
        const w = l.split(" ");
        if (w[0] === "app") m.set(w[1], w[2]);
      }
      return m;
    },
    async stop() {
      host.kill();
      await host.exited;
    },
    log: () => stderr,
  };
}
const pidOf = (state: string | undefined) => (state?.startsWith("pid:") ? Number(state.slice(4)) : 0);

async function cleanup() {
  for (const k of kids) k.kill();
  if (!process.env.S6_KEEP) rmSync(root, { recursive: true, force: true });
}
mkdirSync(root, { recursive: true });
process.on("exit", () => {
  for (const k of kids) k.kill();
});

// ============================================================================================================================================
// A. What the host does on `suspend` and `resume`, by itself (no host role): how fast a worker stops, what `list` shows, what a busy one does.
// ============================================================================================================================================
{
  const store = new FakeStore(join(root, "a-store.sock"));
  store.rawHost = [1, 1, 1, 1];
  store.listen();
  const app = appOf(1);
  const d = await startHost("a-host", [app], store);
  mkdirSync(join(d.state, app, "d1"), { recursive: true });
  await sleep(700);
  const idle: number[] = [];
  let listShows = "";
  for (let i = 0; i < 5; i++) {
    const pid = Number((await d.get(app, "/pid")).text.split(" ")[1]);
    const st = (await d.list()).get(app);
    if (i === 0) check("A: an awake app is listed as pid:N and N is the worker answering (/pid)", pidOf(st) === pid && alive(pid), `${st} vs ${pid}`);
    const t = now();
    const reply = await d.admin(`suspend ${app}`);
    const tReply = now() - t;
    const ms = await until(() => !alive(pid), 5000, 1);
    idle.push(ms);
    if (i === 0) {
      listShows = [...(await d.list()).values()][0] ?? "";
      check("A: `suspend` answers `ok suspended ID` and `list` says `suspended` (no worker pid in it)", reply === `ok suspended ${app}` && listShows === "suspended", `${reply} / ${listShows}`);
      metrics.suspend_reply_ms = Math.round(tReply * 10) / 10;
    }
    const r = await d.admin(`resume ${app}`);
    const after = (await d.list()).get(app);
    if (i === 0) check("A: `resume` answers `ok resumed ID` and the app is `asleep` (no worker until a request: a request starts a worker)", r === `ok resumed ${app}` && after === "asleep", `${r} / ${after}`);
  }
  check("A: an idle worker is gone after `suspend` (/proc, zombies counted as gone)", idle.every((x) => x >= 0), JSON.stringify(idle));
  metrics.worker_stop_ms_idle = idle.map((x) => Math.round(x * 10) / 10);
  const resumed = await d.get(app, "/pid");
  const pid2 = Number(resumed.text.split(" ")[1]);
  check("A: after `resume` the first request starts a new worker (new pid)", resumed.status === 200 && pid2 > 0 && alive(pid2) && !idle.some((x) => x < 0), resumed.text);

  // a busy worker: a request in flight when `suspend` arrives
  const busyRuns: { stopMs: number; reqMs: number; lateWrite: boolean; reqStatus: number }[] = [];
  for (let i = 0; i < 2; i++) {
    const pid = Number((await d.get(app, "/pid")).text.split(" ")[1]);
    const file = join(d.state, app, "d1/main.sqlite");
    const before = readOr(file)?.length ?? 0;
    const t = now();
    const slow = d.get(app, "/slow?ms=1500");
    await sleep(300);
    await d.admin(`suspend ${app}`);
    const afterSuspend = (await d.list()).get(app);
    if (i === 0) check("A: `list` says `suspended` at once while a request is still in flight (the worker is alive: the race settle_ms is for)", afterSuspend === "suspended" && alive(pid), `${afterSuspend} alive=${alive(pid)}`);
    const sr = await slow;
    const reqMs = now() - t;
    const lateWrite = (readOr(file)?.length ?? 0) > before;
    const stopMs = await until(() => !alive(pid), 8000, 5);
    busyRuns.push({ stopMs, reqMs: Math.round(reqMs), lateWrite, reqStatus: sr.status });
    await d.admin(`resume ${app}`);
    if (stopMs < 0) {
      // the worker lives on: end it by a deploy-free means so the next round starts clean (a request after resume reuses it)
    }
  }
  metrics.busy_suspend = busyRuns.map((r) => ({ ...r, stopMs: r.stopMs < 0 ? "never (waited 8 s after the request ended)" : Math.round(r.stopMs) }));
  check("A: the in-flight request of a suspended app is still answered (200) and its write lands: nothing stops it halfway", busyRuns.every((r) => r.reqStatus === 200 && r.lateWrite), JSON.stringify(busyRuns));
  check(
    "A: a busy worker stops once its in-flight request is answered (the comment on `suspend` in native-host.cpp: within 1 s of the answer)",
    busyRuns.every((r) => r.stopMs >= 0 && r.stopMs < 1000),
    JSON.stringify(busyRuns),
  );
  store.stop();
  await d.stop();
}

// ============================================================================================================================================
// B. The host role between the fake store and the real host.
// ============================================================================================================================================
const store = new FakeStore(join(root, "store.sock"));
store.rawHost = [1, 1, 1, 1];
store.listen();
const appA = appOf(1); // shard 1: the app that gets led
const appB = appOf(2); // shard 2: never led here
const d = await startHost("host", [appA, appB], store);
const live = (a: string, f = "d1/main.sqlite") => join(d.state, a, f);
const replica = join(root, "replica");
const spool = (a: string) => join(d.state, `${a}.ltx`);
for (const a of [appA, appB]) mkdirSync(join(d.state, a, "d1"), { recursive: true });
await sleep(700);

// the workers are awake (served raw, no controller yet)
const w0 = Number((await d.get(appA, "/pid")).text.split(" ")[1]);
const wB0 = Number((await d.get(appB, "/pid")).text.split(" ")[1]);
check("B: before the host role exists both apps' workers run", w0 > 0 && wB0 > 0 && alive(w0) && alive(wB0));
store.rawHost = null;
await sleep(300);

// files: the live ones are a deposed leader's; the replica is what was acknowledged
const DEPOSED = bytes(70_000, 1);
const REPLICA = bytes(90_000, 2);
const B_LIVE = bytes(30_000, 3);
const B_REPLICA = bytes(31_000, 4);
writeFileSync(live(appA), DEPOSED);
writeFileSync(live(appA, "d1/extra.sqlite"), bytes(5_000, 5)); // a live database the replica does not have: an unacknowledged commit
writeFileSync(live(appA, "other.txt"), "not a database: left alone");
// The reseed removes a live file only in an app that has the baseline marker (cloud #242, N3; storage S12 makes the runtime and the host write it): this app's baseline pass finished.
// Review 093 R1: it counts only when it names the epoch of the host's capture.conf (hostrole.json capture_conf; a host role from before S12c has no such key and needs the line below dropped).
writeFileSync(join(root, "capture.conf"), "owner-lock on\ncapture-baseline required epoch 3 since 0 spread 0\n");
writeFileSync(join(d.state, appA, ".capture-baseline"), "capture-baseline 2\nscope d1,store,do-sql\nepoch 3\n");
// capture saw extra.sqlite (its spool has a directory: M5), and never saw unseen.sqlite (no worker opened it): the reseed removes the first and leaves the second alone
mkdirSync(join(spool(appA), "d1/extra/epoch-000001"), { recursive: true });
writeFileSync(live(appA, "d1/unseen.sqlite"), bytes(4_000, 6));
mkdirSync(join(spool(appA), "d1/main/epoch-000001"), { recursive: true });
writeFileSync(join(spool(appA), "d1/main/epoch-000001/stale.ltx"), "stale spool file");
writeFileSync(live(appB), B_LIVE);
mkdirSync(join(replica, appA, "d1"), { recursive: true });
mkdirSync(join(replica, appB, "d1"), { recursive: true });
writeFileSync(join(replica, appA, "d1/main.sqlite"), REPLICA);
writeFileSync(join(replica, appB, "d1/main.sqlite"), B_REPLICA);

// the host role
const cfgPath = join(root, "hostrole.json");
const statusPath = join(root, "status.json");
const cfg = {
  host_id: 1,
  shards: SHARDS,
  gate_socket: store.path,
  admin_socket: d.adminSock,
  state_root: d.state,
  capture_conf: join(root, "capture.conf"),
  replica_root: replica,
  state_file: join(root, "hostrole-state.json"),
  status_file: statusPath,
  control_socket: join(root, "control.sock"),
  cache_dir: join(root, "cache"),
  settle_ms: SETTLE_MS,
  worker_wait_ms: 10_000,
  catalog: false,
  intervals: { status_s: 1, drain_wait_s: 10 },
  store: { config_path: join(root, "store.json"), dir: join(root, "log") },
};
writeFileSync(cfgPath, JSON.stringify(cfg));
const hr = Bun.spawn([hostroleBin, "run", "--config", cfgPath], { stdout: "ignore", stderr: "pipe" });
kids.push({ kill: () => hr.kill() });
let hrLog = "";
new Response(hr.stderr).text().then((t) => (hrLog = t));
const connected = await until(() => store.received.some((l) => l === "C hostrole"), 10_000, 20);
check("B: the host role connects as the controller (`C hostrole` after `H 1`)", connected >= 0, store.received.join("|"));

// 1. at start the apps are suspended and the workers are gone
const tSusp = await until(async () => (await d.list()).get(appA) === "suspended" && (await d.list()).get(appB) === "suspended", 10_000, 5);
check("B: at start the host role suspends the apps it manages (`list` says suspended)", tSusp >= 0, JSON.stringify([...(await d.list())]));
const tGone = await until(() => !alive(w0) && !alive(wB0), 5000, 5);
check("B: and their workers are gone (pids stopped)", tGone >= 0, `${alive(w0)} ${alive(wB0)}`);
metrics.start_suspend_ms = Math.round(tSusp);
const early = await d.get(appA, "/write");
check("B: before the promotion a request for the app is answered 503 and not run", early.status === 503, JSON.stringify(early));

// 2. L: reseed, resume, A, and only then does the host serve
store.holdAms = 800;
const tL = now();
store.lead(1, 1);
const gotA = await until(() => store.received.includes("A 1 1"), 15_000, 5);
const tAfter = gotA >= 0 ? now() - tL : -1;
check("B: `L` makes the host role answer `A 1 1`", gotA >= 0, hrLog.slice(-600));
metrics.L_to_A_ms = Math.round(tAfter);
// the store sits on the A: this is what the world looks like between A and `S 1`
const liveNow = readOr(live(appA));
check("B: at the time of `A` the live file equals the replica byte for byte", !!liveNow && liveNow.equals(REPLICA), `${liveNow?.length} bytes`);
check("B: a live database the replica lacks is deleted", !existsSync(live(appA, "d1/extra.sqlite")));
check("B: a live database no worker opened since capture was turned on is left alone (M5)", existsSync(live(appA, "d1/unseen.sqlite")));
check("B: files that are not databases are left alone", readOr(live(appA, "other.txt"))?.toString() === "not a database: left alone");
check("B: the stale spool of the deposed leader is gone", !existsSync(join(spool(appA), "d1/main/epoch-000001/stale.ltx")));
const listMid = await d.list();
check("B: the app is resumed (`asleep`, not `suspended`) when `A` is sent; no worker is running yet", listMid.get(appA) === "asleep" && pidOf(listMid.get(appA)) === 0, JSON.stringify([...listMid]));
const mid = await d.get(appA, "/write");
check("B: the host still answers 503 (`S 1` has not reached it: the promotion hold)", mid.status === 503 && !store.events.some((e) => e[1].startsWith("hostS1 1 1")), JSON.stringify([mid, store.events.filter((e) => e[1].startsWith("hostS1"))]));
check("B: the shard the host does not lead stays suspended and its files untouched", listMid.get(appB) === "suspended" && readOr(live(appB))?.equals(B_LIVE) === true);
await sleep(1000); // the store counts the A now; the host is told `S 1 1`
const tS1 = store.at("hostS1 1 1 ");
const tA = store.at("A 1 1");
check("B: `S 1 1` reached the host after `A` and not before", tS1 !== undefined && tA !== undefined && tS1 >= tA, `${tS1} ${tA}`);
const serving = await d.get(appA, "/pid");
check("B: after `S 1 1` the app is served and a new worker answers (resume starts none by itself: the first request does)", serving.status === 200 && Number(serving.text.split(" ")[1]) > 0 && Number(serving.text.split(" ")[1]) !== w0, JSON.stringify(serving));
const w1 = Number(serving.text.split(" ")[1]);
check("B: the app of another shard is still 503", (await d.get(appB, "/pid")).status === 503);
// the status file
await sleep(1200);
let status: any = {};
try {
  status = JSON.parse(readFileSync(statusPath, "utf8"));
} catch {}
check("B: the status file says serving for shard 1, term 1, with the reseed's numbers", status.shards?.[1]?.state === "serving" && status.shards[1].served_term === 1 && status.shards[1].reseed?.bytes > 0, JSON.stringify(status.shards?.[1]));
metrics.reseed_ms = status.shards?.[1]?.reseed?.ms;
metrics.reseed = status.shards?.[1]?.reseed;

// 3. a write is held until D
store.mode = "hold";
const wr = d.get(appA, "/write");
check("B: a write is held while the store has not answered `D`", await pending(wr, 500));
check("B: the store was asked (`B app pos`) by the real host", store.asks.some((a) => a[0] === appA && a[1] === 1), JSON.stringify(store.asks));
const tRel = now();
store.release(appA);
const wres = await wr;
metrics.hold_release_to_reply_ms = Math.round((now() - tRel) * 10) / 10;
check("B: it completes after `D`", wres.status === 200 && wres.text === "w 1", JSON.stringify(wres));
store.mode = "auto";
const wnow = await d.get(appA, "/touch");
check("B: the worker can write its live file after the reseed (the live file grew by its own 8 bytes)", wnow.status === 200 && readOr(live(appA))!.length === REPLICA.length + 8, JSON.stringify(wnow));

// 4. lease loss and back, same term: suspended, then resumed, `A` again, no reseed
const afterTouch = readOr(live(appA))!;
store.lease(1, false);
const tLost = await until(async () => (await d.list()).get(appA) === "suspended", 5000, 10);
check("B: `S 1 0` (lease lost) suspends the app", tLost >= 0, JSON.stringify([...(await d.list())]));
const gone1 = await until(() => !alive(w1), 5000, 5);
check("B: and the worker stops", gone1 >= 0);
metrics.lease_loss_to_suspended_ms = Math.round(tLost);
check("B: the lease loss touches no file", readOr(live(appA))!.equals(afterTouch));
const aBefore = store.received.filter((l) => l === "A 1 1").length;
store.lease(1, true);
const back = await until(async () => store.received.filter((l) => l === "A 1 1").length > aBefore && (await d.get(appA, "/pid")).status === 200, 8000, 50);
check("B: the lease back for the same term: resumed, `A` again, served, no reseed (the worker's bytes are still there)", back >= 0 && readOr(live(appA))!.equals(afterTouch), `${back} ${readOr(live(appA))?.length}`);

// 5. demotion
const w2 = Number((await d.get(appA, "/pid")).text.split(" ")[1]);
store.follow(1, 2);
const tDem = await until(async () => (await d.list()).get(appA) === "suspended", 5000, 10);
check("B: `T 1 follower 2 -` and `S 1 0` suspend the app (demotion)", tDem >= 0, JSON.stringify([...(await d.list())]));
check("B: the demoted host's worker stops and nothing is served", (await until(() => !alive(w2), 5000, 5)) >= 0 && (await d.get(appA, "/pid")).status === 503);
check("B: demotion touches no file", readOr(live(appA))!.equals(afterTouch));

// 6. a request still in flight when this host is demoted, and then promoted again at once: the race settle_ms is for
store.holdAms = 0;
store.lead(1, 3);
await until(() => store.received.includes("A 1 3"), 15_000, 20);
await sleep(300);
check("B: a new term (3): reseeded again from the replica, served again", readOr(live(appA))!.equals(REPLICA) && (await d.get(appA, "/pid")).status === 200);
const w3 = Number((await d.get(appA, "/pid")).text.split(" ")[1]);
const slow = d.get(appA, "/slow?ms=1500"); // in flight, will write its live file when it ends
await sleep(300);
store.follow(1, 4); // demoted with a request in flight
await until(async () => (await d.list()).get(appA) === "suspended", 5000, 10);
await sleep(200);
store.lead(1, 5); // promoted again at once: the worker of term 3 is still sleeping in its request
const tLead5 = now();
const tA5 = await until(() => store.received.includes("A 1 5"), 20_000, 10);
metrics.race_L_to_A_ms = Math.round(now() - tLead5);
const afterA5 = readOr(live(appA))!;
await slow;
await sleep(500);
const finalBytes = readOr(live(appA))!;
check("B: the reseed of term 5 holds (replica bytes at `A`)", tA5 >= 0 && afterA5.equals(REPLICA), `${afterA5.length}`);
check("B: no worker wrote the live file after the reseed (the request of term 3 ended after it: settle_ms = " + SETTLE_MS + ")", finalBytes.equals(REPLICA), `${finalBytes.length} bytes, replica ${REPLICA.length}`);
metrics.race_worker_alive_after_A5 = alive(w3);
check("B: the worker of term 3 is gone by then (the promotion waited for it, not for a fixed time)", !alive(w3), String(w3));

// 7. drain: Z *, wait for the follower turn, suspend
await d.get(appA, "/pid");
const drainOut = Bun.spawn([hostroleBin, "drain", "--config", cfgPath], { stdout: "pipe", stderr: "pipe" });
const dout = (await new Response(drainOut.stdout).text()).trim();
check("B: `sproutd-hostrole drain` sends `Z *` and reports what it led", store.received.includes("Z *") && /^ok drained led=\[1\]/.test(dout), dout + " | " + store.received.slice(-3).join("|"));
const sA = await until(async () => (await d.list()).get(appA) === "suspended", 5000, 10);
check("B: after the drain the app is suspended and the host is not served", sA >= 0 && (await d.get(appA, "/pid")).status === 503);

// result
hr.kill();
store.stop();
await d.stop();
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ settle_ms: SETTLE_MS, metrics }, null, 1));
if (passed !== checks.length) console.log("--- hostrole stderr (tail)\n" + hrLog.split("\n").slice(-25).join("\n") + "\n--- host stderr (tail)\n" + d.log().split("\n").slice(-15).join("\n"));
console.log(JSON.stringify({ passed, total: checks.length }));
await cleanup();
process.exit(passed === checks.length ? 0 : 1);
