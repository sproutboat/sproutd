// Storage stage S3, host side (design 029 section 3.2): the acknowledgement gate against a stand-in runtime (test/fixtures/gate-module.c)
// and a fake store on the gate socket. What the host does with a frame that carries a commit position: holds it until the store says
// durable, releases everything up to the confirmed position in order, fails it after the deadline or on the store's word, lets
// allowUnconfirmed and reads that committed nothing through, tells the worker what is confirmed, reconnects, and does nothing at
// all for an app without the `gate` flag.
// A hostile gated worker (raw frames on the frame socket, stamped as it pleases) cannot grow the frontend without limit and
// cannot take the frontend or the store connection down by a frame that fails when it is released (G1, G2, G3 at the end).
//   bun test/storage-s3-smoke.ts NATIVE_HOST_DIR       (Linux; native-host and proof/gate-module.so, from
//                                                       bun build/host-smoke-build.ts DIR storage-module gate-module gate-module-nobase)
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/gate-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/storage-s3-smoke.ts NATIVE_HOST_DIR (with native-host and proof/gate-module.so)");
  process.exit(2);
}
const checks: { check: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " " + detail.slice(0, 400)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The fake store: speaks the gate protocol on a unix socket. mode "auto" answers durable after delayMs, "hold" records and waits for
// release(), "fail:WHY" answers F, "silent" never answers.
class FakeStore {
  asks: [string, number][] = [];
  /** How many times the host connected (each connection starts with H 1; the host connects again only after the connection was lost). */
  connections = 0;
  mode = "auto";
  delayMs = 0;
  /** Lines sent right after H 1 (the read lease of storage S4: `S shard 1|0`). */
  leaseInit = "";
  /** Say leaseInit again every 500 ms, as the real store does every second: an `S 1` with no deadline is good for 2 s only. */
  keepLease = false;
  private socks: net.Socket[] = [];
  private server?: net.Server;
  constructor(public path: string) {}
  listen() {
    this.server = net.createServer((s) => {
      this.socks.push(s);
      this.connections++;
      s.write("H 1\n" + this.leaseInit);
      if (this.keepLease && this.leaseInit) {
        const timer = setInterval(() => s.writable && s.write(this.leaseInit), 500);
        s.on("close", () => clearInterval(timer));
      }
      let buf = "";
      s.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const [cmd, app, pos] = buf.slice(0, i).split(" ");
          buf = buf.slice(i + 1);
          if (cmd !== "B") continue;
          this.asks.push([app, Number(pos)]);
          if (this.mode === "auto") setTimeout(() => s.write(`D ${app} ${pos}\n`), this.delayMs);
          else if (this.mode.startsWith("fail:")) s.write(`F ${app} ${pos} ${this.mode.slice(5)}\n`);
        }
      });
      s.on("error", () => {});
    });
    this.server.listen(this.path);
  }
  /** The read lease of a shard changes (storage S4). */
  lease(shard: number, v: number) {
    for (const s of this.socks) s.write(`S ${shard} ${v}\n`);
  }
  /** Answer durable for the highest position asked of app so far (what the real store does once it has them on two replicas). */
  release(app: string) {
    const pos = Math.max(0, ...this.asks.filter((a) => a[0] === app).map((a) => a[1]));
    for (const s of this.socks) s.write(`D ${app} ${pos}\n`);
  }
  stop() {
    for (const s of this.socks) s.destroy();
    this.server?.close();
    rmSync(this.path, { force: true });
  }
}

