// A request body abandoned after the app has answered must not keep the app awake: RUNTIME_DIR WS_APP.so. Linux, systemd --user, no root.
//   bun test/abandoned-body-smoke.ts RUNTIME_DIR WS_APP.so
//
// RUNTIME_DIR holds native-host, module-a.so and libsprout-native.so (a generation's native-host/); WS_APP.so is
// test/fixtures/ws-app compiled with build/compile-app.ts, as for test/ws-smoke.ts (its /ignore route answers at once
// without reading the body; compatibility date 2026-10-30, so bodies stream).
//
// The bug (found 2026-12-06 while fixing ws-smoke in #228): a client sends headers with a large Content-Length and
// part of the body, reads the app's complete early answer, then leaves (or just stops sending). uWS forgets the
// response's onAborted once the response has ended, so the frontend never saw the client go and the body stayed
// counted in its app's `incoming`: the worker was never reaped. Any client could keep any app awake.
//
// Three apps from the same module, one per case, so a stuck count in one cannot hide or cause another's result:
//   ctl     the whole body is sent, then the answer is read and the socket closed: reaped (control)
//   closed  part of the body, the full answer, then the socket closed: reaped within the same time
//   open    part of the body, the full answer, then nothing more on an open socket: reaped well before uWS's 10 s
//           idle timeout would close the connection
// Exit status 1 when any check fails; the last line is a JSON summary.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";

const argv = process.argv.slice(2);
if (argv.length < 2 || process.platform !== "linux") {
  console.error("usage: bun test/abandoned-body-smoke.ts RUNTIME_DIR WS_APP.so  (Linux)");
  process.exit(2);
}
const runtime = resolve(argv[0]!), module = resolve(argv[1]!);
for (const f of [join(runtime, "native-host"), join(runtime, "module-a.so"), join(runtime, "libsprout-native.so"), module])
  if (!existsSync(f)) { console.error(`missing ${f}`); process.exit(2); }

