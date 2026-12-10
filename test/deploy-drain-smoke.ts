// Design 023, "deploy without dropping requests": what one app's redeploy does to the requests around it, measured against the
// daemon itself with a stand-in runtime (test/fixtures/drain-module.c, no Porffor). Ported from the original deploy-drain
// measuring harness (scenarios S1, S2, S4, S6 and S8), turned into assertions.
//   bun test/deploy-drain-smoke.ts NATIVE_HOST_DIR [--only s1,s2a] [--json FILE]   (Linux; the generation's native-host/,
//   with proof/drain-module.so from build-native-host.ts). About two minutes: the scenarios run side by side, one app each.
//
// The contract it pins (docs/operations.md, "A redeploy under traffic"):
//   S1   fast requests across a redeploy: none fails, the deploy answers in milliseconds.
//   S2   a slow request in flight holds the new version's requests, at most 30 s and until half the queue (512) waits; what waited
//        goes to the new worker. 25 s at 20 requests a second: held about 24 s, 0 failed. A 40 s request that hits the 30 s wall
//        answers 503 itself, and nothing that waited behind it fails (it used to take all of them down). 25 s at 100 requests a
//        second: the swap comes at 512 waiting, no `app queue full` (it used to refuse 1,376 of 2,401).
//   S4   a cron or queue delivery that is still running is cut when the swap cannot wait longer, with a line in the app's log.
//        An app that owns storage does not keep its old worker's background work running beside the new one.
//   S6   WebSockets close with 1012 at the swap and reconnect to the new version.
//   S8   a version that fails its first requests is rolled back by the daemon (3 failures in the first 5 requests, or more than
//        half of the first 20, inside 60 s), a quiet app included; the version is marked, an init failure leaves the old one.
//   S9   a deploy of the same module with other secrets (a secret deleted) is not on probation: a failing one stays, the old secrets do not come back.
//   S10  a rollback to a version whose secrets file is gone is refused (an app on a missing secrets file is down: the fork server refuses the spawn); with the file back it
//        goes. A probation rollback to such a version leaves the failing one up, with a line in the app's log.
//   S11  activation at boot (a generation swap) onto a staged version whose secrets file is gone keeps the app's current secrets: the app serves, no 503.
// Run it against an older native-host to see the numbers the change started from: the checks that fail are the ones it fixes.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/drain-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/deploy-drain-smoke.ts NATIVE_HOST_DIR [--only s1,s2a] [--json FILE] (with native-host and proof/drain-module.so)");
  process.exit(2);
}
const flag = (name: string) => { const i = process.argv.indexOf("--" + name); return i < 0 ? "" : process.argv[i + 1] ?? ""; };
const only = flag("only") ? flag("only").split(",") : [];
const t0 = performance.now();
const now = () => performance.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const secs = (ms: number) => Math.round(ms / 100) / 10;

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-drain-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
symlinkSync(fixture, join(scratch, "module-a.so"));
writeFileSync(join(scratch, "app.so"), "base");
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const results: Record<string, unknown> = {};
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} [${secs(now() - t0)}s] ${name} ${ok ? "" : detail}`);
};

// ---------------------------------------------------------------- the daemon and its admin socket
const SCENARIOS: Record<string, string[]> = {
  s1: ["s1"], s2a: ["s2a"], s2b: ["s2b"], s2c: ["s2c"], s2d: ["s2d"], s4: ["s4"], s5: ["s5"], s5o: ["s5a", "s5b"], s6: ["s6"],
  s8t: ["s8t"], s8q: ["s8q"], s8c: ["s8c"], s8i: ["s8i"], s8h: ["s8h"], s9: ["s9"], s10: ["s10"], s10p: ["s10p"],
};
const wanted = (name: string) => only.length === 0 || only.includes(name);
const ids = Object.entries(SCENARIOS).filter(([name]) => wanted(name)).flatMap(([, apps]) => apps);
writeFileSync(join(scratch, "sproutd.conf"), [
  "runtime .", "state apps", "port 0", "reap-ms 600000", "admin admin.sock", "versions-keep 20",
  ...ids.flatMap((id) => [`app ${id} app.so`, `host ${id} ${id}.localhost`]), "",
].join("\n"));
const logFile = join(scratch, "stderr.log");
const host = Bun.spawn([join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: "pipe", stderr: Bun.file(logFile) });
let port = 0;

function adminCall(cmd: string): Promise<{ reply: string; ms: number }> {
  return new Promise((resolve) => {
    const start = now();
    let buf = "", done = false;
    const finish = () => { if (done) return; done = true; s.destroy(); resolve({ reply: buf.trim(), ms: now() - start }); };
    const s = net.createConnection(join(scratch, "admin.sock"), () => { s.write(cmd + "\n"); s.end(); });
    s.on("data", (d) => (buf += d));
    s.on("end", finish);
    s.on("error", (e) => { buf += "socket error: " + e.message; finish(); });
  });
}
const appLog = (id: string) => (existsSync(join(scratch, "apps", id + ".log")) ? readFileSync(join(scratch, "apps", id + ".log"), "utf8") : "");
const events = (id: string) => { const p = join(scratch, "apps", id, "events.log"); return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : []; };
async function until(cond: () => boolean | Promise<boolean>, ms: number, step = 50) {
  const end = now() + ms;
  while (now() < end) { if (await cond()) return true; await sleep(step); }
  return cond();
}

// A module and a secrets file per variant: different bytes, so each deploy is a version of its own.
function variant(id: string, name: string, vars: Record<string, string> = {}) {
  const module = join(scratch, `${id}-${name}.so`), secrets = join(scratch, `${id}-${name}.env`);
  writeFileSync(module, `${id} ${name}`);
  writeFileSync(secrets, Object.entries({ DRAIN_VERSION: name.split("-")[0], ...vars }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  return { module, secrets, deploy: () => adminCall(`deploy ${id} ${module} ${secrets}`) };
}
async function prime(id: string, vars: Record<string, string> = {}) {
  const v1 = variant(id, "v1", vars);
  const r = await v1.deploy();
  if (!r.reply.startsWith("ok ")) throw new Error(`prime ${id}: ${r.reply}`);
  return v1;
}
const versionsOf = async (id: string): Promise<{ id: string; active: boolean; rolledBackAt: number | null; secrets: string | null }[]> => {
  const r = await adminCall(`versions ${id}`);
  try { return JSON.parse(r.reply.slice(3)); } catch { return []; }
};
const activeVersion = async (id: string) => (await versionsOf(id)).find((v) => v.active);

// ---------------------------------------------------------------- one request, recorded; an open-loop load
type Rec = { at: number; ms: number; status: number; err: string; version: string };
const agents = { fresh: new http.Agent({ keepAlive: false, maxSockets: 4096 }), keep: new http.Agent({ keepAlive: true, maxSockets: 4096 }) };
function request(id: string, path: string, fresh: boolean, origin: number, timeoutMs = 120000): Promise<Rec> {
  return new Promise((resolve) => {
    const start = now();
    const rec: Rec = { at: start - origin, ms: 0, status: 0, err: "", version: "" };
    let settled = false;
    const done = () => { if (settled) return; settled = true; rec.ms = now() - start; resolve(rec); };
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { Host: `${id}.localhost:${port}` }, agent: fresh ? agents.fresh : agents.keep, timeout: timeoutMs }, (res) => {
      rec.status = res.statusCode ?? 0;
      rec.version = (res.headers["x-version"] as string) || "";
      let body = "";
      res.on("data", (d) => { if (body.length < 200) body += d; });
      res.on("end", () => { if (rec.status >= 500) rec.err = body.slice(0, 40); done(); });
      res.on("error", (e: any) => { rec.err = e.code || e.message; done(); });
      res.on("close", () => { if (!res.complete && !rec.err) rec.err = "closed mid-body"; done(); });
    });
    req.on("timeout", () => { rec.err = "timeout"; req.destroy(); done(); });
    req.on("error", (e: any) => { rec.err = e.code || e.message; done(); });
    req.end();
  });
}
class Load {
  recs: Rec[] = [];
  pending = 0;
  private stopped = false;
  private timer: any;
  private issued = 0;
  constructor(private id: string, private rps: number, private path = "/fast", public origin = now()) {}
  start() {
    const gap = 1000 / this.rps;
    let next = now();
    const tick = () => {
      if (this.stopped) return;
      const t = now();
      while (next <= t) {
        next += gap;
        this.pending++;
        request(this.id, this.path, this.issued++ % 2 === 0, this.origin).then((r) => { this.pending--; this.recs.push(r); });
      }
      this.timer = setTimeout(tick, 2);
    };
    tick();
    return this;
  }
  at() { return now() - this.origin; }
  async stop() { this.stopped = true; clearTimeout(this.timer); await until(() => this.pending === 0, 60000, 20); }
}
const sum = (recs: Rec[]) => {
  const bad = recs.filter((r) => r.status !== 200 || r.err);
  const by: Record<string, number> = {};
  for (const r of bad) { const k = `${r.status || "-"} ${r.err}`.trim(); by[k] = (by[k] ?? 0) + 1; }
  const versions: Record<string, number> = {};
  for (const r of recs) if (!r.err && r.status === 200) versions[r.version || "?"] = (versions[r.version || "?"] ?? 0) + 1;
  const ok = recs.filter((r) => !r.err && r.status === 200).map((r) => r.ms).sort((a, b) => a - b);
  return { n: recs.length, failed: bad.length, byStatus: by, versions, p50: ok[Math.floor(ok.length / 2)] ?? 0, max: ok.at(-1) ?? 0 };
};

// ---------------------------------------------------------------- S1: fast requests across a redeploy
async function s1() {
  await prime("s1");
  const v2 = variant("s1", "v2");
  const load = new Load("s1", 200).start();
  await sleep(1500);
  const r = await v2.deploy();
  await sleep(1500);
  await load.stop();
  const s = sum(load.recs);
  results.s1 = { deploy: r.reply, deployMs: Math.round(r.ms * 10) / 10, ...s };
  check("S1 the redeploy of an idle-ish app answers ok", r.reply.startsWith("ok replaced"), r.reply);
  check("S1 no request fails across the redeploy", s.failed === 0 && s.n > 400, JSON.stringify(s));
  check("S1 both versions answered", (s.versions.v1 ?? 0) > 0 && (s.versions.v2 ?? 0) > 0, JSON.stringify(s.versions));
  check("S1 the deploy takes milliseconds", r.ms < 1000, String(r.ms));
}

// ---------------------------------------------------------------- S2: a slow request in flight at the deploy
type Slow = { id: string; rps: number; slowMs: number; name: string; holdMin: number; holdMax: number; slowStatus: number };
async function slowScenario(p: Slow) {
  const { id } = p;
  await prime(id);
  const v2 = variant(id, "v2");
  const load = new Load(id, p.rps).start();
  await sleep(500);
  const slow = request(id, `/slow?ms=${p.slowMs}`, true, load.origin, 120000);
  await sleep(1000);
  const deployedAt = load.at();
  const r = await v2.deploy();
  await sleep(2000);
  await load.stop();
  const slowRec = await slow;
  const during = load.recs.filter((x) => x.at >= deployedAt && x.at < deployedAt + r.ms);
  const s = sum(load.recs);
  const queueFull = load.recs.filter((x) => x.status === 503 && /queue full/.test(x.err)).length;
  const held = Math.max(0, ...during.filter((x) => x.status === 200).map((x) => x.ms));
  const hold = secs(r.ms);
  results[p.name] = { rps: p.rps, slowMs: p.slowMs, holdSeconds: hold, deploy: r.reply, requests: s.n, failed: s.failed, byStatus: s.byStatus, queueFull,
    longestHeldSeconds: secs(held), slow: { status: slowRec.status, version: slowRec.version, seconds: secs(slowRec.ms), err: slowRec.err } };
  check(`${p.name} the redeploy answers ok`, r.reply.startsWith("ok replaced"), r.reply);
  check(`${p.name} the hold is between ${p.holdMin} and ${p.holdMax} s`, hold >= p.holdMin && hold <= p.holdMax, `hold ${hold} s`);
  check(`${p.name} nothing that waited is refused or dropped`, s.failed === 0, JSON.stringify(s.byStatus));
  check(`${p.name} no \`app queue full\``, queueFull === 0, `${queueFull} of ${s.n}`);
  check(`${p.name} the slow request ends ${p.slowStatus}`, slowRec.status === p.slowStatus, `${slowRec.status} ${slowRec.err} after ${secs(slowRec.ms)} s`);
  check(`${p.name} the new version answers after the swap`, (s.versions.v2 ?? 0) > 0, JSON.stringify(s.versions));
}
// Failures other than the slow request itself, which the 40 s and the queue-depth cases cut by design.
const s2a = () => slowScenario({ id: "s2a", rps: 20, slowMs: 25000, name: "S2 25 s at 20 rps", holdMin: 20, holdMax: 29, slowStatus: 200 });
const s2b = () => slowScenario({ id: "s2b", rps: 20, slowMs: 40000, name: "S2 40 s (past the wall) at 20 rps", holdMin: 15, holdMax: 31, slowStatus: 503 });
// 10 a second keeps the queue under 512 until the 30 s request wall ends the request: the worker fails with a replacement waiting.
const s2d = () => slowScenario({ id: "s2d", rps: 10, slowMs: 40000, name: "S2 40 s (past the wall) at 10 rps", holdMin: 25, holdMax: 31, slowStatus: 503 });
const s2c = () => slowScenario({ id: "s2c", rps: 100, slowMs: 25000, name: "S2 25 s at 100 rps", holdMin: 1, holdMax: 12, slowStatus: 503 });

