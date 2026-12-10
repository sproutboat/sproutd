// Reload stress (D-4; docs/operations.md, 3): RUNTIME_DIR A.so B.so [--restarts N] [--deploys N] [--keepalive N] [--fresh N].
//   bun test/reload-stress.ts RUNTIME_DIR A.so B.so [--restarts 50] [--deploys 50] [--keepalive 3] [--fresh 3]
// Linux, cgroup v2, systemd --user.
//
// Continuous load against one port while the daemon is reloaded over and over, and not one
// request may fail:
// - RESTARTS times: start a new daemon on the same port (it takes the listening sockets from
//   the running one), SIGTERM the old one, wait for it to drain and exit;
// - DEPLOYS times: replace an app's module through the admin socket (blue/green) and SIGHUP a
//   config that swaps another's, all under the same load.
// The load is FRESH loaders that open a connection per request (what ops-smoke does) and
// KEEPALIVE loaders that reuse one connection, as a proxy's pool does; a reused connection
// that the daemon closes in the same instant is retried once on a new connection, as every
// HTTP client retries an idempotent request, and counted separately ("reused-retried").
// Prints one JSON line; exit status 1 on any failed request.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";

const argv = process.argv.slice(2);
const positional: string[] = [];
const opt = (name: string, fallback: number) => { const i = argv.indexOf(name); return i < 0 ? fallback : Number(argv[i + 1]); };
for (let i = 0; i < argv.length; i++) {
  if (argv[i]!.startsWith("--")) { if (argv[i] !== "--no-cgroup") i++; continue; }
  positional.push(argv[i]!);
}
if (positional.length < 3) {
  console.error("usage: bun test/reload-stress.ts RUNTIME_DIR A.so B.so [--restarts N] [--deploys N] [--keepalive N] [--fresh N] [--no-cgroup] [--fresh-delay-ms N]");
  process.exit(2);
}
const runtime = resolve(positional[0]!), modA = resolve(positional[1]!), modB = resolve(positional[2]!);
const restarts = opt("--restarts", 50), deploys = opt("--deploys", 50);
const keepaliveN = opt("--keepalive", 3), freshN = opt("--fresh", 3);
const noCgroup = argv.includes("--no-cgroup");
// Pause between a fresh loader's requests: every connection leaves a conntrack TIME_WAIT entry for 120 s,
// and a full table (nf_conntrack_max) silently drops SYNs.
const freshDelayMs = opt("--fresh-delay-ms", 3);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-reload-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
const confPath = join(scratch, "sproutd.conf");
const writeConf = (port: number, apps: string[]) =>
  writeFileSync(confPath, [`runtime ${scratch}`, "state apps", `port ${port}`, "cgroup " + (noCgroup ? "off" : "on"), "admin admin.sock",
    "reap-ms 5000", "drain-ms 10000", "versions-keep 2", "boot lazy", ...apps, ""].join("\n"));

const units: string[] = [], procs: ChildProcess[] = [];
const start = async (name: string): Promise<{ proc: ChildProcess; port: number }> => {
  const unit = `sb-reload-${process.pid}-${name}`;
  units.push(unit);
  const host = [join(runtime, "native-host"), "serve", confPath];
  const cmd = noCgroup ? host[0]! : "systemd-run";
  const args = noCgroup ? host.slice(1) : ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", ...host];
  const proc = spawn(cmd, args, { cwd: scratch, stdio: ["ignore", "pipe", openSync(join(scratch, `${name}.stderr.log`), "w")], detached: true });
  procs.push(proc);
  const first = await new Promise<string>((done) => {
    let buf = "";
    proc.stdout!.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) done(buf.slice(0, i)); });
    proc.on("exit", () => done(""));
    setTimeout(() => done(""), 30000);
  });
  proc.stdout!.resume();
  if (!first.startsWith("{")) throw new Error(`the daemon ${name} did not start`);
  return { proc, port: JSON.parse(first).port as number };
};
const admin = (...lines: string[]) => adminSocket(join(scratch, "admin.sock"), ...lines);

const stopLoad = [false];
const stats = { ok: 0, retried: 0 };
const failures: { t: number; kind: string; host: string; error: string }[] = [];
let tStart = now();
const noteFailure = (kind: string, host: string, error: string) => failures.push({ t: Math.round((now() - tStart) / 10) / 100, kind, host, error });
const HOSTS = ["a.localhost", "b.localhost", "c.localhost"];
const errText = (e: unknown) => `${(e as Error)?.name ?? "Error"}: ${String((e as Error)?.message ?? e).slice(0, 80)}`;

let port = 0;
type Resp = { status: number; body: string; closing: boolean };
/** One GET /x on a fresh connection (agent false) or a pooled one, as Python's http.client did. */
const oneRequest = (agent: http.Agent | false, host: string) => new Promise<Resp>((done, fail) => {
  const req = http.request({ host: "127.0.0.1", port, path: "/x", agent, headers: { Host: `${host}:${port}` }, timeout: 20000 }, (r) => {
    let body = "";
    r.setEncoding("latin1");
    r.on("data", (d) => (body += d));
    r.on("end", () => done({ status: r.statusCode ?? 0, body, closing: String(r.headers.connection ?? "").toLowerCase() === "close" }));
  });
  req.on("error", fail);
  req.on("timeout", () => req.destroy(new Error("timed out")));
  req.end();
});