interface Daemon {
  port: number;
  /** The frontend's pid, and whether it is still running. */
  pid: number;
  alive(): boolean;
  /** The directory that holds each app's state (STATE/ID). */
  state: string;
  get(app: string, path: string): Promise<{ status: number; text: string; ms: number }>;
  admin(line: string): Promise<string>;
  stop(): Promise<void>;
  log(): string;
}
// The flag gate needs `owner-lock on` (storage S12), so every config has it unless the test says `owner-lock off` itself (the later line wins).
async function start(label: string, conf: string[], module = fixture): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-s3-${label}-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  symlinkSync(module, join(scratch, "module-a.so"));
  for (const id of ["t", "u"]) writeFileSync(join(scratch, `${id}.so`), "");
  writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "path-routing on", "admin admin.sock", "owner-lock on", ...conf, ""].join("\n"));
  const host = Bun.spawn([join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
  let stderr = "";
  new Response(host.stderr).text().then((t) => (stderr = t));
  const first = await Promise.race([host.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())), sleep(15000).then(() => "")]);
  if (!first.startsWith("{")) {
    host.kill();
    await host.exited;
    rmSync(scratch, { recursive: true, force: true });
    throw new Error("the host did not start: " + stderr.slice(0, 400));
  }
  const port = JSON.parse(first.split("\n")[0]).port as number;
  return {
    port,
    pid: host.pid,
    alive: () => host.exitCode === null,
    state: join(scratch, "apps"),
    get: async (app, path) => {
      const t = performance.now();
      const r = await fetch(`http://127.0.0.1:${port}/${app}${path}`, { signal: AbortSignal.timeout(40000) }).catch((e) => new Response(String(e), { status: 599 }));
      return { status: r.status, text: (await r.text()).trim(), ms: performance.now() - t };
    },
    admin: (line) =>
      new Promise<string>((done) => {
        const s = net.connect(join(scratch, "admin.sock"));
        let data = "";
        s.on("data", (d) => (data += d)).on("end", () => done(data.trim())).on("error", (e) => done(String(e)));
        s.end(line + "\n");
      }),
    async stop() {
      host.kill();
      await host.exited;
      rmSync(scratch, { recursive: true, force: true });
    },
    log: () => stderr,
  };
}
const failsToStart = async (label: string, conf: string[]) => {
  try {
    (await start(label, conf)).stop();
    return false;
  } catch {
    return true;
  }
};
const sock = (n: string) => join(process.env.TMPDIR ?? "/tmp", `sb-s3-store-${n}-${process.pid}.sock`);
const pending = (p: Promise<unknown>) => Promise.race([p.then(() => false), sleep(400).then(() => true)]);

// 0. Configuration
check("the flag gate without a store-gate line refuses the config", await failsToStart("nostore", ["app t t.so", "capture-scope t d1,gate"]));
check("a gate flag twice refuses the config", await failsToStart("twice", ["store-gate /tmp/x.sock", "app t t.so", "capture-scope t d1,gate,gate"]));
check("store-gate-fail-ms below 100 refuses the config", await failsToStart("failms", ["store-gate /tmp/x.sock", "store-gate-fail-ms 5", "app t t.so"]));

check("the flag gate with owner-lock off refuses the config (storage S12: no baseline pass, no marker)", await failsToStart("noowner", ["store-gate /tmp/x.sock", "owner-lock off", "app t t.so", "capture-scope t d1,gate"]));
check("a scope without the gate flag still starts with owner-lock off", !(await failsToStart("noowner-plain", ["owner-lock off", "app t t.so", "capture-scope t d1"])));
check("store-shards 0 refuses the config", await failsToStart("shards0", ["store-gate /tmp/x.sock", "store-shards 0", "app t t.so"]));

// S4. The read lease: a host that does not serve the shard answers nothing that touches storage
{
  const store = new FakeStore(sock("lease"));
  store.leaseInit = "S 0 1\n";
  store.listen();
  const d = await start("lease", [`store-gate ${store.path}`, "store-shards 1", "app t t.so", "app u u.so", "capture-scope t d1,gate", "capture-scope u d1"]);
  await sleep(700);
  const ok = await d.get("t", "/write");
  check("while the store says it serves the shard, a gated app answers", ok.status === 200 && ok.text === "w 1", JSON.stringify(ok));
  store.lease(0, 0);
  await sleep(200);
  const blocked = await d.get("t", "/read");
  check("the lease is gone: a request for a gated app is answered 503 and not run", blocked.status === 503 && /not served/.test(blocked.text), JSON.stringify(blocked));
  const free = await d.get("u", "/read");
  check("an app without the gate flag is not affected", free.status === 200, JSON.stringify(free));
  store.lease(0, 1);
  await sleep(200);
  const back = await d.get("t", "/read");
  check("served again as soon as the store says so", back.status === 200, JSON.stringify(back));
  store.stop(); // the store goes away: nothing says this host still leads
  await sleep(900);
  const away = await d.get("t", "/read");
  check("with the store gone a gated app is not served (fail closed)", away.status === 503, JSON.stringify(away));
  await d.stop();
}

