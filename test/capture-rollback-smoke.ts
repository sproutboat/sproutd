// Storage S12d, canary condition C0 (review 102): the capture off switch is authoritative, also for an app deployed through the ADMIN SOCKET (how the Cloud deploys).
//   bun test/capture-rollback-smoke.ts RUNTIME_DIR GATED_APP.so
// RUNTIME_DIR is a generation's native-host directory; GATED_APP.so is conformance/bindings/d1.js (`"d1_databases": ["DB"]`, compatibility date 2026-11-20 or later) compiled for it
// (POST /persist?v=X commits a row). Linux, cgroup v2, systemd --user.
//
// The Cloud installer's own lines: its capture switch on writes the drop-in CONFIG.d/capture.conf (owner-lock, store-gate, store-shards, capture-default d1,store,do-sql,gate,group,
// capture-baseline) and restarts sproutd; its capture switch off removes it and restarts sproutd (or, in an install-only swap, leaves the daemon for the next handover, and an operator
// may SIGHUP it). Two scenarios from the same state, one config app (`cfg`) and two apps deployed through the admin socket (`pre` before capture went on, `adm` after):
//   x  capture on, then off by SIGHUP (the workers of the apps keep running), then a restart
//   y  capture on, then off by a restart alone
//   z  control: capture on, then a restart with capture still on (the admin app stays captured and keeps its saved line)
// After each step of "off" every app must still answer, and none may write a new LTX file or run a baseline pass: that the saved `capture ID scope:...` line in
// STATE/.sproutd/apps is gone, and that a restart did not fail to read it (the flag gate is validated against the config's store-gate line, which the off switch removed).
// `pre` (deployed while capture was off) is only reported: whether capture reaches an app that was already deployed when it went on is the host's current behaviour, not asserted.
import { Database } from "bun:sqlite";
import { connect, createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) {
  console.error("usage: bun test/capture-rollback-smoke.ts RUNTIME_DIR GATED_APP.so");
  process.exit(2);
}
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const checks: { check: string; ok: boolean }[] = [];
function check(name: string, ok: boolean, detail: unknown = "") {
  checks.push({ check: name, ok });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : String(detail).slice(0, 400));
}
const info = (text: string) => console.log("INFO", text);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "sb-caprb-"));
const SCOPE = "d1,store,do-sql,gate,group";

// The store's side of the gate (as capture-baseline-smoke.ts): confirms every baseline note and keeps the lease.
class FakeStore {
  private socks: Socket[] = [];
  private server?: Server;
  constructor(public path: string) {}
  listen() {
    this.server = createServer((s) => {
      this.socks.push(s);
      s.write("H 1\nS 0 1\n");
      const lease = setInterval(() => s.write("S 0 1\n"), 500);
      s.on("close", () => clearInterval(lease));
      let buf = "";
      s.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const [cmd, app, pos] = buf.slice(0, i).split(" ");
          buf = buf.slice(i + 1);
          if (cmd === "B") s.write(`D ${app} ${pos}\n`);
        }
      });
      s.on("error", () => {});
    });
    this.server.listen(this.path);
  }
  connected() {
    return this.socks.length > 0;
  }
  stop() {
    for (const s of this.socks) s.destroy();
    this.server?.close();
    rmSync(this.path, { force: true });
  }
}

