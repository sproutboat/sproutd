// Storage S12 (design 059), the real runtime under the real host: the baseline pass and its marker.
//   bun test/capture-baseline-smoke.ts RUNTIME_DIR APP.so [OLD_RUNTIME_DIR|-] [GATED_APP.so]
// RUNTIME_DIR is a generation's native-host directory (native-host, module-a.so, libsprout-native.so); APP.so is a D1 app compiled for it
// (conformance/bindings/d1.js at compatibility date 2026-10-22 or later; it answers GET /?case=allEmpty). OLD_RUNTIME_DIR, when given, is a
// generation from before S12 (no sb_baseline_v1): capture with the owner lock must be refused for it. GATED_APP.so, when given, is the same D1 app at compatibility
// date 2026-11-20 or later (the acknowledgement gate is on for it): the marker's own path, behind a fake store. Linux, cgroup v2, systemd --user.
//
// What it checks, with owner-lock on and capture-default d1,store,do-sql (no store gate, the app on the older compatibility date: nothing can confirm its baselines, so NO marker, review 091 F1):
//   - databases that predate capture (a D1 database no request touches, the KV store, a Durable Object's SQL, the app's own D1) are in the
//     spool after the FIRST request, restorable to their bytes' content, and the volatile database is not;
//   - STATE/APP/.capture-baseline is NOT written for an app without the gate, whatever the host heard; every new worker runs the pass again (it is cheap: the
//     files resume from their clean positions); a stale marker (another epoch or the first format) is removed by the pass; the data the app had is intact;
//   - with the gate on (GATED_APP.so) and a fake store: an app with no database gets its marker at once and the marker of a populated one waits for the store (which holds every
//     confirmation) and then names version 2, the scope and the epoch of capture.conf's capture-baseline line; a second worker keeps it; a new epoch (a host restarted
//     with another line) removes it at the first pass and writes the new one;
//   - S12c (review 093): a paced app that keeps serving on the same worker (its handle open, no reaping) still gets its marker after its slot (N1); a stale marker is
//     removed at the first request even when the app's slot is an hour away (N3); the worker is told the request CPU limit (SB_CPU_LIMIT_MS); a database near the pass's
//     size limit is snapshotted inside the default cpu-ms without the host ending the worker, and one over the limit is left alone (no marker, no kill) (N2);
//   - the flag gate without owner-lock is refused by the host's config, and a runtime without sb_baseline_v1 is refused under the lock (the app fails to initialise).
import { Database } from "bun:sqlite";
import { connect, createServer, type Server, type Socket } from "node:net";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg, oldArg0, gatedArg] = process.argv.slice(2);
const oldArg = oldArg0 === "-" ? "" : oldArg0;
if (!runtimeArg || !moduleArg) {
  console.error("usage: bun test/capture-baseline-smoke.ts RUNTIME_DIR APP.so [OLD_RUNTIME_DIR]");
  process.exit(2);
}
const runtime = resolve(runtimeArg), module = resolve(moduleArg), oldRuntime = oldArg ? resolve(oldArg) : "", gatedModule = gatedArg ? resolve(gatedArg) : "";
const checks: { check: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail: unknown = "") {
  checks.push({ check: name, ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 200));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "sb-capbase-"));
const HEX = "0123456789abcdef".repeat(4);

