// Per-app limits (C5) smoke, in bun (it replaces test/limits-smoke.py): RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user.
//
// APP.so is test/fixtures/limits-app.js compiled with build/compile-app.ts: /spin?n=MS burns CPU, /sleep?n=MS waits, /alloc?n=MB allocates. App "tight" gets
// low limits from the config and "roomy" keeps the defaults (2 s CPU, 30 s wall, 32 MiB); each budget must trip for the app it is set on only, and the
// admin socket must change them live. The one-line JSON `{"checks":...,"passed":N,"total":N}` is the last line, as the qualification run reads it.
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import http from "node:http";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const runtime = resolve(process.argv[2] ?? ""), module_ = resolve(process.argv[3] ?? "");
if (!existsSync(join(runtime, "native-host")) || !existsSync(module_)) {
  console.error("usage: bun test/limits-smoke.ts RUNTIME_DIR APP.so (RUNTIME_DIR with native-host, module-a.so, libsprout-native.so)");
  process.exit(2);
}
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok, detail: d.slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : d.slice(0, 300));
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-limits-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock",
  `app tight ${module_}`, "host tight tight.localhost", "limits tight cpu-ms 200 wall-ms 1000 memory-mb 24",
  `app roomy ${module_}`, "host roomy roomy.localhost", ""].join("\n"));
const unit = `sb-limits-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderrLog = "";
proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); });

let port = 0;
let root = "";
const get = (app: string, path: string) => new Promise<{ status: number; body: string }>((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, path, headers: { Host: `${app}.localhost:${port}` }, timeout: 40000 }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout" }); });
  req.end();
});
const admin = (line: string) => new Promise<string>((resolve, reject) => {
  const s = connect(join(scratch, "admin.sock")); let buf = "";
  s.on("connect", () => { s.write(line + "\n"); s.end(); });
  s.on("data", (d) => { buf += d.toString(); });
  s.on("end", () => resolve(buf.trim())); s.on("error", reject);
});
const memoryMax = (index: number): number | null => {
  const groups = readdirSync(root).filter((n) => n.startsWith(`app-${index}-`))
    .sort((a, b) => parseInt(a.split("-").pop()!, 10) - parseInt(b.split("-").pop()!, 10));
  if (!groups.length) return null;
  return parseInt(readFileSync(join(root, groups[groups.length - 1], "memory.max"), "utf8").trim(), 10);
};
const settle = async (app: string) => { for (let i = 0; i < 40; i++) { const r = await get(app, "/"); if (r.status === 200 && r.body === "ok") return true; await sleep(250); } return false; };

try {
  const first: string = await new Promise((done, fail) => {
    let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderrLog.slice(-300))), 15000);
    proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
    proc.on("error", fail); proc.on("exit", (c) => fail(new Error("host exited " + c)));
  });
  port = JSON.parse(first).port as number;
  const cg = readFileSync(`/proc/${proc.pid}/cgroup`, "utf8").trim();
  root = join("/sys/fs/cgroup", cg.split("::").pop()!.replace(/^\//, ""));
  if (root.endsWith("/host")) root = join(root, "..");

  const lTight = await admin("limits tight"), lRoomy = await admin("limits roomy");
  check("config limits are reported", lTight === "ok tight cpu-ms=200 wall-ms=1000 memory-mb=24" && lRoomy === "ok roomy cpu-ms=2000 wall-ms=30000 memory-mb=32", lTight + " / " + lRoomy);
  await get("tight", "/"); await get("roomy", "/");
  check("each worker's cgroup gets its app's memory.max", memoryMax(0) === 24 * (1 << 20) && memoryMax(1) === 32 * (1 << 20), `${memoryMax(0)} ${memoryMax(1)}`);
  const t0 = performance.now(); const s = (await get("tight", "/spin?n=800")).status; const took = performance.now() - t0;
  check("the CPU budget trips for the tight app", s === 503 && took < 790, `${s} after ${(took / 1000).toFixed(2)}s`);
  const roomySpin = await get("roomy", "/spin?n=800");
  check("the roomy app may use that CPU", roomySpin.status === 200 && roomySpin.body === "spun true", `${roomySpin.status} ${roomySpin.body}`);
  await settle("tight");
  check("the wall budget trips for the tight app", (await get("tight", "/sleep?n=2000")).status === 503);
  const roomySleep = await get("roomy", "/sleep?n=2000");
  check("the roomy app may wait that long", roomySleep.status === 200 && roomySleep.body === "slept", `${roomySleep.status} ${roomySleep.body}`);
  await settle("tight");
  const mem = (await get("tight", "/alloc?n=40")).status;
  check("the memory limit holds the tight app", mem === 500 || mem === 503, String(mem));
  const roomyAlloc = await get("roomy", "/alloc?n=8");
  check("the roomy app allocates within its own limit", roomyAlloc.status === 200 && roomyAlloc.body === "allocated 8", `${roomyAlloc.status} ${roomyAlloc.body}`);
  const out = await admin("limits roomy cpu-ms 200");
  check("admin changes a CPU budget, effective at once", out === "ok roomy cpu-ms=200 wall-ms=30000 memory-mb=32" && (await get("roomy", "/spin?n=800")).status === 503, out);
  await settle("tight");
  const out2 = await admin("limits tight memory-mb 64"); await get("tight", "/spin?n=800"); await settle("tight");
  check("a memory change applies from the next worker", out2.endsWith("memory-mb=64") && memoryMax(0) === 64 * (1 << 20), `${out2} ${memoryMax(0)}`);
  check("bad limits are refused", (await admin("limits tight cpu-ms 1")).startsWith("error usage") && (await admin("limits tight memory-mb")).startsWith("error usage") && (await admin("limits nope")).startsWith("error unknown"));
  const out3 = await admin(`deploy tight ${module_}`);
  check("a redeploy keeps the limits", out3 === "ok replaced tight" && (await admin("limits tight")) === "ok tight cpu-ms=200 wall-ms=1000 memory-mb=64", out3 + " / " + (await admin("limits tight")));
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { process.kill(-proc.pid!, "SIGTERM"); } catch {}
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ checks, passed, total: checks.length }));
process.exit(0); // the original limits-smoke.py always exits 0; the qualification run reads passed/total from the last line