// 1. A gated app and a store that confirms
{
  const store = new FakeStore(sock("a"));
  store.listen();
  const d = await start("auto", [`store-gate ${store.path}`, "app t t.so", "app u u.so", "capture-scope t d1,gate", "capture-scope u d1"]);
  await sleep(700); // the host connects within half a second
  const w = await d.get("t", "/write");
  check("a write is answered once the store confirmed it", w.status === 200 && w.text === "w 1" && store.asks.some((a) => a[0] === "t" && a[1] === 1), JSON.stringify([w, store.asks]));
  const asks = store.asks.length;
  const r = await d.get("t", "/read");
  check("a read after a confirmed write is not held and asks nothing", r.status === 200 && r.text === "r 1 1" && store.asks.length === asks, JSON.stringify([r, store.asks]));
  check("the worker is told the confirmed position (what its outgoing calls and sync() wait for)", (await d.get("t", "/state")).text === "seq=1 confirmed=1");
  const un = await d.get("t", "/write-unconfirmed");
  check("a write made under allowUnconfirmed is not held and not asked for", un.status === 200 && un.text === "u 1" && store.asks.length === asks);
  const off = await d.get("u", "/write");
  check("an app without the gate flag is never held and never asked", off.status === 200 && off.text === "w 1" && !store.asks.some((a) => a[0] === "u"), JSON.stringify(store.asks));
  // ten writes in a row, answered at once: positions grow, nothing is lost or reordered
  const results = await Promise.all(Array.from({ length: 10 }, () => d.get("t", "/write")));
  check("concurrent writes are all answered", results.every((x) => x.status === 200), JSON.stringify(results.map((x) => x.status)));
  await d.stop();
  store.stop();
}

// 2. Held until the store answers; order kept; a read behind a held write waits with it (the output gate is per object)
{
  const store = new FakeStore(sock("b"));
  store.mode = "hold";
  store.listen();
  const d = await start("hold", [`store-gate ${store.path}`, "app t t.so", "capture-scope t d1,gate"]);
  await sleep(700);
  const w = d.get("t", "/write");
  check("a write is held while the store has not answered", await pending(w));
  await sleep(100);
  check("the store was asked for exactly that position", store.asks.length === 1 && store.asks[0][1] === 1, JSON.stringify(store.asks));
  const rd = d.get("t", "/read");
  check("a read behind it waits too (frames of one object leave in order)", await pending(rd));
  store.release("t");
  const [wr, rr] = await Promise.all([w, rd]);
  check("after the store's answer both complete, the write first", wr.status === 200 && rr.status === 200 && wr.text === "w 1");
  check("the worker's confirmed position moved", (await d.get("t", "/state")).text.includes("confirmed=1"));
  await d.stop();
  store.stop();
}

// 3. The store fails it, and the deadline
{
  const store = new FakeStore(sock("c"));
  store.mode = "fail:deposed";
  store.listen();
  const d = await start("fail", [`store-gate ${store.path}`, "store-gate-fail-ms 1500", "app t t.so", "capture-scope t d1,gate"]);
  await sleep(700);
  const w = await d.get("t", "/write");
  check("a store that says deposed fails the write with a 503 the client can retry", w.status === 503 && /write not confirmed \(deposed\)/.test(w.text), JSON.stringify(w));
  const after = await d.get("t", "/read");
  check("the commit stays unconfirmed: later replies of the worker are held too and fail", after.status === 503, JSON.stringify(after));
  store.mode = "silent";
  const slow = await d.get("t", "/write");
  check("a store that never answers: the write fails after the deadline (1.5 s here, 30 s by default)", slow.status === 503 && slow.ms >= 1400 && slow.ms < 6000 && /timeout/.test(slow.text), JSON.stringify(slow));
  await d.stop();
  store.stop();
}

