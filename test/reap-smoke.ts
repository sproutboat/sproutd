// Idle reaping (B6) smoke, in bun (it replaces test/reap-smoke.ts): PAYLOAD N REAP_MS. Linux, cgroup v2, systemd --user.
//
// A reaped app must come back on its next request as a fresh worker from the template, with its state directory, the same per-worker limits and OS
// boundary, and no request lost at the reap boundary or in a wake storm.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const payload = resolve(process.argv[2] ?? ""), count = parseInt(process.argv[3] ?? "", 10), reapMs = parseInt(process.argv[4] ?? "", 10);
if (!existsSync(join(payload, "programs.json")) || !Number.isFinite(count) || !Number.isFinite(reapMs)) {
  console.error("usage: bun test/reap-smoke.ts PAYLOAD N REAP_MS (PAYLOAD with programs.json and native/{native-host,module-a.so,libsprout-native.so,app-N.so})");
  process.exit(2);
}
type Program = { expected: string };
const programs: Program[] = (JSON.parse(readFileSync(join(payload, "programs.json"), "utf8")) as { programs: Program[] }).programs.slice(0, count);
const checks: { check: string; ok: boolean; detail: unknown }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok, detail });
  console.log(ok ? "PASS" : "FAIL", name, detail);
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// A small seeded PRNG, so the boundary requests and the wake storm are the same on every run.
const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-reap-${process.pid}`);
mkdirSync(join(scratch, "state"), { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(payload, "native", name), join(scratch, name));
for (let i = 0; i < count; i++) {
  symlinkSync(join(payload, "native", `app-${i}.so`), join(scratch, `slot-${i}.so`));
  writeFileSync(join(scratch, `secrets-${i}.env`), ""); // the fork server (#126) refuses a named secrets file that is not a regular file, and names secrets-N.env for every slot
}
const unit = `sb-reap-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", "-p", "Delegate=yes",
  join(payload, "native", "native-host"), String(count), "0", scratch, "--dynamic-template", "--cgroup", `--reap-ms=${reapMs}`],
  { cwd: join(scratch, "state"), stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderrLog = "";
proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); });

let port = 0;
const get = (path: string, method = "GET") => new Promise<{ status: number; body: string; ms: number }>((resolve) => {
  const t0 = performance.now();
  const req = http.request({ host: "127.0.0.1", port, path, method, timeout: 10000 }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, ms: performance.now() - t0 }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message, ms: performance.now() - t0 }));
  req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout", ms: performance.now() - t0 }); });
  req.end();
});
// At most `limit` requests at once.
const pool = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const out = new Array<R>(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
};

