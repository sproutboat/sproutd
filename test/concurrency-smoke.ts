// Async I/O and concurrent requests (B18), in bun (it replaces test/concurrency-smoke.py): RUNTIME_DIR MODULES_DIR RESULT.json. Linux, systemd --user.
//
// MODULES_DIR holds egress-probe.so (fetches ?url=) and concurrency-probe.so (/wait?ms=N awaits a timer, /spin never returns, anything else answers at once),
// compiled for the generation in RUNTIME_DIR. Measures one app serving many requests at once: 16 fetches of a 200 ms upstream, 16 timer waits, fast requests
// while one fetch waits 2 s, a spinning handler killed by the CPU budget while its neighbour keeps serving, errors still reported, and the worker back to one
// thread when idle.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync, copyFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const runtime = resolve(process.argv[2] ?? ""), modules = resolve(process.argv[3] ?? ""), resultPath = resolve(process.argv[4] ?? "");
if (!existsSync(join(runtime, "native-host")) || !existsSync(join(modules, "egress-probe.so")) || !existsSync(join(modules, "concurrency-probe.so"))) {
  console.error("usage: bun test/concurrency-smoke.ts RUNTIME_DIR MODULES_DIR RESULT.json (RUNTIME_DIR with native-host, module-a.so, libsprout-native.so; MODULES_DIR with egress-probe.so and concurrency-probe.so)");
  process.exit(2);
}
const checks: { check: string; ok: boolean; detail: string }[] = [];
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
    const data = `slept ${ms}`;
    res.writeHead(200, { "content-length": String(Buffer.byteLength(data)) });
    res.end(data);
  }, ms);
});
const up = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as net.AddressInfo).port)));

const root = join(`/tmp`, `sb-conc-${process.pid}`);
mkdirSync(join(root, "apps"), { recursive: true });
for (const f of ["native-host", "module-a.so", "libsprout-native.so"]) copyFileSync(join(runtime, f), join(root, f));
for (const f of ["egress-probe.so", "concurrency-probe.so"]) copyFileSync(join(modules, f), join(root, "apps", f));
writeFileSync(join(root, "c.conf"), [`runtime ${root}`, `state ${root}/state`, "port 0", "cgroup on", "reap-ms 1500", "egress-allow 127.0.0.1",
  `app f ${root}/apps/egress-probe.so`, "host f f.localhost", `app c ${root}/apps/concurrency-probe.so`, "host c c.localhost",
  `app n ${root}/apps/concurrency-probe.so`, "host n n.localhost", ""].join("\n"));
const unit = `sb-conc-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(root, "native-host"), "serve", join(root, "c.conf")], { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderrLog = "";
proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); });

let port = 0;
const get = (host: string, path: string) => new Promise<{ status: number; body: string; ms: number }>((resolve) => {
  const t0 = performance.now();
  const req = http.request({ host: "127.0.0.1", port, path, headers: { Host: host }, timeout: 60000 }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, ms: performance.now() - t0 }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message, ms: performance.now() - t0 })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout", ms: performance.now() - t0 }); });
  req.end();
});
const burst = async (host: string, paths: string[]) => {
  const t0 = performance.now();
  const answers = await Promise.all(paths.map((p) => get(host, p)));
  return { answers, ms: performance.now() - t0 };
};
const workerThreads = (app: number): number | null => {
  const uid = (process as any).getuid() as number;
  const scope = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}.scope`;
  if (!existsSync(scope)) return null;
  for (const g of readdirSync(scope).filter((n) => n.startsWith("app-"))) {
    const pids = readFileSync(join(scope, g, "cgroup.procs"), "utf8").trim().split(/\s+/).filter(Boolean);
    if (pids.length && existsSync(`/proc/${pids[0]}/cmdline`)) {
      const envIndex = parseInt(g.split("-")[1], 10);
      if (envIndex === app) {
        const status = readFileSync(`/proc/${pids[0]}/status`, "utf8");
        const line = status.split("\n").find((l) => l.startsWith("Threads:"));
        return line ? parseInt(line.split(/\s+/)[1], 10) : null;
      }
    }
  }
  return null;
};

