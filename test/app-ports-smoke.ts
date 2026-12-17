// An app's own listen port, at the daemon (config line `app-port`, the admin verbs `app-port` and `ports`, SIGHUP), against the stand-in runtime of
// test/sproutd-serve-smoke.ts (an app module is a text file the app answers). Linux, no root. The wrangler side (`dev.port`) and `sproutd serve` are
// section 15 of that smoke.
//   bun test/app-ports-smoke.ts NATIVE_HOST_DIR   (the generation's native-host/, with native-host and proof/serve-module.so)
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/serve-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/app-ports-smoke.ts NATIVE_HOST_DIR (with native-host and proof/serve-module.so)");
  process.exit(2);
}
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-app-ports-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
const runtime = join(scratch, "rt");
mkdirSync(runtime);
symlinkSync(fixture, join(runtime, "module-a.so"));
writeFileSync(join(runtime, "libsprout-native.so"), "");
for (const id of ["a", "b", "c"]) writeFileSync(join(scratch, `${id}.so`), `app ${id}\n`);

const checks: { check: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail.slice(0, 500)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => Promise<boolean> | boolean, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(100); }
  return false;
}
const freePort = () => new Promise<number>((done) => { const srv = net.createServer(); srv.listen(0, "127.0.0.1", () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => done(p)); }); });
const get = (port: number, host = "x.test", path = "/") => new Promise<{ status: number; body: string }>((done) => {
  const q = http.request({ host: "127.0.0.1", port, path, headers: { Host: host }, agent: false, timeout: 8000 }, (res) => { let body = ""; res.on("data", (d) => (body += d)); res.on("end", () => done({ status: res.statusCode ?? 0, body })); });
  q.on("error", (e) => done({ status: 0, body: String(e.message) }));
  q.on("timeout", () => { q.destroy(); done({ status: 0, body: "timeout" }); });
  q.end();
});
// A keep-alive connection by hand (raw HTTP/1.1 on a socket): one request at a time on the same connection, so that a test can say whether it is still the one answering.
function keepAlive(port: number) {
  const sock = net.connect(port, "127.0.0.1");
  let buf = "", closed = false, waiter: ((r: { status: number; body: string } | null) => void) | null = null;
  sock.setEncoding("utf8");
  const settle = () => {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const head = buf.slice(0, end), len = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
    if (buf.length < end + 4 + len) return;
    const reply = { status: Number(head.split(" ")[1]), body: buf.slice(end + 4, end + 4 + len) };
    buf = buf.slice(end + 4 + len);
    const w = waiter; waiter = null; w?.(reply);
  };
  sock.on("data", (d: string) => { buf += d; settle(); });
  sock.on("close", () => { closed = true; const w = waiter; waiter = null; w?.(null); });
  sock.on("error", () => {});
  return {
    get: (host: string, path = "/") => new Promise<{ status: number; body: string } | null>((done) => {
      if (closed) return done(null);
      waiter = done;
      sock.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: keep-alive\r\n\r\n`);
      setTimeout(() => { if (waiter === done) { waiter = null; done(null); } }, 8000);
    }),
    isClosed: () => closed,
    close: () => sock.destroy(),
  };
}
// One verb, and its reply: every reply ends in a line that starts with ok or error. (The connection is not half-closed: the daemon answers when the line has come, and drops what is still unanswered at EOF.)
const admin = (sock: string, line: string) => new Promise<string>((done, fail) => {
  const s = net.createConnection({ path: sock });
  let data = "";
  s.setEncoding("utf8");
  s.on("data", (d) => { data += d; const last = data.trimEnd().split("\n").pop() ?? ""; if (data.endsWith("\n") && /^(ok|error)\b/.test(last)) { s.destroy(); done(data.trim()); } });
  s.on("error", fail);
  s.write(line + "\n");
});
let n = 0;
const confText = (state: string, lines: string[]) => [`runtime ${runtime}`, `state ${join(state, "data")}`, "port 0", "sandbox open", "boot lazy", "reap-ms 2000", `admin ${join(state, "a.sock")}`, ...lines, ""].join("\n");
const apps = ["app a " + join(scratch, "a.so"), "host a a.test", "app b " + join(scratch, "b.so"), "host b b.test", "app c " + join(scratch, "c.so"), "host c c.test"];

// A config with a bad `app-port` line: the daemon starts all the same, says what it dropped, and only that app is without its port.
async function boots(lines: string[]) {
  const st = join(scratch, `bad-${n++}`);
  mkdirSync(st, { recursive: true });
  const cf = join(st, "c.conf");
  writeFileSync(cf, confText(st, [...apps, ...lines]));
  const proc = Bun.spawn([join(dir, "native-host"), "serve", cf], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
  let out = "", err = "";
  (async () => { const r = proc.stderr.getReader(); for (;;) { const { value, done } = await r.read(); if (done) break; err += new TextDecoder().decode(value); } })();
  (async () => { const r = proc.stdout.getReader(); for (;;) { const { value, done } = await r.read(); if (done) break; out += new TextDecoder().decode(value); } })();
  const started = await until(() => out.includes("\n") || proc.exitCode !== null, 20000) && proc.exitCode === null;
  let ports = "", answers: string[] = [];
  if (started) {
    ports = await admin(join(st, "a.sock"), "ports");
    const main = (JSON.parse(out.split("\n")[0]!) as { port: number }).port;
    answers = [(await get(main, "a.test")).body, (await get(main, "b.test")).body];
  }
  proc.kill("SIGTERM");
  const t = setTimeout(() => proc.kill("SIGKILL"), 20000);
  await proc.exited;
  clearTimeout(t);
  return { started, stderr: err, ports, answers };
}
{
  const p = await freePort();
  const dup = await boots([`app-port a ${p}`, `app-port b ${p}`]);
  check("a config that gives one port to two apps starts, names both, and the second app has no port", dup.started && dup.stderr.includes(`port ${p} is held by app "a"; app "b" cannot have it`) && dup.ports === `port a ${p} open\nok 1`, `${dup.started} ${dup.ports} ${dup.stderr}`);
  check("the app that lost the port is served by hostname", dup.answers.join("|") === "app a|app b", dup.answers.join("|"));
  const low = await boots(["app-port a 80"]);
  check("a config with a port below 1024 starts, and says why", low.started && low.stderr.includes("port 80 is below 1024") && low.ports === "ok 0" && low.answers.join("|") === "app a|app b", `${low.started} ${low.ports} ${low.stderr}`);
  const junk = await boots(["app-port a http"]);
  check("a config with a port that is not a number starts, and says it", junk.started && junk.stderr.includes("not a port") && junk.ports === "ok 0", `${junk.started} ${junk.stderr}`);
  const several = await boots(["app-port a 80", "app-port b http", `app-port c ${p}`]);
  check("a bad line costs its app the port and no other app does", several.started && several.ports === `port c ${p} open\nok 1`, `${several.started} ${several.ports} ${several.stderr}`);
  const unknown = await boots(["app-port nope 9001"]);
  check("a port for an app the config does not have is still a bad config", !unknown.started, `${unknown.started} ${unknown.stderr}`);
}

const state = join(scratch, "live");
mkdirSync(state, { recursive: true });
const conf = join(state, "c.conf");
const sock = join(state, "a.sock");
const [P1, P2, P3, P4] = [await freePort(), await freePort(), await freePort(), await freePort()];
writeFileSync(conf, confText(state, [...apps, `app-port a ${P1}`, `app-port b ${P2}`]));
const child = Bun.spawn([join(dir, "native-host"), "serve", conf], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
let stderr = "";
(async () => { const reader = child.stderr.getReader(); for (;;) { const { value, done } = await reader.read(); if (done) break; stderr += new TextDecoder().decode(value); } })();
let stdout = "";
(async () => { const reader = child.stdout.getReader(); for (;;) { const { value, done } = await reader.read(); if (done) break; stdout += new TextDecoder().decode(value); } })();
let exitCode = 1;
try {
  if (!(await until(() => stdout.includes("\n") || child.exitCode !== null, 30000)) || child.exitCode !== null) throw new Error(`the daemon did not start: ${stderr.slice(0, 600)}`);
  const main = (JSON.parse(stdout.split("\n")[0]!) as { port: number }).port;
  check("an app's port answers for the app, whatever the Host says", (await get(P1, "b.test")).body === "app a" && (await get(P2, "a.test")).body === "app b");
  check("the main listener routes by hostname, for an app with a port and for one without", (await get(main, "a.test")).body === "app a" && (await get(main, "c.test")).body === "app c" && (await get(main, "x.test")).status === 404);
  let ports = await admin(sock, "ports");
  check("`ports` lists what is open", ports === `port a ${P1} open\nport b ${P2} open\nok 2`, ports);
  check("`list` is as it was: no port word among the hostnames", (await admin(sock, "list")).split("\n").filter((l) => l.startsWith("app ")).every((l) => l.split(" ").slice(4).every((w) => w.endsWith(".test"))), await admin(sock, "list"));

  check("`app-port` of a port another app holds is refused, naming both", (await admin(sock, `app-port c ${P1}`)) === `error port ${P1} is held by app "a"; app "c" cannot have it`, await admin(sock, `app-port c ${P1}`));
  check("a port below 1024", /^error port 80 is below 1024/.test(await admin(sock, "app-port c 80")));
  check("a malformed port, an unknown app", (await admin(sock, "app-port c x")).startsWith("error usage") && (await admin(sock, `app-port zz ${P3}`)) === "error unknown app");
  ports = await admin(sock, "ports");
  check("a refusal is listed with its reason, and leaves the other ports as they were", ports.includes("port c 80 refused port 80 is below 1024") && ports.includes(`port a ${P1} open`) && ports.includes(`port b ${P2} open`), ports);
  check("the main listener's port is no refusal: the app is reached on it already, and no listener is opened for it", (await admin(sock, `app-port c ${main}`)) === "ok" && (await admin(sock, "ports")) === `port a ${P1} open\nport b ${P2} open\nok 2` && (await get(main, "c.test")).body === "app c");

  // A port another program holds.
  const other = net.createServer();
  await new Promise<void>((done) => other.listen(P3, "127.0.0.1", () => done()));
  check("a port another program holds is refused, and the sockets this daemon opened for the attempt are not left behind", (await admin(sock, `app-port c ${P3}`)).includes("already in use by another program"));
  other.close();
  check("a port is opened by the verb, then answers", (await admin(sock, `app-port c ${P3}`)) === "ok" && (await get(P3, "a.test")).body === "app c");
  check("an app can move: the new port first, then the old is closed", (await admin(sock, `app-port c ${P4}`)) === "ok" && (await get(P4)).body === "app c" && (await until(async () => (await get(P3)).status === 0, 5000)));
  check("`app-port ID -` closes the port; the others and the main listener stay", (await admin(sock, "app-port c -")) === "ok" && (await until(async () => (await get(P4)).status === 0, 5000)) && (await get(P1)).body === "app a" && (await get(main, "c.test")).body === "app c");
  const portsFile = join(state, "data/.sproutd/ports"), appsFile = join(state, "data/.sproutd/apps"), configFile = join(state, "data/.sproutd/config");
  // The daemon saves its state on its 100 ms tick, after the admin reply: wait for the saved bytes, not just the files.
  const savedWithoutC = `a ${P1}\nb ${P2}\n`;
  check("the open ports are kept for a restart in a file of its own; the saved apps and config files have no port word (an older generation refuses one)",
    await until(() => existsSync(portsFile) && existsSync(appsFile) && readFileSync(portsFile, "utf8") === savedWithoutC && !/^(app-port|port) /m.test(readFileSync(appsFile, "utf8")) && !/^(app-port|port) /m.test(readFileSync(configFile, "utf8")), 10000),
    existsSync(portsFile) ? readFileSync(portsFile, "utf8") : "no ports file");

  // SIGHUP: the config swaps the two ports and gives c one; apps the config names follow it when their line changes.
  writeFileSync(conf, confText(state, [...apps, `app-port a ${P2}`, `app-port b ${P1}`, `app-port c ${P3}`]));
  process.kill(child.pid, "SIGHUP");
  check("a reload swaps two apps' ports in one pass", await until(async () => (await get(P1)).body === "app b" && (await get(P2)).body === "app a" && (await get(P3)).body === "app c", 15000), stderr.split("\n").slice(-8).join("|"));
  check("the main listener is untouched by it", (await get(main, "a.test")).body === "app a");
  // A held connection on P2 (a's port now) survives the removal of c's port.
  const held = keepAlive(P2);
  check("a keep-alive connection is opened on a's port", (await held.get("x.test"))?.body === "app a");
  writeFileSync(conf, confText(state, [...apps, `app-port a ${P2}`, `app-port b ${P1}`]));
  process.kill(child.pid, "SIGHUP");
  check("a reload removes a port", await until(async () => (await get(P3)).status === 0, 15000));
  check("the keep-alive connection on another port is still the one answering", (await held.get("x.test"))?.body === "app a" && !held.isClosed());
  held.close();
  // A reload whose new port is refused leaves the rest alone and says so.
  writeFileSync(conf, confText(state, [...apps, `app-port a ${P2}`, `app-port b ${P1}`, `app-port c ${P1}`]));
  process.kill(child.pid, "SIGHUP");
  check("a clashing line on reload is said, the daemon keeps running, and the others keep theirs", await until(() => stderr.includes(`config: app-port c: port ${P1} is held by app "b"; app "c" cannot have it`), 10000) && (await get(P1)).body === "app b" && (await get(P2)).body === "app a" && (await get(main, "c.test")).body === "app c", stderr.split("\n").slice(-6).join("|"));
  // wrangler's 8787 on a daemon that listens on 8787: no listener, no refusal (here the main port is another, so the config line names the main port itself).
  writeFileSync(conf, confText(state, [...apps, `app-port a ${P2}`, `app-port b ${P1}`, `app-port c ${main}`]));
  process.kill(child.pid, "SIGHUP");
  check("a line that names the daemon's own port opens no listener and is no refusal", await until(() => stderr.includes(`app c: port ${main} is this daemon's own listener: no port of its own is opened`), 10000) && (await admin(sock, "ports")) === `port a ${P2} open\nport b ${P1} open\nok 2`, stderr.split("\n").slice(-6).join("|"));
  // The config gives c a port again (the refused line is replaced), then drops c: the port goes with the app.
  writeFileSync(conf, confText(state, [...apps, `app-port a ${P2}`, `app-port b ${P1}`, `app-port c ${P3}`]));
  process.kill(child.pid, "SIGHUP");
  check("a refused port is tried again when its line changes", await until(async () => (await get(P3)).body === "app c", 10000), stderr.split("\n").slice(-6).join("|"));
  writeFileSync(conf, confText(state, [...apps.slice(0, 4), `app-port a ${P2}`, `app-port b ${P1}`]));
  process.kill(child.pid, "SIGHUP");
  check("a config that drops an app closes its port, and leaves the others", await until(async () => (await get(P3)).status === 0, 10000) && (await get(P1)).body === "app b" && (await get(P2)).body === "app a");
  exitCode = 0;
} catch (e) {
  console.log("FAIL the run threw", String(e).slice(0, 600));
} finally {
  child.kill("SIGTERM");
  const t = setTimeout(() => child.kill("SIGKILL"), 20000);
  await child.exited;
  clearTimeout(t);
}
rmSync(scratch, { recursive: true, force: true });
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, failed: checks.filter((c) => !c.ok).map((c) => c.check) }));
process.exit(passed === checks.length && exitCode === 0 ? 0 : 1);
