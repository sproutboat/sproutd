// Operations smoke (D-4; docs/operations.md), in bun (it replaces test/ops-smoke.py): RUNTIME_DIR A.so B.so. Linux, cgroup v2, systemd --user.
//
// A.so answers "ok /PATH" (test/fixtures/logs-app.js), B.so answers "ok" and "slept" on /sleep?n=MS (test/fixtures/limits-app.js). Runs `native-host serve` and
// checks SIGHUP applies the config's changes and leaves an admin-deployed app alone; an invalid config changes nothing; a restart comes back to the same apps with
// config lines changed while it was down winning; a restart overlapped on the same port (SO_REUSEPORT) under steady traffic (handover, drain); and a second SIGTERM
// exits at once.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";

const runtime = resolve(process.argv[2] ?? ""), modA = resolve(process.argv[3] ?? ""), modB = resolve(process.argv[4] ?? "");
if (!existsSync(join(runtime, "native-host")) || !existsSync(modA) || !existsSync(modB)) {
  console.error("usage: bun test/ops-smoke.ts RUNTIME_DIR A.so B.so (RUNTIME_DIR with native-host, module-a.so, libsprout-native.so)");
  process.exit(2);
}
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok, detail: d.slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : d.slice(0, 300));
};
// Pages of PATH in the page cache (mincore on a shared read-only mapping); -1 when it cannot be read.
const residentPages = (path: string): number => {
  try {
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const libc = dlopen("libc.so.6", {
      open: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 }, close: { args: [FFIType.i32], returns: FFIType.i32 },
      mmap: { args: [FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i64], returns: FFIType.ptr },
      munmap: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 }, mincore: { args: [FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    }).symbols;
    const size = require("node:fs").statSync(path).size, fd = libc.open(ptr(Buffer.from(path + "\0")), 0);
    if (fd < 0 || size === 0) return -1;
    const map = libc.mmap(null, BigInt(size), 1, 1, fd, 0n);
    if (!map || Number(map) > 2 ** 62) { libc.close(fd); return -1; }  // MAP_FAILED is -1 (2^64 - 1 as a number)
    const pages = Math.ceil(size / 4096), vec = new Uint8Array(pages);
    const rc = libc.mincore(map, BigInt(size), ptr(vec));
    libc.munmap(map, BigInt(size)); libc.close(fd);
    return rc === 0 ? vec.reduce((n, b) => n + (b & 1), 0) : -1;
  } catch { return -1; }
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-ops-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
const conf = join(scratch, "sproutd.conf");
const writeConf = (portLine: string, apps: string[]) => writeFileSync(conf,
  [`runtime ${scratch}`, "state apps", portLine, "cgroup on", "admin admin.sock", "reap-ms 5000", "drain-ms 10000", "versions-keep 2", ...apps, ""].join("\n"));

let port = 0;
const get = (host: string, path = "/x", timeout = 10000) => new Promise<{ status: number; body: string }>((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, path, headers: { Host: `${host}:${port}` }, timeout }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout" }); });
  req.end();
});
const admin = (...lines: string[]) => new Promise<string>((resolve, reject) => {
  const s = net.connect(join(scratch, "admin.sock")); let buf = "";
  s.on("connect", () => { s.write(lines.map((l) => l + "\n").join("")); s.end(); });
  s.on("data", (d) => { buf += d.toString(); });
  s.on("end", () => resolve(buf.trim())); s.on("error", reject);
});
const waitFor = async (cond: () => Promise<boolean> | boolean, limit = 5000) => {
  const end = Date.now() + limit;
  while (Date.now() < end) { if (await cond()) return true; await sleep(100); }
  return await cond();
};
const units: string[] = [];
const procs: ChildProcess[] = [];
const stderrs: Record<string, () => string> = {};
const start = (name: string) => new Promise<{ proc: ChildProcess; port: number }>((done, fail) => {
  const unit = `sb-ops-${process.pid}-${name}`; units.push(unit);
  const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
    join(runtime, "native-host"), "serve", conf], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
  procs.push(proc);
  let stderr = "";
  proc.stderr!.on("data", (d: Buffer) => { stderr += d.toString(); });
  stderrs[name] = () => stderr;
  let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderr.slice(-300))), 15000);
  proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done({ proc, port: JSON.parse(buf.slice(0, i)).port as number }); } });
  proc.on("error", fail);
});
const exited = (proc: ChildProcess, limitMs: number) => new Promise<boolean>((resolve) => {
  if (proc.exitCode !== null || proc.signalCode !== null) return resolve(true);
  const timer = setTimeout(() => { proc.removeListener("exit", onExit); resolve(false); }, limitMs);
  const onExit = () => { clearTimeout(timer); resolve(true); };
  proc.once("exit", onExit);
});
const freePort = () => new Promise<number>((resolve) => {
  const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const a = s.address() as net.AddressInfo; s.close(() => resolve(a.port)); });
});

