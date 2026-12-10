// Idle reaping (B6) at density, in bun (it replaces test/reap-bench.py): PAYLOAD RESULT.json --count N [--reap-ms 2000] [--active 0.1]
//   [--requests 5000] [--concurrency 32] [--memory-max 1536M] [--path /proof?x=11] [--cold 100]
//
// PAYLOAD is a bench-distinct.ts output (native/, programs.json) or, with --path, any
// dynamic-template payload whose apps answer that path. Phases, one host:
//   boot     every app forked and loaded once (admission), as without reaping
//   reaped   all apps idle past --reap-ms: the cost of N deployed, 0 running
//   active   closed-loop traffic over a fixed random --active fraction; the rest stay reaped
//   cold     --cold sequential first requests to reaped apps, each followed by a warm one
//   storm    one request to every app at once, all of them reaped first
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { get, pool, pct, rng, sample, sleep, type Program, type Row } from "./bench-distinct.ts";

const args = process.argv.slice(2);
const opt = (k: string, d?: string): string | undefined => { const i = args.indexOf(k); return i < 0 ? d : args[i + 1]; };
const payload = resolve(args[0] ?? ""), result = resolve(args[1] ?? "");
const count = Number(opt("--count", "1000")), reapMs = Number(opt("--reap-ms", "2000"));
const active = Number(opt("--active", "0.1")), requests = Number(opt("--requests", "5000")), concurrency = Number(opt("--concurrency", "32"));
const memoryMax = opt("--memory-max", "1536M")!, pathOpt = opt("--path"), coldN = Number(opt("--cold", "100"));
const programs: Program[] = existsSync(join(payload, "programs.json"))
  ? (JSON.parse(readFileSync(join(payload, "programs.json"), "utf8")) as { programs: Program[] }).programs.slice(0, count) : [];
const path = pathOpt ?? "/proof?x=11";
const expected = (i: number): string | null => (pathOpt === undefined ? programs[i]!.expected : null);

