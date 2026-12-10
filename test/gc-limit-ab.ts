// A/B of collector pacing under a memory limit: the same app, the same load, two generations, interleaved. Linux, cgroup v2, systemd --user.
//   bun test/gc-limit-ab.ts APP.so BASE_RUNTIME:CAND_RUNTIME [--profile small|live|burst] [--concurrency 8] [--seconds 10] [--rounds 3] [--memory-mb 32] [--arms base,cand]
// The app is test/fixtures/gc-ab-app built against each arm's generation (one .so per arm: APP.so is the pattern, ARM names are
// substituted: "gc-ab-{arm}.so"). A closed loop of CONCURRENCY clients for SECONDS after a warm-up of 200 requests, reporting requests per
// second, latency percentiles, the worker cgroup's sampled peak and the scope's oom_kill. Each trial gets its own capped host scope.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const profile = opt("--profile", "small"), concurrency = Number(opt("--concurrency", "8")), seconds = Number(opt("--seconds", "10")), rounds = Number(opt("--rounds", "3"));
const memoryMb = Number(opt("--memory-mb", "32")), armNames = opt("--arms", "base,cand").split(",");
const [appPattern, runtimes] = args;
if (!appPattern || !runtimes) { console.error("usage: bun test/gc-limit-ab.ts APP-{arm}.so BASE_RUNTIME,CAND_RUNTIME [options]"); process.exit(2); }
const runtimeOf: Record<string, string> = Object.fromEntries(runtimes.split(",").map((r, i) => [armNames[i], resolve(r)]));
const scratchRoot = join(process.env.TMPDIR ?? "/tmp", `sb-gcab-${process.pid}`);
mkdirSync(scratchRoot, { recursive: true });
const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
const send = (port: number, method: string, path: string, body?: Buffer) => new Promise<{ status: number; ms: number }>((done) => {
  const t = performance.now();
  const req = http.request({ host: "127.0.0.1", port, method, path, agent, headers: { Host: `gcab.localhost:${port}`, ...(body ? { "content-length": String(body.length), "content-type": "application/octet-stream" } : {}) } }, (res) => {
    res.resume().on("end", () => done({ status: res.statusCode ?? 0, ms: performance.now() - t }));
  });
  req.setTimeout(30000, () => req.destroy(new Error("timeout")));
  req.on("error", () => done({ status: 0, ms: performance.now() - t }));
  req.end(body);
});
const events = (dir: string) => Object.fromEntries(readFileSync(join(dir, "memory.events"), "utf8").trim().split("\n").map((l) => { const [k, v] = l.split(" "); return [k, Number(v)]; }));
const workerGroups = (root: string) => readdirSync(root).filter((n) => /^app-0-\d+$/.test(n));

async function trial(arm: string, round: number) {
  const dir = join(scratchRoot, `${arm}-${round}`); mkdirSync(dir, { recursive: true });
  const runtime = runtimeOf[arm], app = resolve(appPattern.replace("{arm}", arm));
  for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, f), join(dir, f));
  writeFileSync(join(dir, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", `app gcab ${app}`, "host gcab gcab.localhost", ...(memoryMb === 32 ? [] : [`limits gcab memory-mb ${memoryMb}`]), ""].join("\n"));
  const unit = `sb-gcab-${process.pid}-${arm}-${round}`;
  const host = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(dir, "sproutd.conf")],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let result: Record<string, unknown> = { arm, round, error: "did not start" };
  try {
    const first = await new Promise<string>((done) => { host.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
    const port = JSON.parse(first.split("\n")[0]).port as number;
    let root = join("/sys/fs/cgroup", readFileSync(`/proc/${host.pid}/cgroup`, "utf8").trim().split("::").pop()!.replace(/^\//, ""));
    if (root.endsWith("/host")) root = root.slice(0, -5);
    const [method, path, body] = profile === "burst" ? ["POST", "/burst", Buffer.alloc(1 << 20, 7)] as const : ["GET", `/${profile}`, undefined] as const;
    for (let i = 0; i < 200; i++) await send(port, method, path, body);
    let peak = 0;
    const sampler = setInterval(() => { for (const g of workerGroups(root)) { try { peak = Math.max(peak, Number(readFileSync(join(root, g, "memory.current"), "utf8"))); } catch { /* the worker was reaped */ } } }, 20);
    const lat: number[] = []; let bad = 0; const end = performance.now() + seconds * 1000;
    await Promise.all(Array.from({ length: concurrency }, async () => { while (performance.now() < end) { const r = await send(port, method, path, body); if (r.status === 200) lat.push(r.ms); else bad++; } }));
    clearInterval(sampler);
    lat.sort((a, b) => a - b);
    const q = (p: number) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))] ?? NaN;
    result = { arm, round, reqPerSec: Math.round(lat.length / seconds), p50: +q(0.5).toFixed(2), p95: +q(0.95).toFixed(2), p99: +q(0.99).toFixed(2), failed: bad, peakMiB: +(peak / 1048576).toFixed(1), oom_kill: events(root).oom_kill ?? 0 };
  } catch (e) { result = { arm, round, error: String(e).slice(0, 200) }; }
  spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });
  return result;
}
const rows: Record<string, unknown>[] = [];
try {
  for (let r = 1; r <= rounds; r++) for (const arm of armNames) { const row = await trial(arm, r); rows.push(row); console.log(JSON.stringify({ profile, concurrency, memoryMb, ...row })); }
} finally { agent.destroy(); rmSync(scratchRoot, { recursive: true, force: true }); }
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
for (const arm of armNames) {
  const mine = rows.filter((x) => x.arm === arm && !x.error) as { reqPerSec: number; p50: number; p95: number; p99: number; peakMiB: number; oom_kill: number }[];
  if (mine.length) console.log(`${profile} c${concurrency} ${arm}: median req/s ${median(mine.map((x) => x.reqPerSec))} p50 ${median(mine.map((x) => x.p50))} p95 ${median(mine.map((x) => x.p95))} p99 ${median(mine.map((x) => x.p99))} ms, peak ${median(mine.map((x) => x.peakMiB))} MiB, oom_kill total ${mine.reduce((n, x) => n + x.oom_kill, 0)}`);
}
process.exit(0);