// ---------------------------------------------------------------- S4/S5: a cron or queue delivery that is still running at the deploy
async function triggerScenario(p: { id: string; name: string; vars: Record<string, string>; start: (id: string) => Promise<void>; startEvent: string; endEvent: string; cut: RegExp }) {
  const { id } = p;
  await prime(id, p.vars);
  const v2 = variant(id, "v2", p.vars);
  await p.start(id);
  const began = await until(() => events(id).includes(p.startEvent), 90000);
  check(`${p.name} the run started`, began, events(id).join(","));
  if (!began) return;
  // 10 requests a second: 512 do not wait before the 30 s cap (they would at 17 a second and more, which S2 covers), so the cap itself is what ends the hold.
  const load = new Load(id, 10).start();
  await sleep(3000);
  const deployedAt = load.at();
  const r = await v2.deploy();
  await sleep(2000);
  await load.stop();
  const s = sum(load.recs);
  const hold = secs(r.ms);
  const ended = events(id).includes(p.endEvent);
  results[p.name] = { holdSeconds: hold, deploy: r.reply, requests: s.n, failed: s.failed, byStatus: s.byStatus, runEndedOnV1: ended, log: appLog(id).split("\n").filter((l) => /deploy:/.test(l)), deployedAtSeconds: secs(deployedAt) };
  check(`${p.name} the redeploy answers ok`, r.reply.startsWith("ok replaced"), r.reply);
  check(`${p.name} the hold is capped at 30 s`, hold >= 28 && hold <= 33, `hold ${hold} s`);
  check(`${p.name} the requests that waited all answer`, s.failed === 0, JSON.stringify(s.byStatus));
  check(`${p.name} the run was cut, not left to finish`, !ended, events(id).join(","));
  check(`${p.name} the cut has a line in the app's log`, p.cut.test(appLog(id)), appLog(id).slice(-300));
}
const s4 = () => triggerScenario({
  id: "s4", name: "S4 cron of 40 s", vars: { TRIGGER_CRONS: "* * * * *", DRAIN_CRON_MS: "40000" }, start: async () => {},
  startEvent: "scheduled start v1", endEvent: "scheduled end v1", cut: /deploy: cut a trigger run \(\* \* \* \* \*\)/,
});
const s5 = () => triggerScenario({
  id: "s5", name: "S5 queue delivery of 45 s", vars: { DRAIN_LOCAL: "1", DRAIN_DO: "1", DRAIN_DUE_MS: "45000" },
  start: async (id) => { await request(id, `/due?at=${Date.now()}`, true, now()); },
  startEvent: "due start v1", endEvent: "due end v1", cut: /deploy: cut a trigger run \(due\)/,
});

