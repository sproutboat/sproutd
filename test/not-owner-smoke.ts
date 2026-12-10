// FD-1 (design 135, G-a and contract C2): the host's "not the owner" answer against a stand-in runtime (test/fixtures/gate-module.c) and a fake store
// on the gate socket. A follower suspends every app of a shard it does not lead, so before FD-1 it answered `app suspended` and the edge could not tell
// "wrong box, nothing ran" from a real refusal. Now: store connected and the shard's read lease gone (told `S n 0`, or an `S n 1` that aged out) gives
// `503`, `Retry-After: 1`, `sb-not-owner: <shard>`, checked before `app suspended`. Everything else answers as before: an owned app, a user-suspended
// app on the leader, a store that is away or has not told the lease, an app without the gate flag, a host with no store at all, and an internal request (an alarm's
// `due` delivery) while the lease is gone. Review 145: a worker's own `sb-` reply headers never reach the edge (a worker could otherwise fake "nothing ran").
//   bun test/not-owner-smoke.ts NATIVE_HOST_DIR     (Linux; native-host and proof/gate-module.so, from
//                                                    bun build/host-smoke-build.ts DIR gate-module)
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/gate-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/not-owner-smoke.ts NATIVE_HOST_DIR (with native-host and proof/gate-module.so)");
  process.exit(2);
}
const checks: { check: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " " + detail.slice(0, 400)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Cloud-style ids (test/fixtures/shard-vectors.txt): with 24 shards `blog_d4044d497c6d` is shard 10 and `blog_ffffffffffff` shard 8.
const A = "blog_d4044d497c6d", A_SHARD = 10;
const B = "blog_ffffffffffff", B_SHARD = 8;
const C = "plain_d4044d497c6d"; // the same account as A (shard 10), no gate flag

// The fake store: `H 1`, then the lease lines it is told to say; answers every `B` with `D` at once.
class FakeStore {
  private socks: net.Socket[] = [];
  private server?: net.Server;
  private timers: ReturnType<typeof setInterval>[] = [];
  connections = 0;
  constructor(public path: string, public leaseInit = "", public keepLease = false) {}
  listen() {
    this.server = net.createServer((s) => {
      this.socks.push(s);
      this.connections++;
      s.write("H 1\n" + this.leaseInit);
      if (this.keepLease && this.leaseInit) {
        const t = setInterval(() => s.writable && s.write(this.leaseInit), 500);
        this.timers.push(t);
        s.on("close", () => clearInterval(t));
      }
      let buf = "";
      s.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const [cmd, app, pos] = buf.slice(0, i).split(" ");
          buf = buf.slice(i + 1);
          if (cmd === "B") s.write(`D ${app} ${pos}\n`);
        }
      });
      s.on("error", () => {});
    });
    this.server.listen(this.path);
  }
  say(line: string) {
    for (const s of this.socks) s.writable && s.write(line + "\n");
  }
  stopRepeating() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.keepLease = false;
  }
  stop() {
    this.stopRepeating();
    for (const s of this.socks) s.destroy();
    this.server?.close();
    rmSync(this.path, { force: true });
  }
}

type Got = { status: number; text: string; headers: Record<string, string> };
interface Daemon {
  get(app: string, path: string, init?: RequestInit): Promise<Got>;
  admin(line: string): Promise<string>;
  stop(): Promise<void>;
}
async function start(label: string, conf: string[]): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-no-${label}-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  symlinkSync(fixture, join(scratch, "module-a.so"));
  for (const id of [A, B, C]) writeFileSync(join(scratch, `${id}.so`), "");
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
    get: async (app, path, init) => {
      const r = await fetch(`http://127.0.0.1:${port}/${app}${path}`, { ...init, signal: AbortSignal.timeout(20000) }).catch((e) => new Response(String(e), { status: 599 }));
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
      return { status: r.status, text: (await r.text()).trim(), headers };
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
  };
}
const sock = (n: string) => join(process.env.TMPDIR ?? "/tmp", `sb-no-store-${n}-${process.pid}.sock`);
const fleetConf = (store: string) => [`store-gate ${store}`, "store-shards 24", `app ${A} ${A}.so`, `app ${B} ${B}.so`, `app ${C} ${C}.so`, `capture-scope ${A} d1,gate`, `capture-scope ${B} d1,gate`, `capture-scope ${C} d1`];
const sbHeaders = (g: Got) => Object.keys(g.headers).filter((k) => k.startsWith("sb-") || k.startsWith("x-sb-"));
const show = (g: Got) => JSON.stringify(g);
// The contract's answer, exactly: 503, Retry-After 1, sb-not-owner with the shard's number and no other sb- header; the body names no box.
const isNotOwner = (g: Got, shard: number) =>
  g.status === 503 && g.headers["retry-after"] === "1" && g.headers["sb-not-owner"] === String(shard) && sbHeaders(g).length === 1 && /not served by this host/.test(g.text);
