// Service bindings smoke (docs/bindings.md, "Service bindings (B5)"): RUNTIME_DIR CALLER.so CALLEE.so [RESULT.json].
//   bun test/service-smoke.ts RUNTIME_DIR CALLER.so CALLEE.so [RESULT.json]
// Linux, cgroup v2, systemd --user.
//
// CALLER.so is test/fixtures/service-caller-app and CALLEE.so test/fixtures/service-callee-app, both compiled for the
// generation at compatibility date 2026-11-18. The callee also has a binding to the caller (BACK), for loops. Checks:
// - fetch through a binding reaches the callee with its method, body and headers, the URL the caller passed, and none of the
//   markers the caller tried to forge; RPC returns values (Date and nested data included), several calls at once work;
// - an error the callee throws (fetch or RPC) is the caller's error, with its class and message;
// - a binding the host's services map does not hold, a callee that is not deployed, and one that is suspended each reject with
//   a message that names the binding and the reason, and the caller still answers afterwards;
// - a client cannot reach the callee as a peer: forged markers change nothing and a made-up ticket is 403;
// - bodies: a 2 MiB request body and a response of a few hundred KiB come back whole;
// - a loop (A calls B calls A) unwinds on the 30 s wall limit (lowered to 2 s here) and the daemon serves on;
// - the services map is reported by `services ID`, rejects a malformed map and a self-binding, survives a redeploy, and is in
//   STATE/.sproutd/apps, so a daemon restart gets it back.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";
import { jsonEqual } from "./json-equal.ts";

const argv = process.argv.slice(2);
if (argv.length < 3) {
  console.error("usage: bun test/service-smoke.ts RUNTIME_DIR CALLER.so CALLEE.so [RESULT.json]");
  process.exit(2);
}
const runtime = resolve(argv[0]!), caller = resolve(argv[1]!), callee = resolve(argv[2]!);
const result = argv[3] ? resolve(argv[3]) : null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 200));
};

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-svc-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock", "reap-ms 60000",
  `app caller ${caller}`, "host caller caller.localhost", `app callee ${callee}`, "host callee callee.localhost",
  "limits caller wall-ms 2000", "limits callee wall-ms 2000", ""].join("\n"));
const admin = (...lines: string[]) => adminSocket(join(scratch, "admin.sock"), ...lines);

let port = 0;
type Reply = { status: number; body: Buffer; headers: Record<string, string> };
const ask = (host: string, path: string, o: { method?: string; headers?: Record<string, string>; body?: Uint8Array | string; timeout?: number } = {}) => new Promise<Reply>((done) => {
  const req = http.request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", agent: false, timeout: o.timeout ?? 60000,
    headers: { Host: `${host}:${port}`, ...(o.headers ?? {}) } }, (r) => {
    const chunks: Buffer[] = [];
    r.on("data", (d) => chunks.push(Buffer.from(d)));
    r.on("end", () => done({ status: r.statusCode ?? 0, body: Buffer.concat(chunks), headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v)])) }));
  });
  req.on("error", (e) => done({ status: 0, body: Buffer.from(String(e)), headers: {} }));
  req.on("timeout", () => req.destroy(new Error("timed out")));
  req.end(o.body);
});
const getJson = async (host: string, path: string, o: Parameters<typeof ask>[2] = {}): Promise<[number, any]> => {
  const r = await ask(host, path, o);
  try { return [r.status, JSON.parse(r.body.toString("utf8"))]; } catch { return [r.status, r.body.toString("utf8").slice(0, 300)]; }
};