// 4. The store is not there yet: replies wait, the host connects when it appears and asks again
{
  const store = new FakeStore(sock("d"));
  const d = await start("late", [`store-gate ${store.path}`, "app t t.so", "capture-scope t d1,gate"]);
  const w = d.get("t", "/write");
  check("with no store connected the write waits", await pending(w));
  store.listen();
  const got = await Promise.race([w, sleep(8000).then(() => null)]);
  check("the host reconnects, asks again and the write completes", got !== null && got.status === 200 && store.asks.length >= 1, JSON.stringify([got, store.asks]));
  await d.stop();
  store.stop();
}

// 5. WebSocket messages, and the runtime's own request for a confirmation
{
  const store = new FakeStore(sock("e"));
  store.mode = "hold";
  store.listen();
  const d = await start("ws", [`store-gate ${store.path}`, "app t t.so", "capture-scope t d1,gate"]);
  await sleep(700);
  const ws = new WebSocket(`ws://127.0.0.1:${d.port}/t/ws`);
  const got: string[] = [];
  ws.onmessage = (e) => got.push(String(e.data));
  await new Promise<void>((ok, bad) => ((ws.onopen = () => ok()), (ws.onerror = () => bad(new Error("ws"))), setTimeout(() => bad(new Error("ws timeout")), 5000)));
  ws.send("r");
  await sleep(300);
  check("a message that committed nothing is echoed at once", got.length === 1 && got[0] === "r", JSON.stringify(got));
  ws.send("w");
  await sleep(500);
  check("a message after a commit the store has not confirmed is held", got.length === 1, JSON.stringify(got));
  store.release("t");
  await sleep(400);
  check("and goes out once the store confirms", got.length === 2 && got[1] === "w", JSON.stringify(got));
  ws.close();
  // the runtime asks by a note when a commit is made with no reply to carry it (a timer, a waitUntil); the answer reaches the worker
  const before = store.asks.length;
  const later = await d.get("t", "/commit-later");
  check("a reply that carries no new position is not held", later.status === 200 && later.text === "later");
  await sleep(400);
  const noted = store.asks.slice(before);
  check("the runtime's own request for a confirmation (a note, no frame) reaches the store", noted.length === 1 && noted[0][0] === "t" && noted[0][1] === 2, JSON.stringify(store.asks));
  store.release("t");
  await sleep(300);
  check("and the worker learns the answer", (await d.get("t", "/state")).text === "seq=2 confirmed=2");
  await d.stop();
  store.stop();
}