type Host = { port: number; scratch: string; pid: number; admin(...lines: string[]): Promise<string>; stop(): Promise<void>; exited: Promise<number> };
let unitSeq = 0;
// The config the installer leaves: sproutd.conf (the host's own) and, with capture on, CONFIG.d/capture.conf.
function writeConf(scratch: string, store: FakeStore, captureOn: boolean) {
  writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock", "reap-ms 1000", `app cfg ${module}`, "host cfg cfg.localhost"].join("\n") + "\n");
  const dropin = join(scratch, "sproutd.conf.d", "capture.conf");
  if (!captureOn) return rmSync(dropin, { force: true });
  mkdirSync(join(scratch, "sproutd.conf.d"), { recursive: true });
  chmodSync(join(scratch, "sproutd.conf.d"), 0o755);
  writeFileSync(dropin, ["owner-lock on", `store-gate ${store.path}`, "store-shards 1", `capture-default ${SCOPE}`, "capture-baseline required epoch 1 since 0 spread 0"].join("\n") + "\n", { mode: 0o644 });
  chmodSync(dropin, 0o644);
}
async function boot(scratch: string, label: string): Promise<Host> {
  const unit = `sb-caprb-${process.pid}-${unitSeq++}-${label}`;
  const stderrPath = join(scratch, `stderr-${label}.log`);
  const child = Bun.spawn(
    ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
    { cwd: scratch, stdout: "pipe", stderr: Bun.file(stderrPath), stdin: "ignore" },
  );
  const reader = child.stdout.getReader();
  let buf = "";
  const first = await Promise.race([
    (async () => {
      while (!buf.includes("\n")) {
        const r = await reader.read();
        if (r.done) return "";
        buf += new TextDecoder().decode(r.value);
      }
      return buf.slice(0, buf.indexOf("\n"));
    })(),
    child.exited.then(() => ""),
  ]);
  const port = first ? Number(JSON.parse(first).port) : 0;
  return {
    port,
    scratch,
    pid: child.pid,
    exited: child.exited,
    admin: (...lines: string[]) =>
      new Promise<string>((res, rej) => {
        const s = connect(join(scratch, "admin.sock"));
        let data = "";
        s.on("data", (d) => (data += d));
        s.on("end", () => res(data.trim()));
        s.on("error", rej);
        s.write(lines.map((l) => l + "\n").join(""));
        s.end();
      }),
    async stop() {
      // The host's own SIGTERM (a drain, then the state is saved: what a `systemctl restart sproutd` sends first); the scope is stopped after, for what is left.
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {}
      await Promise.race([child.exited, sleep(20000)]);
      Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
      await Promise.race([child.exited, sleep(8000)]);
    },
  };
}
const stderrOf = (scratch: string) => readdirSync(scratch).filter((f) => f.startsWith("stderr-")).sort().map((f) => readFileSync(join(scratch, f), "utf8")).join("\n");
async function ask(h: Host, id: string, path: string, method = "GET"): Promise<number> {
  try {
    const r = await fetch(`http://127.0.0.1:${h.port}${path}`, { method, headers: { Host: `${id}.localhost:${h.port}` } });
    await r.text();
    return r.status;
  } catch {
    return 0;
  }
}
// Every app commits a row: the first request opens the databases, the later ones are plain commits.
async function writes(h: Host, ids: string[], n: number, tag: string): Promise<Record<string, number[]>> {
  const out: Record<string, number[]> = {};
  for (const id of ids) {
    out[id] = [];
    for (let i = 0; i < n; i++) out[id].push(await ask(h, id, `/persist?v=${tag}-${i}`, "POST"));
  }
  return out;
}
const ltxFiles = (scratch: string, id: string): number => {
  const walk = (dir: string): number => {
    if (!existsSync(dir)) return 0;
    let n = 0;
    for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".ltx") ? 1 : 0;
    return n;
  };
  return walk(join(scratch, "apps", `${id}.ltx`));
};
const passes = (scratch: string, id: string) => {
  try {
    return (readFileSync(join(scratch, "apps", `${id}.log`), "utf8").match(/sproutd-baseline:/g) ?? []).length;
  } catch {
    return 0;
  }
};
// `capture ID ...` of STATE/.sproutd/apps: what the next start reads.
const savedCapture = (scratch: string, id: string): string => {
  try {
    const line = readFileSync(join(scratch, "apps/.sproutd/apps"), "utf8").split("\n").find((l) => l.startsWith(`capture ${id} `));
    return line ? line.slice(`capture ${id} `.length) : "none";
  } catch {
    return "no file";
  }
};
const savedIds = (scratch: string): string => {
  try {
    return readFileSync(join(scratch, "apps/.sproutd/apps"), "utf8").split("\n").filter((l) => l.startsWith("app ")).map((l) => l.split(/\s+/)[1]).join(",") || "(none)";
  } catch {
    return "(no file)";
  }
};
const listed = async (h: Host) => (await h.admin("list")).split("\n").filter((l) => l.startsWith("app ")).map((l) => l.split(/\s+/)[1]);
const allOk = (r: Record<string, number[]>) => Object.values(r).every((a) => a.every((s) => s === 200));
async function settle(ms = 1500) {
  await sleep(ms);
}