const freshLoader = async (host: string) => {
  while (!stopLoad[0]) {
    await sleep(freshDelayMs);
    try {
      const r = await oneRequest(false, host);
      if (r.status === 200) stats.ok++;
      if (r.status !== 200) noteFailure("fresh", host, `status ${r.status} ${r.body.slice(0, 40)}`);
    } catch (e) { noteFailure("fresh", host, errText(e)); }
  }
};
const keepaliveLoader = async (host: string) => {
  let agent: http.Agent | null = null, open = false;
  while (!stopLoad[0]) {
    const reused = open;
    if (!agent) agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const r = await oneRequest(agent, host);
      if (r.closing) { agent.destroy(); agent = null; open = false; } else open = true;
      if (r.status === 200) stats.ok++;
      if (r.status !== 200) noteFailure("keepalive", host, `status ${r.status} ${r.body.slice(0, 40)}`);
    } catch (e) {
      if (agent) { agent.destroy(); agent = null; }
      open = false;
      if (!reused) { noteFailure("keepalive", host, "new connection: " + errText(e)); continue; }
      // A reused connection the server closed as we wrote: one retry on a new one, like any client.
      try {
        const r = await oneRequest(false, host);
        stats.retried++;
        if (r.status === 200) stats.ok++;
        if (r.status !== 200) noteFailure("keepalive", host, `status ${r.status} after retry`);
      } catch (e2) { noteFailure("keepalive", host, "retry failed: " + errText(e2)); }
    }
  }
  if (agent) agent.destroy();
};

const exited = (proc: ChildProcess, limitMs: number) => new Promise<boolean>((done) => {
  if (proc.exitCode !== null || proc.signalCode !== null) return done(true);
  let timer: ReturnType<typeof setTimeout>;
  const onExit = () => { clearTimeout(timer); done(true); };
  timer = setTimeout(() => { proc.off("exit", onExit); done(false); }, limitMs);
  proc.once("exit", onExit);
});
const conntrack = () => { try { return Number(readFileSync("/proc/sys/net/netfilter/nf_conntrack_count", "utf8").trim()); } catch { return 0; } };
const freePort = () => new Promise<number>((done) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });

const summary: Record<string, unknown> = {};
let current: ChildProcess | null = null;
const loaders: Promise<void>[] = [];
try {
  while (conntrack() > 20000) await sleep(5000);  // see --fresh-delay-ms
  summary.conntrack_at_start = conntrack();
  const free = await freePort();
  writeConf(free, [`app a ${modA}`, "host a a.localhost", `app b ${modB}`, "host b b.localhost"]);
  const first = await start("d0");
  current = first.proc; port = first.port;
  await admin(`deploy c ${modB}`, "host c c.localhost");
  tStart = now();
  for (let i = 0; i < freshN; i++) loaders.push(freshLoader(HOSTS[i % 3]!));
  for (let i = 0; i < keepaliveN; i++) loaders.push(keepaliveLoader(HOSTS[i % 3]!));
  await sleep(1000);

  // Phase 1: daemon restarts. The new daemon is up (its port line printed) before the old one is told to stop.
  const restartMs: number[] = [];
  for (let i = 0; i < restarts; i++) {
    const next = await start(`d${i + 1}`);
    if (next.port !== port) { noteFailure("restart", "-", `port changed ${port} -> ${next.port}`); port = next.port; }
    const t0 = now();
    current.kill("SIGTERM");
    if (!(await exited(current, 15000))) { noteFailure("restart", "-", "old daemon did not exit in 15 s"); current.kill("SIGKILL"); }
    restartMs.push(Math.round(now() - t0));
    current = next.proc;
    await sleep(150);
  }
  summary.restarts = { n: restarts, drain_ms_max: Math.max(0, ...restartMs), drain_ms_median: restartMs.length ? [...restartMs].sort((a, b) => a - b)[Math.floor(restartMs.length / 2)]! : 0 };
  summary.after_restarts = { ok: stats.ok, retried: stats.retried, failed: failures.length };

  // Phase 2: app reloads. admin deploy swaps c's module; SIGHUP swaps b's through the config.
  for (let i = 0; i < deploys; i++) {
    const mod = i % 2 === 0 ? modA : modB;
    const out = await admin(`deploy c ${mod}`);
    if (!out.startsWith("ok")) noteFailure("deploy", "c", out.slice(0, 80));
    writeConf(port, [`app a ${modA}`, "host a a.localhost", `app b ${mod}`, "host b b.localhost"]);
    current.kill("SIGHUP");
    await sleep(250);
  }
  await sleep(1000);
  summary.deploys = { n: deploys };
  stopLoad[0] = true;
  await Promise.all(loaders);
  summary.requests_ok = stats.ok;
  summary.reused_retried = stats.retried;
  summary.failed = failures.length;
  summary.failures = failures.slice(0, 20);
  summary.seconds = Math.round((now() - tStart) / 100) / 10;
  summary.conntrack_at_end = conntrack();
  summary.loaders = { fresh: freshN, keepalive: keepaliveN };
} finally {
  stopLoad[0] = true;
  await Promise.all(loaders);
  for (const p of procs) if (p.exitCode === null && p.signalCode === null) p.kill("SIGTERM");
  for (const unit of units) Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`], { stdout: "ignore", stderr: "ignore" });
  if (!process.env.KEEP_SCRATCH) rmSync(scratch, { recursive: true, force: true });
  console.log(JSON.stringify(summary));
}
process.exit(Number(summary.failed ?? 1) ? 1 : 0);