// 6. Storage S12: the baseline marker. The runtime's pass says "baseline N"; the worker writes DATA/.capture-baseline only once the store has confirmed N.
{
  const store = new FakeStore(sock("f"));
  store.mode = "hold";
  store.listen();
  const d = await start("baseline", [`store-gate ${store.path}`, "capture-baseline required epoch 7 since 0 spread 0", "app t t.so", "app t2 t.so", "app u u.so", "capture-scope t d1,gate", "capture-scope t2 d1,gate", "capture-scope u d1"]);
  await sleep(700);
  const marker = join(d.state, "t", ".capture-baseline");
  const first = d.get("t", "/baseline");
  check("the reply that carries the baselines' position is held", await pending(first));
  check("the store was asked for that position (by the note, as for any confirmation)", store.asks.some((a) => a[0] === "t" && a[1] === 1), JSON.stringify(store.asks));
  check("no marker while the store has not confirmed it", !existsSync(marker));
  store.release("t");
  const r = await first;
  await sleep(300);
  check("the store confirmed: the reply leaves", r.status === 200 && r.text === "b 1", JSON.stringify(r));
  check("and the marker is written, a regular file", existsSync(marker) && lstatSync(marker).isFile(), JSON.stringify(readdirSync(join(d.state, "t"))));
  check("no temporary file is left", !readdirSync(join(d.state, "t")).some((n) => n.endsWith(".tmp")));
  // position 0 with the gate (an app that had no database): nothing to confirm, the marker at once, with no store answer
  const zero = await d.get("t2", "/baseline0");
  await sleep(300);
  check("a baseline with nothing to confirm writes the marker at once", zero.status === 200 && existsSync(join(d.state, "t2", ".capture-baseline")), JSON.stringify(zero));
  const ptext = readFileSync(join(d.state, "t2", ".capture-baseline"), "utf8");
  check("the marker names its version, scope and epoch (the same text the runtime writes)", /^capture-baseline 2\nscope d1\nepoch 7\n$/.test(ptext), JSON.stringify(ptext));
  // Review 091 (F1): an app without the gate gets no marker for a note at position 0 (nothing confirms its baselines), and none for a position above 0 either.
  const nogate = await d.get("u", "/baseline0");
  await sleep(300);
  check("a note at position 0 from an app without the gate writes no marker", nogate.status === 200 && !existsSync(join(d.state, "u", ".capture-baseline")), JSON.stringify(nogate));
  // a worker that dies before the confirmation leaves no marker (the next one runs the pass again)
  rmSync(marker);
  const again = d.get("t", "/baseline");
  check("a second pass (a new worker) is held the same way", await pending(again));
  check("and the marker is still absent", !existsSync(marker));
  store.release("t");
  await again;
  await sleep(300);
  check("until the store confirms", existsSync(marker));
  // The worker says why in its own log (STATE/ID.log, which the host copies from the worker's stderr).
  const ulog = (() => { try { return readFileSync(join(d.state, "u.log"), "utf8"); } catch { return ""; } })();
  check("the worker's log says why a gate-less app got no marker", ulog.includes("the acknowledgement gate is off for this app: no marker"), ulog.slice(-300));
  await d.stop();
  store.stop();
}

// 7. Storage S12: a runtime without the baseline pass is refused for capture with the owner lock
{
  const store = new FakeStore(sock("g"));
  store.listen();
  const old = join(dir, "proof/gate-module-nobase.so");
  if (existsSync(old)) {
    // The worker refuses at once (its own text, "capture is on but this runtime has no baseline pass (sb_baseline_v1): refused", is on its stderr, which the host does
    // not keep while it initialises the app), so the host reports that the app's initialization failed and does not come up.
    let why = "";
    try {
      const d = await start("nobase", [`store-gate ${store.path}`, "app t t.so", "capture-scope t d1,gate"], old);
      await d.stop();
    } catch (e) {
      why = String(e);
    }
    check("capture on with a runtime that has no baseline pass is refused: the app's initialization fails", /initialization failed/.test(why), why.slice(0, 300));
    // Review 091 (F5): the refusal has its own exit status (123), and the host's log says what it means instead of a bare "initialization failed".
    check("and the host's log names the cause (the runtime has no baseline pass: below the capture floor)", /runtime has no baseline pass \(storage S12, sb_baseline_v1\): refused/.test(why), why.slice(0, 400));
  } else console.log("SKIP the old-runtime refusal: proof/gate-module-nobase.so is not built (bun build/host-smoke-build.ts DIR storage-module gate-module gate-module-nobase)");
  store.stop();
}

