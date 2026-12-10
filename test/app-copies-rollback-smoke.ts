// Design 048, stage 1b: rolling back to the generation BEFORE copies must work with copies on. The proof runs the real previous host against the config and the state the
// new host wrote:
//   bun test/app-copies-rollback-smoke.ts NEW_NATIVE_HOST_DIR OLD_NATIVE_HOST_DIR   (Linux; each holds native-host, and the new one proof/copies-module.so)
// OLD is the native-host/ of a generation built from a commit before copies (origin/main at the PR's base). No root, no cgroups: a stand-in runtime.
//
//   1  the new host runs with copies on (knobs in CONFIG.d/NAME.copies) and two apps deployed `copies=1`: copies start, the state holds `.sproutd/copies`
//   2  the OLD host starts on the same config file and the same state: it does not refuse the config, every app is there and answers, a SIGHUP is accepted (the
//      old host reads CONFIG.d/*.conf, never *.copies), and it saves its own state
//   3  the old host redeploys one flagged app (a version that never heard of copies), then stops
//   4  the new host again: the redeployed app is NOT eligible (its version is not the flagged one), the untouched one still is (and gets copies); no app was lost
//   5  the control: the same copies words in a *.conf drop-in make the OLD host refuse the config (what a rollback would have hit) and the NEW host refuse it too, naming the right file
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";

const newDir = resolve(process.argv[2] ?? ""), oldDir = resolve(process.argv[3] ?? "");
const fixture = join(newDir, "proof/copies-module.so");
if (process.platform !== "linux" || !existsSync(join(newDir, "native-host")) || !existsSync(join(oldDir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/app-copies-rollback-smoke.ts NEW_NATIVE_HOST_DIR OLD_NATIVE_HOST_DIR  (Linux; the new one has proof/copies-module.so)");
  process.exit(2);
}
const t0 = performance.now(), now = () => performance.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-copies-rb-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(join(scratch, "rt"), { recursive: true });
symlinkSync(fixture, join(scratch, "rt/module-a.so"));
const checks: { check: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok }); console.log(`${ok ? "PASS" : "FAIL"} [${Math.round((now() - t0) / 100) / 10}s] ${name}${!ok && detail ? ` (${detail.slice(0, 400)})` : ""}`); };

const APPS = ["flagA", "flagB", "plain"];
const modules = Object.fromEntries(APPS.map((id) => { const m = join(scratch, `${id}-v1.so`); writeFileSync(m, `${id} v1`); return [id, m]; }));
const conf = join(scratch, "sproutd.conf"), state = join(scratch, "state"), sock = join(scratch, "admin.sock");
writeFileSync(conf, [`runtime ${scratch}/rt`, `state ${state}`, "port 0", `admin ${sock}`, "reap-ms 600000", "boot lazy",
  ...APPS.flatMap((id) => [`app ${id} ${modules[id]}`, `host ${id} ${id}.localhost`]), ""].join("\n"));
mkdirSync(conf + ".d", { recursive: true });
writeFileSync(join(conf + ".d", "copies.copies"), "app-copies-max 4\nhost-copies-max 3\napp-copies-life-ms 800\napp-copies-idle-ms 800\n", { mode: 0o644 });