// Finding 4: an app that owns storage does not keep the old worker's background work beside the new worker.
async function s5o() {
  const pidOf = async (id: string) => Number((await adminCall("list")).reply.split("\n").find((l) => l.startsWith(`app ${id} `))?.split(" ")[2]?.replace("pid:", "") ?? 0);
  const alive = (pid: number) => existsSync(`/proc/${pid}`);
  const out: Record<string, unknown> = {};
  for (const [id, owner] of [["s5a", false], ["s5b", true]] as const) {
    const vars: Record<string, string> = owner ? { DRAIN_DO: "1" } : {};
    await prime(id, vars);
    await request(id, "/fast", true, now());
    await sleep(300);
    await request(id, "/bg?ms=4000", true, now());
    await sleep(500);
    const old = await pidOf(id);
    const r = await variant(id, "v2", vars).deploy();
    const t = now();
    await sleep(1500);
    const goneAt1500 = !alive(old);
    await sleep(4500);
    const done = events(id).includes("bg done v1");
    out[id] = { owner, deploy: r.reply, oldWorkerGone1500ms: goneAt1500, backgroundWorkFinishedOnOldWorker: done, log: appLog(id).split("\n").filter((l) => /deploy:/.test(l)) };
    if (owner) {
      check("S5 owner: the old worker ends with the swap (no overlap)", goneAt1500, `pid ${old} alive 1.5 s after`);
      check("S5 owner: its background work did not run on beside the new worker", !done, events(id).join(","));
      check("S5 owner: the app's log says the work was ended", /deploy: ended the previous worker's background work/.test(appLog(id)), appLog(id).slice(-300));
    } else {
      check("S5 stateless: the old worker still finishes its background work", done, events(id).join(","));
    }
    void t;
  }
  results["S5 background work at the swap"] = out;
}

// ---------------------------------------------------------------- S6: WebSockets across the deploy
async function s6() {
  await prime("s6");
  const v2 = variant("s6", "v2");
  const load = new Load("s6", 20).start();
  const closes: { code: number; at: number }[] = [];
  let echoed = 0;
  const sockets = Array.from({ length: 20 }, () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: `s6.localhost:${port}` } } as any);
    const opened = new Promise<void>((res) => { ws.onopen = () => { ws.send("hello"); res(); }; ws.onerror = () => res(); });
    ws.onmessage = () => { echoed++; };
    ws.onclose = (e) => closes.push({ code: e.code, at: now() });
    return opened;
  });
  await Promise.all(sockets);
  await sleep(1000);
  const echoedBefore = echoed;
  const r = await v2.deploy();
  const replied = now();
  await until(() => closes.length >= 20, 5000, 10);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: `s6.localhost:${port}` } } as any);
  let again = "";
  await new Promise<void>((res) => { ws.onopen = () => ws.send("again"); ws.onmessage = (e) => { again = String(e.data); ws.close(); res(); }; ws.onerror = () => res(); setTimeout(res, 3000); });
  await sleep(300);
  await load.stop();
  const s = sum(load.recs);
  const codes: Record<number, number> = {};
  for (const c of closes) codes[c.code] = (codes[c.code] ?? 0) + 1;
  const lateness = Math.max(0, ...closes.map((c) => c.at - replied));
  results.S6 = { deploy: r.reply, deployMs: Math.round(r.ms * 10) / 10, echoedBefore, closeCodes: codes, lastCloseAfterReplyMs: Math.round(lateness), reconnectEcho: again, ...s };
  check("S6 all 20 sockets were open and echoing", echoedBefore >= 20, String(echoedBefore));
  check("S6 every socket closed 1012 (service restart)", closes.length === 20 && closes.every((c) => c.code === 1012), JSON.stringify(codes));
  check("S6 open sockets do not hold the swap", r.ms < 1000, String(r.ms));
  check("S6 a new socket reaches the new version", again === "again", again);
  check("S6 the requests beside them did not fail", s.failed === 0, JSON.stringify(s.byStatus));
}

