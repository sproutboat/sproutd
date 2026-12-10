// Better Auth's scrypt (N 16384, r 16, p 1: 32 MiB of table plainly) must survive a worker at the default 32 MiB, and its table must stay near 8 MiB.
//   bun test/scrypt-memory-smoke.ts RUNTIME_DIR COMPAT2_APP.so [--hashes 5] [--memory-mb 32] [--route /scrypt-ba]
// Linux, cgroup v2, systemd --user. COMPAT2_APP.so is test/fixtures/compat2-app compiled for the generation. One app with `cgroup on`, then HASHES requests to
// /scrypt-ba one after the other: each must answer node:crypto's bytes, the worker's cgroup must show oom_kill 0 and no restart. Prints the worker's peak memory (sampled
// memory.current, and memory.peak where the kernel has it) above its idle value, and the CPU time per hash (cpu.stat usage_usec of the worker's cgroup).
import { spawn, spawnSync } from "node:child_process";
import { scryptSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => { const i = args.indexOf(name); return i < 0 ? fallback : String(args.splice(i, 2)[1]); };
const hashes = Number(option("--hashes", "5")), memoryMb = Number(option("--memory-mb", "32")), route = option("--route", "/scrypt-ba?count=1");
const [runtimeArg, moduleArg] = args;
if (!runtimeArg || !moduleArg) { console.error("usage: bun test/scrypt-memory-smoke.ts RUNTIME_DIR COMPAT2_APP.so [--hashes N] [--memory-mb N] [--route PATH]"); process.exit(2); }
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok, detail: detail.slice(0, 300) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); };

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-scrypt-mem-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", `app s ${module}`, "host s s.localhost", ...(memoryMb === 32 ? [] : [`limits s memory-mb ${memoryMb}`]), ""].join("\n"));
const unit = `sb-scrypt-mem-${process.pid}`;
const host = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderr = "";
host.stderr!.on("data", (d) => { stderr += d; });
const send = (port: number, path: string) => new Promise<{ status: number; text: string }>((done) => {
  const req = http.request({ host: "127.0.0.1", port, method: "GET", path, headers: { Host: `s.localhost:${port}` } }, (res) => {
    const parts: Buffer[] = [];
    res.on("data", (c) => parts.push(c)).on("end", () => done({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString() }));
  });
  req.setTimeout(60000, () => req.destroy(new Error("timeout")));
  req.on("error", (e) => done({ status: 0, text: String(e) }));
  req.end();
});
const num = (file: string) => { try { return Number(readFileSync(file, "utf8").trim()); } catch { return NaN; } };
const events = (dir: string) => Object.fromEntries(readFileSync(join(dir, "memory.events"), "utf8").trim().split("\n").map((l) => { const [k, v] = l.split(" "); return [k, Number(v)]; }));
const cpuUs = (dir: string) => { try { return Number(/usage_usec (\d+)/.exec(readFileSync(join(dir, "cpu.stat"), "utf8"))?.[1] ?? NaN); } catch { return NaN; } };  // NaN: the worker's cgroup is gone (killed)
const workerGroups = (root: string) => readdirSync(root).filter((n) => /^app-0-\d+$/.test(n));
const mib = (b: number) => (b / 1048576).toFixed(1);

try {
  const first = await new Promise<string>((done) => { host.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
  if (!first.startsWith("{")) throw new Error(`the host did not start: ${stderr.slice(0, 300)}`);
  const port = JSON.parse(first.split("\n")[0]).port as number;
  let root = join("/sys/fs/cgroup", readFileSync(`/proc/${host.pid}/cgroup`, "utf8").trim().split("::").pop()!.replace(/^\//, ""));
  if (root.endsWith("/host")) root = root.slice(0, -5);
  const warm = await send(port, "/");
  check("the app answers", warm.status === 200, `${warm.status}`);
  const group = join(root, workerGroups(root).sort().pop() ?? "none");
  check(`the worker's cgroup has the ${memoryMb} MiB limit`, existsSync(group) && readFileSync(join(group, "memory.max"), "utf8").trim() === String(memoryMb << 20), existsSync(group) ? readFileSync(join(group, "memory.max"), "utf8").trim() : "no cgroup");
  const idle = num(join(group, "memory.current"));
  let peak = 0;
  const sampler = setInterval(() => { for (const g of workerGroups(root)) { const now = num(join(root, g, "memory.current")); if (now > peak) peak = now; } }, 5);
  const want = scryptSync("correct horse battery staple", "0123456789abcdef", 64, { N: 16384, r: 16, p: 1, maxmem: 1 << 28 }).toString("hex");
  const cpu0 = cpuUs(group);
  let right = 0; const failures: string[] = [];
  const t0 = Date.now();
  for (let i = 0; i < hashes; i++) {
    const a = await send(port, route);
    let hex = ""; try { hex = JSON.parse(a.text).hex; } catch { /* not JSON */ }
    if (a.status === 200 && hex === want) right++; else failures.push(`#${i} ${a.status} ${a.text.slice(0, 100)}`);
  }
  const wall = Date.now() - t0;
  clearInterval(sampler);
  const cpu1 = cpuUs(group);
  const filePeak = num(join(group, "memory.peak"));
  const oom = events(root).oom_kill ?? 0;
  const groups = workerGroups(root).map((n) => Number(n.split("-")[2])).sort((a, b) => a - b);
  const restarts = groups.length ? groups[groups.length - 1] - Number(group.split("-").pop()) : 0;
  console.log(`scrypt N 16384 r 16: ${right}/${hashes} correct, ${(wall / hashes).toFixed(0)} ms wall and ${((cpu1 - cpu0) / hashes / 1000).toFixed(0)} ms CPU per hash (cpu.stat), worker memory idle ${mib(idle)} MiB, sampled peak ${mib(peak)} MiB (${mib(peak - idle)} above idle)${Number.isNaN(filePeak) ? "" : `, memory.peak ${mib(filePeak)} MiB`}, limit ${memoryMb} MiB, restarts ${restarts}, oom_kill ${oom}`);
  check(`${hashes} of ${hashes} hashes equal node:crypto's scryptSync`, right === hashes, failures.join("; ") || `${right}/${hashes}`);
  check("the app's cgroup shows oom_kill 0", oom === 0, `oom_kill ${oom}`);
  check("the worker never restarted", restarts === 0, `${restarts} restarts`);
  check(`the worker stayed under its ${memoryMb} MiB limit with room to spare`, peak > 0 && peak < (memoryMb << 20) * 0.9, `peak ${mib(peak)} MiB`);
} catch (e) {
  check("the hashes ran", false, String(e));
} finally {
  spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });
  rmSync(scratch, { recursive: true, force: true });
  const passed = checks.filter((c) => c.ok).length;
  console.log(JSON.stringify({ checks, passed, total: checks.length }));
  process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
}