type Host = { port: number; scratch: string; pid: number; admin(...lines: string[]): Promise<string>; stop(): Promise<void>; exited: Promise<number> };
function seed(state: string) {
  const make = (path: string, table: string, n: number) => {
    mkdirSync(join(path, ".."), { recursive: true });
    const db = new Database(path, { create: true });
    db.exec("PRAGMA journal_mode=WAL");
    db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id INTEGER PRIMARY KEY, v TEXT)`);
    for (let i = 0; i < n; i++) db.exec(`INSERT INTO ${table}(v) VALUES('${table}-${i}')`);
    db.close();
  };
  make(join(state, "d1/Dormant.sqlite"), "t", 7);
  make(join(state, "d1/DB.sqlite"), "pre", 13);
  make(join(state, "store.sqlite"), "kv", 11);
  make(join(state, `do-sql/Room/${HEX}.sqlite`), "o", 23);
  make(join(state, "volatile.sqlite"), "rl", 3);
}
function rows(path: string, table: string): number {
  const db = new Database(path, { readonly: true });
  try {
    return Number(db.query(`SELECT count(*) FROM ${table}`).values()[0][0]);
  } finally {
    db.close();
  }
}
async function start(name: string, rt: string, conf: string[], preseed = true, appModule = module): Promise<Host> {
  const scratch = join(work, name);
  mkdirSync(join(scratch, "apps/cap"), { recursive: true });
  if (preseed) seed(join(scratch, "apps/cap"));
  for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(rt, f), join(scratch, f));
  writeFileSync(
    join(scratch, "sproutd.conf"),
    [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock", "reap-ms 1000", ...conf.filter((l) => !l.startsWith("limits ")), `app cap ${appModule}`, "host cap cap.localhost", ...conf.filter((l) => l.startsWith("limits "))].join("\n") + "\n",
  );
  const unit = `sb-capbase-${process.pid}-${name}`;
  const child = Bun.spawn(
    ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(rt, "native-host"), "serve", join(scratch, "sproutd.conf")],
    { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")), stdin: "ignore" },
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
  const admin = (...lines: string[]) =>
    new Promise<string>((res, rej) => {
      const s = connect(join(scratch, "admin.sock"));
      let data = "";
      s.on("data", (d) => (data += d));
      s.on("end", () => res(data.trim()));
      s.on("error", rej);
      s.write(lines.map((l) => l + "\n").join(""));
      s.end();
    });
  return {
    port,
    scratch,
    pid: child.pid,
    admin,
    exited: child.exited,
    async stop() {
      // stop only the scope this run started
      Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
      await Promise.race([child.exited, sleep(5000)]);
    },
  };
}
async function ask(h: Host, path: string): Promise<{ status: number; body: string }> {
  try {
    const r = await fetch(`http://127.0.0.1:${h.port}${path}`, { headers: { Host: `cap.localhost:${h.port}` } });
    return { status: r.status, body: (await r.text()).slice(0, 300) };
  } catch (e) {
    return { status: 0, body: String(e) };
  }
}
const marker = (h: Host) => join(h.scratch, "apps/cap/.capture-baseline");
const spoolOf = (h: Host, rel: string) => join(h.scratch, "apps/cap.ltx", rel.replace(/\.sqlite$/, ""));
const logOf = (h: Host) => {
  try {
    return readFileSync(join(h.scratch, "apps/cap.log"), "utf8");
  } catch {
    return "";
  }
};
function hasSpool(h: Host, rel: string) {
  try {
    const dir = spoolOf(h, rel);
    const epoch = readFileSync(join(dir, "position"), "utf8").split("\n")[1];
    return readdirSync(join(dir, epoch)).some((f) => f.endsWith(".ltx"));
  } catch {
    return false;
  }
}
async function workerPid(h: Host): Promise<number | null> {
  const line = (await h.admin("list")).split("\n").find((l) => l.startsWith("app cap "));
  const s = line?.split(/\s+/)[2] ?? "";
  return s.startsWith("pid:") ? Number(s.slice(4)) : null;
}