const REAP_MS = 300, REAP_WITHIN_S = 4;  // generous against the 300 ms reap delay, well under uWS's 10 s HTTP timeout
const DECLARED = 8 << 20, SENT = 256 << 10;  // a body far bigger than what the client sends of it
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 200));
};

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-abandon-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
const APPS = ["ctl", "closed", "open"] as const;
const lines = [`runtime ${scratch}`, "state apps", "port 0", `reap-ms ${REAP_MS}`, "admin admin.sock", ...APPS.flatMap((a) => [`app ${a} ${module}`, `host ${a} ${a}.localhost`])];
writeFileSync(join(scratch, "sproutd.conf"), lines.join("\n") + "\n");
// In a capped systemd scope of its own, as test/ws-smoke.ts: stopping the scope takes the fork server and the workers with the daemon
// (never pkill), and an unfixed host whose drain hangs on a stuck count cannot outlive the run.
const unit = `sb-abandon-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdio: ["ignore", "pipe", openSync(join(scratch, "stderr.log"), "w")], detached: true });

let port = 0;
const admin = (...l: string[]) => adminSocket(join(scratch, "admin.sock"), ...l);
const state = async (app: string) => (await admin("list")).split("\n").map((l) => l.split(/\s+/)).find((w) => w[0] === "app" && w[1] === app)?.[2] ?? "?";
const asleep = async (app: string) => (await state(app)) === "asleep";
const waitFor = async (cond: () => Promise<boolean>, seconds: number) => {
  const deadline = performance.now() + seconds * 1000;
  while (performance.now() < deadline) { if (await cond()) return true; await sleep(100); }
  return cond();
};

type Run = { status: number; body: string; socket: net.Socket };
// POST /ignore to APP with Content-Length DECLARED; write SEND bytes of it; resolve once the whole answer (its
// Content-Length) has been read. The socket is left open for the caller.
const post = (app: string, declared: number, send: number) => new Promise<Run>((done, fail) => {
  const s = net.connect(port, "127.0.0.1");
  let raw = Buffer.alloc(0);
  const timer = setTimeout(() => { s.destroy(); fail(new Error(`${app}: no complete answer: ${JSON.stringify(raw.toString("latin1").slice(0, 200))}`)); }, 15000);
  s.on("error", (e) => { clearTimeout(timer); fail(e); });
  s.on("connect", () => {
    s.write(`POST /ignore HTTP/1.1\r\nHost: ${app}.localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: ${declared}\r\n\r\n`);
    s.write(Buffer.alloc(send, 0x61));
  });
  s.on("data", (d: Buffer) => {
    raw = Buffer.concat([raw, d]);
    const at = raw.indexOf("\r\n\r\n");
    if (at < 0) return;
    const head = raw.subarray(0, at).toString("latin1").split("\r\n");
    const length = Number(head.find((h) => /^content-length:/i.test(h))?.split(":")[1]?.trim() ?? NaN);
    if (!Number.isFinite(length) || raw.length - at - 4 < length) return;
    clearTimeout(timer);
    s.removeAllListeners("data");
    done({ status: Number(head[0]?.split(" ")[1] ?? 0), body: raw.subarray(at + 4, at + 4 + length).toString("utf8"), socket: s });
  });
});
const closeSocket = (s: net.Socket) => new Promise<void>((done) => { s.once("close", () => done()); s.end(); setTimeout(() => { s.destroy(); done(); }, 1000); });

let failed = false;
try {
  const first = await new Promise<string>((done) => {
    let buf = "";
    proc.stdout!.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) done(buf.slice(0, i)); });
    proc.on("exit", () => done(""));
    setTimeout(() => done(""), 30000);
  });
  proc.stdout!.resume();
  if (!first.startsWith("{")) throw new Error("the daemon did not start: " + readFileSync(join(scratch, "stderr.log"), "utf8").slice(-600));
  port = JSON.parse(first).port as number;

  // Control: the whole body, then the answer, then close.
  const ctl = await post("ctl", SENT, SENT);
  check("ctl: the app answers a fully sent body", ctl.status === 200 && ctl.body === "ignored", `${ctl.status} ${ctl.body}`);
  await closeSocket(ctl.socket);
  check(`ctl: reaped within ${REAP_WITHIN_S} s once the client has gone`, await waitFor(() => asleep("ctl"), REAP_WITHIN_S), await state("ctl"));

  // The bug: part of the body, the full early answer, then the client closes mid-body.
  const closed = await post("closed", DECLARED, SENT);
  check("closed: the app answers before the body is in", closed.status === 200 && closed.body === "ignored", `${closed.status} ${closed.body}`);
  await closeSocket(closed.socket);
  const t0 = performance.now();
  const closedReaped = await waitFor(() => asleep("closed"), REAP_WITHIN_S);
  check(`closed: a body abandoned after the answer does not keep the worker awake (reaped within ${REAP_WITHIN_S} s)`, closedReaped,
    `${await state("closed")} after ${((performance.now() - t0) / 1000).toFixed(1)} s`);

  // The same, but the client keeps the connection open and sends nothing more.
  const open = await post("open", DECLARED, SENT);
  check("open: the app answers before the body is in", open.status === 200 && open.body === "ignored", `${open.status} ${open.body}`);
  const t1 = performance.now();
  const openReaped = await waitFor(() => asleep("open"), REAP_WITHIN_S);
  check(`open: an idle connection with an unfinished body does not keep the worker awake (reaped within ${REAP_WITHIN_S} s)`, openReaped,
    `${await state("open")} after ${((performance.now() - t1) / 1000).toFixed(1)} s, socket ${open.socket.destroyed ? "closed" : "still open"}`);
  await closeSocket(open.socket);

  // Every app still serves (a reaped app wakes; nothing is wedged), and the daemon is up.
  for (const app of APPS) {
    const again = await post(app, 5, 5);
    check(`${app}: served again afterwards`, again.status === 200 && again.body === "ignored", `${again.status} ${again.body}`);
    await closeSocket(again.socket);
  }
  check("sproutd is still running", proc.exitCode === null && proc.signalCode === null);
} catch (e) {
  check("the smoke ran to the end", false, e instanceof Error ? e.message : e);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`], { stdout: "ignore", stderr: "ignore" });
  try { proc.kill(); } catch {}
  failed = checks.some((c) => !c.ok);
  if (failed && existsSync(join(scratch, "stderr.log"))) console.log("daemon stderr (tail):\n" + readFileSync(join(scratch, "stderr.log"), "utf8").slice(-1500));
  rmSync(scratch, { recursive: true, force: true });
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
process.exit(failed ? 1 : 0);
