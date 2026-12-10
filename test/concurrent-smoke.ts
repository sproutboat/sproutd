// Concurrent requests in one worker, in bun (it replaces test/concurrent-smoke.py): RUNTIME_DIR APP.so [RESULT.json]. Linux, cgroup v2, systemd --user.
//
// APP.so is test/fixtures/concurrent-app compiled (build/compile-app.ts) at compatibility date 2026-11-01. test/concurrent-run.ts (bun, BUN env or
// ~/.local/share/sproutboat-bench/tools/bun) drives the app with many interleaved requests, each carrying its own id, and checks that every reply holds only its
// own request's values. Then it reports the worker's anonymous memory while 8 requests wait on timers and the p50/p99 of a fast request while slow upstream
// fetches are in flight.
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import http from "node:http";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const runtime = resolve(process.argv[2] ?? ""), module_ = resolve(process.argv[3] ?? "");
const resultPath = process.argv[4] ? resolve(process.argv[4]) : "";
if (!existsSync(join(runtime, "native-host")) || !existsSync(module_)) {
  console.error("usage: bun test/concurrent-smoke.ts RUNTIME_DIR APP.so [RESULT.json] (RUNTIME_DIR with native-host, module-a.so, libsprout-native.so)");
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const which = (cmd: string): string | null => {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    const p = join(dir, cmd);
    try { accessSync(p, constants.X_OK); return p; } catch {}
  }
  return null;
};
const bun = process.env.BUN || which("bun") || join(homedir(), ".local/share/sproutboat-bench/tools/bun");
const checks: { check: string; ok: boolean; detail: string }[] = [];
const report: Record<string, any> = {};
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok, detail: d.slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : d.slice(0, 300));
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const ms = url.searchParams.has("ms") ? parseInt(url.searchParams.get("ms")!, 10) : 0;
  setTimeout(() => {
    const data = JSON.stringify({ id: "u", header: null });
    res.writeHead(200, { "content-length": String(Buffer.byteLength(data)) });
    res.end(data);
  }, ms);
});
const up = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as net.AddressInfo).port)));

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-concurrent-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "egress-allow 127.0.0.1", "reap-ms 60000",
  `app a ${module_}`, "host a 127.0.0.1", ""].join("\n"));
const unit = `sb-concurrent-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=768M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderrLog = "";
proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); });

let port = 0;
const get = (path: string, headers: Record<string, string> = {}, timeout = 60000) => new Promise<{ status: number; body: string; ms: number }>((resolve) => {
  const t0 = performance.now();
  const req = http.request({ host: "127.0.0.1", port, path, headers, timeout }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, ms: performance.now() - t0 }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message, ms: performance.now() - t0 })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout", ms: performance.now() - t0 }); });
  req.end();
});
const pct = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};
const workerPid = (): number | null => {
  const uid = (process as any).getuid() as number;
  const scope = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}.scope`;
  if (!existsSync(scope)) return null;
  for (const g of readdirSync(scope).filter((n) => n.startsWith("app-")).sort()) {
    const pids = readFileSync(join(scope, g, "cgroup.procs"), "utf8").trim().split(/\s+/).filter(Boolean);
    if (pids.length && existsSync(`/proc/${pids[0]}/cmdline`)) return parseInt(pids[0], 10);
  }
  return null;
};
const statusKb = (pid: number, key: string): number => {
  try {
    const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((l) => l.startsWith(key + ":"));
    return line ? parseInt(line.split(/\s+/)[1], 10) : 0;
  } catch { return 0; }
};
const fastLatencies = async (slow: number, n = 200): Promise<number[]> => {
  const out: number[] = [];
  let stop = false;
  const loops = Array.from({ length: slow }, (_, k) => (async () => {
    while (!stop) await get(`/mix?d=300&up=http%3A%2F%2F127.0.0.1%3A${up}&id=s${k}`, { "x-rid": `s${k}` });
  })());
  await sleep(400);
  for (let i = 0; i < n; i++) {
    const r = await get("/ping", { "x-rid": "fast" });
    out.push(r.status === 200 ? r.ms / 1000 : 99);
    await sleep(5);
  }
  stop = true;
  await Promise.all(loops);
  return out;
};

