// WebSocket hibernation (compatibility date 2026-11-01) and per-object eviction (2026-11-21, plan 018): Bun port of ws-hibernate.py,
// which it replaces, plus the eviction cases.
//   bun test/ws-hibernate.ts RUNTIME_DIR HIB_APP.so [EVICT_APP.so] [HIB1122_APP.so]
// Linux, cgroup v2, systemd --user. HIB_APP.so is test/fixtures/ws-hib-app and EVICT_APP.so test/fixtures/ws-hib-evict-app, both compiled
// with build/compile-app.ts; HIB1122_APP.so is the ws-hib-app fixture compiled at compatibility date 2026-11-22 (the qualification run's
// project_dated), the date where A0 saw S2. Part 1: a Durable Object's hibernatable sockets stay open while the app's worker is reaped (reap-ms 300): the
// frontend answers the auto-response itself and wakes the app for any other message or close; a plain Worker socket keeps the worker
// resident. Part 2 (with EVICT_APP.so): the worker stays up and an idle OBJECT leaves memory (do-idle-ms 300): its socket stays open at
// the frontend, the next message constructs a new instance, the auto-response does not wake it, a message sent as it is evicted is
// delivered exactly once, a close while evicted reaches webSocketClose, and a plain accept() socket pins its object.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const [runtimeArg, hibArg, evictArg, hib1122Arg] = process.argv.slice(2);
if (!runtimeArg || !hibArg) { console.error("usage: bun test/ws-hibernate.ts RUNTIME_DIR HIB_APP.so [EVICT_APP.so] [HIB1122_APP.so]"); process.exit(2); }
const runtime = resolve(runtimeArg);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => { const d = typeof detail === "string" ? detail : JSON.stringify(detail); checks.push({ check: name, ok, detail: d.slice(0, 300) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${d.slice(0, 200)}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wait = async (cond: () => boolean | Promise<boolean>, seconds: number) => { const end = Date.now() + seconds * 1000; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return cond(); };

interface Sock { send(m: string | Uint8Array): void; recv(timeoutMs?: number): Promise<string | Uint8Array | null>; close(code?: number, reason?: string): void; all(): (string | Uint8Array)[] }
function openSocket(port: number, host: string, path: string): Promise<Sock> {
  return new Promise((resolveSocket, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { Host: host } } as never);
    ws.binaryType = "arraybuffer";
    const queue: (string | Uint8Array)[] = [], seen: (string | Uint8Array)[] = [], waiters: ((v: string | Uint8Array | null) => void)[] = [];
    ws.onmessage = (e) => { const v = typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer); seen.push(v); const w = waiters.shift(); if (w) w(v); else queue.push(v); };
    ws.onerror = () => reject(new Error("socket error"));
    ws.onopen = () => resolveSocket({
      send: (m) => ws.send(m as string | Uint8Array<ArrayBuffer>),
      recv: (timeoutMs = 8000) => new Promise((done) => { const q = queue.shift(); if (q !== undefined) return done(q); const t = setTimeout(() => { const at = waiters.indexOf(done); if (at >= 0) waiters.splice(at, 1); done(null); }, timeoutMs); waiters.push((v) => { clearTimeout(t); done(v); }); }),
      close: (code, reason) => ws.close(code, reason),
      all: () => seen,
    });
  });
}

interface Daemon { port: number; admin(line: string): Promise<string>; http(path: string, host: string): Promise<{ status: number; text: string }>; stop(): void; log(): string }
async function startDaemon(label: string, conf: string[], app: string): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-hib-${label}-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
  writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", "admin admin.sock", ...conf, ""].join("\n"));
  const unit = `sb-hib-${label}-${process.pid}`;
  const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let stderr = "";
  proc.stderr!.on("data", (d) => { stderr += d; });
  const first = await new Promise<string>((done) => { proc.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
  if (!first.startsWith("{")) throw new Error(`the host did not start: ${stderr.slice(0, 300)}`);
  const port = JSON.parse(first.split("\n")[0]).port as number;
  return {
    port,
    admin: (line) => new Promise<string>((done) => { const s = net.connect(join(scratch, "admin.sock")); let data = ""; s.on("data", (d) => { data += d; }).on("end", () => done(data.trim())).on("error", (e) => done(String(e))); s.end(line + "\n"); }),
    http: async (path, host) => { try { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Host: host } }); return { status: r.status, text: await r.text() }; } catch (e) { return { status: 0, text: String(e) }; } },
    stop: () => { spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" }); try { proc.kill(); } catch {} const log = (() => { try { return readFileSync(join(scratch, `apps/${app}.log`), "utf8"); } catch { return ""; } })(); if (checks.some((c) => !c.ok)) console.log(`--- ${label} app log\n${log.slice(-2500)}\n--- stderr\n${stderr.slice(-1500)}`); rmSync(scratch, { recursive: true, force: true }); },
    log: () => stderr,
  };
}
const json = (s: string | Uint8Array | null) => JSON.parse(typeof s === "string" ? s : "null");
const counter = (note: string, key: string) => Number(new RegExp(`${key}=(\\d+)`).exec(note)?.[1] ?? -1);

