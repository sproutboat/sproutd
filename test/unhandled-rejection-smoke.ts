// Unhandled-rejection smoke: RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user.
//   bun test/unhandled-rejection-smoke.ts RUNTIME_DIR APP.so
//
// RUNTIME_DIR holds native-host, module-a.so and libsprout-native.so; APP.so is
// test/fixtures/unhandled-rejection-app compiled (build/compile-app.ts) at compatibility
// date 2026-10-24 or later. The app fires a D1 INSERT that breaks a foreign
// key without awaiting it. On Workers that is a reported unhandled rejection: the isolate and the
// other requests keep going. The worker used to exit on it ("Uncaught Error: D1_ERROR ...").
// Checks that the next request is served by the same worker, that the app's unhandledrejection
// listener ran, and that the rejection is logged.
import { spawn } from "bun";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) { console.error("usage: bun test/unhandled-rejection-smoke.ts RUNTIME_DIR APP.so"); process.exit(2); }
const runtime = resolve(runtimeArg);
const module = resolve(moduleArg);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : String(detail).slice(0, 200));
};

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-unhandled-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", `app a ${module}`, "host a a.localhost", ""].join("\n"));
const unit = `sb-unhandled-${process.pid}`;
const proc = spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) });
let port = 0;
const firstLine = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return buf.split("\n")[0] ?? "";
    buf += new TextDecoder().decode(value);
    const i = buf.indexOf("\n");
    if (i >= 0) return buf.slice(0, i);
  }
};
try {
  port = JSON.parse(await firstLine(proc.stdout)).port as number;
  const get = (path: string) => new Promise<{ status: number; body: string }>((res) => {
    const r = request({ host: "127.0.0.1", port, path, headers: { Host: `a.localhost:${port}` }, timeout: 10000 }, (m) => {
      let b = ""; m.on("data", (d) => (b += d)); m.on("end", () => res({ status: m.statusCode ?? 0, body: b }));
    });
    r.on("error", (e) => res({ status: 0, body: String(e) })); r.on("timeout", () => r.destroy()); r.end();
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  check("a request is served", JSON.stringify(await get("/ping")) === JSON.stringify({ status: 200, body: "pong" }));
  check("the failing un-awaited call returns", JSON.stringify(await get("/bad")) === JSON.stringify({ status: 200, body: "fired" }));
  await sleep(500);
  check("the next request is served", JSON.stringify(await get("/ping")) === JSON.stringify({ status: 200, body: "pong" }));
  const stats = await get("/stats");
  const parsed = stats.status === 200 ? JSON.parse(stats.body) : {};
  check("the same worker served all four (it did not exit and restart)", parsed.served === 4, stats.body);
  check("the app's unhandledrejection listener ran", (parsed.heard ?? 0) >= 1, stats.body);
  const logPath = join(scratch, "apps", "a.log");
  const text = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  check("the rejection is logged", text.includes("Uncaught (in promise)") && text.includes("FOREIGN KEY"), text.slice(-300));
  check("the daemon is still running", proc.exitCode === null);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { proc.kill(); } catch {}
  await proc.exited;
  rmSync(scratch, { recursive: true, force: true });
}
console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
process.exit(checks.every((c) => c.ok) ? 0 : 1);