try {
  const first: string = await new Promise((done, fail) => {
    let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderrLog.slice(-300))), 20000);
    proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
    proc.on("error", fail); proc.on("exit", (c) => { clearTimeout(timer); fail(new Error("host exited " + c)); });
  });
  port = JSON.parse(first).port as number;
  const cgroupPath = readFileSync(`/proc/${proc.pid}/cgroup`, "utf8").trim().split("::")[1].replace(/^\//, "");
  let root = join("/sys/fs/cgroup", cgroupPath);
  if (root.endsWith("/host")) root = join(root, "..");
  const groups = (i: number) => (existsSync(root) ? readdirSync(root).filter((n) => n.startsWith(`app-${i}-`)).sort() : []);
  const wait = reapMs / 1000 + 0.5; // the reaper polls every 100 ms

  const p0 = programs[0];
  const firstReq = await get("/0/proof?x=11");
  check("first request", firstReq.status === 200 && firstReq.body === p0.expected, `${firstReq.status} ${firstReq.body}`);
  const store = await get("/0/runtime-store?value=persist");
  check("store write", store.status === 200 && store.body === "persist", `${store.status} ${store.body}`);
  const before = groups(0);
  await sleep(wait * 1000);
  check("idle apps reaped", Array.from({ length: count }, (_, i) => groups(i)).every((g) => g.length === 0), JSON.stringify(Array.from({ length: count }, (_, i) => groups(i))));
  const hostOnly = parseInt(readFileSync(join(root, "memory.current"), "utf8"), 10);
  check("memory with every app reaped", true, `${hostOnly >> 10} KiB scope`);
  const woken = await get("/0/runtime-store");
  check("woken app keeps its state directory", woken.status === 200 && woken.body === "persist", `${woken.status} ${JSON.stringify(woken.body)} ${woken.ms.toFixed(1)} ms`);
  const after = groups(0);
  check("fresh worker cgroup", after.length === 1 && JSON.stringify(after) !== JSON.stringify(before), `${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  if (after.length) {
    const g = join(root, after[0]);
    const pid = readFileSync(join(g, "cgroup.procs"), "utf8").trim().split(/\s+/)[0];
    const statusText = readFileSync(`/proc/${pid}/status`, "utf8");
    const field = (k: string) => statusText.split("\n").find((l) => l.startsWith(k + ":"))!.split(/\s+/)[1];
    const memoryMax = readFileSync(join(g, "memory.max"), "utf8").trim(), pidsMax = readFileSync(join(g, "pids.max"), "utf8").trim();
    const swapMax = readFileSync(join(g, "memory.swap.max"), "utf8").trim();
    check("woken worker limits", memoryMax === "33554432" && pidsMax === "15" && swapMax === "0", `memory.max ${memoryMax} pids.max ${pidsMax}`);
    const oomAdj = readFileSync(`/proc/${pid}/oom_score_adj`, "utf8").trim();
    check("woken worker boundary", field("Seccomp") === "2" && field("NoNewPrivs") === "1" && oomAdj === "1000", `Seccomp ${field("Seccomp")} NoNewPrivs ${field("NoNewPrivs")} oom_score_adj ${oomAdj}`);
    const init = await get("/0/runtime-init");
    check("woken worker initialised once", init.status === 200 && init.body === "1", `${init.status} ${init.body}`);
  }
  // Requests timed around the reap deadline: each lands just before or just after the reap.
  const r6 = rng(6), results: { status: number; body: string; ms: number }[] = [];
  for (let i = 0; i < 60; i++) {
    await sleep(((reapMs * 0.8 + r6() * (reapMs * 1.3 - reapMs * 0.8)) | 0));
    results.push(await get("/1/proof?x=11"));
  }
  const good = results.filter((r) => r.status === 200 && r.body === programs[1].expected).length;
  check("requests at the reap boundary", good === 60, `${good}/60`);
  // Wake storm: every app asleep, then all at once, several requests each.
  await sleep(wait * 1000);
  const asleep = Array.from({ length: count }, (_, i) => groups(i)).every((g) => g.length === 0);
  const plan: number[] = [];
  for (let i = 0; i < count; i++) for (let j = 0; j < 4; j++) plan.push(i);
  const r7 = rng(7);
  for (let i = plan.length - 1; i > 0; i--) { const j = (r7() * (i + 1)) | 0; [plan[i], plan[j]] = [plan[j], plan[i]]; }
  const storm = await pool(plan, Math.min(64, plan.length), async (i) => ({ i, r: await get(`/${i}/proof?x=11`) }));
  const stormGood = storm.filter(({ i, r }) => r.status === 200 && r.body === programs[i].expected).length;
  check("wake storm", asleep && stormGood === plan.length, `${stormGood}/${plan.length}, max ${Math.max(...storm.map((s) => s.r.ms)).toFixed(1)} ms`);
  // Cold versus warm first-request latency on one app.
  const cold: number[] = [], warm: number[] = [];
  for (let i = 0; i < 20; i++) { await sleep(wait * 1000); cold.push((await get("/2/proof?x=11")).ms); warm.push((await get("/2/proof?x=11")).ms); }
  cold.sort((a, b) => a - b); warm.sort((a, b) => a - b);
  check("cold start latency", true, `cold median ${cold[10].toFixed(2)} ms max ${cold[cold.length - 1].toFixed(2)}; warm median ${warm[10].toFixed(2)} ms`);
  // Redeploy (the spike endpoint serves app 0) while reaped, while awake, and under traffic.
  await sleep(wait * 1000);
  const r1 = await get("/__spike/redeploy/0", "POST"); const a0 = await get("/0/proof?x=11");
  check("redeploy a reaped app", r1.status === 200 && r1.body === "replaced" && a0.status === 200 && a0.body === p0.expected, `${r1.status} ${r1.body} then ${a0.status} ${a0.body}`);
  const r2 = await get("/__spike/redeploy/0", "POST"); const a1 = await get("/0/runtime-init");
  check("redeploy an awake app", r2.status === 200 && r2.body === "replaced" && a1.status === 200 && a1.body === "1", `${r2.status} ${r2.body} then init ${a1.status} ${a1.body}`);
  const trafficP = Promise.all(Array.from({ length: 40 }, () => get("/0/proof?x=11")));
  const deploysP = Promise.all(Array.from({ length: 4 }, () => get("/__spike/redeploy/0", "POST")));
  const [traffic, deploys] = await Promise.all([trafficP, deploysP]);
  check("redeploy under traffic", traffic.every((t) => t.status === 200 && t.body === p0.expected) && deploys.every((d) => (d.status === 200 && d.body === "replaced") || (d.status === 409 && d.body === "app busy")),
    `${traffic.filter((t) => t.status === 200 && t.body === p0.expected).length}/40 ok, deploys ${JSON.stringify(deploys.map((d) => d.status))}`);
  await sleep(wait * 1000);
  const left = existsSync(root) ? readdirSync(root).filter((n) => n.startsWith("app-")) : [];
  check("no cgroup left after reaping", left.length === 0, JSON.stringify(left));
  check("host alive", proc.exitCode === null, stderrLog.slice(-300));
} finally {
  try { process.kill(-proc.pid!, "SIGTERM"); } catch {}
  await new Promise<void>((done) => { if (proc.exitCode !== null) return done(); const t = setTimeout(done, 10000); proc.on("exit", () => { clearTimeout(t); done(); }); });
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  rmSync(scratch, { recursive: true, force: true });
}
console.log(JSON.stringify({ count, reapMs, checks }));
process.exit(checks.length > 0 && checks.every((c) => c.ok) ? 0 : 1);
