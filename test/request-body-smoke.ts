// Streamed request bodies (compatibility date 2026-11-01) under load: RUNTIME_DIR BODY_APP.so. Linux, systemd --user, no root.
//   bun test/request-body-smoke.ts RUNTIME_DIR BODY_APP.so
//
// RUNTIME_DIR holds native-host, module-a.so and libsprout-native.so (a generation's native-host/); BODY_APP.so is
// test/fixtures/body-app compiled with build/compile-app.ts (the qualification run does it).
//
// Two bugs the memory survey found on 2026-12-07, run as the survey and
// `sproutd serve` run apps (`sandbox open`: RLIMIT_DATA from memory-mb, RLIMIT_NOFILE 1024 per worker):
//   fd leak     /terminate: a pipe whose transform terminates cancels request.body while a read is parked on a host timer; the
//               body was closed and later forgotten without waking that read, so its timer (a timerfd) and closure stayed for the
//               worker's life, one per request, until the worker hit its 1,024 descriptors and died
//   unread      /ignore: the answer never closed a body the app did not read, for two reasons, each enough on its own: the
//               bridge recorded the body on the request only after the handler ran (a handler that answers at once had its
//               request finished and freed by then), and the prelude's request.body pulled once on its own (highWaterMark 1),
//               which marked the body as read. Every unread body kept its buffer (64 KiB mapped) in the worker until
//               RLIMIT_DATA failed an allocation and the worker aborted (503 "app restarting", host log "IPC peer exited")
// Checks, each on a daemon of its own (one app, memory-mb 64 as on the Cloud):
//   fds    FD_REQUESTS (2,000) POSTs to each of /terminate, /pipe, /reader and /text: every one 200, the workers' fd count
//          flat, no restart
//   load   LOAD_SECONDS (30) of 50 concurrent keep-alive clients POSTing 63 B to /text (reads it), then to /ignore (never
//          reads it; half the clients send the body in a second write, after the headers): 0 errors on both, no restart,
//          /ignore's peak PSS within 1.5x (+4 MiB) of /text's
// Exit status 1 when any check fails; the last line is a JSON summary.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
if (argv.length < 2 || process.platform !== "linux") {
  console.error("usage: bun test/request-body-smoke.ts RUNTIME_DIR BODY_APP.so  (Linux)");
  process.exit(2);
}
const runtime = resolve(argv[0]!), module = resolve(argv[1]!);
for (const f of [join(runtime, "native-host"), join(runtime, "module-a.so"), join(runtime, "libsprout-native.so"), module])
  if (!existsSync(f)) { console.error(`missing ${f}`); process.exit(2); }

const FD_REQUESTS = Number(process.env.FD_REQUESTS ?? 2000), LOAD_SECONDS = Number(process.env.LOAD_SECONDS ?? 30), CLIENTS = 50;
const SPLIT = process.env.SPLIT ?? "half";  // which /ignore clients send the body in a second write: half, all or none
const ANSWER_MS = 5000;  // one request's answer, under load
const FD_SLACK = 16;  // a few fds may come and go (a timer, a socket); a leak is one per request
const SMALL = '{"users":[{"name":"a"},{"name":"b"}],"pad":"' + "x".repeat(25) + '"}';  // 63 B, the survey's body
const BIG = JSON.stringify({ users: Array.from({ length: 20 }, (_, i) => ({ id: i, name: "user" + i, email: `u${i}@example.com` })) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 200));
};

// The processes under PID (the fork server and the app's workers), from /proc.
function descendants(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    try {
      const stat = readFileSync(`/proc/${e}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const list = children.get(ppid) ?? [];
      list.push(Number(e));
      children.set(ppid, list);
    } catch {}
  }
  const out: number[] = [];
  const walk = (p: number) => { for (const c of children.get(p) ?? []) { out.push(c); walk(c); } };
  walk(pid);
  return out;
}
const fdCount = (pids: number[]) => pids.reduce((n, p) => { try { return n + readdirSync(`/proc/${p}/fd`).length; } catch { return n; } }, 0);
const pssKiB = (pids: number[]) => pids.reduce((n, p) => {
  try { return n + Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/smaps_rollup`, "utf8"))?.[1] ?? 0); } catch { return n; }
}, 0);

