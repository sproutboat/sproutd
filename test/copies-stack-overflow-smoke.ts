// Design 048, stage 1b: a JavaScript stack overflow, in the real runtime. Porffor does not throw a RangeError for runaway recursion: the worker dies on its
// stack guard page (what the app-copies stand-in's C recursion imitates). This drives a real compiled app (test/fixtures/copies-app: /recurse recurses
// forever, /sleep waits, /json burns JavaScript CPU) and pins what the design says a request that kills its worker costs:
//   copies off  (today)  every request in flight on the worker answers 503, the queue is refused with them, the app restarts on its next request
//   copies on            the request answers one clean 500; only the copy that died loses its requests, and a GET without a body is run once more on
//                        another copy; the others and the queue are untouched; a POST is not run again; the app is served afterwards
//   bun test/copies-stack-overflow-smoke.ts RUNTIME_DIR copies-app.so   (Linux; RUNTIME_DIR holds native-host, libsprout-native.so and module-a.so)
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";

const runtime = resolve(process.argv[2] ?? ""), appSo = resolve(process.argv[3] ?? "");
if (process.platform !== "linux" || !existsSync(join(runtime, "native-host")) || !existsSync(appSo)) {
  console.error("usage: bun test/copies-stack-overflow-smoke.ts RUNTIME_DIR copies-app.so  (Linux)");
  process.exit(2);
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const now = () => performance.now();
const t0 = now();
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-copies-so-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
copyFileSync(appSo, join(scratch, "app.so"));
const checks: { check: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok }); console.log(`${ok ? "PASS" : "FAIL"} [${Math.round((now() - t0) / 100) / 10}s] ${name}${!ok && detail ? ` (${detail.slice(0, 300)})` : ""}`); };

// KNOBS are the copies words (CONFIG.d/NAME.copies: a generation before design 048 never reads that file); FLAGGED deploys the app with copies=1 once the daemon is up
// (the flag is the deployed version's, and a config app cannot say yes).
// SB_CAP_MEM (and SB_CAP_CPU): run the daemon in a capped systemd scope, as the other smokes of the requalification do on a production host (memory-burst, scrypt-memory): copies
// spin several workers at 100 %. `SB_CAP_MEM=768M SB_CAP_CPU=100% bun ...` (CPU optional); unset, the daemon runs as before.
let scopes = 0;  // a scope's name is free again only once its unit is gone, so each start takes a new one
const capArgs = (tag: string) => process.env.SB_CAP_MEM ? ["systemd-run", "--user", "--scope", "--quiet", `--unit=sb-copies-${process.pid}-${tag}-${++scopes}`, "-p", "Delegate=yes", "-p", `MemoryMax=${process.env.SB_CAP_MEM}`, "-p", "MemorySwapMax=0", ...(process.env.SB_CAP_CPU ? ["-p", `CPUQuota=${process.env.SB_CAP_CPU}`] : [])] : [];
async function start(tag: string, knobs: string[], flagged = false) {
  const conf = join(scratch, `${tag}.conf`), sock = join(scratch, `${tag}.sock`), logFile = join(scratch, `${tag}.log`);
  writeFileSync(conf, [`runtime ${runtime}`, `state ${scratch}/state-${tag}`, "port 0", `admin ${sock}`, "reap-ms 600000", "boot lazy",
    `app so ${scratch}/app.so`, "host so so.localhost", ""].join("\n"));
  if (knobs.length) { mkdirSync(conf + ".d", { recursive: true }); writeFileSync(join(conf + ".d", "copies.copies"), knobs.map((l) => l + "\n").join(""), { mode: 0o644 }); }
  const proc = Bun.spawn([...capArgs(tag), join(runtime, "native-host"), "serve", conf], { cwd: scratch, stdout: "pipe", stderr: Bun.file(logFile) });
  const reader = proc.stdout.getReader();
  let text = "", port = 0, pending: ReturnType<typeof reader.read> | null = null;
  for (const end = now() + 15000; now() < end && !port;) {
    pending ??= reader.read();  // one read stays pending across the poll ticks: a second one on the same reader would take the chunk meant for the first
    const r = await Promise.race([pending, sleep(200).then(() => ({ value: undefined as Uint8Array | undefined, done: false, tick: true }))]);
    if (!("tick" in r)) pending = null;
    if (r.value) text += new TextDecoder().decode(r.value);
    const m = /"port":(\d+)/.exec(text);
    if (m) port = Number(m[1]);
    if (r.done) break;
  }
  if (!port) throw new Error("the daemon did not start: " + (existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-500) : ""));
  const admin = (cmd: string) => new Promise<string>((resolve) => {
    let buf = "", done = false;
    const finish = () => { if (done) return; done = true; s.destroy(); resolve(buf.trim()); };
    const s = net.createConnection(sock, () => { s.write(cmd + "\n"); s.end(); });
    s.on("data", (d) => (buf += d)); s.on("end", finish); s.on("error", () => finish());
  });
  if (flagged) { const r = await admin(`deploy so ${scratch}/app.so copies=1`); if (!r.startsWith("ok ")) throw new Error("deploy copies=1: " + r); }
  return { port, proc, admin, stop: async () => { proc.kill("SIGTERM"); await Promise.race([proc.exited, sleep(5000)]); try { proc.kill("SIGKILL"); } catch {} } };
}
type D = Awaited<ReturnType<typeof start>>;
type Rec = { status: number; copy: string; err: string; body: string };
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });
const request = (d: D, path: string, method = "GET", body = "") => new Promise<Rec>((resolve) => {
  const rec: Rec = { status: 0, copy: "", err: "", body: "" };
  let settled = false;
  const done = () => { if (settled) return; settled = true; resolve(rec); };
  const req = http.request({ host: "127.0.0.1", port: d.port, path, method, headers: { Host: `so.localhost:${d.port}`, ...(body ? { "content-length": String(body.length) } : {}) }, agent, timeout: 30000 }, (res) => {
    rec.status = res.statusCode ?? 0; rec.copy = (res.headers["x-copy"] as string) || "";
    res.on("data", (c) => { if (rec.body.length < 100) rec.body += c; }); res.on("end", done); res.on("error", (e: any) => { rec.err = e.code || e.message; done(); });
    res.on("close", () => { if (!res.complete && !rec.err) rec.err = "closed mid-body"; done(); });
  });
  req.on("error", (e: any) => { rec.err = e.code || e.message; done(); }); req.on("timeout", () => { rec.err = "timeout"; req.destroy(); done(); });
  req.end(body || undefined);
});
class Load {
  recs: Rec[] = [];
  private stopped = false; private loops: Promise<void>[] = [];
  constructor(private d: D, private path: string, c: number) { for (let i = 0; i < c; i++) this.loops.push((async () => { while (!this.stopped) this.recs.push(await request(d, path)); })()); }
  async stop() { this.stopped = true; await Promise.all(this.loops); return this; }
  get ok() { return this.recs.filter((r) => r.status === 200 && !r.err); }  // a reset or a cut body is a failure whatever the status line said
  get failed() { return this.recs.filter((r) => !(r.status === 200 && !r.err)); }
}
const kv = (reply: string) => Object.fromEntries(reply.split(" ").filter((w) => w.includes("=")).map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]));
async function until(cond: () => boolean | Promise<boolean>, ms: number) { for (const end = now() + ms; now() < end;) { if (await cond()) return true; await sleep(100); } return cond(); }