// The store's gate, as the host sees it (test/storage-s3-smoke.ts): H 1, the lease for shard 0, and an answer D for every B only when release() says so (mode hold) or at once (auto).
class FakeStore {
  asks: [string, number][] = [];
  mode: "auto" | "hold" = "hold";
  private socks: Socket[] = [];
  private server?: Server;
  constructor(public path: string) {}
  listen() {
    this.server = createServer((s) => {
      this.socks.push(s);
      s.write("H 1\nS 0 1\n");
      // A lease with no deadline is good for 2 s only (the store says it every second): keep saying it.
      const lease = setInterval(() => s.write("S 0 1\n"), 500);
      s.on("close", () => clearInterval(lease));
      let buf = "";
      s.on("data", (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const [cmd, app, pos] = buf.slice(0, i).split(" ");
          buf = buf.slice(i + 1);
          if (cmd !== "B") continue;
          this.asks.push([app, Number(pos)]);
          if (this.mode === "auto") s.write(`D ${app} ${pos}\n`);
        }
      });
      s.on("error", () => {});
    });
    this.server.listen(this.path);
  }
  connected() {
    return this.socks.length > 0;
  }
  release() {
    for (const [app, pos] of this.asks) for (const s of this.socks) s.write(`D ${app} ${pos}\n`);
  }
  stop() {
    for (const s of this.socks) s.destroy();
    this.server?.close();
    rmSync(this.path, { force: true });
  }
}
const hosts: Host[] = [];
try {
  // 1. The real runtime and host, capture for every durable kind under the owner lock.
  const a = await start("a", runtime, ["owner-lock on", "capture-default d1,store,do-sql"]);
  hosts.push(a);
  check("the host starts with owner-lock on and capture-default d1,store,do-sql", a.port > 0, a.port);
  check("before the first request: no marker, no spool", !existsSync(marker(a)) && !hasSpool(a, "d1/Dormant.sqlite"));
  const first = await ask(a, "/?case=allEmpty");
  check("the first request is answered", first.status === 200, `${first.status} ${first.body.slice(0, 80)}`);
  check("no marker for an app without the gate (nothing confirms its baselines), whatever the host heard", !existsSync(marker(a)), logOf(a).slice(-200));
  check("the dormant D1 database (no request touched it) is in the spool", hasSpool(a, "d1/Dormant.sqlite"));
  check("the app's own pre-existing D1 database is in the spool", hasSpool(a, "d1/DB.sqlite"));
  check("the KV store is in the spool", hasSpool(a, "store.sqlite"));
  check("a Durable Object's SQL is in the spool", hasSpool(a, `do-sql/Room/${HEX}.sqlite`));
  check("the volatile database is not captured", !existsSync(spoolOf(a, "volatile.sqlite")));
  const passes = () => (logOf(a).match(/sproutd-baseline: \d+ databases snapshotted/g) ?? []).length;
  for (let i = 0; i < 50 && passes() < 1; i++) await sleep(100); // the host copies the worker's log asynchronously
  check("the pass ran once and said how many databases it snapshotted", passes() === 1, logOf(a).split("\n").filter((l) => l.includes("sproutd-baseline")).join(" | "));
  // A second worker finds the marker and does not repeat the pass.
  const victim = await workerPid(a);
  if (victim) process.kill(victim, "SIGKILL");
  await sleep(500);
  const second = await ask(a, "/?case=allEmpty");
  for (let i = 0; i < 50 && passes() < 2; i++) await sleep(100);
  check("after a SIGKILL the next worker answers, and (no marker to find) runs the pass again", second.status === 200 && !existsSync(marker(a)) && passes() === 2, `${second.status} passes=${passes()}`);
  check("the log says why there is no marker", logOf(a).includes("the acknowledgement gate is off for this app, so no marker is written"), logOf(a).split("\n").filter((l) => l.includes("sproutd-baseline")).join(" | "));
  // A marker of another epoch, or of the first format, is stale: the next worker's pass removes it, and writes none (no gate).
  writeFileSync(marker(a), "capture-baseline 1\nscope d1,store,do-sql\n");
  const victim2 = await workerPid(a);
  if (victim2) process.kill(victim2, "SIGKILL");
  await sleep(700);
  const third = await ask(a, "/?case=allEmpty");
  for (let i = 0; i < 50 && passes() < 3; i++) await sleep(100);
  check("a stale marker is removed by the next pass and not rewritten", third.status === 200 && !existsSync(marker(a)) && passes() === 3 && logOf(a).includes("a marker of another scope or capture epoch removed"), `${third.status} passes=${passes()}`);
  await a.stop();
  check("the data the app had is intact", rows(join(a.scratch, "apps/cap/d1/Dormant.sqlite"), "t") === 7 && rows(join(a.scratch, "apps/cap/d1/DB.sqlite"), "pre") === 13 && rows(join(a.scratch, "apps/cap/store.sqlite"), "kv") === 11 && rows(join(a.scratch, "apps/cap/do-sql/Room/" + HEX + ".sqlite"), "o") === 23);

  // 2. The flag gate without owner-lock is refused by the host's config.
  const b = await start("b", runtime, ["store-gate /nonexistent-gate.sock", "store-shards 1", "capture-default d1,gate"], false);
  hosts.push(b);
  const code = await Promise.race([b.exited, sleep(15000).then(() => -1)]);
  const err = (() => { try { return readFileSync(join(b.scratch, "stderr.log"), "utf8"); } catch { return ""; } })();
  check("capture with the flag gate and no owner-lock is refused: the host exits", code !== -1 && code !== 0 && b.port === 0, `exit ${code}`);
  check("and says why", err.includes("owner-lock is not on"), err.split("\n").filter((l) => l.includes("owner-lock")).join(" | "));
  await b.stop();

  // 3. A runtime from before S12 is refused under the lock: no worker, no marker, and the reason is in the log.
  if (oldRuntime) {
    const c = await start("c", oldRuntime, ["owner-lock on", "capture-default d1,store,do-sql"]);
    hosts.push(c);
    const r = await ask(c, "/?case=allEmpty");
    await sleep(500);
    const log = logOf(c) + (() => { try { return readFileSync(join(c.scratch, "stderr.log"), "utf8"); } catch { return ""; } })();
    check("a runtime without sb_baseline_v1 does not serve under capture with the owner lock", r.status !== 200, `${r.status} ${r.body.slice(0, 80)}`);
    // The worker's own refusal text goes to the worker's stderr, which the host does not keep while it initialises the app; its exit status (123) is what the fork server's
    // line carries (review 091, F5), so the log names the cause.
    check("and the app's initialization fails", log.includes("initialization failed"), log.split("\n").filter((l) => l.includes("initialization")).join(" | "));
    check("and the host's log says the runtime has no baseline pass (below the capture floor)", log.includes("its runtime has no baseline pass (storage S12, sb_baseline_v1): refused"), log.split("\n").filter((l) => l.includes("initialization")).join(" | "));
    check("and writes no marker", !existsSync(marker(c)));
    await c.stop();
  }

  // 4. The marker's own path with the gate on: a fake store that holds every confirmation.
  if (gatedModule) {
    const store = new FakeStore(join(work, "store.sock"));
    store.listen();
    const conf = (epoch: number) => ["owner-lock on", `store-gate ${store.path}`, "store-shards 1", `capture-baseline required epoch ${epoch} since 0 spread 0`, "capture-default d1,store,do-sql,gate"];
    // An app with no database at all: the pass has nothing to confirm (position 0), so the marker is written at once and no reply waits for the store, which holds everything.
    const g0 = await start("g0", runtime, conf(7), false, gatedModule);
    hosts.push(g0);
    for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100);
    await sleep(800);
    // The app's own first open creates its database and commits, so its reply waits for the store like any commit; the marker does not wait.
    const z0 = performance.now();
    const zeroP = ask(g0, "/persist");
    for (let i = 0; i < 50 && !existsSync(marker(g0)); i++) await sleep(100);
    check("an empty app: position 0, the marker is written at once while the store holds every confirmation", existsSync(marker(g0)) && performance.now() - z0 < 5000, `marker=${existsSync(marker(g0))} ${Math.round(performance.now() - z0)} ms`);
    await g0.stop();
    await zeroP;
    const g = await start("g", runtime, conf(7), true, gatedModule);
    hosts.push(g);
    for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100); // the host reaches the store a moment after it starts; before it has heard the lease it answers 503
    await sleep(800);
    // The app's own D1 open commits (its reply is held until the store confirms those, as it always was); what the pass adds is a position for the marker that holds no reply.
    // So the request is left pending, the marker is looked for while the store holds everything, and the store then confirms.
    const firstP = ask(g, "/persist");
    await sleep(2500);
    check("no marker while the store has not confirmed it", !existsSync(marker(g)));
    check("the databases are in the spool", hasSpool(g, "d1/Dormant.sqlite") && hasSpool(g, "store.sqlite") && hasSpool(g, `do-sql/Room/${HEX}.sqlite`));
    const confirmer = setInterval(() => store.release(), 300);
    const first = await firstP;
    clearInterval(confirmer);
    check("once the store confirms, the request is answered", first.status === 200, `${first.status} ${first.body.slice(0, 80)}`);
    for (let i = 0; i < 50 && !store.asks.length; i++) await sleep(100);
    check("the host asked the store for the baselines' position (a note, not a reply)", store.asks.length > 0, JSON.stringify(store.asks));
    store.release();
    for (let i = 0; i < 50 && !existsSync(marker(g)); i++) await sleep(100);
    check("the store confirmed: the marker is written, a regular file", existsSync(marker(g)) && lstatSync(marker(g)).isFile());
    const want7 = "capture-baseline 2\nscope d1,store,do-sql\nepoch 7\n";
    check("and names version 2, the scope and epoch 7", existsSync(marker(g)) && readFileSync(marker(g), "utf8") === want7, existsSync(marker(g)) ? JSON.stringify(readFileSync(marker(g), "utf8")) : "no marker");
    const passesG = () => (logOf(g).match(/sproutd-baseline: \d+ databases snapshotted/g) ?? []).length;
    for (let i = 0; i < 50 && passesG() < 1; i++) await sleep(100);
    const victim = await workerPid(g);
    if (victim) process.kill(victim, "SIGKILL");
    await sleep(700);
    const second = await ask(g, "/persist");
    check("a second worker keeps the marker and runs no second pass", second.status === 200 && existsSync(marker(g)) && passesG() === 1, `${second.status} passes=${passesG()}`);
    await g.stop();
    // A new capture epoch (the operator turned capture off and on): the same state under a host that reads epoch 8.
    const g8 = await start("g8", runtime, conf(8), false, gatedModule);
    hosts.push(g8);
    mkdirSync(join(g8.scratch, "apps/cap"), { recursive: true });
    seed(join(g8.scratch, "apps/cap"));
    writeFileSync(marker(g8), want7);
    store.mode = "auto";
    await sleep(1500); // the second host's own connection to the store and its first lease
    const e1 = await ask(g8, "/persist");
    for (let i = 0; i < 80 && !(existsSync(marker(g8)) && readFileSync(marker(g8), "utf8").includes("epoch 8")); i++) await sleep(100);
    check("under epoch 8 the marker of epoch 7 is removed at the first pass and epoch 8's is written", e1.status === 200 && existsSync(marker(g8)) && readFileSync(marker(g8), "utf8") === want7.replace("epoch 7", "epoch 8"), existsSync(marker(g8)) ? JSON.stringify(readFileSync(marker(g8), "utf8")) : "no marker");
    check("and the log says it removed the stale one", logOf(g8).includes("a marker of another scope or capture epoch removed (epoch 8)"), logOf(g8).split("\n").filter((l) => l.includes("sproutd-baseline")).join(" | "));
    await g8.stop();

    // S12c, N1: a paced app on one resident worker (requests every 250 ms, reap-ms 1000): the pass waits for its slot, then runs at a later call on a handle the worker
    // already holds. The same worker serves all of it.
    store.mode = "auto";
    const nowS = Math.floor(Date.now() / 1000);
    const gp = await start("gp", runtime, ["owner-lock on", `store-gate ${store.path}`, "store-shards 1", `capture-baseline required epoch 9 since ${nowS} spread 6`, "capture-default d1,store,do-sql,gate"], true, gatedModule);
    hosts.push(gp);
    for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100);
    await sleep(1200);
    const wp0 = await ask(gp, "/persist");
    const worker0 = await workerPid(gp);
    let statuses = wp0.status === 200 ? 1 : 0, asked = 1;
    for (let i = 0; i < 80 && !existsSync(marker(gp)); i++) {
      await sleep(250);
      const r = await ask(gp, "/persist");
      asked++;
      if (r.status === 200) statuses++;
    }
    check("a paced app on one worker, handle open: the marker comes after its slot, without any reopen (N1)", existsSync(marker(gp)) && readFileSync(marker(gp), "utf8").includes("epoch 9"), `${asked} requests ${logOf(gp).split("\n").filter((l) => l.includes("sproutd-baseline")).join(" | ")}`);
    check("and the same worker served all of it", (await workerPid(gp)) === worker0 && worker0 !== null && statuses === asked, `worker ${worker0} -> ${await workerPid(gp)}, ${statuses}/${asked} answered`);
    await gp.stop();

    // S12c, N3: a stale marker is gone at the first request even though the app's slot is an hour away.
    const gs = await start("gs", runtime, ["owner-lock on", `store-gate ${store.path}`, "store-shards 1", `capture-baseline required epoch 10 since ${nowS + 3600} spread 60`, "capture-default d1,store,do-sql,gate"], false, gatedModule);
    hosts.push(gs);
    mkdirSync(join(gs.scratch, "apps/cap"), { recursive: true });
    seed(join(gs.scratch, "apps/cap"));
    writeFileSync(marker(gs), want7.replace("epoch 7", "epoch 9"));
    for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100);
    await sleep(1200);
    await ask(gs, "/persist");
    for (let i = 0; i < 30 && existsSync(marker(gs)); i++) await sleep(100);
    check("a stale marker is removed at the first request, before the app's slot (N3)", !existsSync(marker(gs)) && logOf(gs).includes("a marker of another scope or capture epoch removed (epoch 10)"), logOf(gs).split("\n").filter((l) => l.includes("sproutd-baseline")).join(" | "));
    await gs.stop();

    // S12c, N2: with the default cpu-ms (2000), a 100 MiB database (the limit for that cpu-ms is 125 MiB) is snapshotted and the worker is never ended for CPU.
    const bigDb = (state: string, name: string, mib: number) => {
      const db = new Database(join(state, `d1/${name}.sqlite`), { create: true });
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x)");
      db.exec(`INSERT INTO t SELECT randomblob(1000) FROM (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<${mib * 1000}) SELECT i FROM c)`);
      db.close();
    };
    const cpuKills = (h: Host) => (logOf(h) + (existsSync(join(h.scratch, "stderr.log")) ? readFileSync(join(h.scratch, "stderr.log"), "utf8") : "")).split("\n").filter((l) => l.includes("CPU budget")).length;
    const gb = await start("gb", runtime, ["owner-lock on", `store-gate ${store.path}`, "store-shards 1", `capture-baseline required epoch 11 since 0 spread 0`, "capture-default d1,store,do-sql,gate"], false, gatedModule);
    hosts.push(gb);
    mkdirSync(join(gb.scratch, "apps/cap/d1"), { recursive: true });
    seed(join(gb.scratch, "apps/cap"));
    bigDb(join(gb.scratch, "apps/cap"), "Big", 100);
    for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100);
    await sleep(1200);
    let okBig = 0, askedBig = 0;
    for (let i = 0; i < 120 && !existsSync(marker(gb)); i++) {
      const r = await ask(gb, "/persist");
      askedBig++;
      if (r.status === 200) okBig++;
      await sleep(250);
    }
    check("a 100 MiB database: snapshotted, the marker is written, every request answered, no worker ended for CPU (N2)", existsSync(marker(gb)) && okBig === askedBig && cpuKills(gb) === 0 && hasSpool(gb, "d1/Big.sqlite"), `${okBig}/${askedBig} answered, cpu kills ${cpuKills(gb)}, ${logOf(gb).split("\n").filter((l) => l.includes("sproutd-baseline")).join(" | ")}`);
    await gb.stop();
    // The worker is told the app's cpu-ms (a worker's /proc environ shows its exec-time environment, not what the host set after the fork, so the effect is checked): with `limits cap cpu-ms 400`
    // the pass's size limit is 400 * 500 / 8000 = 25 MiB, and a 40 MiB database is skipped with that number in the log.
    const gl = await start("gl", runtime, ["owner-lock on", `store-gate ${store.path}`, "store-shards 1", `capture-baseline required epoch 13 since 0 spread 0`, "capture-default d1,store,do-sql,gate", "limits cap cpu-ms 400"], false, gatedModule);
    hosts.push(gl);
    mkdirSync(join(gl.scratch, "apps/cap/d1"), { recursive: true });
    seed(join(gl.scratch, "apps/cap"));
    bigDb(join(gl.scratch, "apps/cap"), "Mid", 40);
    for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100);
    await sleep(1200);
    await ask(gl, "/persist");
    for (let i = 0; i < 40 && !logOf(gl).includes("over the limit"); i++) await sleep(100);
    check("the worker is told the app's cpu-ms: the size limit is 25 MiB for cpu-ms 400", logOf(gl).includes("Mid.sqlite is") && logOf(gl).includes("over the limit of 26214400"), logOf(gl).split("\n").filter((l) => l.includes("sproutd-baseline")).join(" | "));
    await gl.stop();
    // Over the limit (140 MiB): left to the app's own capture, no marker, no kill, and the app serves.
    const go = await start("go", runtime, ["owner-lock on", `store-gate ${store.path}`, "store-shards 1", `capture-baseline required epoch 12 since 0 spread 0`, "capture-default d1,store,do-sql,gate"], false, gatedModule);
    hosts.push(go);
    mkdirSync(join(go.scratch, "apps/cap/d1"), { recursive: true });
    seed(join(go.scratch, "apps/cap"));
    bigDb(join(go.scratch, "apps/cap"), "Huge", 140);
    for (let i = 0; i < 100 && !store.connected(); i++) await sleep(100);
    await sleep(1200);
    const o1 = await ask(go, "/persist");
    for (let i = 0; i < 40 && !logOf(go).includes("over the limit"); i++) await sleep(100);
    check("a 140 MiB database is over the pass's limit for cpu-ms 2000: skipped, no marker, the app answers, no worker ended for CPU", o1.status === 200 && !existsSync(marker(go)) && logOf(go).includes("Huge.sqlite is") && cpuKills(go) === 0, `${o1.status} ${logOf(go).split("\n").filter((l) => l.includes("sproutd-baseline")).join(" | ")}`);
    await go.stop();
    store.stop();
  } else console.log("SKIP the gated-app section: no GATED_APP.so (the D1 app at compatibility date 2026-11-20 or later)");
} finally {
  for (const h of hosts) await h.stop().catch(() => {});
  if (process.env.SB_SMOKE_KEEP) console.log("kept", work);
  else rmSync(work, { recursive: true, force: true });
}
const failed = checks.filter((c) => !c.ok);
console.log(`capture-baseline-smoke: ${checks.length - failed.length}/${checks.length} passed`);
process.exit(failed.length ? 1 : 0);