const noHeader = (g: Got) => !("sb-not-owner" in g.headers);

// 1. The leader: the store keeps saying `S 10 1` and `S 8 1`. Nothing changes; a user-suspended app still says `app suspended`.
{
  const store = new FakeStore(sock("lead"), `S ${A_SHARD} 1\nS ${B_SHARD} 1\n`, true);
  store.listen();
  const d = await start("lead", fleetConf(store.path));
  await sleep(800);
  const ok = await d.get(A, "/write");
  check("leader: an owned gated app answers as before (200, no sb-not-owner)", ok.status === 200 && ok.text === "w 1" && noHeader(ok), show(ok));
  check("leader: suspend answers ok", (await d.admin(`suspend ${A}`)) === `ok suspended ${A}`);
  const susp = await d.get(A, "/read");
  check("leader: a user-suspended app still answers 503 `app suspended`, with no sb-not-owner", susp.status === 503 && susp.text === "app suspended" && noHeader(susp), show(susp));
  await d.admin(`resume ${A}`);
  const spoof = await d.get(A, "/sb-spoof");
  check("leader: a worker's own sb-not-owner, sb-draining, sb-hops, Sb-Forwarded and sb-edge-refused are dropped; its other headers stay", spoof.status === 503 && spoof.text === "spoof" && sbHeaders(spoof).length === 0 && spoof.headers["x-kept"] === "1" && !("retry-after" in spoof.headers), show(spoof));
  // the store goes silent but keeps the socket: the S 1 (no deadline) ages out after 2 s, so the lease is gone
  store.stopRepeating();
  await sleep(2600);
  const aged = await d.get(A, "/read");
  check("an `S n 1` that aged out (store connected, silent): not-owner with the shard", isNotOwner(aged, A_SHARD), show(aged));
  const agedC = await d.get(C, "/read");
  check("the same, an app without the gate flag: runs as before", agedC.status === 200 && noHeader(agedC), show(agedC));
  store.say(`S ${A_SHARD} 1`);
  await sleep(200);
  const back = await d.get(A, "/read");
  check("a fresh `S n 1`: served again, no header", back.status === 200 && noHeader(back), show(back));
  await d.stop();
  store.stop();
}

// 2. A follower: told `S 10 0`, and catalog sync has suspended the app (as the host role does on a box that does not lead its shard).
{
  const store = new FakeStore(sock("follow"), `S ${A_SHARD} 0\nS ${B_SHARD} 1\n`, true);
  store.listen();
  const d = await start("follow", fleetConf(store.path));
  await sleep(800);
  await d.admin(`suspend ${A}`);
  const g = await d.get(A, "/read");
  check("follower: a suspended gated app told `S n 0` answers 503 + Retry-After: 1 + sb-not-owner: <shard> (not `app suspended`)", isNotOwner(g, A_SHARD), show(g));
  await d.admin(`resume ${A}`);
  const active = await d.get(A, "/write");
  check("follower: the same app, not suspended, gets not-owner too (it got the storage refusal before), and does not run", isNotOwner(active, A_SHARD), show(active));
  const other = await d.get(B, "/write");
  check("follower: an app of a shard this box serves is not affected", other.status === 200 && noHeader(other), show(other));
  const plain = await d.get(C, "/read");
  check("follower: an app without the gate flag (same shard) runs as before, no header", plain.status === 200 && noHeader(plain), show(plain));
  await d.admin(`suspend ${C}`);
  const plainS = await d.get(C, "/read");
  check("follower: a suspended app without the gate flag answers `app suspended` as before", plainS.status === 503 && plainS.text === "app suspended" && noHeader(plainS), show(plainS));
  // a POST with a body (the edge replays these): a clean 503, the connection neither hung nor reset
  const big = await d.get(A, "/write", { method: "POST", body: new Uint8Array(256 * 1024).fill(97) });
  check("follower: a POST of 256 KiB is answered not-owner cleanly", isNotOwner(big, A_SHARD), show({ ...big, text: big.text.slice(0, 80) }));
  // the bounce costs no rate-limit token: three bounces, then the lease comes back and the first request with a burst of 1 runs
  await d.admin(`rate ${A} 1 1`);
  for (let i = 0; i < 3; i++) await d.get(A, "/read");
  store.say(`S ${A_SHARD} 1`);
  await sleep(200);
  const after = await d.get(A, "/read");
  check("bounces do not spend the app's rate-limit tokens", after.status === 200, show(after));
  check("nothing else about other boxes: the store's socket was the only one the host connected to", store.connections === 1);
  await d.stop();
  store.stop();
}

