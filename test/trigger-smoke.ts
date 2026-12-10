// Triggers sproutd delivers itself (B22): NATIVE_HOST TRIGGER_MODULE.so. Linux, cgroup v2, systemd --user.
//   bun test/trigger-smoke.ts NATIVE_HOST TRIGGER_MODULE.so
//
// TRIGGER_MODULE.so is test/fixtures/trigger-module.c built against src/native-host-abi.h
// (build-native-host.ts writes it to proof/): a stand-in runtime that speaks the prelude's side
// of the protocol, so this checks the daemon without a Porffor generation. It takes about four
// minutes: the crons run at real UTC minute boundaries.
//   - the worker's notes reach the daemon (`triggers ID`), an unsupported cron is logged;
//   - clients cannot send x-sb-trigger or x-sb-token, and triggers carry the right token;
//   - a due time wakes a reaped app and delivers, then it is reaped again;
//   - each cron runs at its minute with scheduledTime on the minute, waking a reaped app;
//   - a cron run still going at the next match is skipped, not overlapped;
//   - a redeploy lets the old worker finish its background work, then retires it.
import { spawn } from "bun";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";

const [hostArg, moduleArg] = process.argv.slice(2);
if (!hostArg || !moduleArg) { console.error("usage: bun test/trigger-smoke.ts NATIVE_HOST TRIGGER_MODULE.so"); process.exit(2); }
const hostBin = resolve(hostArg);
const module = resolve(moduleArg);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : String(detail).slice(0, 200));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-trig-${process.pid}`);
mkdirSync(scratch, { recursive: true });
symlinkSync(module, join(scratch, "module-a.so"));
writeFileSync(join(scratch, "app.so"), "");
writeFileSync(join(scratch, "secrets.env"), "TRIGGER_CRONS=* * * * *|*/2 * * * *|0 9 * * MON\n");
writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", "reap-ms 1000", "admin admin.sock", "app t app.so", "host t t.localhost", `secrets t ${scratch}/secrets.env`, ""].join("\n"));
const admin = (...lines: string[]) => adminSocket(join(scratch, "admin.sock"), ...lines);
const unit = `sb-trig-${process.pid}`;
const proc = spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=256M", "-p", "MemorySwapMax=0", hostBin, "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) });

let port = 0;
const get = (path: string, headers?: Record<string, string>) => new Promise<{ status: number; body: string }>((res) => {
  const r = request({ host: "127.0.0.1", port, path, headers: { Host: `t.localhost:${port}`, ...(headers ?? {}) }, timeout: 10000 }, (m) => {
    let b = ""; m.on("data", (d) => (b += d)); m.on("end", () => res({ status: m.statusCode ?? 0, body: b }));
  });
  r.on("error", (e) => res({ status: 0, body: String(e) })); r.on("timeout", () => r.destroy()); r.end();
});
const asleep = async () => (await admin("list")).includes(" asleep ");
const triggers = async () => JSON.parse((await admin("triggers t")).slice(3)) as { crons: string[]; due: number | null; known: boolean };
const events = () => { const p = join(scratch, "apps", "t", "events.log"); return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter((l) => l.length) : []; };
const log = () => { const p = join(scratch, "apps", "t.log"); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
const wait = async (cond: () => boolean | Promise<boolean>, seconds: number) => { const end = Date.now() + seconds * 1000; while (Date.now() < end) { if (await cond()) return true; await sleep(200); } return cond(); };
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
const untilSecond = async (s: number) => { await sleep((((s - (Date.now() / 1000) % 60) % 60) + 60) % 60 * 1000); };  // sleep until second s of the current UTC minute (the next one if past)

try {
  const first = await firstLine(proc.stdout);
  port = JSON.parse(first).port as number;

  check("the worker reports its crons", await wait(async () => (await triggers()).crons.join("\u0000") === ["* * * * *", "*/2 * * * *"].join("\u0000"), 3), await admin("triggers t"));
  check("an unsupported cron is logged in the app log", log().includes('cron "0 9 * * MON" is not supported'), log().slice(-300));
  check("a consumer is asked for what is due at boot", await wait(async () => events().some((e) => e.startsWith("due ")) && (await triggers()).known, 3), JSON.stringify(events()));
  check("nothing is due afterwards", (await triggers()).due === null, await admin("triggers t"));
  const headers = await get("/headers", { "x-sb-trigger": "scheduled", "x-sb-token": "guess" });
  check("clients cannot send x-sb-trigger or x-sb-token", headers.status === 200 && !headers.body.includes("x-sb-trigger") && !headers.body.includes("x-sb-token"), headers.body);
  // Due work across a reap. Keep clear of the minute boundary, where the crons run.
  await untilSecond(5);
  const at = Math.floor(Date.now()) + 4000;
  check("a due time is noted", (await get(`/due?at=${at}`)).body === "noted" && (await triggers()).due === at, await admin("triggers t"));
  const before = events().filter((e) => e.startsWith("due ")).length;
  check("the app is reaped with work due later", await wait(asleep, 3.5), await admin("list"));
  const woke = await wait(async () => events().filter((e) => e.startsWith("due ")).length > before, 4);
  check("the due time wakes the reaped app and delivers", woke && Date.now() >= at - 50, JSON.stringify(events().slice(-3)));
  check("then it is reaped again", await wait(asleep, 4), await admin("list"));
  // Crons across a reap: asleep at the boundary, woken by it.
  const starts = events().filter((e) => e === "start").length;
  await untilSecond(0);
  const minute = Math.floor(Date.now() / 60000);
  const ran = await wait(() => events().some((e) => e.startsWith("scheduled ") && e.includes(`"scheduledTime":${minute * 60000}`)), 5);
  check("a cron wakes the reaped app at its minute", ran && events().filter((e) => e === "start").length > starts, JSON.stringify(events().filter((e) => e.startsWith("scheduled")).slice(-2)));
  const runs = events().filter((e) => e.startsWith("scheduled ") && e.includes(`"scheduledTime":${minute * 60000}`))
    .map((e) => JSON.parse(e.slice(e.indexOf(" ", e.indexOf(" ") + 1) + 1)) as { cron: string });  // the line is "scheduled STAMP {json}"
  const want = ["* * * * *"].concat(minute % 2 === 0 ? ["*/2 * * * *"] : []).sort();
  check("each matching cron runs once, with scheduledTime on the minute", runs.map((r) => r.cron).sort().join("\u0000") === want.join("\u0000"), JSON.stringify(runs));
  // A redeploy keeps the old worker's background work.
  await untilSecond(10);
  await get("/");
  check("background work starts", (await get("/bg?ms=3000")).body === "bg");
  const listFields = (await admin("list")).split(/\s+/);
  const old = listFields[2] ?? "";
  check("redeploy while the old worker has background work", (await admin(`deploy t ${scratch}/app.so ${scratch}/secrets.env`)).startsWith("ok replaced"), old);
  check("the old worker finishes its background work", await wait(() => events().includes("bg done"), 5), JSON.stringify(events().slice(-3)));
  const pid = old.startsWith("pid:") ? Number(old.split(":")[1]) : -1;
  check("then it is retired", await wait(() => !existsSync(`/proc/${pid}`), 3), String(pid));
  // No overlap: a run still going at the next match is skipped. The new module is slow.
  writeFileSync(join(scratch, "secrets.env"), "TRIGGER_CRONS=* * * * *\nTRIGGER_SLOW_MS=70000\n");
  check("redeploy with a slow cron", (await admin(`deploy t ${scratch}/app.so ${scratch}/secrets.env`)).startsWith("ok replaced"));
  check("a redeploy takes the new module's crons", await wait(async () => (await triggers()).crons.join("\u0000") === "* * * * *", 3), await admin("triggers t"));
  await untilSecond(0);
  await untilSecond(0);
  const second = Math.floor(Date.now() / 60000);
  await sleep(2000);
  const stamp = new Date(second * 60000).toISOString().slice(0, 16) + "Z";
  check("a run still going at the next match is skipped", log().includes(`cron "* * * * *" at ${stamp} skipped`), log().slice(-400));
  check("the slow run completes", await wait(() => events().includes("slow done"), 15), JSON.stringify(events().slice(-3)));
  await untilSecond(0);
  await sleep(3000);
  const third = Math.floor(Date.now() / 60000);
  check("the next minute runs again", events().some((e) => e.includes(`"scheduledTime":${third * 60000}`)), JSON.stringify(events().slice(-3)));
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { proc.kill(); } catch {}
  await proc.exited;
  rmSync(scratch, { recursive: true, force: true });
  // As the Python script: the summary is printed even when a check threw; the qualification run reads this JSON line.
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
// As the Python script: exit status 0 whatever the checks said (the JSON line carries the counts).
process.exit(0);