// ---------------------------------------------------------------- S8: a version that fails
async function badVersion(p: { id: string; name: string; bad: Record<string, string>; rps: number; path?: string; within: number }) {
  const { id } = p;
  const v1 = await prime(id);
  const v1id = (await activeVersion(id))?.id ?? "";
  const bad = variant(id, "v3-bad", p.bad);
  const r = await bad.deploy();
  const began = now();
  const load = new Load(id, p.rps, p.path ?? "/fast").start();
  const rolled = await until(async () => { const a = await activeVersion(id); return !!a && a.secrets === v1.secrets; }, p.within * 1000 + 3000, 25);
  const tripped = now() - began;
  await sleep(1500);
  const before = load.recs.length;
  await sleep(2500);
  await load.stop();
  const after = load.recs.slice(before).filter((x) => x.at < load.at() - 200);
  const failedBefore = load.recs.filter((x) => x.at < tripped && x.status !== 200).length;
  const s = sum(after);
  const list = await versionsOf(id);
  const marked = list.find((v) => v.secrets === bad.secrets);
  results[p.name] = { deploy: r.reply, rolledBack: rolled, secondsToRollback: secs(tripped), failedBeforeRollback: failedBefore, afterRollback: s, markedRolledBack: !!marked?.rolledBackAt, log: appLog(id).split("\n").filter((l) => /deploy:/.test(l)) };
  check(`${p.name} the bad version is deployed (it loads)`, r.reply.startsWith("ok replaced"), r.reply);
  check(`${p.name} the daemon rolls back within ${p.within} s`, rolled && tripped <= p.within * 1000, `rolled ${rolled} after ${secs(tripped)} s`);
  check(`${p.name} after the rollback every request is 200 on the old version`, s.n > 0 && s.failed === 0 && Object.keys(s.versions).join() === "v1", JSON.stringify(s));
  check(`${p.name} the bad version is marked rolled back`, !!marked?.rolledBackAt, JSON.stringify(list));
  check(`${p.name} the app's log says why`, /deploy: version \S+ failed its probation \(\d+ of the first \d+ requests failed/.test(appLog(id)), appLog(id).slice(-300));
  return { v1id, bad };
}
async function s8t() {
  const { v1id } = await badVersion({ id: "s8t", name: "S8 a handler that throws, 20 rps", bad: { DRAIN_BAD: "throw" }, rps: 20, within: 3 });
  // A rolled-back version is not the default target of a manual rollback.
  const v3 = variant("s8t", "v3-good");
  await v3.deploy();
  await sleep(300);
  const r = await adminCall("rollback s8t");
  check("S8 a manual rollback skips the version that was rolled back", r.reply === `ok rolled back s8t to ${v1id}`, `${r.reply} (wanted ${v1id})`);
}
const s8q = async () => void await badVersion({ id: "s8q", name: "S8 a quiet app that throws, 1 request every 800 ms", bad: { DRAIN_BAD: "throw" }, rps: 1.25, within: 6 });
const s8c = async () => void await badVersion({ id: "s8c", name: "S8 a worker that crashes, 20 rps", bad: { DRAIN_BAD: "crash" }, rps: 20, within: 4 });
async function s8i() {
  const v1 = await prime("s8i");
  const load = new Load("s8i", 20).start();
  await sleep(500);
  const r = await variant("s8i", "v3-init", { DRAIN_BAD: "init" }).deploy();
  await sleep(2500);
  await load.stop();
  const s = sum(load.recs);
  const a = await activeVersion("s8i");
  results["S8 init fails"] = { deploy: r.reply, ...s };
  check("S8 a version whose init fails is refused", r.reply.startsWith("error rejected; previous worker retained"), r.reply);
  check("S8 the old version keeps answering, 0 failed", s.failed === 0 && Object.keys(s.versions).join() === "v1", JSON.stringify(s));
  check("S8 the active version is still the old one", a?.secrets === v1.secrets, JSON.stringify(a));
}
async function s8h() {
  await prime("s8h");
  const v2 = variant("s8h", "v2");
  await v2.deploy();
  // 4xx are not failures: a deploy whose pages answer 404 stays.
  const load = new Load("s8h", 20, "/missing").start();
  await sleep(3000);
  await load.stop();
  const a = await activeVersion("s8h");
  const s = sum(load.recs);
  results["S8 healthy deploy with 404s"] = { requests: s.n, byStatus: s.byStatus };
  check("S8 a healthy version (404 answers) is not rolled back", a?.secrets === v2.secrets && !a?.rolledBackAt, JSON.stringify(a));
  check("S8 no rollback line in its log", !/rolling back/.test(appLog("s8h")), appLog("s8h").slice(-200));
}

// ---------------------------------------------------------------- S9: a secrets-only deploy is not on probation
// A secret deleted (or rotated) through the Cloud is a redeploy of the SAME module with other secrets. If it fails (the app throws on the missing value) the daemon must
// not roll back to the old secrets: that served a deleted secret again and marked the new secrets bad for good. The version stays; a deploy of the right secrets fixes it.
async function s9() {
  const v1 = await prime("s9");
  const sameModuleOtherSecrets = (name: string, vars: Record<string, string>) => {
    const secrets = join(scratch, `s9-${name}.env`);
    writeFileSync(secrets, Object.entries({ DRAIN_VERSION: "v1", ...vars }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
    return { secrets, deploy: () => adminCall(`deploy s9 ${v1.module} ${secrets}`) };
  };
  const failing = sameModuleOtherSecrets("secrets-throw", { DRAIN_BAD: "throw" });
  const r = await failing.deploy();
  const load = new Load("s9", 20).start();
  await sleep(4000);
  await load.stop();
  const s = sum(load.recs);
  const list = await versionsOf("s9");
  const a = list.find((v) => v.active);
  results.S9 = { deploy: r.reply, ...s, versions: list };
  check("S9 the secrets-only deploy is accepted", r.reply.startsWith("ok replaced"), r.reply);
  check("S9 the failing requests are not a reason to go back to the old secrets", a?.secrets === failing.secrets, JSON.stringify(list));
  check("S9 nothing is marked rolled back", list.every((v) => !v.rolledBackAt), JSON.stringify(list));
  check("S9 the app's log has no rollback line", !/rolling back|probation/.test(appLog("s9")), appLog("s9").slice(-300));
  check("S9 the app really failed (the check measures something)", s.n > 20 && s.failed === s.n, JSON.stringify(s));
  // The way out is a deploy of the right secrets.
  const fixed = sameModuleOtherSecrets("secrets-fixed", {});
  await fixed.deploy();
  const load2 = new Load("s9", 20).start();
  await sleep(2000);
  await load2.stop();
  const s2 = sum(load2.recs);
  check("S9 a deploy of working secrets serves again", s2.n > 20 && s2.failed === 0, JSON.stringify(s2));
}

// ---------------------------------------------------------------- S10: a rollback to wiped secrets is refused
// The control adapter wipes the secrets files of replaced versions, so a deleted secret is not kept on disk. A missing secrets file is not "no secrets": the fork server
// refuses to start a worker on it, so a rollback to such a version would take the app down: the daemon refuses it instead.
async function s10() {
  const v1 = await prime("s10");
  const v1id = (await activeVersion("s10"))?.id ?? "";
  const kept = readFileSync(v1.secrets, "utf8");
  await variant("s10", "v2").deploy();
  rmSync(v1.secrets);
  const r = await adminCall(`rollback s10 ${v1id}`);
  check("S10 a rollback to a version whose secrets file is gone is refused", r.reply.startsWith("error") && /secrets that are gone/.test(r.reply), r.reply);
  const def = await adminCall("rollback s10");
  check("S10 the default rollback target is refused the same way", def.reply.startsWith("error") && /secrets that are gone/.test(def.reply), def.reply);
  check("S10 the app still runs the version it had", (await activeVersion("s10"))?.id !== v1id);
  writeFileSync(v1.secrets, kept);
  const ok = await adminCall(`rollback s10 ${v1id}`);
  check("S10 with the file back the rollback goes", ok.reply === `ok rolled back s10 to ${v1id}`, ok.reply);
}

// A probation rollback (the daemon's own, `auto_rollback`) to a version whose secrets file is gone: the failing version stays, with a line in the app's log, and the
// version is not marked rolled back (a later deploy of the right secrets is the way out).
async function s10p() {
  const v1 = await prime("s10p");
  const v1id = (await activeVersion("s10p"))?.id ?? "";
  const bad = variant("s10p", "v3-bad", { DRAIN_BAD: "throw" });
  const r = await bad.deploy();
  rmSync(v1.secrets);
  const load = new Load("s10p", 20).start();
  await sleep(6000);
  await load.stop();
  const list = await versionsOf("s10p");
  const a = list.find((v) => v.active);
  check("S10 the bad version is deployed", r.reply.startsWith("ok replaced"), r.reply);
  check("S10 a probation rollback to wiped secrets leaves the failing version up", a?.secrets === bad.secrets && a?.id !== v1id, JSON.stringify(list));
  check("S10 nothing is marked rolled back", list.every((v) => !v.rolledBackAt), JSON.stringify(list));
  check("S10 the app's log says why it stays", /failed its probation .* ran with secrets that are gone: it stays/.test(appLog("s10p")), appLog("s10p").slice(-300));
}

// ---------------------------------------------------------------- S11: activation at boot never points an app at wiped secrets
// After a generation swap the new daemon activates the newest version staged for its ABI, with that version's secrets. The adapter keeps no secrets file for a version
// staged for another ABI, so the file may be gone, and the fork server refuses to start a worker on a missing secrets path (the app would be down). The daemon keeps the
// app's current secrets then. Its own daemon pair (one state, two ABIs), since the ABI is a property of the daemon.
async function s11() {
  const state = join(scratch, "s11-state"), sock = join(scratch, "s11.sock"), abiA = "aaaaaaaa", abiB = "bbbbbbbb";
  const cmd = (line: string) => new Promise<string>((resolve) => {
    let buf = "";
    const s = net.createConnection(sock, () => { s.write(line + "\n"); s.end(); });
    s.on("data", (d) => (buf += d));
    s.on("end", () => resolve(buf.trim()));
    s.on("error", (e) => resolve("socket error: " + e.message));
  });
  const start = async (abi: string, tag: string) => {
    const conf = join(scratch, `s11-${tag}.conf`), err = join(scratch, `s11-${tag}.err`);
    writeFileSync(conf, ["runtime .", `state ${state}`, "port 0", "reap-ms 600000", `admin ${sock}`, "versions-keep 20", `abi ${abi}`, ""].join("\n"));
    const proc = Bun.spawn([join(dir, "native-host"), "serve", conf], { cwd: scratch, stdout: "pipe", stderr: Bun.file(err) });
    const first = await Promise.race([proc.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())), sleep(10000).then(() => "")]);
    if (!first.startsWith("{")) throw new Error(`s11 daemon ${tag} did not start: ` + (existsSync(err) ? readFileSync(err, "utf8") : ""));
    return { proc, port: JSON.parse(first.split("\n")[0]).port as number, err: () => (existsSync(err) ? readFileSync(err, "utf8") : "") };
  };
  const get = (port: number) => new Promise<{ status: number; version: string }>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/fast", headers: { Host: "s11.localhost" }, timeout: 10000 }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, version: (res.headers["x-version"] as string) || "" }));
    });
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, version: "timeout" }); });
    req.on("error", () => resolve({ status: 0, version: "error" }));
    req.end();
  });
  const a = await start(abiA, "a");
  let b: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const v1 = variant("s11", "v1");
    const r1 = await cmd(`deploy s11 ${v1.module} ${v1.secrets}`);
    // Staged for the other ABI, with a secrets file that is then pruned (as the adapter does for a version it does not serve).
    const v2 = variant("s11", "v2");
    const r2 = await cmd(`deploy s11 ${v2.module} ${v2.secrets} abi=${abiB}`);
    const routed = await cmd("host s11 s11.localhost");
    check("S11 the version for the next ABI is staged", r1.startsWith("ok ") && r2.startsWith("ok staged") && routed.startsWith("ok"), `${r1} / ${r2} / ${routed}`);
    check("S11 the first daemon serves the active version", (await get(a.port)).status === 200);
    rmSync(v2.secrets);
    a.proc.kill();
    await a.proc.exited;
    b = await start(abiB, "b");
    const listing = await cmd("list");
    const list = JSON.parse((await cmd("versions s11")).slice(3)) as { id: string; active: boolean; secrets: string | null }[];
    const staged = list.find((v) => v.secrets === v2.secrets);
    check("S11 the daemon of the next ABI activates the staged version's module", !!staged && listing.includes(`/${staged.id}.so`), listing);
    // The app runs the staged module with the first version's secrets: no stored entry is that pair, so none is marked active (the adapter's next pass redeploys the record).
    check("S11 with the current secrets, the staged version's file being gone", list.every((v) => !v.active), JSON.stringify(list));
    check("S11 it says so on stderr", /names secrets that are gone .*keeping the current secrets/.test(b.err()), b.err().slice(-300));
    const res = await get(b.port);
    check("S11 the app serves (not a 503) with the current secrets", res.status === 200 && res.version === "v1", JSON.stringify(res));
  } finally {
    a.proc.kill();
    b?.proc.kill();
  }
}