// A0 S2: an object whose constructor awaits only promises (Alchemy's bridge). The wake is a request whose handler answers at
// once; the promise jobs it queued (the constructor's blockConcurrencyWhile) used to wait for the next timer, by which time
// the idle-looking worker was reaped again and the broadcast went nowhere. Run at each app's compatibility date: 2026-11-01
// has worker-level hibernation, 2026-11-22 (the CLI floor, where S2 was seen) also has per-object eviction.
async function lazyObjectCase(d: Daemon, host: string, app: string, date: string) {
  const sleeping = (s: number) => wait(async () => (await d.admin("list")).split("\n").some((l) => { const p = l.split(" "); return l.startsWith("app ") && p[1] === app && p[2] === "asleep"; }), s);
  const l1 = await openSocket(d.port, host, "/lazy"), l2 = await openSocket(d.port, host, "/lazy");
  l1.send("m1");
  const awake = [await l1.recv(), await l2.recv()];
  check(`lazy object ${date}: a broadcast reaches both sockets`, awake.every((m) => typeof m === "string" && m.endsWith(": m1 peers=2")), awake);
  await sleeping(4);
  const t0 = Date.now();
  l2.send("m2");
  const woken = [await l1.recv(3000), await l2.recv(3000)];
  const ms = Date.now() - t0;
  // The boot id differs: a new instance (the app slept), so this does not pass on the instance that sent m1.
  const boot = (m: unknown) => (typeof m === "string" ? m.split(" ")[1] : "");
  check(`lazy object ${date}: after a wake a new instance broadcasts to both sockets at once`, woken.every((m) => typeof m === "string" && m.endsWith(": m2 peers=2")) && boot(woken[0]) !== boot(awake[0]) && ms < 1500, { woken, ms });
  l1.close(); l2.close();
}

// ---- part 1: the worker is reaped, the sockets stay ----
{
  const HOST = "hib.localhost", module = resolve(hibArg);
  const d = await startDaemon("reap", ["reap-ms 300", `app hib ${module}`, `host hib ${HOST}`], "hib");
  const asleep = async () => (await d.admin("list")).split("\n").some((l) => { const p = l.split(" "); return l.startsWith("app ") && p[1] === "hib" && p[2] === "asleep"; });
  const sleeping = (s: number) => wait(asleep, s);
  const info = async (w: Sock) => { w.send("info"); return json(await w.recv()); };
  try {
    check("plain request served", JSON.stringify(await d.http("/", HOST)) === JSON.stringify({ status: 200, text: "ok" }));
    const a = await openSocket(d.port, HOST, "/room?name=a");
    const first = await info(a);
    check("the object starts: boot 1, one socket, its tags and attachment", first.boot === 1 && first.open === 1 && JSON.stringify(first.tags) === '["a"]' && JSON.stringify(first.attachment) === '{"name":"a","order":1}', first);
    check("an open hibernatable socket does not keep the worker: the app sleeps", await sleeping(4));
    a.send("ping");
    const pong = await a.recv();
    check("the auto-response is answered while the app sleeps", pong === "pong" && (await asleep()), pong);
    const second = await info(a);
    check("a message wakes the app: a new object (boot 2) that lists its socket with tag and attachment", second.boot === 2 && second.open === 1 && JSON.stringify(second.tags) === '["a"]' && JSON.stringify(second.restored) === '[["a",{"name":"a","order":1}]]', second);
    const b = await openSocket(d.port, HOST, "/room?name=b");
    await sleeping(4);
    a.send("hello");
    const got = [await a.recv(), await b.recv()];
    check("a broadcast reaches a member whose app was asleep", JSON.stringify(got) === JSON.stringify(["a: hello", "a: hello"]), got);
    const third = await info(b);
    check("both sockets are listed after the second wake", third.boot === 3 && third.open === 2 && third.restored?.length === 2, third);
    await sleeping(4);
    a.send(new Uint8Array([1, 2, 3, 255]));
    const bin = await a.recv();
    check("binary messages wake the app too", bin instanceof Uint8Array && Array.from(bin).join() === "1,2,3,255", bin);
    await sleeping(4);
    b.close(4005, "off");
    const closed = await wait(async () => { const r = await d.http("/closes", HOST); return r.status === 200 && JSON.parse(r.text).length > 0; }, 5);
    const closes = JSON.parse((await d.http("/closes", HOST)).text);
    check("a client closing while the app sleeps still reaches webSocketClose", closed && JSON.stringify(closes[0]?.slice(0, 4)) === '["b",4005,"off",true]', closes);
    check("and the remaining member sees one socket", (await info(a)).open === 1);
    await lazyObjectCase(d, HOST, "hib", "2026-11-01");
    const e = await openSocket(d.port, HOST, "/echo");
    e.send("x");
    const echo = await e.recv();
    await sleep(1200);
    check("a plain Worker socket keeps the worker resident", echo === "echo:x" && !(await asleep()), echo);
    e.close(); a.close();
    check("with every socket closed the worker is reaped", await sleeping(5));
  } catch (error) { check("part 1 ran", false, String(error)); } finally { d.stop(); }
}

