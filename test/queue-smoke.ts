// Per-app queue admission smoke, in bun (it replaces test/queue-smoke.py): RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user.
//
// APP.so is test/fixtures/limits-app.js compiled with build/compile-app.ts (/spin?n=MS burns CPU in the worker, so requests wait in the app's queue). An app
// holds up to 1,024 requests (queued and in flight together) and a request that waited more than 0.5 s for the worker is refused with 503 "app queue full".
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const runtime = resolve(process.argv[2] ?? ""), module_ = resolve(process.argv[3] ?? "");
if (!existsSync(join(runtime, "native-host")) || !existsSync(module_)) {
  console.error("usage: bun test/queue-smoke.ts RUNTIME_DIR APP.so (RUNTIME_DIR with native-host, module-a.so, libsprout-native.so)");
  process.exit(2);
}
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok, detail: d.slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : d.slice(0, 300));
};
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-queue-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", `app q ${module_}`, "host q q.localhost", ""].join("\n"));
const unit = `sb-queue-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderrLog = "";
proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); });

let port = 0;
const get = (path: string) => new Promise<{ status: number; body: string; ms: number }>((resolve) => {
  const t0 = performance.now();
  const req = http.request({ host: "127.0.0.1", port, path, headers: { Host: `q.localhost:${port}` }, timeout: 40000 }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, ms: performance.now() - t0 }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message, ms: performance.now() - t0 })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout", ms: performance.now() - t0 }); });
  req.end();
});
const burst = async (path: string, n: number) => {
  const t0 = performance.now();
  const results = await Promise.all(Array.from({ length: n }, () => get(path)));
  return { results, ms: performance.now() - t0 };
};

try {
  const first: string = await new Promise((done, fail) => {
    let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderrLog.slice(-300))), 15000);
    proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
    proc.on("error", fail); proc.on("exit", (c) => fail(new Error("host exited " + c)));
  });
  port = JSON.parse(first).port as number;

  const boot = await get("/");
  check("the app answers", boot.status === 200 && boot.body === "ok", `${boot.status} ${boot.body}`);
  // 200 quick requests at once: more than the old 32, all within the new cap, none waits long.
  const rs = await burst("/", 200);
  const bad = rs.results.filter((r) => r.status !== 200).map((r) => [r.status, r.body]);
  check("200 simultaneous quick requests are all served", bad.length === 0, `${bad.length} refused of 200 in ${(rs.ms / 1000).toFixed(2)}s ${JSON.stringify(bad.slice(0, 2))}`);
  // 120 requests of 30 ms of CPU each: 3.6 s of work. The worker serves some, the others wait; whoever waited more than 0.5 s is refused at once.
  const spin = await burst("/spin?n=30", 120);
  const served = spin.results.filter((r) => r.status === 200);
  const refused = spin.results.filter((r) => r.status === 503);
  const other = spin.results.filter((r) => r.status !== 200 && r.status !== 503).map((r) => [r.status, r.body]);
  check("a backlog is served and the excess refused, nothing else", served.length + refused.length === 120 && other.length === 0, `${served.length} served, ${refused.length} refused, other ${JSON.stringify(other.slice(0, 2))}`);
  check("requests are served up to the wait limit", served.length >= 10, `${served.length} served`);
  check("the refusal says the queue is full", refused.length > 0 && refused.every((r) => r.body === "app queue full"), JSON.stringify(refused.slice(0, 1)));
  check("the backlog drains in about the wait limit, not the work", spin.ms < 2500, `${(spin.ms / 1000).toFixed(2)}s`);
  check("no served request waited more than the limit plus its run and slack", served.every((r) => r.ms < 1500), `${Math.max(...served.map((r) => r.ms)).toFixed(0)}ms`);
  // And afterwards the app is as it was.
  const after = await get("/");
  check("the app serves normally after the backlog", after.status === 200 && after.body === "ok", `${after.status} ${after.body}`);
  const rs2 = await burst("/", 50);
  check("50 simultaneous quick requests after it are all served", rs2.results.every((r) => r.status === 200), `${(rs2.ms / 1000).toFixed(2)}s`);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { process.kill(-proc.pid!, "SIGTERM"); } catch {}
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, checks }));
process.exit(passed === checks.length ? 0 : 1);