// ---------------------------------------------------------------- run
const all: [string, () => Promise<void>][] = [
  ["s1", s1], ["s2a", s2a], ["s2b", s2b], ["s2c", s2c], ["s2d", s2d], ["s4", s4], ["s5", s5], ["s5o", s5o], ["s6", s6],
  ["s8t", s8t], ["s8q", s8q], ["s8c", s8c], ["s8i", s8i], ["s8h", s8h], ["s9", s9], ["s10", s10], ["s10p", s10p], ["s11", s11],
];
try {
  const first = await Promise.race([
    host.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())),
    sleep(10000).then(() => ""),
  ]);
  if (!first.startsWith("{")) throw new Error("the host did not start: " + (existsSync(logFile) ? readFileSync(logFile, "utf8") : ""));
  port = JSON.parse(first.split("\n")[0]).port;
  await sleep(300);
  await Promise.all(all.filter(([name]) => wanted(name)).map(async ([name, run]) => {
    try { await run(); } catch (e) { check(`${name} ran to the end`, false, String(e)); }
  }));
} catch (e) {
  check("the smoke ran", false, String(e));
} finally {
  host.kill();
  await host.exited;
  const stderr = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  if (flag("json")) writeFileSync(flag("json"), JSON.stringify({ results, checks }, null, 2));
  if (process.env.DRAIN_KEEP !== "1") rmSync(scratch, { recursive: true, force: true });
  else console.log("kept", scratch, stderr.length);
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ results, passed, total: checks.length }, null, 1));
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
