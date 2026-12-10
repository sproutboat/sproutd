#!/usr/bin/env bun
/**
 * Rate limits and suspension (C6) smoke: RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user.
 *
 * APP.so is any module answering GET / (test/fixtures/logs-app.js is used). App "limited"
 * gets `rate limited 5 3` from the config; app "free" has no limit. Checks the token bucket
 * (burst, then 429 with Retry-After, then refill), admin changes, and that suspend answers
 * 503 and stops the worker while resume restores service.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) {
  console.error("usage: bun test/abuse-smoke.ts RUNTIME_DIR APP.so");
  process.exit(2);
}
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-abuse-${process.pid}`);
mkdirSync(scratch);
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(
  join(scratch, "sproutd.conf"),
  [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock", `app limited ${module}`, "host limited limited.localhost", "rate limited 5 3", `app free ${module}`, "host free free.localhost"].join("\n") + "\n",
);
const unit = `sb-abuse-${process.pid}`;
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
function get(app: string, path = "/"): Promise<[number, string, string | null]> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { Host: `${app}.localhost:${port}` }, timeout: 10000, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done([res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8"), (res.headers["retry-after"] as string | undefined) ?? null]));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => done([0, String(error), null]));
    req.end();
  });
}
function admin(...lines: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const s = createConnection({ path: join(scratch, "admin.sock") });
    let data = "";
    s.setEncoding("utf8");
    s.on("data", (d) => (data += d));
    s.on("error", fail);
    s.on("close", () => done(data.trim()));
    s.write(lines.map((l) => l + "\n").join(""));
    s.end();
  });
}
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
  const codes: number[] = [];
  for (let i = 0; i < 5; i++) codes.push((await get("limited"))[0]);
  check("the burst is served, then 429", codes.slice(0, 3).join() === "200,200,200" && codes.slice(3).includes(429), codes.join(" "));
  let r = await get("limited");
  check("429 carries Retry-After", r[0] === 429 && r[2] === "1", `${r[0]} ${r[2]}`);
  const freeCodes: number[] = [];
  for (let i = 0; i < 10; i++) freeCodes.push((await get("free"))[0]);
  check("an app without a limit is not limited", freeCodes.every((c) => c === 200), freeCodes.join(" "));
  await Bun.sleep(500);
  check("the bucket refills at the rate", (await get("limited"))[0] === 200, "after 0.5 s at 5/s");
  let out = await admin("rate limited 0");
  const afterLift: number[] = [];
  for (let i = 0; i < 10; i++) afterLift.push((await get("limited"))[0]);
  check("admin lifts the limit", out === "ok limited rate 0 burst 0" && afterLift.every((c) => c === 200), out);
  out = await admin("rate free 1 1");
  const refillFree: number[] = [];
  for (let i = 0; i < 3; i++) refillFree.push((await get("free"))[0]);
  check("admin sets a limit live", out === "ok free rate 1 burst 1" && refillFree.join() === "200,429,429", out);
  out = await admin("suspend limited");
  r = await get("limited");
  await Bun.sleep(300);
  check("a suspended app answers 503 and its worker stops", out === "ok suspended limited" && r[0] === 503 && r[1] === "app suspended" && (await admin("list")).includes("app limited suspended"), `${out} ${r[0]} ${r[1]}`);
  check("other apps keep serving", [200, 429].includes((await get("free"))[0]));
  out = await admin("resume limited");
  check("resume restores service", out === "ok resumed limited" && (await get("limited"))[0] === 200, out);
  check("bad usage is refused", (await admin("rate limited x")).startsWith("error usage") && (await admin("suspend nope")) === "error unknown app");
  out = await admin(`deploy free ${module}`);
  const afterRedeploy: number[] = [];
  for (let i = 0; i < 2; i++) afterRedeploy.push((await get("free"))[0]);
  check("a redeploy keeps the rate limit", out === "ok replaced free" && afterRedeploy[afterRedeploy.length - 1] === 429, out);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", unit + ".scope"], { stdout: "ignore", stderr: "ignore" });
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
