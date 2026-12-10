// What SIGTERM, SIGUSR1 and SIGINT do to the daemon (`native-host serve`), with the stand-in runtime test/fixtures/drain-module.c. Linux, no root.
//   bun test/term-signals-smoke.ts NATIVE_HOST_DIR   (the generation's native-host/, with proof/drain-module.so from build-native-host.ts)
// - no shutdown-delay-ms (the default, 0): the first SIGTERM closes the listeners at once and the daemon exits when its in-flight work is done; a second SIGTERM exits at once;
//   SIGINT ends it at once; no `stopping: serving` line.
// - a restart by handover: the new daemon takes the sockets and the old one drains; the old daemon's SIGTERM then does nothing, so a request in flight on it
//   finishes with 200 (the regression of 60502ee: `handover` also sets drain_begun, which was read as "a second SIGTERM"); a second SIGTERM then exits at once.
// - shutdown-delay-ms N: the first SIGTERM keeps serving for N, SIGUSR1 drains at once with no delay, a second SIGTERM during the delay skips it.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import http from "node:http";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/drain-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/term-signals-smoke.ts NATIVE_HOST_DIR (with native-host and proof/drain-module.so)");
  process.exit(2);
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const now = () => performance.now();
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail.slice(0, 300)}`.trimEnd());
};
// A daemon that has already exited must fail a check, not throw (a regression there makes the second signal land on a dead pid).
const sendSignal = (pid: number, sig: NodeJS.Signals) => { try { process.kill(pid, sig); } catch {} };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const root = join(process.env.TMPDIR ?? "/tmp", `sb-term-${process.pid}`);
rmSync(root, { recursive: true, force: true });
mkdirSync(root, { recursive: true });
let counter = 0;

// Explicit ports for the handover (uSockets sets SO_REUSEPORT only then), below the ephemeral range (32768 and up on Linux).
async function freePort(): Promise<number> {
  for (let i = 0; i < 200; i++) {
    const p = 20000 + Math.floor(Math.random() * 12000);
    const ok = await new Promise<boolean>((res) => { const s = net.createServer(); s.once("error", () => res(false)); s.listen(p, "127.0.0.1", () => s.close(() => res(true))); });
    if (ok) return p;
  }
  throw new Error("no free port");
}

type Daemon = { proc: ReturnType<typeof Bun.spawn>; pid: number; port: number; log: () => string; exited: Promise<number | null>; exit: () => { code: number | null; at: number } };
async function start(scratch: string, extra: string[], port: number | null = null): Promise<Daemon> {
  const name = `d${counter++}`;
  writeFileSync(join(scratch, name + ".conf"), ["runtime .", "state apps", `port ${port ?? 0}`, "reap-ms 600000", "admin admin.sock", "drain-ms 10000", "app x app.so", "host x x.localhost", ...extra, ""].join("\n"));
  const logFile = join(scratch, name + ".log");
  const proc = Bun.spawn([join(dir, "native-host"), "serve", join(scratch, name + ".conf")], { cwd: scratch, stdout: "pipe", stderr: Bun.file(logFile) });
  let info = { code: null as number | null, at: 0 };
  const exited = proc.exited.then((c) => { info = { code: c, at: now() }; return c as number | null; });
  let got = 0; const reader = (proc.stdout as ReadableStream).getReader(); let buf = "";
  const deadline = now() + 15000;
  while (now() < deadline && !got) {
    const r = await Promise.race([reader.read(), sleep(200).then(() => null)]);
    if (r && !r.done) { buf += new TextDecoder().decode(r.value); const m = buf.match(/"port":(\d+)/); if (m) got = +m[1]; }
    if (r && r.done) break;
  }
  return { proc, pid: proc.pid, port: got, log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : ""), exited, exit: () => info };
}
function fresh(): string {
  const scratch = join(root, `s${counter++}`); mkdirSync(scratch, { recursive: true });
  symlinkSync(fixture, join(scratch, "module-a.so")); writeFileSync(join(scratch, "app.so"), "base"); writeFileSync(join(scratch, "app.env"), "DRAIN_VERSION=v1\n");
  return scratch;
}
function get(port: number, path: string, timeout = 30000): Promise<{ status: number; body: string; err: string; ms: number }> {
  return new Promise((resolve) => {
    const t0 = now(); let done = false;
    const fin = (r: { status: number; body: string; err: string }) => { if (!done) { done = true; resolve({ ...r, ms: now() - t0 }); } };
    const req = http.request({ host: "127.0.0.1", port, path, headers: { Host: "x.localhost" }, agent: false, timeout }, (res) => {
      let b = ""; res.on("data", (d) => (b += d));
      res.on("end", () => fin({ status: res.statusCode ?? 0, body: b, err: "" }));
      res.on("close", () => fin({ status: res.statusCode ?? 0, body: b, err: res.complete ? "" : "closed mid-body" }));
    });
    req.on("error", (e: any) => fin({ status: 0, body: "", err: e.code || e.message }));
    req.on("timeout", () => { req.destroy(); fin({ status: 0, body: "", err: "timeout" }); });
    req.end();
  });
}
const cleanup: Daemon[] = [];
const track = (d: Daemon) => { cleanup.push(d); return d; };
const reap = async (d: Daemon) => { if (alive(d.pid)) { try { sendSignal(d.pid, "SIGTERM"); } catch {} await Promise.race([d.exited, sleep(5000)]); } if (alive(d.pid)) { try { sendSignal(d.pid, "SIGKILL"); } catch {} } };

try {
  // 1. default config (no shutdown-delay-ms): the first SIGTERM drains at once.
  {
    const d = track(await start(fresh(), []));
    check("1 daemon up", d.port > 0, d.log().slice(0, 300));
    const slow = get(d.port, "/slow?ms=2500"); await sleep(400);
    const t0 = now(); sendSignal(d.pid, "SIGTERM"); await sleep(400);
    const probe = await get(d.port, "/", 3000);
    check("1 after the first SIGTERM the listener is closed at once (the default delay is 0)", probe.status === 0 && /ECONNREFUSED|ECONNRESET/.test(probe.err), JSON.stringify(probe));
    const sr = await slow;
    check("1 the request in flight finishes with 200", sr.status === 200, JSON.stringify(sr));
    await Promise.race([d.exited, sleep(10000)]);
    const e = d.exit();
    check("1 the daemon exits 0 when it is done, soon after the request", e.code === 0 && e.at - t0 < 6000, JSON.stringify({ ...e, after: Math.round(e.at - t0) }));
    check("1 no `stopping: serving` line", !/stopping: serving/.test(d.log()), d.log().slice(-300));
  }
  // 2. a second SIGTERM exits at once.
  {
    const d = track(await start(fresh(), []));
    const slow = get(d.port, "/slow?ms=20000", 25000); await sleep(500);
    const t0 = now(); sendSignal(d.pid, "SIGTERM"); await sleep(600);
    check("2 still draining 600 ms after the first SIGTERM", alive(d.pid));
    sendSignal(d.pid, "SIGTERM"); await Promise.race([d.exited, sleep(5000)]);
    const e = d.exit();
    check("2 the second SIGTERM exits at once", e.at > 0 && e.at - t0 < 2500 && e.code === 0, JSON.stringify({ ...e, after: Math.round(e.at - t0) }));
    check("2 the request in flight is cut", (await slow).status !== 200);
  }
  // 3. SIGINT: the daemon has no handler, it ends at once (sproutd serve sends SIGUSR1 for its own SIGINT, see 7).
  {
    const d = track(await start(fresh(), [])); await get(d.port, "/");
    const t0 = now(); sendSignal(d.pid, "SIGINT"); await Promise.race([d.exited, sleep(5000)]);
    const e = d.exit();
    check("3 SIGINT ends the daemon at once", e.at > 0 && e.at - t0 < 3000, JSON.stringify(e));
  }
  // 4. a restart by handover, then the old daemon's SIGTERM: a request in flight on it finishes.
  {
    const scratch = fresh(); const port = await freePort();
    const a = track(await start(scratch, [], port));
    check("4 old daemon answers", (await get(port, "/")).status === 200);
    const slow = get(port, "/slow?ms=2500", 15000); await sleep(400);
    const b = track(await start(scratch, [], port)); await sleep(1000);
    check("4 the new daemon took the listeners from the old one", /handover: took/.test(b.log()) && /passed/.test(a.log()), `${b.log().slice(0, 150)} | ${a.log().slice(0, 150)}`);
    const t0 = now(); sendSignal(a.pid, "SIGTERM"); await sleep(300);
    check("4 the old daemon is still up 300 ms after its first SIGTERM (a drain begun by the handover is not a second SIGTERM)", alive(a.pid), a.log().slice(-200));
    const sr = await slow;
    check("4 the request in flight at that SIGTERM finishes with 200", sr.status === 200, JSON.stringify(sr));
    await Promise.race([a.exited, sleep(10000)]);
    const e = a.exit();
    check("4 the old daemon exits 0 after the request, not before", e.code === 0 && sr.ms >= 2000 && e.at - t0 >= 1500, JSON.stringify({ ...e, after: Math.round(e.at - t0), ms: Math.round(sr.ms) }));
    check("4 the new daemon answers", (await get(port, "/")).status === 200);
  }
  // 5. the same, with a second SIGTERM to the old daemon: it exits at once and cuts the request.
  {
    const scratch = fresh(); const port = await freePort();
    const a = track(await start(scratch, [], port));
    const slow = get(port, "/slow?ms=20000", 25000); await sleep(400);
    track(await start(scratch, [], port)); await sleep(1000);
    const t0 = now(); sendSignal(a.pid, "SIGTERM"); await sleep(500);
    check("5 the old daemon survives the first SIGTERM", alive(a.pid));
    sendSignal(a.pid, "SIGTERM"); await Promise.race([a.exited, sleep(5000)]);
    const e = a.exit();
    check("5 the second SIGTERM exits it at once", e.at > 0 && e.at - t0 < 3000 && e.code === 0, JSON.stringify({ ...e, after: Math.round(e.at - t0) }));
    check("5 the request in flight is cut", (await slow).status !== 200);
  }
  // 6. shutdown-delay-ms: the first SIGTERM keeps serving, then drains; a second one skips the rest of the delay.
  {
    const d = track(await start(fresh(), ["shutdown-delay-ms 3000"]));
    const t0 = now(); sendSignal(d.pid, "SIGTERM"); await sleep(1000);
    const mid = await get(d.port, "/", 3000);
    check("6 during the delay the app still answers", mid.status === 200, JSON.stringify(mid));
    await Promise.race([d.exited, sleep(10000)]);
    const e = d.exit();
    check("6 the daemon exits 0 after the delay (3 s) and the drain", e.code === 0 && e.at - t0 >= 2800 && e.at - t0 < 9000, JSON.stringify({ ...e, after: Math.round(e.at - t0) }));
    check("6 the log says it keeps serving", /stopping: serving 3\.0 s more/.test(d.log()), d.log().slice(-300));
  }
  {
    const d = track(await start(fresh(), ["shutdown-delay-ms 60000"]));
    const t0 = now(); sendSignal(d.pid, "SIGTERM"); await sleep(600);
    check("6 still serving 600 ms into a 60 s delay", (await get(d.port, "/", 3000)).status === 200);
    sendSignal(d.pid, "SIGTERM"); await Promise.race([d.exited, sleep(10000)]);
    const e = d.exit();
    check("6 a second SIGTERM skips the delay: the daemon drains and exits 0", e.code === 0 && e.at - t0 < 8000, JSON.stringify({ ...e, after: Math.round(e.at - t0) }));
  }
  // 7. SIGUSR1: the drain at once with no delay, the request in flight finishes.
  {
    const d = track(await start(fresh(), ["shutdown-delay-ms 60000"]));
    const slow = get(d.port, "/slow?ms=2000"); await sleep(400);
    const t0 = now(); sendSignal(d.pid, "SIGUSR1"); await sleep(500);
    const probe = await get(d.port, "/", 3000);
    check("7 after SIGUSR1 the listener is closed at once", probe.status === 0, JSON.stringify(probe));
    check("7 the request in flight finishes with 200", (await slow).status === 200);
    await Promise.race([d.exited, sleep(10000)]);
    const e = d.exit();
    check("7 the daemon exits 0 well before the 60 s delay", e.code === 0 && e.at - t0 < 8000, JSON.stringify({ ...e, after: Math.round(e.at - t0) }));
  }
} finally {
  for (const d of cleanup) await reap(d);
  rmSync(root, { recursive: true, force: true });
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(passed === checks.length ? 0 : 1);