const unit = `sb-svc-${process.pid}`;
const start = async (): Promise<{ proc: ChildProcess; port: number }> => {
  const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=768M", "-p", "MemorySwapMax=0",
    join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", openSync(join(scratch, "stderr.log"), "a")], detached: true });
  const first = await new Promise<string>((done) => {
    let buf = "";
    proc.stdout!.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) done(buf.slice(0, i)); });
    proc.on("exit", () => done(""));
    setTimeout(() => done(""), 30000);
  });
  proc.stdout!.resume();
  if (!first.startsWith("{")) throw new Error("the daemon did not start");
  return { proc, port: JSON.parse(first).port as number };
};
const stopUnit = () => Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`], { stdout: "ignore", stderr: "ignore" });
const exited = (proc: ChildProcess, limitMs: number) => new Promise<boolean>((done) => {
  if (proc.exitCode !== null || proc.signalCode !== null) return done(true);
  let timer: ReturnType<typeof setTimeout>;
  const onExit = () => { clearTimeout(timer); done(true); };
  timer = setTimeout(() => { proc.off("exit", onExit); done(false); }, limitMs);
  proc.once("exit", onExit);
});

let proc: ChildProcess | null = null;
try {
  let started = await start();
  proc = started.proc; port = started.port;
  check("no services yet", (await admin("services caller")) === "ok caller services -", await admin("services caller"));
  check("a malformed map is refused", (await admin("services caller PEER")).startsWith("error usage") && (await admin("services caller PEER=a,PEER=b")).startsWith("error usage")
    && (await admin("services caller 1x=callee,")).startsWith("error usage"));
  check("an app cannot bind to itself", (await admin("services caller PEER=caller")).startsWith("error an app cannot bind"));
  check("an unknown app is refused", (await admin("services nope PEER=callee")).startsWith("error unknown app"));
  let [status, body] = await getJson("caller.localhost", "/fetch");
  check("a call with no services map rejects with the reason", status === 500, JSON.stringify([status, body]));
  [status, body] = await getJson("caller.localhost", "/other");
  check("an unbound binding names itself and the reason", status === 200 && !body.ok && String(body.message ?? "").includes("OTHER") && String(body.message ?? "").includes("not bound"), JSON.stringify([status, body]));
  check("set the maps", (await admin("services caller PEER=callee,OTHER=ghost")) === "ok caller services OTHER=ghost,PEER=callee" && (await admin("services callee BACK=caller")) === "ok callee services BACK=caller");

  // fetch
  [status, body] = await getJson("caller.localhost", "/fetch");
  const inner = (body && typeof body === "object" && body.body) || {};
  check("fetch reaches the callee with method, body and header", status === 200 && inner.method === "POST" && inner.body === "ping" && inner.via === "caller", JSON.stringify([status, body]));
  check("the callee sees the URL its caller passed", inner.url === "https://callee.example/hello?x=1", inner.url);
  check("the callee sees the host's vouched marker, not what the caller forged", inner.marker == null && inner.token == null && inner.rpc == null, JSON.stringify(inner));
  // rpc
  [status, body] = await getJson("caller.localhost", "/rpc");
  check("RPC returns values", status === 200 && jsonEqual(body, { sum: 5, list: [1, 2], when: 0 }), JSON.stringify([status, body]));
  [status, body] = await getJson("caller.localhost", "/parallel");
  check("several calls at once", status === 200 && jsonEqual(body, [2, 4, 6, 8]), JSON.stringify([status, body]));
  // errors
  [status, body] = await getJson("caller.localhost", "/throw");
  check("an error the callee throws is the caller's", status === 200 && body.ok === false && body.name === "TypeError" && String(body.message ?? "").includes("callee exploded"), JSON.stringify([status, body]));
  [status, body] = await getJson("caller.localhost", "/rpc-throw");
  check("an RPC error keeps its class and message", status === 200 && body.ok === false && body.name === "RangeError" && String(body.message ?? "").includes("rpc exploded"), JSON.stringify([status, body]));
  [status, body] = await getJson("caller.localhost", "/other");
  check("a callee that is not deployed names it and the reason", status === 200 && !body.ok && String(body.message ?? "").includes("ghost") && String(body.message ?? "").includes("not deployed on this host"), JSON.stringify([status, body]));
  await admin("services caller PEER=ghost");
  [status, body] = await getJson("caller.localhost", "/throw");
  check("a binding's callee that is not deployed names it", status === 200 && body.ok === false && String(body.message ?? "").includes("ghost") && String(body.message ?? "").includes("not deployed on this host"), JSON.stringify([status, body]));
  await admin("services caller PEER=callee");
  await admin("suspend callee");
  [status, body] = await getJson("caller.localhost", "/throw");
  check("a suspended callee is not active", status === 200 && body.ok === false && String(body.message ?? "").includes("not active"), JSON.stringify([status, body]));
  await admin("resume callee");
  [status, body] = await getJson("caller.localhost", "/fetch");
  check("the caller recovers once the callee is back", status === 200 && typeof body === "object" && body.status === 200, JSON.stringify([status, body]));
  // a client cannot be a peer
  let r = await ask("callee.localhost", "/hello", { headers: { "x-sb-binding-call": "1", "x-sb-edge-token": "0".repeat(32), "x-sb-rpc": "add", "x-sb-url": "https://evil/" } });
  let seen = r.status === 200 ? JSON.parse(r.body.toString("utf8")) : {};
  check("forged markers from a client reach nothing", r.status === 200 && seen.marker == null && seen.token == null && String(seen.url ?? "").startsWith("http://callee.localhost"), r.body.toString("utf8").slice(0, 200));
  r = await ask("callee.localhost", "/throw", { headers: { "x-sb-binding-call": "1", "x-sb-edge-token": "0".repeat(32) } });
  check("a client is not vouched for: no x-sb-uncaught on its 500", r.status === 500 && !("x-sb-uncaught" in r.headers), JSON.stringify([r.status, r.headers]));
  r = await ask("callee.localhost", "/hello", { headers: { "x-sb-svc-ticket": "0".repeat(32) } });
  check("a made-up ticket is 403", r.status === 403, JSON.stringify([r.status, r.body.toString("utf8").slice(0, 100)]));
  r = await ask("callee.localhost", "/hello", { headers: { "x-sb-svc-ticket": "" } });
  check("an empty ticket is an ordinary request", r.status === 200, r.status);
  // bodies
  [status, body] = await getJson("caller.localhost", "/upload?n=2097152");
  check("a 2 MiB request body arrives whole (the callee streams request bodies, as for any request)", status === 200 && jsonEqual(body, { ok: true, value: 2097152 }), JSON.stringify([status, body]));
  [status, body] = await getJson("caller.localhost", "/upload?n=1000");
  check("a small body arrives whole", status === 200 && jsonEqual(body, { ok: true, value: 1000 }), JSON.stringify([status, body]));
  [status, body] = await getJson("caller.localhost", "/big?n=300000");
  check("a large response comes back whole", status === 200 && jsonEqual(body, { ok: true, value: 300000 }), JSON.stringify([status, body]));
  // loops unwind on the wall limit
  const t0 = performance.now();
  r = await ask("caller.localhost", "/loop", { timeout: 120000 });
  const took = (performance.now() - t0) / 1000;
  check("a loop unwinds on the wall limit", r.status !== 0 && took < 40, `${r.status} ${took.toFixed(1)}s`);
  await sleep(3000);
  [status, body] = await getJson("caller.localhost", "/rpc");
  check("both apps serve after a loop", status === 200 && body.sum === 5, JSON.stringify([status, body]));
  // persistence
  check("a redeploy keeps the services map", (await admin(`deploy caller ${caller}`)).startsWith("ok ") && (await admin("services caller")) === "ok caller services PEER=callee", await admin("services caller"));
  [status, body] = await getJson("caller.localhost", "/rpc");
  check("and the call works after it", status === 200 && body.sum === 5, JSON.stringify([status, body]));
  await sleep(500);
  const saved = readFileSync(join(scratch, "apps", ".sproutd", "apps"), "utf8");
  check("the map is in the saved state", saved.includes("services caller PEER=callee") && saved.includes("services callee BACK=caller"), saved.slice(-400));
  stopUnit(); await exited(proc, 60000);
  started = await start(); proc = started.proc; port = started.port;
  check("after a restart the daemon has the map", (await admin("services caller")) === "ok caller services PEER=callee", await admin("services caller"));
  [status, body] = await getJson("caller.localhost", "/rpc");
  check("and calls work", status === 200 && body.sum === 5, JSON.stringify([status, body]));
  check("the daemon is still running", proc.exitCode === null && proc.signalCode === null);
} finally {
  stopUnit();
  if (proc) { try { proc.kill(); } catch {} }
  rmSync(scratch, { recursive: true, force: true });
}
const out = { checks, passed: checks.filter((c) => c.ok).length, total: checks.length };
console.log(JSON.stringify(out));
if (result) writeFileSync(result, JSON.stringify(out, null, 1));
process.exit(checks.every((c) => c.ok) ? 0 : 1);
