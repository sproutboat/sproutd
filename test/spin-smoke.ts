// S1: a worker that never returns to its event loop must not stop the host.
//   bun test/spin-smoke.ts NATIVE_HOST_DIR [--mode uids|plain|nocgroup]   (Linux; the generation's native-host/, with proof/spin-module.so)
//
// A stand-in runtime (test/fixtures/spin-module.c) loops forever in a request handler (/spin) or, for an app whose id contains "spininit", in
// its init. The frontend retires such a worker when its CPU budget is spent (or the 5 s ready timeout passes), but the worker never reads the
// end-of-file it is given, so only a signal ends it. The fork server holds CAP_SETUID, CAP_SETGID and CAP_CHOWN and no CAP_KILL: with per-app
// uids its kill() fails with EPERM, and it used to wait for the dead-to-be forever, so no app on the host could wake, deploy or retire.
//
// What it pins, and what it did before the fix (the run to compare with is the unfixed native-host: the checks that fail are the fix):
//   spinning handler   the request answers 503 at its CPU budget; the spinner's pid is gone within 3 s; the other apps wake and deploy
//                      in milliseconds (before: the spinner ran on at 100% of a core and every wake and deploy hung)
//   spinning init      the wake fails at the ready budget and nothing of it is left running; the other apps wake afterwards. The budget is
//                      CPU, not wall clock (wait_ready in src/native-host.cpp: INIT_CPU_S = 5 s of the worker's CPU, INIT_WALL_S = 30 s of wall
//                      clock). With `cgroup on` the worker's cgroup has cpu.max = app-cpu-max percent of one core (50 by default), so a spinning init
//                      spends its 5 s of CPU in 10 s of wall clock: the limit is derived from both, not a fixed 9 s
//   a wall-time guard  every wait is bounded and the whole run is killed at 120 s, so a regression fails instead of hanging CI or a terminal
// Modes:
//   uids        the Cloud's configuration: `uids` and `cgroup on`, the daemon as a systemd unit with only those three capabilities (sudo, systemd-run)
//   plain       no uids, no cgroup, no sudo: the signal path (kill) alone
//   nocgroup    `uids` without `cgroup`: nothing can end the spinner (no CAP_KILL, no cgroup); the host must still answer. The spinner is
//               left to the unit's own stop, which kills the whole cgroup.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const modeIndex = process.argv.indexOf("--mode");
const mode = modeIndex < 0 ? "uids" : process.argv[modeIndex + 1];
const fixture = join(dir, "proof/spin-module.so");
if (process.platform !== "linux" || !existsSync(join(dir, "native-host")) || !existsSync(fixture) || !["uids", "plain", "nocgroup"].includes(mode)) {
  console.error("usage: bun test/spin-smoke.ts NATIVE_HOST_DIR [--mode uids|plain|nocgroup]  (Linux; native-host and proof/spin-module.so; uids and nocgroup need sudo and systemd)");
  process.exit(2);
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const t0 = performance.now();
const now = () => performance.now();
const secs = (ms: number) => Math.round(ms / 100) / 10;
const withUids = mode !== "plain", withCgroup = mode === "uids";
const BASE = 165536, CPU_MS = 1000, REAP_MS = 1500;
// The ready budget of a spawn (src/native-host.cpp wait_ready) and the per-app CPU share a worker's cgroup gets with `cgroup on` (DEFAULT_APP_CPU_PERCENT;
// this config sets no app-cpu-max). Without a cgroup a spinning init has a whole core. A spinning init is given up on after READY_MS of wall clock.
const INIT_CPU_S = 5, INIT_WALL_S = 30, APP_CPU_PERCENT = withCgroup ? 50 : 100;
const READY_MS = Math.min(INIT_WALL_S, INIT_CPU_S * 100 / APP_CPU_PERCENT) * 1000;

// The wall-time guard: nothing below waits without a limit, and this ends the run if something does.
const guard = setTimeout(() => { console.error("FAIL wall-time guard: the run took more than 120 s"); cleanup(); process.exit(1); }, 120_000);

const tag = `${process.pid}`;
const scratch = join("/tmp", `sb-spin-${tag}`);
const unit = `sb-spin-${tag}`;
rmSync(scratch, { recursive: true, force: true });
mkdirSync(join(scratch, "rt"), { recursive: true });
chmodSync(scratch, 0o755); chmodSync(join(scratch, "rt"), 0o755);
// The tenants must reach the runtime: a world-readable tree outside the build directory.
copyFileSync(fixture, join(scratch, "rt/module-a.so"));
writeFileSync(join(scratch, "rt/app.so"), "base");
copyFileSync(join(dir, "native-host"), join(scratch, "native-host"));
for (const f of ["rt/module-a.so", "rt/app.so", "native-host"]) chmodSync(join(scratch, f), f === "native-host" ? 0o755 : 0o644);
const APPS = ["spin", "calm1", "calm2", "spininit1", "slowinit1"];
writeFileSync(join(scratch, "sproutd.conf"), [
  `runtime ${scratch}/rt`, `state ${scratch}/state`, "port 0", `admin ${scratch}/admin.sock`, `reap-ms ${REAP_MS}`, "boot lazy",
  ...(withCgroup ? ["cgroup on"] : []), ...(withUids ? [`uids ${BASE}`] : []),
  ...APPS.flatMap((id) => [`app ${id} ${scratch}/rt/app.so`, `host ${id} ${id}.localhost`]),
  `limits spin cpu-ms ${CPU_MS}`, "",
].join("\n"));

const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${secs(now() - t0)}s] ${name}${detail ? ` (${detail})` : ""}`);
};

// ---------------------------------------------------------------- the daemon
let daemon: ReturnType<typeof Bun.spawn> | null = null;
function start() {
  const log = join(scratch, "stderr.log"), out = join(scratch, "stdout.log");
  if (withUids) {
    // As deploy/systemd/sproutd.service: the daemon's user, a delegated cgroup, the three capabilities and nothing else.
    const user = execFileSync("id", ["-un"]).toString().trim();
    execFileSync("sudo", ["-n", "systemd-run", `--unit=${unit}`, "--collect", "-p", `User=${user}`, "-p", "Delegate=yes",
      "-p", "AmbientCapabilities=CAP_SETUID CAP_SETGID CAP_CHOWN", "-p", "CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_CHOWN", "-p", "NoNewPrivileges=yes",
      "-p", `WorkingDirectory=${scratch}`, "-p", `StandardOutput=file:${out}`, "-p", `StandardError=file:${log}`,
      join(scratch, "native-host"), "serve", join(scratch, "sproutd.conf")], { stdio: "ignore" });
  } else {
    daemon = Bun.spawn([join(scratch, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: Bun.file(out), stderr: Bun.file(log) });
  }
}
function stop() {
  if (withUids) spawnSync("sudo", ["-n", "systemctl", "stop", unit], { stdio: "ignore" });
  else daemon?.kill();
}
function cleanup() {
  stop();
  if (withUids) spawnSync("sudo", ["-n", "rm", "-rf", "--one-file-system", scratch], { stdio: "ignore" });
  else rmSync(scratch, { recursive: true, force: true });
}
const port = async () => {
  for (let i = 0; i < 100; i++) {
    const m = /"port":(\d+)/.exec(existsSync(join(scratch, "stdout.log")) ? readFileSync(join(scratch, "stdout.log"), "utf8") : "");
    if (m) return Number(m[1]);
    await sleep(100);
  }
  throw new Error("the daemon did not start: " + (existsSync(join(scratch, "stderr.log")) ? readFileSync(join(scratch, "stderr.log"), "utf8") : ""));
};

function admin(cmd: string, limitMs = 10_000): Promise<{ reply: string; ms: number }> {
  return new Promise((resolveReply) => {
    const start = now();
    let buf = "", done = false;
    const finish = (extra = "") => { if (done) return; done = true; s.destroy(); clearTimeout(timer); resolveReply({ reply: (buf + extra).trim(), ms: now() - start }); };
    const timer = setTimeout(() => finish(" [no answer within " + limitMs + " ms]"), limitMs);
    const s = net.createConnection(join(scratch, "admin.sock"), () => { s.write(cmd + "\n"); s.end(); });
    s.on("data", (d) => (buf += d));
    s.on("end", () => finish());
    s.on("error", (e) => finish("socket error: " + e.message));
  });
}
let httpPort = 0;
function get(id: string, path: string, limitMs: number): Promise<{ status: number; ms: number; err: string }> {
  return new Promise((resolveGet) => {
    const start = now();
    let settled = false;
    const done = (status: number, err = "") => { if (settled) return; settled = true; resolveGet({ status, ms: now() - start, err }); };
    const req = http.request({ host: "127.0.0.1", port: httpPort, path, headers: { Host: `${id}.localhost:${httpPort}` }, agent: false, timeout: limitMs }, (res) => {
      res.resume(); res.on("end", () => done(res.statusCode ?? 0)); res.on("error", (e: any) => done(0, e.code ?? e.message));
    });
    req.on("timeout", () => { req.destroy(); done(0, "timeout"); });
    req.on("error", (e: any) => done(0, e.code ?? e.message));
    req.end();
  });
}
const pidOf = async (id: string) => {
  const line = (await admin("list")).reply.split("\n").find((l) => l.startsWith(`app ${id} `)) ?? "";
  const m = /pid:(\d+)/.exec(line);
  return m ? Number(m[1]) : 0;
};
const alive = (pid: number) => { try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1][0] !== "Z"; } catch { return false; } };
// Every process whose parent chain reaches ROOT.
function descendants(root: number): number[] {
  const parent = new Map<number, number>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try { parent.set(Number(name), Number(readFileSync(`/proc/${name}/stat`, "utf8").split(") ")[1].split(" ")[1])); } catch {}
  }
  const found = new Set<number>([root]);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of parent) if (!found.has(pid) && found.has(ppid)) { found.add(pid); grew = true; } }
  found.delete(root);
  return [...found];
}
const daemonPid = () => withUids ? Number(execFileSync("systemctl", ["show", "-p", "MainPID", "--value", unit]).toString().trim()) : daemon!.pid;
async function until(cond: () => boolean | Promise<boolean>, ms: number, step = 100) {
  const end = now() + ms;
  while (now() < end) { if (await cond()) return true; await sleep(step); }
  return cond();
}

// ---------------------------------------------------------------- the run
try {
  start();
  httpPort = await port();
  // Wake everything once, then see the spinner's pid.
  for (const id of ["spin", "calm1", "calm2"]) { const r = await get(id, "/fast", 10_000); if (r.status !== 200) throw new Error(`${id} did not wake: ${r.status} ${r.err}`); }
  const spinner = await pidOf("spin");
  check("the spinning app's worker is running", spinner > 0 && alive(spinner), `pid ${spinner}`);
  const host = daemonPid();

  // ---- a handler that never returns
  const spun = await get("spin", "/spin", 20_000);
  check("the spinning request is answered with 503 at its CPU budget", spun.status === 503 && spun.ms >= CPU_MS * 0.8 && spun.ms < CPU_MS + 3000, `status ${spun.status} ${spun.err} after ${Math.round(spun.ms)} ms`);
  if (mode === "nocgroup") {
    check("(no cgroup, no CAP_KILL: the spinner cannot be ended, and is left to the unit's stop)", alive(spinner), `pid ${spinner}`);
  } else {
    check("the spinner's process is gone within 3 s", await until(() => !alive(spinner), 3000), `pid ${spinner}`);
  }
  // The others go idle (reap-ms), so the next requests are wakes: spawns through the fork server.
  await sleep(REAP_MS + 1200);
  const wakes = await Promise.all(["calm1", "calm2"].map((id) => get(id, "/fast", 8000)));
  check("other apps wake (a fork server request) in under 3 s", wakes.every((w) => w.status === 200 && w.ms < 3000), wakes.map((w) => `${w.status} ${w.err} ${Math.round(w.ms)} ms`).join(", "));
  const deploy = await admin(`deploy calm1 ${scratch}/rt/app.so`, 8000);
  check("a deploy (a retire and a spawn) answers in under 3 s", deploy.reply.startsWith("ok ") && deploy.ms < 3000, `${deploy.reply} after ${Math.round(deploy.ms)} ms`);
  const again = await get("calm2", "/fast", 8000);
  check("the host still answers", again.status === 200, `${again.status} ${again.err}`);

  // ---- an init that never returns
  await sleep(REAP_MS + 1200);
  const before = new Set(descendants(host));
  const init = await get("spininit1", "/fast", READY_MS + 10_000);
  check(`a wake whose init never returns fails at the ready budget (${INIT_CPU_S} s of CPU at ${APP_CPU_PERCENT}% of a core: ${READY_MS / 1000} s)`,
    init.status >= 500 && init.ms >= READY_MS * 0.9 && init.ms < READY_MS + 3000, `status ${init.status} ${init.err} after ${Math.round(init.ms)} ms`);
  const hostLog = () => (existsSync(join(scratch, "stderr.log")) ? readFileSync(join(scratch, "stderr.log"), "utf8") : "");
  check("the fork server tried the init, and gave up on it", /app \d+ initialization failed/.test(hostLog()), hostLog().split("\n").filter((l) => l.includes("initialization")).join(" | "));
  const stray = () => descendants(host).filter((p) => !before.has(p) && alive(p));
  if (mode === "nocgroup") check("(no cgroup: the spinning init is left to the unit's stop)", stray().length > 0, `pids ${stray().join(",")}`);
  else check("nothing of the spinning init is left running", await until(() => stray().length === 0, 3000), `pids ${stray().join(",")}`);
  const after = await Promise.all(["calm1", "calm2"].map(async (id) => { await sleep(0); return get(id, "/fast", 8000); }));
  check("other apps answer after it", after.every((w) => w.status === 200 && w.ms < 3000), after.map((w) => `${w.status} ${w.err} ${Math.round(w.ms)} ms`).join(", "));
  // ---- an init that is slow but does no work (the 2026-11-16 incident: memory.high throttling of the Cloud slice while a build ran)
  // It sleeps 7 s before it reports ready. The ready wait is a CPU budget with a wall cap, not 5 s of wall clock, so the wake succeeds.
  const slow = await get("slowinit1", "/fast", 20_000);
  check("a wake whose init is slow (7 s, no CPU) succeeds instead of being killed at 5 s", slow.status === 200 && slow.ms >= 6500 && slow.ms < 15_000, `status ${slow.status} ${slow.err} after ${Math.round(slow.ms)} ms`);
  check("and no initialization failure is logged for it", !/app 4 initialization failed/.test(hostLog()), hostLog().split("\n").filter((l) => l.includes("initialization")).join(" | "));
  await sleep(REAP_MS + 1200);
  const last = await Promise.all(["calm1", "calm2"].map((id) => get(id, "/fast", 8000)));
  check("and wake once more", last.every((w) => w.status === 200 && w.ms < 3000), last.map((w) => `${w.status} ${w.err} ${Math.round(w.ms)} ms`).join(", "));
} catch (e: any) {
  check("the run completed", false, String(e?.message ?? e));
} finally {
  const log = existsSync(join(scratch, "stderr.log")) ? readFileSync(join(scratch, "stderr.log"), "utf8").trim() : "";
  if (log) console.log("--- host stderr\n" + log.split("\n").slice(-12).join("\n"));
  cleanup();
  clearTimeout(guard);
}
const failed = checks.filter((c) => !c.ok);
console.log(`${checks.length - failed.length}/${checks.length} checks passed in ${secs(now() - t0)} s (mode ${mode})`);
process.exit(failed.length ? 1 : 0);