async function scenario(name: string, offSteps: ("hup" | "restart")[], store: FakeStore) {
  info(`scenario ${name}: capture on, then off by ${offSteps.join(" then ")}`);
  const scratch = join(work, name);
  mkdirSync(join(scratch, "apps"), { recursive: true });
  for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, f), join(scratch, f));
  const ids = ["cfg", "pre", "adm"];

  // 0. capture off: a config app and an app deployed through the admin socket.
  writeConf(scratch, store, false);
  let h = await boot(scratch, "off0");
  check(`${name}: the host starts with capture off`, h.port > 0, stderrOf(scratch));
  const dep = async (id: string) => {
    const r = await h.admin(`deploy ${id} ${module}`);
    await h.admin(`host ${id} ${id}.localhost`);
    return r;
  };
  check(`${name}: an app is deployed through the admin socket (pre, before capture is on)`, (await dep("pre")).startsWith("ok "));
  const w0 = await writes(h, ["cfg", "pre"], 2, "a");
  check(`${name}: capture off: both apps answer and nothing is captured`, allOk(w0) && ltxFiles(scratch, "cfg") === 0 && ltxFiles(scratch, "pre") === 0, JSON.stringify(w0));
  await h.stop();
  info(`saved apps after the stop: ${savedIds(scratch)}`);

  // 1. the installer's capture switch on: drop-in written, sproutd restarted.
  writeConf(scratch, store, true);
  h = await boot(scratch, "on");
  check(`${name}: the host starts with capture on (the installer's lines)`, h.port > 0, stderrOf(scratch).slice(-600));
  for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100);
  await sleep(1200);
  check(`${name}: an app is deployed through the admin socket under the default (adm)`, (await dep("adm")).startsWith("ok "));
  const w1 = await writes(h, ids, 4, "b");
  await settle();
  const on = Object.fromEntries(ids.map((id) => [id, { ltx: ltxFiles(scratch, id), saved: savedCapture(scratch, id), passes: passes(scratch, id) }]));
  info(`capture on: ${JSON.stringify(on)}`);
  check(`${name}: capture on: the three apps answer`, allOk(w1), JSON.stringify(w1));
  check(`${name}: capture on: the config app and the admin app deployed under the default are captured, and the admin app's capture is saved`, on.cfg.ltx > 0 && on.adm.ltx > 0 && on.adm.saved.startsWith("scope:"), JSON.stringify(on));
  info(`pre (deployed while capture was off) under capture on: ${on.pre.ltx > 0 ? "captured" : "NOT captured"} (saved capture: ${on.pre.saved})`);

  // 1a. Reported, not asserted: does a redeploy of the app that was there before capture went on bring capture to it? (A redeploy copies the running app's capture.)
  const redeployed = await h.admin(`deploy pre ${module}`);
  await writes(h, ["pre"], 3, "r");
  await settle();
  info(`pre redeployed through the admin socket under capture on (${redeployed.split(" ").slice(0, 2).join(" ")}): ${ltxFiles(scratch, "pre") > 0 ? "captured" : "NOT captured"} (saved capture: ${savedCapture(scratch, "pre")})`);

  // 1b. control: a restart with capture still on keeps the admin app captured (the off rule only applies once the default is gone).
  if (offSteps.length === 0) {
    await h.stop();
    h = await boot(scratch, `on-again-${unitSeq}`);
    for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100);
    await sleep(1200);
    const before = ltxFiles(scratch, "adm");
    const w = await writes(h, ids, 4, "c");
    await settle();
    check(`${name}: a restart with capture still on: every app answers, adm is still captured (new LTX files) and its saved line is kept`, allOk(w) && ltxFiles(scratch, "adm") > before && savedCapture(scratch, "adm").startsWith("scope:"), `${JSON.stringify(w)} adm ltx ${before} -> ${ltxFiles(scratch, "adm")}, saved ${savedCapture(scratch, "adm")}`);
    await h.stop();
    return;
  }

  // 2. the installer's capture switch off: the drop-in is removed.
  writeConf(scratch, store, false);
  const measure = async (step: string) => {
    const before = Object.fromEntries(ids.map((id) => [id, { ltx: ltxFiles(scratch, id), passes: passes(scratch, id) }]));
    const w = await writes(h, ids, 4, `${step}`);
    await settle();
    const after = Object.fromEntries(ids.map((id) => [id, { ltx: ltxFiles(scratch, id), passes: passes(scratch, id), saved: savedCapture(scratch, id) }]));
    check(`${name}: after ${step}: every app still answers`, allOk(w), JSON.stringify(w));
    for (const id of ids) {
      check(`${name}: after ${step}: ${id} captures nothing new (no LTX file) and runs no baseline pass`, after[id].ltx === before[id].ltx && after[id].passes === before[id].passes, `${id} ltx ${before[id].ltx} -> ${after[id].ltx}, passes ${before[id].passes} -> ${after[id].passes}`);
      check(`${name}: after ${step}: ${id} has no saved capture line`, after[id].saved === "none", `${id}: capture ${after[id].saved}`);
    }
  };
  for (const step of offSteps) {
    if (step === "hup") {
      const seen = stderrOf(scratch).split("reload:").length;
      process.kill(h.pid, "SIGHUP");
      for (let i = 0; i < 50 && stderrOf(scratch).split("reload:").length === seen; i++) await sleep(100);
      await sleep(1500);
      check(`${name}: the SIGHUP was applied`, /reload: \d+ apps changed/.test(stderrOf(scratch)), stderrOf(scratch).slice(-300));
      await measure("a SIGHUP");
    } else {
      await h.stop();
      info(`saved apps after the stop: ${savedIds(scratch)}`);
      h = await boot(scratch, `off-${step}-${unitSeq}`);
      check(`${name}: the host restarts with capture off`, h.port > 0, stderrOf(scratch).slice(-600));
      await sleep(800);
      const now = await listed(h);
      check(`${name}: after the restart the admin-deployed apps are still there (the saved state was read)`, ids.every((id) => now.includes(id)), `listed ${now.join(",")}`);
      check(`${name}: the restart did not refuse a saved line`, !/invalid line|has the capture flag gate/.test(stderrOf(scratch)), stderrOf(scratch).split("\n").filter((l) => /invalid line|capture flag gate/.test(l)).join(" | "));
      await measure("a restart");
    }
  }
  const data = (id: string) => {
    const db = new Database(join(scratch, "apps", id, "d1", "DB.sqlite"), { readonly: true });
    try {
      return Number(db.query("SELECT count(*) FROM persist").values()[0][0]);
    } finally {
      db.close();
    }
  };
  check(`${name}: the apps' data is intact (rows committed in every phase)`, ids.every((id) => data(id) >= 1), ids.map((id) => `${id} ${(() => { try { return data(id); } catch (e) { return String(e); } })()}`).join(", "));
  await h.stop();
}

const store = new FakeStore(join(work, "store.sock"));
store.listen();
try {
  await scenario("x", ["hup", "restart"], store);
  await scenario("y", ["restart"], store);
  await scenario("z", [], store);
} finally {
  store.stop();
  if (process.env.SB_SMOKE_KEEP) console.log("kept", work);
  else rmSync(work, { recursive: true, force: true });
}
const failed = checks.filter((c) => !c.ok);
console.log(`capture-rollback-smoke: ${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length ? 1 : 0);
