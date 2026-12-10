// F1 of review 121 (the Durable Object sweep gets its own alarm): a worker that hosts a Durable Object
// pinned by a plain accept() WebSocket, with no timers. The object's deadline passes while it is pinned, so every sweep
// re-parks 50 ms on: the stuck case the alarm's min-gap exists for. The worker's quiet tick must still slow down like any
// idle worker's (about two wakes a second as the 500 ms tick gave, never the twenty an exact re-park would), and when the
// socket closes the object must be evicted at its deadline, not left stuck awake. (A plain accept() socket keeps the record
// in the prelude's socket list, so the object stays awake but is not idle; the objects_pinned counter counts timers, fetch
// and streamed responses instead, so this test reads objects_awake and evicted_idle.)
//
//   bun test/do-pinned-slow-tick-smoke.ts RUNTIME_DIR WS_HIB_EVICT_APP.so
//
// RUNTIME_DIR is a built generation's native-host folder (out/ci/generation/native-host); WS_HIB_EVICT_APP.so is
// test/fixtures/ws-hib-evict-app compiled with build/compile-app.ts (the /plain?room=ID&mode=plain route accepts it plainly).
// Linux, no root: an open sandbox and no cgroup, started as test/idle-wake-smoke.ts --part do starts it. The pinned window
// starts after SETTLE_MS (9 s), past the worker's 3 s fast window and the object's DO_IDLE_MS (5 s) deadline, so what it
// counts is the slow tick plus the short re-parks. Then the socket closes and one plain request restarts the object's idle
// clock; DO_IDLE_MS outlasts the 3 s fast window that request starts, so at the deadline the tick is slow (5 s) and only the
// sweep's alarm can evict it on time. A build without the alarm is 3-5 s late, which is what this test catches.
// Exit status 1 when any check fails; the last line is a JSON summary with the measurements.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";
import { WS } from "./wsclient.ts";

const [dirArg, appArg] = process.argv.slice(2);
if (!dirArg || !appArg || process.platform !== "linux") {
  console.error("usage: bun test/do-pinned-slow-tick-smoke.ts RUNTIME_DIR WS_HIB_EVICT_APP.so  (Linux)");
  process.exit(2);
}
const dir = resolve(dirArg), app = resolve(appArg);
for (const f of [join(dir, "native-host"), app, join(dir, "module-a.so"), join(dir, "libsprout-native.so")])
  if (!existsSync(f)) { console.error(`missing ${f}`); process.exit(2); }
const num = (name: string, fallback: number) => (process.env[name] ? Number(process.env[name]) : fallback);
const DO_IDLE_MS = num("DO_IDLE_MS", 5000), SETTLE_MS = num("SETTLE_MS", 9000), PIN_S = num("PIN_S", 10);
const EMPTY_S = num("EMPTY_S", 6), EVICT_WAIT_MS = num("EVICT_WAIT_MS", 12_000), EVICT_LATE_MS = num("EVICT_LATE_MS", 1500);
const MAX_PINNED_WAKES_PER_S = num("MAX_PINNED_WAKES_PER_S", 3), MAX_WAKES_PER_S = 1;
// The deadline must pass while the quiet tick is slow, or the tick alone could evict on time and the alarm would go untested.
if (DO_IDLE_MS < 4500) throw new Error(`DO_IDLE_MS ${DO_IDLE_MS}: must outlast the 3 s fast window plus the 500 ms tick (at least 4500)`);
if (SETTLE_MS <= DO_IDLE_MS + 3000) throw new Error(`SETTLE_MS ${SETTLE_MS}: must be past DO_IDLE_MS ${DO_IDLE_MS} plus the 3 s fast window`);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok: !!ok, detail: text.slice(0, 400) });
  console.log(ok ? "PASS" : "FAIL", name, text.slice(0, 300));
};
const results: Record<string, unknown> = {};
const r3 = (x: number) => Math.round(x * 1000) / 1000;