type Host = { port: number; proc: ReturnType<typeof Bun.spawn>; admin: (cmd: string) => Promise<string>; stop: () => Promise<void>; log: () => string };
async function start(tag: string, dir: string): Promise<Host> {
  const logFile = join(scratch, `${tag}.log`);
  rmSync(sock, { force: true });
  const proc = Bun.spawn([join(dir, "native-host"), "serve", conf], { cwd: scratch, stdout: "pipe", stderr: Bun.file(logFile) });
  let port = 0, text = "", pending: ReturnType<typeof reader.read> | null = null;
  const reader = proc.stdout.getReader();
  for (const end = now() + 15000; now() < end && !port;) {
    pending ??= reader.read();  // one read stays pending across the poll ticks: a second one on the same reader would take the chunk meant for the first
    const r = await Promise.race([pending, sleep(200).then(() => ({ value: undefined as Uint8Array | undefined, done: false, tick: true }))]);
    if (!("tick" in r)) pending = null;
    if (r.value) text += new TextDecoder().decode(r.value);
    const m = /"port":(\d+)/.exec(text);
    if (m) port = Number(m[1]);
    if (r.done) break;
  }
  if (!port) throw new Error(`${tag}: did not start: ${existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-500) : ""}`);
  const admin = (cmd: string) => new Promise<string>((resolve) => {
    let buf = "", done = false;
    const finish = () => { if (done) return; done = true; s.destroy(); resolve(buf.trim()); };
    const s = net.createConnection(sock, () => { s.write(cmd + "\n"); s.end(); });
    s.on("data", (d) => (buf += d)); s.on("end", finish); s.on("error", (e) => { buf += "socket error: " + e.message; finish(); });
  });
  const stop = async () => { proc.kill("SIGTERM"); await Promise.race([proc.exited, sleep(6000)]); try { proc.kill("SIGKILL"); } catch {} await sleep(200); };
  return { port, proc, admin, stop, log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "") };
}
const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const get = (h: Host, id: string, path: string) => new Promise<{ status: number; body: string }>((resolve) => {
  const rec = { status: 0, body: "" };
  const req = http.request({ host: "127.0.0.1", port: h.port, path, headers: { Host: `${id}.localhost:${h.port}` }, agent, timeout: 15000 }, (res) => { rec.status = res.statusCode ?? 0; res.on("data", (c) => (rec.body += c)); res.on("end", () => resolve(rec)); res.on("error", () => resolve(rec)); });
  req.on("error", () => resolve(rec)); req.on("timeout", () => { req.destroy(); resolve(rec); }); req.end();
});
const kv = (reply: string) => Object.fromEntries(reply.split(" ").filter((w) => w.includes("=")).map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]));
async function until(cond: () => boolean | Promise<boolean>, ms: number) { for (const end = now() + ms; now() < end;) { if (await cond()) return true; await sleep(100); } return cond(); }
async function spin(h: Host, id: string, ms: number) {
  let stop = false, bad = 0, ok = 0;
  const loops = Array.from({ length: 8 }, () => (async () => { while (!stop) { const r = await get(h, id, "/spin?ms=60"); if (r.status === 200) ok++; else bad++; } })());
  await sleep(ms);
  stop = true; await Promise.all(loops);
  return { ok, bad };
}
const listApps = async (h: Host) => (await h.admin("list")).split("\n").filter((l) => l.startsWith("app ")).map((l) => l.split(" ")[1]).sort();
let current: Host | null = null;
try {
  // ---- 1: the new host, copies on
  let h = (current = await start("new1", newDir));
  for (const id of ["flagA", "flagB"]) {
    const r = await h.admin(`deploy ${id} ${modules[id]} copies=1`);
    if (!r.startsWith("ok ")) throw new Error(`deploy ${id}: ${r}`);
  }
  const grew = await (async () => { const l = spin(h, "flagA", 4000); const g = await until(async () => Number(kv(await h.admin("copies flagA")).spawned) >= 1, 6000); await l; return g; })();
  check("1 new host: copies are on, and a flagged app gets copies", grew && kv(await h.admin("copies flagA")).max === "4");
  const flagFile = join(state, ".sproutd/copies");
  const flags = existsSync(flagFile) ? readFileSync(flagFile, "utf8") : "";
  check("1 new host: the flags are in .sproutd/copies, and .sproutd/apps has no copies word", /^flagA \S+ 1$/m.test(flags) && /^flagB \S+ 1$/m.test(flags) && !/^limits .*\bcopies\b/m.test(readFileSync(join(state, ".sproutd/apps"), "utf8")), flags);
  await sleep(1500);
  await h.stop();

  // ---- 2: the previous generation on the same config and state
  h = (current = await start("old", oldDir));
  const apps = await listApps(h);
  check("2 old host: it starts on the config with the .copies file and the state (no refusal)", !/invalid line|refus/i.test(h.log()), h.log().slice(0, 300));
  check("2 old host: every app is there", apps.join() === [...APPS].sort().join(), apps.join());
  const answers = await Promise.all(APPS.map((id) => get(h, id, "/pid")));
  check("2 old host: and answers requests", answers.every((r) => r.status === 200), answers.map((r) => r.status).join());
  const before = h.log().length;
  h.proc.kill("SIGHUP");
  await sleep(1000);
  const hup = h.log().slice(before);
  check("2 old host: a SIGHUP is accepted (the old host reads the config and its *.conf drop-ins again)", /reload: \d+ apps changed/.test(hup) && !/invalid|nothing changed/.test(hup), hup.slice(0, 300));
  const oldFlagFile = existsSync(flagFile) ? readFileSync(flagFile, "utf8") : "";
  // ---- 3: it redeploys one flagged app
  const v2 = join(scratch, "flagA-v2.so");
  writeFileSync(v2, "flagA v2");
  const redeploy = await h.admin(`deploy flagA ${v2}`);
  check("3 old host: it redeploys a flagged app", redeploy.startsWith("ok "), redeploy);
  await sleep(800);
  const stillThere = await listApps(h);
  check("3 old host: no app was dropped by its saves", stillThere.join() === [...APPS].sort().join(), stillThere.join());
  await h.stop();
  check("3 old host: the copies file was left alone (it never opens it)", (existsSync(flagFile) ? readFileSync(flagFile, "utf8") : "") === oldFlagFile && oldFlagFile === flags, "");

  // ---- 4: the new host again
  h = (current = await start("new2", newDir));
  const a = kv(await h.admin("copies flagA")), b = kv(await h.admin("copies flagB")), p = kv(await h.admin("copies plain"));
  check("4 new host: the app the old host redeployed is not eligible (its version is not the flagged one)", a.eligible === "0", JSON.stringify(a));
  check("4 new host: the untouched flagged app still is, and the unflagged one is not", b.eligible === "1" && p.eligible === "0", `${b.eligible} ${p.eligible}`);
  const again = await listApps(h);
  check("4 new host: no app was lost", again.join() === [...APPS].sort().join(), again.join());
  const load = await (async () => { const l = spin(h, "flagB", 4000); const g = await until(async () => Number(kv(await h.admin("copies flagB")).spawned) >= 1, 6000); const r = await l; return { g, ...r }; })();
  check("4 new host: the untouched app gets copies again, no request fails", load.g && load.bad === 0, JSON.stringify(load));
  await h.stop();

  // ---- 5: the control: the copies words in a *.conf drop-in
  writeFileSync(join(conf + ".d", "bad.conf"), "app-copies-max 4\n", { mode: 0o644 });
  const trial = async (dir: string) => {
    const proc = Bun.spawn([join(dir, "native-host"), "serve", conf], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
    const exited = await Promise.race([proc.exited, sleep(8000).then(() => -1)]);
    if (exited === -1) { try { proc.kill("SIGKILL"); } catch {} await proc.exited; }  // ended before its stderr is read to the end: a host that stays up must not hang the test
    let err = ""; try { err = await new Response(proc.stderr).text(); } catch {}
    return { exited, err };
  };
  rmSync(sock, { force: true });
  const oldRefuses = await trial(oldDir), newRefuses = await trial(newDir);
  check("5 control: a copies word in a *.conf drop-in makes the old host refuse the config (what a rollback would have hit)", oldRefuses.exited > 0 && /invalid line/.test(oldRefuses.err), `${oldRefuses.exited} ${oldRefuses.err.slice(0, 200)}`);
  check("5 control: the new host refuses it too, and names CONFIG.d/NAME.copies", newRefuses.exited > 0 && /CONFIG\.d\/NAME\.copies/.test(newRefuses.err), `${newRefuses.exited} ${newRefuses.err.slice(0, 200)}`);
} catch (e: any) {
  check("the run completed", false, String(e?.stack ?? e));
  try { current?.proc.kill("SIGKILL"); } catch {}
}
const failed = checks.filter((c) => !c.ok);
console.log(`${checks.length - failed.length}/${checks.length} checks passed in ${Math.round((now() - t0) / 100) / 10} s`);
rmSync(scratch, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