// 3. The store is away (never connected, then gone), or connected and has not told the lease: today's answers, no header.
{
  const path = sock("away");
  const d = await start("away", fleetConf(path));
  await sleep(800);
  const active = await d.get(A, "/read");
  check("store never connected: an active gated app gets the storage refusal as before, no header", active.status === 503 && /storage is not served/.test(active.text) && noHeader(active), show(active));
  await d.admin(`suspend ${A}`);
  const susp = await d.get(A, "/read");
  check("store never connected: a suspended app answers `app suspended`, no header", susp.status === 503 && susp.text === "app suspended" && noHeader(susp), show(susp));
  await d.admin(`resume ${A}`);
  // connected, never told
  const store = new FakeStore(path);
  store.listen();
  await sleep(1000);
  const untold = await d.get(A, "/read");
  check("store connected, lease not told: the storage refusal as before, no header", store.connections >= 1 && untold.status === 503 && noHeader(untold), show(untold));
  // told 0, then the store goes away: the board is cleared, back to fail closed with no header
  store.say(`S ${A_SHARD} 0`);
  await sleep(200);
  const told = await d.get(A, "/read");
  check("then told `S n 0`: not-owner", isNotOwner(told, A_SHARD), show(told));
  store.stop();
  await sleep(300);
  const gone = await d.get(A, "/read");
  check("the store disconnects: no header again (fail-closed as before)", gone.status === 503 && noHeader(gone), show(gone));
  await d.stop();
}

// 4. A single box: no store-gate line at all. Nothing changes.
{
  const d = await start("single", [`app ${A} ${A}.so`, `app ${C} ${C}.so`]);
  await sleep(300);
  const ok = await d.get(A, "/write");
  check("single box: the app answers as before", ok.status === 200 && noHeader(ok), show(ok));
  await d.admin(`suspend ${A}`);
  const susp = await d.get(A, "/read");
  check("single box: a suspended app answers `app suspended` as before", susp.status === 503 && susp.text === "app suspended" && noHeader(susp), show(susp));
  await d.admin(`resume ${A}`);
  const spoof = await d.get(A, "/sb-spoof");
  check("single box: a worker's own sb- headers are dropped too", spoof.status === 503 && spoof.text === "spoof" && sbHeaders(spoof).length === 0 && spoof.headers["x-kept"] === "1", show(spoof));
  await d.stop();
}

// 5. An internal request (the alarm path's `due` delivery, req->internal) while the lease is gone: refused as before (the storage refusal, a failed trigger), never
// the not-owner answer (an internal request has no client connection to write it on), and the host keeps running.
{
  const store = new FakeStore(sock("internal"), `S ${A_SHARD} 1\n`, true);
  store.listen();
  const d = await start("internal", fleetConf(store.path));
  await sleep(800);
  const trig = async () => {
    const m = /"trig":\[(\d+),(\d+),(\d+),(\d+)\]/.exec(await d.admin(`stats ${A}`));
    return m ? m.slice(1).map(Number) : [];
  };
  const dues = async () => (await d.get(A, "/dues")).text;
  // control: with the lease served the delivery reaches the worker (so the refused case below is not vacuous)
  check("internal: an armed due is delivered while the lease is served", (await d.get(A, "/arm-due?ms=200")).text === "armed");
  await sleep(1800);
  check("internal: the worker ran it (dues 1)", (await dues()) === "dues 1", await dues());
  const before = await trig();
  // the lease goes: told S 10 0 while a due is armed
  check("internal: a second due is armed", (await d.get(A, "/arm-due?ms=600")).text === "armed");
  store.stopRepeating();
  store.say(`S ${A_SHARD} 0`);
  await sleep(2500);
  const after = await trig();
  check("internal: the due delivery is refused while the lease is gone (a failed trigger, counted as such)", before.length === 4 && after.length === 4 && after[3] === before[3] + 1, JSON.stringify([before, after]));
  const g = await d.get(A, "/read");
  check("internal: the host is still serving after the refused internal request (a client gets not-owner)", isNotOwner(g, A_SHARD), show(g));
  store.say(`S ${A_SHARD} 1`);
  await sleep(200);
  check("internal: the worker never ran the refused delivery (dues still 1)", (await dues()) === "dues 1", await dues());
  await d.stop();
  store.stop();
}

const failed = checks.filter((c) => !c.ok);
console.log(`${checks.length - failed.length}/${checks.length} not-owner checks passed`);
process.exit(failed.length ? 1 : 0);