let one: ChildProcess | null = null;
let two: ChildProcess | null = null;
let stopLoad = false;
try {
  const free = await freePort();
  writeConf(`port ${free}`, [`app a ${modA}`, "host a a.localhost", `app b ${modB}`, "host b b.localhost"]);
  const first = await start("one"); one = first.proc; port = first.port;
  const bootA = await get("a.localhost"), bootB = await get("b.localhost");
  check("boot apps serve", bootA.status === 200 && bootA.body === "ok /x" && bootB.status === 200 && bootB.body === "ok", `${bootA.status} ${bootA.body} | ${bootB.status} ${bootB.body}`);
  const out = await admin(`deploy c ${modB}`, "host c c.localhost");
  const cServe = await get("c.localhost");
  check("an admin-deployed app serves", out === "ok deployed c\nok" && cServe.status === 200 && cServe.body === "ok", out);
  // SIGHUP: b gets A's module, d is added, a is dropped; c is the admin's.
  writeConf(`port ${port}`, [`app b ${modA}`, "host b b.localhost", `app d ${modA}`, "host d d.localhost"]);
  process.kill(first.proc.pid!, "SIGHUP");
  check("SIGHUP swaps a changed module", await waitFor(async () => (await get("b.localhost")).status === 200 && (await get("b.localhost")).body === "ok /x"), JSON.stringify(await get("b.localhost")));
  check("SIGHUP adds a new app with its hosts", await waitFor(async () => (await get("d.localhost")).status === 200 && (await get("d.localhost")).body === "ok /x"), JSON.stringify(await get("d.localhost")));
  check("SIGHUP removes an app the config dropped", await waitFor(async () => (await get("a.localhost")).status === 404), JSON.stringify(await get("a.localhost")));
  const cAfter = await get("c.localhost");
  check("SIGHUP leaves the admin's app alone", cAfter.status === 200 && cAfter.body === "ok", JSON.stringify(cAfter));
  const saved = readFileSync(conf, "utf8"); writeFileSync(conf, saved + "frobnicate\n"); process.kill(first.proc.pid!, "SIGHUP"); await sleep(500); writeFileSync(conf, saved);
  const stderr1 = stderrs["one"]();
  const bOk = await get("b.localhost"), dOk = await get("d.localhost");
  check("an invalid config changes nothing", stderr1.includes("is invalid; nothing changed") && bOk.status === 200 && bOk.body === "ok /x" && dOk.status === 200 && dOk.body === "ok /x", stderr1.slice(-300));
  const listing = await admin("list");
  const statePath = join(scratch, "apps", ".sproutd", "apps");
  const state = existsSync(statePath) ? readFileSync(statePath, "utf8") : "";
  check("the apps are kept in STATE/.sproutd/apps", ["b", "c", "d"].every((i) => state.includes(`app ${i} `)) && !state.includes("app a ") && state.includes("host c c.localhost"), state.slice(0, 300));

  // P3: versions and rollback on app v. A copy of A with a byte appended is a third version.
  writeFileSync(join(scratch, "a2.so"), Buffer.concat([readFileSync(modA), Buffer.from([0])]));
  const modA2 = join(scratch, "a2.so");
  const versions = async () => JSON.parse((await admin("versions v")).slice(3)) as { id: string; active: boolean; percent: number }[];
  await admin(`deploy v ${modB}`, "host v v.localhost"); const vB = (await versions())[0].id;
  await admin(`deploy v ${modA}`); const vA = (await versions())[0].id;
  const vs1 = await versions();
  check("each deploy is a stored version, newest active", vs1.map((v) => v.id).join() === [vA, vB].join() && vs1.map((v) => v.active).join() === [true, false].join() && (await get("v.localhost")).status === 200 && (await get("v.localhost")).body === "ok /x", JSON.stringify(vs1));
  const listAfter = await admin("list");
  check("the worker loads the store's copy", listAfter.includes(`/apps/v.versions/${vA}.so`), listAfter.replace(/\n/g, " | "));
  const rb = await admin("rollback v");
  check("rollback goes to the previous version, blue/green", rb === `ok rolled back v to ${vB}` && (await get("v.localhost")).status === 200 && (await get("v.localhost")).body === "ok" && (await versions())[1].active, rb);
  const rb2 = await admin(`rollback v ${vA}`, "rollback v nope");
  check("rollback to a named version; an unknown one is refused", rb2 === `ok rolled back v to ${vA}\nerror unknown version nope` && (await get("v.localhost")).status === 200 && (await get("v.localhost")).body === "ok /x", rb2);
  // P3 gradual deploy: 30% to B's version while A is active.
  const sp = await admin(`split v ${vB} 30`);
  const answers: { status: number; body: string }[] = [];
  for (let i = 0; i < 400; i++) answers.push(await get("v.localhost"));
  const share = answers.filter((a) => a.status === 200 && a.body === "ok").length / answers.length;
  const vs2 = await versions();
  const pctMap = (vs: { id: string; percent: number }[]) => Object.fromEntries(vs.map((v) => [v.id, v.percent]));
  const sameSplit = (a: Record<string, number>, b: Record<string, number>) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
  check("split sends about its percentage to the other version", sp === `ok split v ${vB} 30` && answers.every((a) => (a.status === 200 && (a.body === "ok" || a.body === "ok /x"))) && share > 0.2 && share < 0.4
    && sameSplit(pctMap(vs2), { [vA]: 70, [vB]: 30 }), `${sp}; ${share.toFixed(2)} to ${vB}; ${JSON.stringify(vs2)}`);
  const keyed = (key: string) => new Promise<string>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/x", headers: { Host: `v.localhost:${port}`, "Cloudflare-Workers-Version-Key": key }, timeout: 10000 }, (res) => {
      let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve(b));
    });
    req.on("error", () => resolve("")); req.end();
  });
  const pinned: Set<string>[] = [];
  for (let k = 0; k < 20; k++) { const s = new Set<string>(); for (let i = 0; i < 10; i++) s.add(await keyed(`user-${k}`)); pinned.push(s); }
  const union = new Set<string>(); pinned.forEach((s) => s.forEach((v) => union.add(v)));
  check("Cloudflare-Workers-Version-Key keeps a client on one version", pinned.every((p) => p.size === 1) && union.size === 2, JSON.stringify(pinned.map((p) => [...p])));
  const sp2 = await admin(`split v ${vA} 10`, "split v off"); await sleep(500);
  const answers2: { status: number; body: string }[] = [];
  for (let i = 0; i < 50; i++) answers2.push(await get("v.localhost"));
  check("split off sends everything back; the active version cannot be its own canary", sp2 === `error ${vA} is the active version\nok split v off` && answers2.every((a) => a.status === 200 && a.body === "ok /x"), sp2);
  await admin(`deploy v ${modA2}`); const listed = (await versions()).map((v) => v.id);
  check("versions-keep 2 prunes the oldest version and its module", listed.length === 2 && !listed.includes(vB) && !existsSync(join(scratch, "apps", "v.versions", `${vB}.so`)) && (await get("v.localhost")).status === 200 && (await get("v.localhost")).body === "ok /x", JSON.stringify(listed));
  const rb3 = await admin(`rollback v ${vB}`);
  check("a pruned version is gone", rb3 === `error unknown version ${vB}`, rb3);
  const rb4 = await admin(`rollback v ${vA}`);
  const vActive = vA;
  check("rolled back before the restart", rb4 === `ok rolled back v to ${vA}`, rb4);
  const vA2 = (await versions()).find((v) => v.id !== vA)!.id;
  const sp3 = await admin(`split v ${vA2} 25`);
  check("a split to start the restart with", sp3 === `ok split v ${vA2} 25`, sp3);

  // Restart, overlapped on the same port: the new daemon boots lazily, the old one drains. While down, the config gives d a second host.
  writeConf(`port ${port}`, [`app b ${modA}`, "host b b.localhost", `app d ${modA}`, "host d d.localhost", "host d d2.localhost", "boot lazy"]);
  const traffic: { status: number; body: string }[] = [];
  const load = async (host: string) => { while (!stopLoad) traffic.push(await get(host, "/x", 15000)); };
  const loaders = ["b.localhost", "c.localhost", "d.localhost"].map((h) => load(h));
  await sleep(500);
  const sleeper = get("c.localhost", "/sleep?n=2000", 15000); await sleep(300);
  const second = await start("two"); two = second.proc; const port2 = second.port;
  const t0 = performance.now(); process.kill(first.proc.pid!, "SIGTERM");
  const slowRes = await sleeper;
  const oldGone = await exited(first.proc, 12000); const drain = performance.now() - t0;
  await sleep(500); stopLoad = true; await Promise.all(loaders);
  const bad = traffic.filter((t) => t.status !== 200);
  check("the new daemon binds the same port", port2 === port, String(port2));
  const twoLog = stderrs["two"](); const oneLog = stderrs["one"]();
  check("the new daemon takes the old one's listening sockets, so none of its queued connections is reset", twoLog.includes("handover: took") && oneLog.includes("handover:") && oneLog.includes("passed"), twoLog.slice(0, 200));
  check("a request in flight at SIGTERM finishes on the draining daemon", slowRes.status === 200 && slowRes.body === "slept", JSON.stringify(slowRes));
  check("the old daemon exits once drained", oldGone && drain < 8000, `${(drain / 1000).toFixed(1)} s`);
  check("no request fails across the restart", traffic.length > 50 && bad.length === 0, `${traffic.length - bad.length}/${traffic.length} answered; failures ${JSON.stringify(bad.slice(0, 5))}`);
  const listAfter2 = await admin("list");
  const cR = await get("c.localhost"), bR = await get("b.localhost"), aR = await get("a.localhost");
  check("after the restart the same apps serve, the admin one included", cR.status === 200 && cR.body === "ok" && bR.status === 200 && bR.body === "ok /x" && aR.status === 404, listAfter2.replace(/\n/g, " | "));
  const d2 = await get("d2.localhost");
  check("a config change made while it was down wins", d2.status === 200 && d2.body === "ok /x", JSON.stringify(d2));
  const vs3 = await versions();
  check("the restart keeps the rolled-back version and the history", (await get("v.localhost")).status === 200 && (await get("v.localhost")).body === "ok /x" && vs3.find((v) => v.id === vActive)?.active === true && vs3.length === 2, JSON.stringify(vs3));
  check("the restart keeps the split", sameSplit(pctMap(vs3), { [vA]: 75, [vA2]: 25 }), JSON.stringify(vs3));
  // The page cache holds one copy of the version that runs, not one of every stored version. `native-host stage` writes versions no worker maps: staging a second one drops
  // the first from the cache (none of its pages may stay) and keeps the one just stored (it is the one that would run).
  // Skipped where the page cache cannot be read (no mincore through bun:ffi) or may not be a plain file cache: only ext4, xfs and btrfs run it.
  {
    const fsType = Bun.spawnSync(["stat", "-f", "-c", "%T", scratch]).stdout.toString().trim();
    const stage = (name: string, fill: number) => {
      const mod = join(scratch, name); writeFileSync(mod, Buffer.concat([readFileSync(modA), Buffer.alloc(300000, fill)]));
      const r = Bun.spawnSync([join(runtime, "native-host"), "stage", join(scratch, "apps"), "v", mod, "deadbeef"]);
      return { id: r.stdout.toString().match(/ok staged (\w+) /)?.[1] ?? "", err: r.stderr.toString() };
    };
    const first = stage("stage1.so", 7), second = stage("stage2.so", 9);
    const pagesOf = (id: string) => residentPages(join(scratch, "apps", "v.versions", `${id}.so`));
    const total = Math.ceil((300000 + readFileSync(modA).length) / 4096);
    const [old, fresh] = first.id && second.id ? [pagesOf(first.id), pagesOf(second.id)] : [-1, -1];
    if (!first.id || !second.id) check("a stored module is dropped from the page cache", false, first.err + second.err);
    else if (old < 0 || fresh < 0 || !["ext2/ext3", "ext4", "xfs", "btrfs"].includes(fsType)) console.log(`SKIP a stored module is dropped from the page cache (mincore ${old < 0 ? "unavailable" : "ok"}, fs ${fsType})`);
    else check("a stored module is dropped from the page cache, the newest is kept", old === 0 && fresh > 0, `older ${old}, newest ${fresh} of ${total} pages resident, fs ${fsType}`);
  }
  const purge = await admin("remove v", "purge v");
  check("purge deletes the stored versions", purge === "ok removed v\nok purged v" && !existsSync(join(scratch, "apps", "v.versions")), purge);

  // Two SIGTERMs: the second exits without waiting for the request in flight.
  const sleeper2 = get("c.localhost", "/sleep?n=5000", 15000); await sleep(500);
  const t1 = performance.now(); process.kill(second.proc.pid!, "SIGTERM"); await sleep(200); process.kill(second.proc.pid!, "SIGTERM");
  check("a second SIGTERM exits at once", (await exited(second.proc, 3000)) && performance.now() - t1 < 2000, `${((performance.now() - t1) / 1000).toFixed(1)} s`);
  await sleeper2;
} finally {
  stopLoad = true;
  for (const unit of units) Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  for (const p of procs) { try { process.kill(-p.pid!, "SIGKILL"); } catch {} }
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ checks, passed, total: checks.length }));
process.exit(0); // the original ops-smoke.py always exits 0; the qualification run reads passed/total from the last line