const timing: Record<string, number> = {};
try {
  const first: string = await new Promise((done, fail) => {
    let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderrLog.slice(-300))), 15000);
    proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
    proc.on("error", fail); proc.on("exit", (c) => fail(new Error("host exited " + c)));
  });
  port = JSON.parse(first).port as number;
  const local = `http://127.0.0.1:${up}`;

  const f0 = await get("f.localhost", `/?url=${local}/x?ms=0`);
  check("fetch through the async path", f0.status === 200 && f0.body === "200 slept 0", `${f0.status} ${f0.body}`);
  const b1 = await burst("f.localhost", Array.from({ length: 16 }, (_, i) => `/?url=${local}/s?ms=200&i=${i}`));
  timing["fetch16x200ms"] = Math.round(b1.ms) / 1000;
  check("16 fetches of a 200 ms upstream on one worker overlap", b1.answers.every((a) => a.status === 200 && a.body === "200 slept 200") && b1.ms < 1000, `${(b1.ms / 1000).toFixed(2)}s`);
  const b2 = await burst("c.localhost", Array.from({ length: 16 }, () => "/wait?ms=200"));
  timing["wait16x200ms"] = Math.round(b2.ms) / 1000;
  check("16 timer waits of 200 ms on one worker overlap", b2.answers.every((a) => a.status === 200 && a.body === "waited") && b2.ms < 1000, `${(b2.ms / 1000).toFixed(2)}s`);
  const slow = get("f.localhost", `/?url=${local}/s?ms=2000`);
  await sleep(200);
  const fast = await Promise.all(Array.from({ length: 10 }, () => get("f.localhost", "/?url=")));
  timing["fastWhileSlowMaxS"] = Math.round(Math.max(...fast.map((f) => f.ms))) / 1000;
  const slowAnswer = await slow;
  check("requests to the same app answer while one waits 2 s on an upstream", fast.every((f) => f.status === 502) && Math.max(...fast.map((f) => f.ms)) < 300 && slowAnswer.status === 200 && slowAnswer.body === "200 slept 2000",
    JSON.stringify({ fastMax: Math.round(Math.max(...fast.map((f) => f.ms))), slow: [slowAnswer.status, slowAnswer.body] }));
  const err = await get("f.localhost", "/?url=http://no-such-host.invalid/");
  check("errors still reach the handler", err.status === 502 && err.body.includes("sproutboat fetch: could not resolve no-such-host.invalid"), `${err.status} ${err.body}`);
  check("the worker runs extra threads only while requests are in flight", workerThreads(0) === 1, String(workerThreads(0)));
  const spin = get("c.localhost", "/spin");
  await sleep(500);
  const neighbour = await Promise.all(Array.from({ length: 5 }, () => get("n.localhost", "/")));
  const spun = await spin;
  check("a spinning handler is stopped by the CPU budget", spun.status === 503 && spun.ms > 1500 && spun.ms < 5000, `${spun.status} ${(spun.ms / 1000).toFixed(2)}`);
  check("its neighbour keeps serving meanwhile", neighbour.every((n) => n.status === 200 && n.body === "fast"));
  // C1: the next request after the backoff (0.1 s after one failure) gets a fresh worker.
  await sleep(200);
  const restarted = await get("c.localhost", "/");
  check("the stopped app restarts on its next request", restarted.status === 200 && restarted.body === "fast", `${restarted.status} ${restarted.body}`);
  // Two failures in a row without a good reply: the backoff doubles, and requests inside it are told when to retry.
  await get("c.localhost", "/spin"); await sleep(150); await get("c.localhost", "/spin");
  const inside = await new Promise<{ status: number; retryAfter: string | null; body: string }>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/", headers: { Host: "c.localhost" }, timeout: 10000 }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] as string | null, body: b }));
    });
    req.on("error", () => resolve({ status: 0, retryAfter: null, body: "" })); req.end();
  });
  check("requests inside the backoff get 503 with Retry-After", inside.status === 503 && inside.retryAfter === "1" && inside.body === "app restarting", JSON.stringify(inside));
  await sleep(500);
  const servedAgain = await get("c.localhost", "/");
  check("after the backoff it serves again", servedAgain.status === 200 && servedAgain.body === "fast", `${servedAgain.status} ${servedAgain.body}`);
  await sleep(2500);
  check("idle apps are reaped", workerThreads(0) === null && workerThreads(1) === null);
  check("host alive", proc.exitCode === null);
  console.log(JSON.stringify(timing));
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { process.kill(-proc.pid!, "SIGKILL"); } catch {}
  upstream.close();
  rmSync(root, { recursive: true, force: true });
}
writeFileSync(resultPath, JSON.stringify({ timing, checks }, null, 1));
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ checks, passed, total: checks.length, timing }));
process.exit(checks.length > 0 && checks.every((c) => c.ok) ? 0 : 1);
