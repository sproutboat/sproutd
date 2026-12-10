#!/usr/bin/env bun
/**
 * Cron, queue consumers, Durable Object alarms and waitUntil on sproutd (B22), with a real runtime:
 * RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user. About three minutes (crons run at UTC minutes).
 *
 * APP.so is test/fixtures/triggers-app compiled for the generation (`sproutboat build --standalone
 * --emit-only`, then build/compile-app.ts). It records its last cron, queue and alarm run in KV.
 * With reap-ms 1000, each kind of work must run while the app is awake and also wake it from a
 * reap; waitUntil work must survive a redeploy; an alarm due while the daemon is down runs after
 * it starts again, and a cron minute it missed is not replayed.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) {
  console.error("usage: bun test/b22-smoke.ts RUNTIME_DIR APP.so");
  process.exit(2);
}
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-b22-${process.pid}`);
mkdirSync(scratch);
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(
  join(scratch, "sproutd.conf"),
  [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "reap-ms 1000", "admin admin.sock", "request-log on", `app tr ${module}`, "host tr tr.localhost"].join("\n") + "\n",
);
let port = 0;
const checks: { check: string; ok: boolean; detail: string }[] = [];
const show = (d: unknown) => (typeof d === "string" || typeof d === "number" ? String(d) : JSON.stringify(d));
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: show(detail).slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${show(detail)}`);
};
function get(path: string): Promise<[number, string]> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { Host: `tr.localhost:${port}` }, timeout: 20000, agent: false }, (res) => {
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
const asleep = async () => (await admin("list")).includes(" asleep ");
const triggers = async () => JSON.parse((await admin("triggers tr")).slice(3)) as { crons?: string[]; known?: unknown; due?: unknown };
async function wait(cond: () => Promise<boolean> | boolean, seconds: number, step = 0.25): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await cond()) return true;
    await Bun.sleep(step * 1000);
  }
  return cond();
}
const untilSecond = async (s: number) => {
  const now = Date.now() / 1000;
  const wait = (((s - (now % 60)) % 60) + 60) % 60;  // JS % keeps the sign; Python's was a modulo
  await Bun.sleep(wait * 1000);
};
const appLog = join(scratch, "apps", "tr.log");
const log = () => (existsSync(appLog) ? readFileSync(appLog, "utf8") : "");
// /state wakes the app; read it only when that does not matter, or straight from SQLite.
const state = async (): Promise<Record<string, unknown>> => {
  const [status, body] = await get("/state");
  if (status !== 200) return {};
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return {};
  }
};
type Stored = Record<string, unknown> | string | null;
const stored = (key: string): Stored => {
  const path = join(scratch, "apps", "tr", "store.sqlite");
  if (!existsSync(path)) return null;
  let value: string | null = null;
  try {
    const db = new Database(path);
    db.exec("PRAGMA busy_timeout=5000");
    try {
      const row = db.query("SELECT value FROM kv WHERE key=?").get(key) as { value?: string } | null;
      value = row?.value ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
  if (value && value.startsWith("{")) {
    try { return JSON.parse(value) as Record<string, unknown>; } catch { return value; }
  }
  return value;
};
const obj = (v: Stored): Record<string, unknown> => (v !== null && typeof v === "object" ? v : {});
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
const units: string[] = [];
async function start() {
  const unit = `sb-b22-${process.pid}-${units.length}`;
  units.push(unit);
  const host = Bun.spawn(
    ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=256M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
    { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, `stderr-${units.length}.log`)) },
  );
  port = (JSON.parse(await firstLine(host.stdout)) as { port: number }).port;
}
const stop = () => Bun.spawnSync(["systemctl", "--user", "stop", units[units.length - 1] + ".scope"], { stdout: "ignore", stderr: "ignore" });
try {
  await start();
  check("the app reports its cron", await wait(async () => (await triggers()).crons?.join() === "* * * * *", 5), await admin("triggers tr"));
  check("and is asked for what is due at boot", await wait(async () => !!(await triggers()).known, 5), await admin("triggers tr"));
  await untilSecond(3);
  // Awake: a message is delivered and an alarm runs while the app serves requests.
  check("queue send", (await get("/send?n=awake")).join() === "200,sent");
  check("a queued message is delivered while awake", await wait(async () => String((await state()).queue ?? "").includes('"awake"'), 3), await state());
  const t = Date.now() / 1000;
  await get("/alarm?ms=1500");
  check("an alarm runs while awake", await wait(async () => Number((await state()).alarm ?? 0) / 1000 >= t + 1.4, 4), await state());
  // Asleep: a delayed message and an alarm wake the reaped app.
  const sent = Date.now() / 1000;
  check("send a message delayed 5 s", (await get("/send?n=asleep&delay=5")).join() === "200,sent");
  await get("/alarm?ms=6000");
  check("the app is reaped with a message and an alarm pending", (await wait(asleep, 3.5)) && (await triggers()).due !== null && (await triggers()).due !== undefined, await admin("triggers tr"));
  check("the delayed message wakes the app and is delivered", await wait(async () => obj(stored("queue")).n === "asleep", 7), stored("queue"));
  const got = obj(stored("queue"));
  check("not before its delay", Number(got.at ?? 0) / 1000 >= sent + 4.9, got);
  check("the alarm wakes the app and runs", await wait(async () => Number(stored("alarm") ?? 0) / 1000 >= sent + 5.9, 6), stored("alarm"));
  check("then the app is reaped again", await wait(asleep, 4), await admin("list"));
  // Cron across a reap.
  await untilSecond(0);
  const minute = Math.floor(Date.now() / 60000);
  check("a cron wakes the reaped app at its minute", await wait(async () => Number(obj(stored("cron")).scheduledTime ?? -1) === minute * 60000, 6), stored("cron"));
  const run = obj(stored("cron"));
  check("scheduled() gets cron and scheduledTime as in workerd", run.cron === "* * * * *" && Number(run.at ?? 0) - minute * 60000 >= 0 && Number(run.at ?? 0) - minute * 60000 < 5000, run);
  // Logs step 2: the request log line of a cron run carries the host's stamp, the event kind and the cron expression.
  check(
    "the request log names the cron run: stamp, event kind and expression",
    await wait(() => /^@\d{13} sproutd: request POST http:\/\/localhost\/cdn-cgi\/handler\/scheduled \d{3} ok [\d.]+ms( cpu=[\d.]+)? event=scheduled detail="\* \* \* \* \*"$/m.test(log()), 5),
    log().slice(-400),
  );
  // waitUntil survives a redeploy.
  await untilSecond(10);
  check("waitUntil answers at once", (await get("/later?n=redeploy")).join() === "200,scheduled");
  check("redeploy at once", (await admin(`deploy tr ${module}`)).startsWith("ok replaced"));
  check("the old worker still finishes its waitUntil work", await wait(() => log().includes("background done redeploy"), 4), log().slice(-300));
  // An alarm due while the daemon is down runs once it starts; the missed cron minute does not.
  await untilSecond(40);
  await get("/alarm?ms=25000");
  const due = Date.now() / 1000 + 25;
  stop();
  await untilSecond(2);
  const missed = Math.floor(Date.now() / 60000);  // the daemon is down for this minute
  await Bun.sleep(Math.max(0, (due + 3 - Date.now() / 1000) * 1000));
  await start();
  check("an alarm that fell due while the daemon was down runs after it starts", await wait(async () => Number(stored("alarm") ?? 0) / 1000 >= due, 6), stored("alarm"));
  check("a cron minute the daemon was down for is not replayed", Number(obj(stored("cron")).scheduledTime ?? 0) < missed * 60000, stored("cron"));
} finally {
  for (const unit of units) Bun.spawnSync(["systemctl", "--user", "stop", unit + ".scope"], { stdout: "ignore", stderr: "ignore" });
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