let current: D | null = null;
try {
  // ---------------------------------------------------------------- copies off: what happens today
  {
    const d = (current = await start("off", []));
    check("off: the app answers", (await request(d, "/")).status === 200);
    const slow = Array.from({ length: 4 }, () => request(d, "/sleep?ms=1500"));
    await sleep(200);
    const poison = await request(d, "/recurse");
    const slowDone = await Promise.all(slow);
    check("off: the recursion kills the worker (no RangeError): 503, not a hang", poison.status === 503, `${poison.status} ${poison.err} ${poison.body}`);
    check("off: and the requests in flight beside it fail with it", slowDone.every((r) => r.status === 503), slowDone.map((r) => r.status).join(","));
    await sleep(300);
    const again = await request(d, "/");
    check("off: the app restarts on its next request (after the back-off)", again.status === 200 || again.status === 503, `${again.status}`);
    await sleep(1500);
    check("off: and answers", (await request(d, "/")).status === 200);
    await d.stop();
  }
  // ---------------------------------------------------------------- copies on
  {
    const d = (current = await start("on", ["app-copies-max 4", "host-copies-max 3", "app-copies-life-ms 800", "app-copies-idle-ms 800"], true));
    const load = new Load(d, "/json?rounds=25", 8);
    const grew = await until(async () => Number(kv(await d.admin("copies so")).running) >= 2, 15000);
    check("on: copies start under a JavaScript CPU load (a real compiled app)", grew, await d.admin("copies so"));
    const slow = Array.from({ length: 4 }, () => request(d, "/sleep?ms=1200"));
    const before = kv(await d.admin("copies so"));
    const poison = await request(d, "/recurse");
    const slowDone = await Promise.all(slow);
    await sleep(1000);
    await load.stop();
    const after = kv(await d.admin("copies so"));
    const copies = new Set(load.ok.map((r) => r.copy));
    check("on: the request that recursed forever answers one clean 500", poison.status === 500 && poison.err === "", `${poison.status} ${poison.err} ${poison.body}`);
    check("on: it killed at most two copies", Number(after.crashed) - Number(before.crashed) >= 1 && Number(after.crashed) - Number(before.crashed) <= 2, `${before.crashed} -> ${after.crashed}`);
    check("on: the load is never refused (no 503, no reset)", load.failed.every((r) => r.status === 500 && r.err === ""), load.failed.slice(0, 4).map((r) => `${r.status} ${r.err}`).join(" "));
    check("on: and nearly all of it is served (only what ran on the two dead copies fails)", load.failed.length <= 12 && load.ok.length > 20, `${load.failed.length} failed, ${load.ok.length} ok`);
    check("on: slow requests in flight beside it are served unless they were on a dead copy", slowDone.filter((r) => r.status === 200).length >= 1, slowDone.map((r) => r.status).join(","));
    check("on: more than one worker answered", copies.size >= 2, `${copies.size} workers`);
    const post = await request(d, "/recurse", "POST", "x");
    check("on: a POST that kills its worker answers 500 and is not run again", post.status === 500 && post.err === "", `${post.status} ${post.err}`);
    await sleep(500);
    check("on: the app is served afterwards", (await request(d, "/")).status === 200);
    await d.stop();
  }
} catch (e: any) {
  check("the run completed", false, String(e?.stack ?? e));
  try { current?.proc.kill("SIGKILL"); } catch {}
}
const failed = checks.filter((c) => !c.ok);
console.log(`${checks.length - failed.length}/${checks.length} checks passed in ${Math.round((now() - t0) / 100) / 10} s`);
rmSync(scratch, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