type Daemon = { proc: ChildProcess; port: number; scratch: string; unit: string };
let current: Daemon | null = null;
async function startDaemon(tag: string): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-reqbody-${process.pid}-${tag}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
  writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", `app body ${module}`, "host body body.localhost",
    "limits body memory-mb 64", "sandbox open", "cgroup off", ""].join("\n"));
  // A capped systemd scope of its own, as test/abandoned-body-smoke.ts: stopping it takes the workers with the daemon (never pkill).
  const unit = `sb-reqbody-${process.pid}-${tag}`;
  const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "MemoryMax=1G", "-p", "MemorySwapMax=0",
    join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
    { cwd: scratch, stdio: ["ignore", "pipe", openSync(join(scratch, "stderr.log"), "w")], detached: true });
  const daemon: Daemon = { proc, port: 0, scratch, unit };
  current = daemon;
  const first = await new Promise<string>((done) => {
    let buf = "";
    proc.stdout!.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) done(buf.slice(0, i)); });
    proc.on("exit", () => done(""));
    setTimeout(() => done(""), 30000);
  });
  proc.stdout!.resume();
  if (!first.startsWith("{")) throw new Error("the daemon did not start: " + readFileSync(join(scratch, "stderr.log"), "utf8").slice(-600));
  daemon.port = JSON.parse(first).port as number;
  return daemon;
}
function stopDaemon(d: Daemon | null) {
  if (!d) return "";
  // The log as it stands before the stop: stopping the scope signals the workers too, and one that dies before the daemon is logged.
  let log = "";
  try { log = readFileSync(join(d.scratch, "stderr.log"), "utf8"); } catch {}
  Bun.spawnSync(["systemctl", "--user", "stop", `${d.unit}.scope`], { stdout: "ignore", stderr: "ignore" });
  try { d.proc.kill(); } catch {}
  if (!process.env.SMOKE_KEEP) rmSync(d.scratch, { recursive: true, force: true });  // SMOKE_KEEP=1: keep the logs and the app's state
  if (current === d) current = null;
  return log;
}
// The native-host pid: the scope's process that systemd-run became.
const hostPid = (d: Daemon) => d.proc.pid!;
const workers = (d: Daemon) => descendants(hostPid(d));

// A keep-alive HTTP/1.1 client: POST BODY to PATH, one request at a time; resolves each answer's status and body.
class Client {
  private socket: net.Socket;
  private raw: Buffer = Buffer.alloc(0);
  private waiting: ((r: { status: number; body: string }) => void) | null = null;
  private failed: ((e: Error) => void) | null = null;
  constructor(port: number) {
    this.socket = net.connect(port, "127.0.0.1");
    this.socket.setNoDelay(true);
    this.socket.on("data", (d: Buffer) => { this.raw = this.raw.length ? Buffer.concat([this.raw, d]) : d; this.parse(); });
    const gone = (e?: Error) => { const f = this.failed; this.waiting = this.failed = null; f?.(e ?? new Error("connection closed")); };
    this.socket.on("error", gone);
    this.socket.on("close", () => gone());
  }
  private parse() {
    const at = this.raw.indexOf("\r\n\r\n");
    if (at < 0 || !this.waiting) return;
    const head = this.raw.subarray(0, at).toString("latin1").split("\r\n");
    const length = Number(head.find((h) => /^content-length:/i.test(h))?.split(":")[1]?.trim() ?? 0);
    if (this.raw.length - at - 4 < length) return;
    const body = this.raw.subarray(at + 4, at + 4 + length).toString("utf8");
    this.raw = this.raw.subarray(at + 4 + length);
    const w = this.waiting;
    this.waiting = this.failed = null;
    w({ status: Number(head[0]?.split(" ")[1] ?? 0), body });
  }
  // SPLIT: the body goes in a second write after the headers, so the app may answer before it is in.
  post(path: string, body: string, split = false) {
    return new Promise<{ status: number; body: string }>((resolveIt, rejectIt) => {
      if (this.socket.destroyed) return rejectIt(new Error("connection closed"));
      // An answer that never comes (a worker that died mid-request) is an error, not a hang: the caller reconnects.
      const timer = setTimeout(() => { this.socket.destroy(); }, ANSWER_MS);
      // A split request is over once its answer is in AND its body has gone out (the next request must not overtake it).
      let answer: { status: number; body: string } | null = null, sent = !split;
      const finish = () => { if (answer && sent) { clearTimeout(timer); resolveIt(answer); } };
      const done = (r: { status: number; body: string }) => { answer = r; finish(); };
      const fail = (e: Error) => { clearTimeout(timer); rejectIt(e); };
      this.waiting = done;
      this.failed = fail;
      const head = `POST ${path} HTTP/1.1\r\nHost: body.localhost\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`;
      if (!split) this.socket.write(head + body);
      else {
        this.socket.write(head);
        setTimeout(() => { if (!this.socket.destroyed) this.socket.write(body); sent = true; finish(); }, 1);
      }
    });
  }
  close() { this.socket.destroy(); }
}