// ---- part 1b: the same LazyRoom case at 2026-11-22, where S2 was seen ----
if (hib1122Arg) {
  const HOST = "hib1122.localhost", module = resolve(hib1122Arg);
  const d = await startDaemon("lazy1122", ["reap-ms 300", `app hib1122 ${module}`, `host hib1122 ${HOST}`], "hib1122");
  try {
    await lazyObjectCase(d, HOST, "hib1122", "2026-11-22");
  } catch (error) { check("part 1b ran", false, String(error)); } finally { d.stop(); }
}

// ---- part 2: the worker stays, an idle object leaves ----
if (evictArg) {
  const HOST = "evict.localhost", module = resolve(evictArg);
  const d = await startDaemon("evict", ["reap-ms 60000", `app evict ${module}`, `host evict ${HOST}`, "limits evict do-idle-ms 300"], "evict");
  const info = async (w: Sock) => { w.send("info"); return json(await w.recv()); };
  // Traffic to another object keeps the worker busy (and the sweep running) while this one idles.
  const other = async (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { await d.http("/closes?room=other", HOST); await sleep(100); } };
  const evicted = async () => counter(await d.admin("objects evict"), "evicted_idle");
  try {
    const a = await openSocket(d.port, HOST, "/room?room=r1&name=a");
    const first = await info(a);
    check("object starts: boot 1", first.boot === 1 && first.open === 1, first);
    await other(1500);
    check("the idle object is evicted while the worker stays (counter)", await wait(async () => (await evicted()) >= 1, 4), await d.admin("objects evict"));
    const second = await info(a);
    check("its socket stayed open and a message constructed a new instance with the socket, tag and attachment", second.boot === 2 && second.open === 1 && JSON.stringify(second.tags) === '["a"]' && JSON.stringify(second.attachment) === '{"name":"a","order":1}' && JSON.stringify(second.restored) === '[["a",{"name":"a","order":1}]]', second);
    await other(1500);
    a.send("ping");
    const pong = await a.recv();
    const note = await d.admin("objects evict");
    check("the auto-response is answered with the object evicted", pong === "pong" && counter(note, "objects_awake") <= 1, { pong, note });
    const third = await info(a);
    check("and did not construct it (boot 3 only on this message)", third.boot === 3, third);

    // A message sent around the moment of eviction is delivered exactly once.
    const sent: string[] = [];
    for (let i = 0; i < 25; i++) {
      await d.http("/closes?room=other", HOST);
      await sleep(250 + ((i * 17) % 120));
      const m = `n${i}`; sent.push(m); a.send(m);
    }
    await sleep(1500);
    const received = a.all().filter((x): x is string => typeof x === "string" && x.startsWith("a: n")).map((x) => x.slice(3));
    check("25 messages near the eviction moment: each delivered exactly once", JSON.stringify(received) === JSON.stringify(sent), { sent: sent.length, received: received.length, extra: received.filter((m, i) => received.indexOf(m) !== i) });

    // A close while the object is evicted runs webSocketClose.
    const c = await openSocket(d.port, HOST, "/room?room=r2&name=c");
    await info(c);
    await other(1500);
    c.close(4006, "gone");
    const closed = await wait(async () => { const r = await d.http("/closes?room=r2", HOST); return r.status === 200 && JSON.parse(r.text).length > 0; }, 6);
    const closes = JSON.parse((await d.http("/closes?room=r2", HOST)).text);
    check("a close while the object is evicted reaches webSocketClose", closed && JSON.stringify(closes[0]?.slice(0, 4)) === '["c",4006,"gone",true]', closes);

    // A plain accept() socket pins its object.
    const p = await openSocket(d.port, HOST, "/room?room=r3&mode=plain");
    p.send("one");
    const one = await p.recv();
    await other(1500);
    p.send("two");
    const two = await p.recv();
    check("a plain accept() socket keeps its object in memory (same boot)", one === "plain boot 1: one" && two === "plain boot 1: two", [one, two]);
    check("pinned objects are counted", counter(await d.admin("objects evict"), "objects_pinned") >= 0);
    a.close(); p.close();
  } catch (error) { check("part 2 ran", false, String(error)); } finally { d.stop(); }
}

const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ checks, passed, total: checks.length }));
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