// G. A hostile gated worker. The worker (test/fixtures/gate-module.c, /gate-flood, /gate-ghost, /bad-header) writes raw frames on the frame
// socket and stamps the commit positions itself; the store holds every answer (it never says durable) so nothing is ever released by it unless the case says so.
const rssMiB = (pid: number) => {
  try {
    const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) / 1024 : -1;
  } catch {
    return -1;
  }
};
/** Runs fn while sampling the frontend's resident size every 20 ms; the biggest growth over its size before. */
async function peakGrowth<T>(pid: number, fn: () => Promise<T>) {
  const before = rssMiB(pid);
  let peak = 0;
  const timer = setInterval(() => (peak = Math.max(peak, rssMiB(pid) - before)), 20);
  try {
    const result = await fn();
    peak = Math.max(peak, rssMiB(pid) - before);
    return { result, peak };
  } finally {
    clearInterval(timer);
  }
}
const gateConf = (store: FakeStore) => [`store-gate ${store.path}`, "store-shards 1", "store-gate-fail-ms 3000", "app t t.so", "app t2 t.so", "app u u.so", "capture-scope t d1,gate", "capture-scope t2 d1,gate", "capture-scope u d1"];
const heldStore = (name: string) => {
  const store = new FakeStore(sock(name));
  store.mode = "hold";
  store.leaseInit = "S 0 1\n";
  store.keepLease = true;
  store.listen();
  return store;
};
{
  // G1. Frames of rising positions, 150 MiB of them, faster than the store answers (it never does): the cap on what is held (32 MiB) fails them, the frontend does not grow with the flood.
  const store = heldStore("g1");
  const d = await start("g1", gateConf(store));
  await sleep(700);
  const { result: flood, peak } = await peakGrowth(d.pid, () => d.get("t", "/gate-flood?n=600&kb=256&pos=1&step=1"));
  check("G1: 150 MiB of frames with rising positions are not all kept by the frontend (peak growth < 48 MiB)", peak < 48, `rss grew ${peak.toFixed(0)} MiB`);
  check("G1: the held reply is answered 503 write not confirmed", flood.status === 503 && /write not confirmed/.test(flood.text), JSON.stringify(flood).slice(0, 200));
  const neighbour = await d.get("u", "/read");
  check("G1: the frontend still serves the other app", d.alive() && neighbour.status === 200, JSON.stringify(neighbour));
  await d.stop();
  store.stop();
}
{
  // G2. One frame stamped far ahead, then 150 MiB of frames stamped 0 (below it): the stamps go back. They used to sit behind the first: the frame that trips the cap is below the
  // front of the queue, so the cap failed nothing and the queue kept every byte. Now a stamp that goes back is read as the highest so far and the cap fails everything held.
  const store = heldStore("g2");
  const d = await start("g2", gateConf(store));
  await sleep(700);
  const { result: flood, peak } = await peakGrowth(d.pid, () => d.get("t", "/gate-flood?n=600&kb=256&pos=0&step=0&first=1000000"));
  check("G2: a position that goes back does not stop the cap from failing what is held (peak growth < 48 MiB)", peak < 48, `rss grew ${peak.toFixed(0)} MiB`);
  // the last frame (the reply, stamped 0) leaves at once when the cap emptied the queue before it, and waits and fails when it did not: both are an answer, a hang is not
  check("G2: the held reply is answered 503 write not confirmed (it waits behind the highest stamp and fails at the deadline), not for ever", flood.status === 503 && /write not confirmed/.test(flood.text), JSON.stringify(flood).slice(0, 200));
  const neighbour = await d.get("u", "/read");
  check("G2: the frontend still serves the other app", d.alive() && neighbour.status === 200, JSON.stringify(neighbour));
  await d.stop();
  store.stop();
}
{
  // G2b. The same, with stamps of 1 (not zero) below the first.
  const store = heldStore("g2b");
  const d = await start("g2b", gateConf(store));
  await sleep(700);
  const { result: flood, peak } = await peakGrowth(d.pid, () => d.get("t", "/gate-flood?n=600&kb=256&pos=1&step=0&first=1000000"));
  check("G2b: stamps that go back do not pile up either (peak growth < 48 MiB)", peak < 48, `rss grew ${peak.toFixed(0)} MiB`);
  check("G2b: the held reply is answered 503 write not confirmed, not for ever", flood.status === 503 && /write not confirmed/.test(flood.text), JSON.stringify(flood).slice(0, 200));
  const neighbour = await d.get("u", "/read");
  check("G2b: the frontend still serves the other app", d.alive() && neighbour.status === 200, JSON.stringify(neighbour));
  await d.stop();
  store.stop();
}
{
  // G3a. A reply with a CR LF in a header that the store holds and then releases. The frontend and the store connection must survive (a second H would be a reconnect), another
  // gated app's held reply must still be released, and the worker that wrote it fails alone.
  const store = heldStore("g3a");
  const d = await start("g3a", gateConf(store));
  await sleep(700);
  const other = d.get("t2", "/write");
  check("G3a: another gated app's write is held", await pending(other));
  const bad = d.get("t", "/bad-header");
  let early = await Promise.race([bad, sleep(2000).then(() => null)]);
  if (early === null) {
    store.release("t"); // a frontend that holds the bad reply until the store says durable
    early = await Promise.race([bad, sleep(3000).then(() => null)]);
  }
  await sleep(1200); // the host dials the store again 0.5 s after it lost it
  check("G3a: the frontend is still running", d.alive());
  check("G3a: the client of the bad reply gets a 503", early !== null && early.status === 503, JSON.stringify(early));
  check("G3a: the store connection was not dropped (no second H)", store.connections === 1, `connections ${store.connections}`);
  store.release("t2");
  const released = await Promise.race([other, sleep(3000).then(() => null)]);
  check("G3a: the other app's held reply is released when the store answers", released !== null && released.status === 200 && released.text === "w 1", JSON.stringify(released));
  check("G3a: the app of the bad reply is served by a new worker", (await d.get("t", "/read")).status === 200);
  await d.stop();
  store.stop();
}
{
  // G3c. A reply for a real request that stops after its header count: the host reads its position from the last 8 bytes (200), holds it and asks for it. The store never answers, so
  // it is the deadline that fails it (3 s here), from the 100 ms timer: a frame that does not parse there ended the frontend.
  const store = heldStore("g3c");
  const d = await start("g3c", gateConf(store));
  await sleep(700);
  const short = await d.get("t", "/gate-short");
  await sleep(4500);
  check("G3c: the frontend is still running after the deadline of a held frame that does not parse", d.alive());
  check("G3c: the client of the broken reply is answered 5xx", short.status >= 500 && short.status !== 599, JSON.stringify(short).slice(0, 200));
  check("G3c: the store connection was not dropped (no second H)", store.connections === 1, `connections ${store.connections}`);
  check("G3c: the app is served again by a new worker", (await d.get("t", "/read")).status === 200 || (await sleep(2000), (await d.get("t", "/read")).status === 200));
  await d.stop();
  store.stop();
}
{
  // G3b. A frame the host cannot take when it is released (a reply for a request it never made), held by the store and then released by its answer.
  const store = heldStore("g3b");
  const d = await start("g3b", gateConf(store));
  await sleep(700);
  const other = d.get("t2", "/write");
  check("G3b: another gated app's write is held", await pending(other));
  const ghost = d.get("t", "/gate-ghost?pos=1");
  check("G3b: the frame and the reply behind it are held", await pending(ghost));
  store.release("t");
  const answered = await Promise.race([ghost, sleep(3000).then(() => null)]);
  await sleep(1200); // the host dials the store again 0.5 s after it lost it
  check("G3b: the frontend is still running", d.alive());
  check("G3b: the store connection was not dropped (no second H)", store.connections === 1, `connections ${store.connections}`);
  check("G3b: the worker that sent the frame fails alone: its client gets a 5xx", answered !== null && answered.status >= 500, JSON.stringify(answered));
  store.release("t2");
  const released = await Promise.race([other, sleep(3000).then(() => null)]);
  check("G3b: the other app's held reply is released when the store answers", released !== null && released.status === 200 && released.text === "w 1", JSON.stringify(released));
  await d.stop();
  store.stop();
}

const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(passed === checks.length ? 0 : 1);