try {
  const first: string = await new Promise((done, fail) => {
    let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderrLog.slice(-300))), 15000);
    proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
    proc.on("error", fail); proc.on("exit", (c) => fail(new Error("host exited " + c)));
  });
  port = JSON.parse(first).port as number;
  const base = `http://127.0.0.1:${port}`;

  const ping = await get("/ping", { "x-rid": "p" });
  check("a request is served", ping.status === 200 && ping.body === "ok p", `${ping.status} ${ping.body}`);

  const requests = process.env.SB_CONC_REQUESTS || "40", rounds = process.env.SB_CONC_ROUNDS || "5";
  const t0 = performance.now();
  const run = spawnSync(bun, [join(here, "concurrent-run.ts"), base, requests, rounds], { encoding: "utf8", timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
  report["driverSeconds"] = Math.round((performance.now() - t0) / 100) / 10;
  let out: any;
  try { out = JSON.parse((run.stdout ?? "").trim().split("\n").pop()!); }
  catch { out = { requests: 0, failures: [`driver output: ${((run.stdout ?? "") + (run.stderr ?? "")).slice(-500)}`] }; }
  report["requests"] = out["requests"];
  check(`${out["requests"]} interleaved requests: every reply holds only its own request's values`, out["requests"] > 0 && ((out["failures"] ?? []) as unknown[]).length === 0, (out["failures"] ?? []).slice(0, 5));
  const log = existsSync(join(scratch, "apps", "a.log")) ? readFileSync(join(scratch, "apps", "a.log"), "utf8") : "";
  check("the worker was not restarted by the load", !log.includes("worker stopped") && proc.exitCode === null, log.slice(-300));

  // Anonymous memory while 8 requests wait on timers, against idle (file cache is not counted).
  const pid = workerPid(); const idle = pid ? statusKb(pid, "RssAnon") : 0;
  const mixers = Array.from({ length: 8 }, (_, i) => get(`/mix?d=600,600,600&id=m${i}`, { "x-rid": `m${i}` }));
  await sleep(600); const peak = pid ? statusKb(pid, "RssAnon") : 0;
  const answers = await Promise.all(mixers);
  const after = pid ? statusKb(pid, "RssAnon") : 0;
  report["rssAnonKiB"] = { idle, eightInFlight: peak, after, perInFlightKiB: Math.round((peak - idle) / 8 * 10) / 10 };
  check("8 requests sleeping on timers in one worker all answer", answers.every((a) => a.status === 200), JSON.stringify(answers.map((a) => [a.status, a.body]).slice(0, 2)));

  // I/O-wait-heavy load: handlers awaiting a slow fetch while a fast request is timed.
  for (const slow of [0, 4, 7]) {
    const lat = await fastLatencies(slow);
    report[`fastPingWithSlowFetches${slow}`] = { p50Ms: Math.round(pct(lat, 0.5) * 1000 * 10) / 10, p99Ms: Math.round(pct(lat, 0.99) * 1000 * 10) / 10, maxMs: Math.round(Math.max(...lat) * 1000 * 10) / 10 };
  }
  check("fast requests stay fast while 7 handlers await a 300 ms fetch", report["fastPingWithSlowFetches7"]["p99Ms"] < 250, report["fastPingWithSlowFetches7"]);
  console.log(JSON.stringify(report));
  check("the daemon is still running", proc.exitCode === null);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { process.kill(-proc.pid!, "SIGKILL"); } catch {}
  upstream.close();
  rmSync(scratch, { recursive: true, force: true });
}
if (resultPath) writeFileSync(resultPath, JSON.stringify({ report, checks }, null, 1));
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ checks, passed, total: checks.length, report }));
process.exit(checks.length > 0 && checks.every((c) => c.ok) ? 0 : 1);
