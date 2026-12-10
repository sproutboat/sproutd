#!/usr/bin/env bun
/**
 * Background work and reaping (B22) smoke: RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user.
 *
 * APP.so is test/fixtures/background-app.js compiled with build/compile-app.ts: /later
 * answers at once and logs "background done N" from a ctx.waitUntil timer 1.5 s later;
 * /forever leaves an interval running. With reap-ms 300, a worker with pending timers or
 * fetches must outlive the reap delay until its work is done, and at most 30 s more.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) {
  console.error("usage: bun test/background-smoke.ts RUNTIME_DIR APP.so");
  process.exit(2);
}
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-bg-${process.pid}`);
mkdirSync(scratch);
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(
  join(scratch, "sproutd.conf"),
  [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "reap-ms 300", "admin admin.sock", `app bg ${module}`, "host bg bg.localhost"].join("\n") + "\n",
);
const unit = `sb-bg-${process.pid}`;
const host = Bun.spawn(
  ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=256M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) },
);
let port = 0;
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail ?? "").slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail ?? ""}`);
};
function get(path: string): Promise<[number, string]> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { Host: `bg.localhost:${port}` }, timeout: 10000, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done([res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8")]));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => done([0, String(error)]));
    req.end();
  });
}
function admin(line: string): Promise<string> {
  return new Promise((done, fail) => {
    const s = createConnection({ path: join(scratch, "admin.sock") });
    let data = "";
    s.setEncoding("utf8");
    s.on("data", (d) => (data += d));
    s.on("error", fail);
    s.on("close", () => done(data.trim()));
    s.write(line + "\n");
    s.end();
  });
}
const appLog = join(scratch, "apps", "bg.log");
const log = () => (existsSync(appLog) ? readFileSync(appLog, "utf8") : "");
function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const pump = async (): Promise<string> => {
    while (!buffered.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) return buffered;
      buffered += decoder.decode(value, { stream: true });
    }
    return buffered.slice(0, buffered.indexOf("\n"));
  };
  return pump();
}
try {
  port = (JSON.parse(await firstLine(host.stdout)) as { port: number }).port;
  check("plain request served", (await get("/")).join() === "200,ok");
  await Bun.sleep(1000);
  check("an idle worker without background work is reaped", (await admin("list")).includes("asleep"));
  check("waitUntil answers at once", (await get("/later?n=1")).join() === "200,scheduled");
  await Bun.sleep(800);
  check("the worker outlives the reap delay while its timer is pending", !(await admin("list")).includes("asleep") && !log().includes("background done 1"));
  await Bun.sleep(1500);
  check("the background work completes", log().includes("background done 1"), log().slice(-200));
  await Bun.sleep(1500);
  check("then the worker is reaped", (await admin("list")).includes("asleep"));
  check("/forever answers", (await get("/forever")).join() === "200,interval");
  await Bun.sleep(5000);
  const held = !(await admin("list")).includes("asleep");
  await Bun.sleep(28000);
  check("a worker that never goes idle is held, then reaped after the 30 s grace", held && (await admin("list")).includes("asleep"), `held at 5 s: ${held}`);
  check("the app wakes again afterwards", (await get("/")).join() === "200,ok");
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", unit + ".scope"], { stdout: "ignore", stderr: "ignore" });
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