// One daemon in a scratch directory of its own: stop() kills the frontend, the fork server and the workers follow it, and
// nothing else is touched. Open sandbox and no cgroup, workers started on first request (as study 113 measured it).
type Daemon = { port: number; proc: ChildProcess; scratch: string; admin: (...l: string[]) => Promise<string>; stop: () => Promise<void> };
async function start(name: string, extra: string[]): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-do-pinned-${name}-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  const runtime = join(scratch, "runtime");
  mkdirSync(runtime, { recursive: true });
  for (const n of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(dir, n), join(runtime, n));
  const lines = [
    `runtime ${runtime}`, "state state", "port 0", "admin admin.sock", "sandbox open", "cgroup off", "boot lazy",
    `reap-ms ${3_600_000}`, `app a0 ${app}`, "host a0 a0.localhost", ...extra,
  ];
  writeFileSync(join(scratch, "sproutd.conf"), lines.join("\n") + "\n");
  // SB_CAP_MEM (and SB_CAP_CPU): run the daemon in a capped systemd scope, as app-copies-smoke and the other smokes of the
  // requalification do on the bench host (do-eviction-smokes.sh sets 768M/100%). Unset, the daemon runs as before.
  const unit = process.env.SB_CAP_MEM ? `sb-do-pinned-${name}-${process.pid}` : "";
  const cap = unit
    ? ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", `MemoryMax=${process.env.SB_CAP_MEM}`, "-p", "MemorySwapMax=0", ...(process.env.SB_CAP_CPU ? ["-p", `CPUQuota=${process.env.SB_CAP_CPU}`] : [])]
    : [];
  const command = [...cap, join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")];
  const proc = spawn(command[0]!, command.slice(1),
    { cwd: scratch, stdio: ["ignore", "pipe", openSync(join(scratch, "stderr.log"), "w")] });
  const port = await new Promise<number>((done) => {
    let out = "";
    const timer = setTimeout(() => done(0), 120_000);
    proc.stdout!.on("data", (d: Buffer) => { out += d; const line = out.split("\n")[0]; if (out.includes("\n")) { clearTimeout(timer); try { done(JSON.parse(line!).port ?? 0); } catch { done(0); } } });
    proc.on("exit", () => { clearTimeout(timer); done(0); });
  });
  const admin = (...l: string[]) => adminSocket(join(scratch, "admin.sock"), ...l);
  const stop = async () => {
    if (unit) spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });
    if (proc.exitCode === null) { proc.kill("SIGTERM"); await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(5000)]); }
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    if (!process.env.KEEP) rmSync(scratch, { recursive: true, force: true });
  };
  if (!port) { console.error(readFileSync(join(scratch, "stderr.log"), "utf8").slice(-2000)); await stop(); throw new Error(`${name}: the daemon did not start`); }
  return { port, proc, scratch, admin, stop };
}
const sched = (pid: number) => { try { const [run, , slices] = readFileSync(`/proc/${pid}/schedstat`, "utf8").trim().split(" ").map(Number); return { run: run!, slices: slices! }; } catch { return null; } };
// Worker PIDs from the admin socket (`app ID pid:N ...`; a stopped worker says asleep).
const workerPids = async (d: Daemon) => (await d.admin("list")).split("\n").map((l) => /^app \S+ pid:(\d+)/.exec(l)?.[1]).filter(Boolean).map(Number);
// Wakeups a second of one process over the next SECONDS (its scheduling count, /proc/PID/schedstat).
const wakesOver = async (pid: number, seconds: number) => {
  const a = sched(pid), t0 = performance.now();
  await sleep(seconds * 1000);
  const b = sched(pid), took = (performance.now() - t0) / 1000;
  return a && b ? r3((b.slices - a.slices) / took) : NaN;
};
// One admin line answered by one line, read up to its newline (adminSocket waits 200 ms of quiet after any answer: too slow
// to poll with). `objects ID` is the frontend's copy of the worker's last note, so polling it never wakes the worker.
const adminLine = (d: Daemon, line: string) => new Promise<string>((done) => {
  const sock = net.connect(join(d.scratch, "admin.sock"));
  let data = "";
  const finish = () => { sock.destroy(); done(data.trim()); };
  sock.on("data", (c) => { data += c; if (data.includes("\n")) finish(); });
  sock.on("close", finish).on("error", finish).on("connect", () => sock.write(line + "\n"));
});
const counter = (note: string, key: string) => Number(new RegExp(`${key}=(\\d+)`).exec(note)?.[1] ?? -1);