// FD_REQUESTS POSTs to PATH on one connection (reopened if it fails): the fd count of the workers before and after.
async function fdRun(d: Daemon, path: string) {
  // /terminate counts the bytes of the first chunk only, however the body was split.
  const ok = (b: string) => (path === "/terminate" ? /^bytes:[1-9]\d*$/.test(b) : b === `bytes:${BIG.length}`);
  let client = new Client(d.port), errors = 0, firstError = "";
  const one = async () => {
    try {
      const r = await client.post(path, BIG);
      if (r.status !== 200 || !ok(r.body)) { errors++; firstError ||= `${r.status} ${r.body.slice(0, 80)}`; }
    } catch (e) { errors++; firstError ||= String(e); client.close(); client = new Client(d.port); }
  };
  for (let i = 0; i < 50; i++) await one();  // warm: the worker's own fds settle
  const pidsBefore = workers(d), before = fdCount(pidsBefore);
  for (let i = 0; i < FD_REQUESTS; i++) await one();
  const pidsAfter = workers(d), after = fdCount(pidsAfter);
  client.close();
  const restarted = pidsAfter.some((p) => !pidsBefore.includes(p)) || pidsBefore.some((p) => !pidsAfter.includes(p));
  check(`fds ${path}: ${FD_REQUESTS} streamed-body requests all answer 200`, errors === 0, `${errors} errors ${firstError}`);
  check(`fds ${path}: the workers' fd count stays flat (within ${FD_SLACK})`, after - before <= FD_SLACK, `${before} -> ${after} over ${FD_REQUESTS} requests`);
  check(`fds ${path}: no worker restarted`, !restarted, `pids ${pidsBefore.join(",")} -> ${pidsAfter.join(",")}`);
  return { path, before, after, errors };
}

// LOAD_SECONDS of CLIENTS concurrent keep-alive clients POSTing SMALL to PATH: errors, requests and the peak PSS of the workers.
async function loadRun(d: Daemon, path: string) {
  const expect = path === "/ignore" ? "ok" : `bytes:${SMALL.length}`;
  const deadline = performance.now() + LOAD_SECONDS * 1000;
  let requests = 0, errors = 0, firstError = "", peak = 0, stop = false;
  const pids0 = workers(d);
  const sampler = (async () => { while (!stop) { peak = Math.max(peak, pssKiB(workers(d))); await sleep(50); } })();
  await Promise.all(Array.from({ length: CLIENTS }, async (_, index) => {
    const split = path === "/ignore" && (SPLIT === "all" || (SPLIT === "half" && index % 2 === 1));
    let client = new Client(d.port);
    while (performance.now() < deadline) {
      requests++;
      try {
        const r = await client.post(path, SMALL, split);
        if (r.status !== 200 || r.body !== expect) { errors++; firstError ||= `${r.status} ${r.body.slice(0, 80)}`; }
      } catch (e) { errors++; firstError ||= String(e); client.close(); client = new Client(d.port); await sleep(5); }
    }
    client.close();
  }));
  stop = true;
  await sampler;
  const pids1 = workers(d);
  const restarted = pids1.some((p) => !pids0.includes(p)) || pids0.some((p) => !pids1.includes(p));
  const peakMiB = peak / 1024;
  check(`load ${path}: ${CLIENTS} clients for ${LOAD_SECONDS} s, 0 errors`, errors === 0, `${errors} errors / ${requests} requests ${firstError}`);
  check(`load ${path}: no worker restarted`, !restarted, `pids ${pids0.join(",")} -> ${pids1.join(",")}`);
  console.log(`load ${path}: ${requests} requests, ${errors} errors, peak ${peakMiB.toFixed(2)} MiB PSS`);
  return { path, requests, errors, peakMiB };
}

const results: Record<string, unknown> = {};
let failed = false;
try {
  for (const path of ["/terminate", "/pipe", "/reader", "/text"]) {
    const d = await startDaemon("fd" + path.slice(1));
    results["fds" + path] = await fdRun(d, path);
    const log = stopDaemon(d);
    check(`fds ${path}: the host logged no worker exit`, !/IPC peer exited/.test(log), log.match(/.*IPC peer exited.*/)?.[0] ?? "");
  }
  const reads = await startDaemon("read");
  await new Client(reads.port).post("/text", SMALL).catch(() => {});  // boot the worker before sampling
  await sleep(500);
  const read = await loadRun(reads, "/text");
  const readLog = stopDaemon(reads);
  const ignores = await startDaemon("ignore");
  await new Client(ignores.port).post("/ignore", SMALL).catch(() => {});
  await sleep(500);
  const ignore = await loadRun(ignores, "/ignore");
  const ignoreLog = stopDaemon(ignores);
  results.load = { read, ignore };
  // What the host said, once per distinct line (the reason a worker died is among them).
  const said = (log: string) => [...new Set(log.split("\n").filter(Boolean))].slice(0, 12).join(" | ");
  if (read.errors || ignore.errors) console.log("daemon stderr (distinct lines):", said(readLog), "||", said(ignoreLog));
  check("load: the host logged no worker exit", !/IPC peer exited/.test(readLog + ignoreLog), (readLog + ignoreLog).match(/.*IPC peer exited.*/)?.[0] ?? "");
  check("load: an unread body costs about what a read one does (peak within 1.5x + 4 MiB)", ignore.peakMiB <= read.peakMiB * 1.5 + 4,
    `ignore ${ignore.peakMiB.toFixed(2)} MiB, read ${read.peakMiB.toFixed(2)} MiB`);
} catch (e) {
  check("the smoke ran to the end", false, e instanceof Error ? e.message : e);
} finally {
  const log = stopDaemon(current);
  failed = checks.some((c) => !c.ok);
  if (failed && log) console.log("daemon stderr (tail):\n" + log.slice(-1500));
  console.log(JSON.stringify({ checks, results, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
process.exit(failed ? 1 : 0);