// With --path there is no oracle: any non-5xx answer counts (a real app's / may 404 or redirect).
const ok = (i: number, r: { status: number; body: string }): boolean => {
  const want = expected(i);
  return want !== null ? r.status === 200 && r.body === want : r.status > 0 && r.status < 500;
};
const summary = (ms: number[]) => ({ n: ms.length, p50ms: round2(pct(ms, 0.5)), p95ms: round2(pct(ms, 0.95)), p99ms: round2(pct(ms, 0.99)), maxms: round2(Math.max(...ms)) });
const round2 = (v: number) => Math.round(v * 100) / 100;
// n distinct picks in draw order (Python's random.sample).
const pick = (r: () => number, poolSize: number, n: number): number[] => {
  const left = Array.from({ length: poolSize }, (_, i) => i), out: number[] = [];
  for (let i = 0; i < n; i++) out.push(...left.splice(Math.floor(r() * left.length), 1));
  return out;
};

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-reapbench-${process.pid}`);
mkdirSync(join(scratch, "state"), { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(payload, "native", name), join(scratch, name));
for (let i = 0; i < count; i++) {
  symlinkSync(join(payload, "native", `app-${i}.so`), join(scratch, `slot-${i}.so`));
  writeFileSync(join(scratch, `secrets-${i}.env`), ""); // the benchmark layout names secrets-N.env; the fork server (#126) refuses a named secrets file that is not a regular file
}
const unit = `sb-reapbench-${process.pid}`;
try { Bun.spawnSync(["taskset", "-pc", "0", String(process.pid)]); } catch { /* not Linux */ }
const stderrFd = openSync(join(scratch, "stderr.log"), "w");
const proc = Bun.spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", `MemoryMax=${memoryMax}`, "-p", "MemorySwapMax=0",
  "-p", "CPUQuota=100%", "-p", "TasksMax=4096", "-p", "Delegate=yes", "taskset", "-c", "1",
  join(payload, "native", "native-host"), String(count), "0", scratch, "--dynamic-template", "--cgroup", `--reap-ms=${reapMs}`],
{ cwd: join(scratch, "state"), stdin: "ignore", stdout: "pipe", stderr: stderrFd, detached: true });

const row: Row = { count, reapMs, memoryMax, path, "native-host": createHash("sha256").update(readFileSync(join(payload, "native", "native-host"))).digest("hex") };
let port = 0;
const benchGet = (p: string) => get(port, p);
const live = (cgroup: string) => (existsSync(cgroup) ? readdirSync(cgroup).filter((n) => n.startsWith("app-")).length : 0);
const m = (s?: Row): number | string => (s ? Math.round((s.cgroupBytes / 2 ** 20) * 10) / 10 : "None");
try {
  const started = performance.now();
  port = JSON.parse(await new Promise<string>((done, fail) => {
    const reader = proc.stdout!.getReader();
    let buf = "";
    const timer = setTimeout(() => fail(new Error("host did not start: " + readFileSync(join(scratch, "stderr.log"), "utf8").slice(-300))), 20000);
    (async () => {
      for (;;) {
        const { value, done: atEnd } = await reader.read();
        if (atEnd) { clearTimeout(timer); fail(new Error("host exited")); return; }
        buf += new TextDecoder().decode(value);
        const i = buf.indexOf("\n");
        if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); return; }
      }
    })().catch((e) => { clearTimeout(timer); fail(e); });
  })).port as number;
  let cgroup = join("/sys/fs/cgroup", readFileSync(`/proc/${proc.pid}/cgroup`, "utf8").trim().split("::").at(-1)!.replace(/^\//, ""));
  if (cgroup.endsWith("/host")) cgroup = join(cgroup, "..");
  while (live(cgroup) < count) {
    if (performance.now() - started > 120000 || proc.exitCode !== null) throw new Error("boot failed: " + readFileSync(join(scratch, "stderr.log"), "utf8").slice(-500));
    await sleep(100);
  }
  row.bootMs = performance.now() - started;
  row.boot = sample(cgroup);
  const untilReaped = async (limit = 60): Promise<number> => {
    const t = performance.now();
    while (live(cgroup) && performance.now() - t < limit * 1000) await sleep(100);
    await sleep(500);
    return live(cgroup);
  };
  row.reapedLeft = await untilReaped();
  row.reaped = sample(cgroup);
  // Active set: closed loop over a fixed random subset; the rest stay reaped.
  const r = rng(count), hot = pick(r, count, Math.max(1, Math.trunc(count * active)));
  const plan = Array.from({ length: requests }, () => hot[Math.floor(r() * hot.length)]!);
  const one = async (i: number): Promise<{ ok: boolean; ms: number }> => { const q = await benchGet(`/${i}${path}`); return { ok: ok(i, q), ms: q.ms }; };
  let t = performance.now();
  let res = await pool(plan, concurrency, one);
  let elapsed = performance.now() - t;
  row.active = { apps: hot.length, requests: res.length, correct: res.filter((x) => x.ok).length, reqPerSec: Math.round(res.length / (elapsed / 1000)), ...summary(res.map((x) => x.ms)),
    liveAfter: live(cgroup), memory: sample(cgroup) };
  // Cold starts: sequential, each app reaped before its first request.
  row.reapedLeft2 = await untilReaped();
  const cold: number[] = [], warm: number[] = [];
  let bad = 0;
  for (const i of pick(r, count, Math.min(coldN, count))) {
    const c = await benchGet(`/${i}${path}`), w = await benchGet(`/${i}${path}`);
    cold.push(c.ms); warm.push(w.ms);
    if (!(ok(i, c) && ok(i, w))) bad++;
  }
  row.cold = { ...summary(cold), wrong: bad };
  row.warm = summary(warm);
  // Wake storm: every app reaped, then one request each, all at once. Ten apps are
  // woken first and probed throughout at about 100 req/s: what a warm app sees meanwhile.
  row.reapedLeft3 = await untilReaped();
  let order = Array.from({ length: count }, (_, i) => i);
  for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [order[i], order[j]] = [order[j]!, order[i]!]; }
  const warmSet = order.slice(0, 10);
  order = order.slice(10);
  for (const i of warmSet) await one(i);
  const probe: { ok: boolean; ms: number }[] = [];
  let doneProbing = false;
  const prober = (async () => {
    while (!doneProbing) {
      for (const i of warmSet) {
        probe.push(await one(i));
        await sleep(10); // ~100 req/s of background traffic
      }
    }
  })();
  t = performance.now();
  res = await pool(order, 64, one);
  doneProbing = true;
  await prober;
  row.storm = { requests: res.length, correct: res.filter((x) => x.ok).length, wallMs: Math.round(performance.now() - t), ...summary(res.map((x) => x.ms)),
    liveAfter: live(cgroup), memory: sample(cgroup) };
  row.stormWarmProbe = { correct: probe.filter((x) => x.ok).length, ...summary(probe.map((x) => x.ms)) };
  row.hostAlive = proc.exitCode === null;
  row.status = row.hostAlive && row.active.correct === plan.length && bad === 0 && row.storm.correct === order.length
    && row.stormWarmProbe.correct === row.stormWarmProbe.n && !row.reapedLeft ? "passed" : "failed";
} catch (e) {
  row.status = "error";
  row.error = String(e).slice(0, 1000);
} finally {
  row.stderrTail = readFileSync(join(scratch, "stderr.log"), "utf8").slice(-600);
  try { process.kill(-proc.pid!, "SIGTERM"); await Promise.race([proc.exited, sleep(10000)]); } catch { /* gone */ }
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  closeSync(stderrFd);
  rmSync(scratch, { recursive: true, force: true });
}
writeFileSync(result, JSON.stringify(row, null, 1));
console.log(row.status, "boot", m(row.boot), "reaped", m(row.reaped), "active", { apps: row.active?.apps, correct: row.active?.correct, reqPerSec: row.active?.reqPerSec, p50ms: row.active?.p50ms, p99ms: row.active?.p99ms, liveAfter: row.active?.liveAfter }, m(row.active?.memory),
  "cold", row.cold, "warm", row.warm, "storm", { correct: row.storm?.correct, wallMs: row.storm?.wallMs, p50ms: row.storm?.p50ms, p99ms: row.storm?.p99ms, maxms: row.storm?.maxms },
  "warm during storm", row.stormWarmProbe, m(row.storm?.memory), row.error ?? "");
process.exit(row.status === "passed" ? 0 : 1);