async function main() {
  const d = await start("pinned", [`limits a0 do-idle-ms ${DO_IDLE_MS}`]);
  try {
    const room = `p-${process.pid}-${Date.now()}`;
    const ws = await WS.connect(d.port, `/plain?room=${room}&mode=plain`, { host: "a0.localhost", timeout: 120 });
    ws.send("one");
    const first = await ws.recv();
    check("a plain accept() socket reaches the object (boot 1)", first.kind === "text" && first.text === "plain boot 1: one", first);
    const [pid] = await workerPids(d);
    if (!pid) throw new Error("no worker");
    // Let the object's deadline pass while it is pinned and the worker's 3 s fast window end: from here the tick is slow and
    // every sweep re-parks 50 ms on. The note is the frontend's copy, so reading it does not count as activity.
    await sleep(SETTLE_MS);
    const pinnedBefore = await adminLine(d, "objects a0");
    const wakesPinned = await wakesOver(pid, PIN_S);
    const pinnedAfter = await adminLine(d, "objects a0");
    results.pinned = { doIdleMs: DO_IDLE_MS, seconds: PIN_S, wakesPerS: wakesPinned, before: pinnedBefore, after: pinnedAfter };
    check(`an object pinned past its deadline, with no timers, holds the worker to at most ${MAX_PINNED_WAKES_PER_S} wakes a second (not the exact re-park's twenty)`, wakesPinned <= MAX_PINNED_WAKES_PER_S, results.pinned);
    check("and the object is not evicted while the socket lives", counter(pinnedBefore, "evicted_idle") === 0 && counter(pinnedAfter, "evicted_idle") === 0 && counter(pinnedBefore, "objects_awake") >= 1 && counter(pinnedAfter, "objects_awake") >= 1, { evictedBefore: counter(pinnedBefore, "evicted_idle"), evictedAfter: counter(pinnedAfter, "evicted_idle"), awakeBefore: counter(pinnedBefore, "objects_awake"), awakeAfter: counter(pinnedAfter, "objects_awake") });
    // The close unpins the object. Its idle clock runs from its last in-object event (a pinned object is due as soon as the
    // pin goes), so one plain request restarts it: DO_IDLE_MS is longer than the 3 s fast window the request starts, so by
    // the deadline the quiet tick is slow (5 s) and only the sweep's alarm can fire it. Without the alarm the sweep waits
    // for the next slow tick, 3-5 s late; this bound is what makes the test fail on such a build.
    await ws.close(1000, "done");
    const answer = await fetch(`http://127.0.0.1:${d.port}/closes?room=${room}`, { headers: { host: "a0.localhost" }, signal: AbortSignal.timeout(30_000) });
    await answer.text();
    const idleFrom = performance.now();
    let evicted = 0, awake = counter(pinnedAfter, "objects_awake");
    const end = idleFrom + EVICT_WAIT_MS;
    while (performance.now() < end) {
      const note = await adminLine(d, "objects a0");
      evicted = counter(note, "evicted_idle");
      awake = counter(note, "objects_awake");
      if (evicted >= 1 && awake === 0) break;
      await sleep(10);
    }
    const evictedAfterMs = r3(performance.now() - idleFrom);
    results.afterClose = { status: answer.status, evictedAfterMs, evicted, awake };
    check(`the object is evicted at its deadline (between ${DO_IDLE_MS - 500} and ${DO_IDLE_MS + EVICT_LATE_MS} ms after its last event, not left to the 5 s tick)`, answer.status === 200 && evicted >= 1 && evictedAfterMs >= DO_IDLE_MS - 500 && evictedAfterMs <= DO_IDLE_MS + EVICT_LATE_MS, results.afterClose);
    check("and the object left memory", awake === 0, awake);
    // The eviction itself is work: let the worker's 3 s fast window end before counting the empty worker's wakes.
    await sleep(4000);
    const wakesEmpty = await wakesOver(pid, EMPTY_S);
    results.empty = { seconds: EMPTY_S, wakesPerS: wakesEmpty };
    check(`with the object evicted the worker wakes at most ${MAX_WAKES_PER_S} time a second`, wakesEmpty <= MAX_WAKES_PER_S, results.empty);
    check("and it is the same worker (reap-ms off)", (await workerPids(d)).join() === String(pid));
    // A new instance proves the eviction, not just a counter.
    const ws2 = await WS.connect(d.port, `/plain?room=${room}&mode=plain`, { host: "a0.localhost", timeout: 120 });
    ws2.send("two");
    const second = await ws2.recv();
    check("the next request constructs the object again (boot 2)", second.kind === "text" && second.text === "plain boot 2: two", second);
    await ws2.close(1000, "done");
  } finally { await d.stop(); }
}

try { await main(); } catch (error) { check("the smoke ran", false, String(error)); }
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ results, checks, passed, total: checks.length }));
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
