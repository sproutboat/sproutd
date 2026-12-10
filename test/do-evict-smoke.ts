// Durable Object eviction on sproutd alone (plan 018 phase 4): the real defaults, the counters, reaping, and a killed worker.
//   bun test/do-evict-smoke.ts RUNTIME_DIR SOAK_ORG_EVICT_APP.so
// Linux, cgroup v2, systemd --user. The app is test/fixtures/soak-org-app built at compatibility date 2026-11-21 against a generation whose
// prelude evicts (a candidate of tier prelude or porffor). The conformance cases (conformance/bindings/do-evict.js) cover behaviour at a
// 300 ms idle timeout on both runtimes; this smoke runs three cases with the real 10 s default, checks that \`objects ID\` counts what they
// imply, that a worker whose objects are all evicted is reaped on time (the sweep timer is not background work), and that after a SIGKILL
// of the worker during evictions every acknowledged write of every object reads back.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) { console.error("usage: bun test/do-evict-smoke.ts RUNTIME_DIR APP.so"); process.exit(2); }
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => { const d = typeof detail === "string" ? detail : JSON.stringify(detail); checks.push({ check: name, ok, detail: d.slice(0, 300) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${d.slice(0, 200)}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wait = async (cond: () => boolean | Promise<boolean>, seconds: number) => { const end = Date.now() + seconds * 1000; while (Date.now() < end) { if (await cond()) return true; await sleep(100); } return cond(); };

interface Daemon { port: number; admin(line: string): Promise<string>; get(app: string, path: string): Promise<{ status: number; json: any; wake: number }>; root: string; stop(): void }
async function start(label: string, conf: string[]): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-do-smoke-${label}-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
  writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", "admin admin.sock", ...conf, ""].join("\n"));
  const unit = `sb-do-smoke-${label}-${process.pid}`;
  const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const first = await new Promise<string>((done) => { proc.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
  if (!first.startsWith("{")) throw new Error("the host did not start");
  const port = JSON.parse(first.split("\n")[0]).port as number;
  let root = join("/sys/fs/cgroup", readFileSync(`/proc/${proc.pid}/cgroup`, "utf8").trim().split("::").pop()!.replace(/^\//, ""));
  if (root.endsWith("/host")) root = root.slice(0, -5);
  return {
    port, root,
    admin: (line) => new Promise<string>((done) => { const s = net.connect(join(scratch, "admin.sock")); let data = ""; s.on("data", (d) => { data += d; }).on("end", () => done(data.trim())).on("error", (e) => done(String(e))); s.end(line + "\n"); }),
    get: async (app, path) => { try { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Host: `${app}.localhost` } }); const text = await r.text(); let json: unknown = null; try { json = JSON.parse(text); } catch {} return { status: r.status, json, wake: Number(r.headers.get("x-sb-wake-us") ?? 0) }; } catch { return { status: 0, json: null, wake: 0 }; } },
    stop: () => { spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" }); try { proc.kill(); } catch {} rmSync(scratch, { recursive: true, force: true }); },
  };
}
const counter = (note: string, key: string) => Number(new RegExp(`${key}=(\\d+)`).exec(note)?.[1] ?? -1);

// ---- the real defaults: three cases, 10 s idle ----
{
  const d = await start("default", [`app soak ${module}`, "host soak soak.localhost", "reap-ms 60000"]);
  try {
    const ids = ["x1", "x2", "x3"].map((n) => `${n}-${Date.now()}`);
    for (const id of ids) { await d.get("soak", `/ingest/${id}`); await d.get("soak", `/ingest/${id}`); }
    const before = await d.get("soak", `/ctor/${ids[0]}`);
    check("with the default 10 s timeout an object is still there after 6 s", await (async () => { await sleep(6000); return (await d.get("soak", `/ctor/${ids[0]}`)).json.n === 2; })(), before.json);
    // Leave them alone for the real default plus the sweep's tick.
    await sleep(13000);
    const mem = await Promise.all(ids.map(async (id) => (await d.get("soak", `/ctor/${id}`)).json));
    check("after 13 s idle every in-memory counter is back to zero", mem.every((m) => m.n === 0), mem);
    check("and each object was constructed a second time (boots 2)", mem.every((m) => m.boots === 2), mem);
    check("storage survived: the events are all there", (await Promise.all(ids.map(async (id) => (await d.get("soak", `/stats/${id}`)).json.total))).join() === "2,2,2");
    const note = await wait(async () => counter(await d.admin("objects soak"), "evicted_idle") >= 3, 3) ? await d.admin("objects soak") : await d.admin("objects soak");
    check("objects ID counts the three evictions", counter(note, "evicted_idle") === 3 && counter(note, "overloaded") === 0 && counter(note, "waits") === 0, note);
  } catch (error) { check("the default cases ran", false, String(error)); } finally { d.stop(); }
}

// ---- a worker whose objects are all evicted is reaped on time ----
{
  const d = await start("reap", [`app soak ${module}`, "host soak soak.localhost", "reap-ms 2000", "limits soak do-idle-ms 300"]);
  const asleep = async () => (await d.admin("list")).split("\n").some((l) => { const p = l.split(" "); return l.startsWith("app ") && p[1] === "soak" && p[2] === "asleep"; });
  try {
    await d.get("soak", `/ingest/reap-${Date.now()}`);
    const t0 = Date.now();
    const gone = await wait(asleep, 8);
    const took = (Date.now() - t0) / 1000;
    check("an app whose objects were all evicted is reaped by reap-ms (the sweep timer is not background work)", gone && took < 5, { gone, took });
    const again = await d.get("soak", `/ingest/reap-again`);
    check("and the next request wakes it", again.status === 200, again.status);
  } catch (error) { check("the reap case ran", false, String(error)); } finally { d.stop(); }
}

// ---- SIGKILL of the worker during evictions, then every acknowledged write is read back ----
{
  const d = await start("kill", [`app soak ${module}`, "host soak soak.localhost", "reap-ms 60000", "limits soak do-idle-ms 300"]);
  try {
    const acked = new Map<string, number>();
    const orgs = Array.from({ length: 150 }, (_, i) => `k${Date.now().toString(36)}-${i}`);
    const driver = (async () => { const end = Date.now() + 9000; while (Date.now() < end) { const org = orgs[Math.floor(Math.random() * orgs.length)]; const r = await d.get("soak", `/ingest/${org}`); if (r.status === 200) acked.set(org, (acked.get(org) ?? 0) + 1); else await sleep(50); } })();
    const kills: number[] = [];
    for (const at of [2500, 3500, 3500]) {
      await sleep(at);
      const groups = readdirSync(d.root).filter((n) => /^app-0-\d+$/.test(n)).sort((a, b) => Number(a.split("-")[2]) - Number(b.split("-")[2]));
      const pid = Number(readFileSync(join(d.root, groups[groups.length - 1], "cgroup.procs"), "utf8").trim().split("\n")[0]);
      if (pid > 1) { process.kill(pid, "SIGKILL"); kills.push(pid); }
    }
    await driver;
    await sleep(800);
    let missing = 0; const lost: string[] = [];
    for (const [org, n] of acked) { let r = await d.get("soak", `/stats/${org}`); for (let i = 0; i < 20 && r.status !== 200; i++) { await sleep(300); r = await d.get("soak", `/stats/${org}`); } if (!(r.json && r.json.total >= n)) { missing++; if (lost.length < 3) lost.push(`${org} acked ${n} got ${r.json?.total}`); } }
    check("three worker kills during traffic and evictions", kills.length === 3, kills);
    check("every acknowledged write of every object reads back", missing === 0 && acked.size > 20, { objects: acked.size, missing, lost });
    const first = await (async () => { const t0 = Date.now(); const r = await d.get("soak", `/ingest/after-kill`); return { status: r.status, s: (Date.now() - t0) / 1000 }; })();
    check("the restarted worker answers within 2 s", first.status === 200 && first.s < 2, first);
  } catch (error) { check("the kill case ran", false, String(error)); } finally { d.stop(); }
}

const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ checks, passed, total: checks.length }));
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
