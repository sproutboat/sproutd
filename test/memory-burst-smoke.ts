// A burst of large request bodies must not OOM-kill an app at its default 32 MiB limit (plan 001: the worker's
// collector knows nothing of the cgroup limit, so late collection lets the heap reach it). KNOWN TO FAIL on the
// alpha 21 line until plan 001 step B (the limit inside the collector): 26 to 28 oom_kill in 400 requests.
//   bun test/memory-burst-smoke.ts RUNTIME_DIR APP.so [--requests 400] [--concurrency 8] [--bytes 1048576] [--copies 2]
// Linux, cgroup v2, systemd --user. RUNTIME_DIR holds native-host, libsprout-native.so and module-a.so; APP.so is
// test/fixtures/memory-burst-app compiled with build/compile-app.ts. One app at the default limits (32 MiB), then
// REQUESTS POSTs of BYTES bytes at CONCURRENCY at once. Passes when every answer is right and the scope's
// memory.events (hierarchical: it includes every worker cgroup, also the ones removed after a kill) shows oom_kill 0.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const option = (name: string, fallback: number) => { const i = args.indexOf(name); return i < 0 ? fallback : Number(args.splice(i, 2)[1]); };
const requests = option("--requests", 400), concurrency = option("--concurrency", 8), bytes = option("--bytes", 1 << 20), copies = option("--copies", 2), memoryMb = option("--memory-mb", 32);  // 32 is the default limit; other values only to measure
const showLog = args.includes("--log") && !!args.splice(args.indexOf("--log"), 1);  // print the worker log at the end
const [runtimeArg, moduleArg] = args;
if (!runtimeArg || !moduleArg) { console.error("usage: bun test/memory-burst-smoke.ts RUNTIME_DIR APP.so [--requests N] [--concurrency N] [--bytes N] [--copies N] [--memory-mb N]"); process.exit(2); }
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok, detail: detail.slice(0, 300) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); };

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-burst-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", `app burst ${module}`, "host burst burst.localhost", ...(memoryMb === 32 ? [] : [`limits burst memory-mb ${memoryMb}`]), ""].join("\n"));
const unit = `sb-burst-${process.pid}`;
// The whole daemon runs in a scope with its own cap, so a runaway cannot take the box down.
const host = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderr = "";
host.stderr!.on("data", (d) => { stderr += d; });

const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
const send = (port: number, method: string, path: string, body?: Buffer) => new Promise<{ status: number; text: string }>((done) => {
  const req = http.request({ host: "127.0.0.1", port, method, path, agent, headers: { Host: `burst.localhost:${port}`, ...(body ? { "content-length": String(body.length), "content-type": "application/octet-stream" } : {}) } }, (res) => {
    const parts: Buffer[] = [];
    res.on("data", (c) => parts.push(c)).on("end", () => done({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString() }));
  });
  req.setTimeout(30000, () => req.destroy(new Error("timeout")));
  req.on("error", (e) => done({ status: 0, text: String(e) }));
  req.end(body);
});
const stat = (dir: string) => { try { const m = Object.fromEntries(readFileSync(join(dir, "memory.stat"), "utf8").trim().split("\n").map((l) => l.split(" "))); const mib = (k: string) => (Number(m[k] ?? 0) / 1048576).toFixed(1); return `current ${(Number(readFileSync(join(dir, "memory.current"), "utf8")) / 1048576).toFixed(1)} anon ${mib("anon")} file ${mib("file")} shmem ${mib("shmem")} MiB`; } catch { return "gone"; } };
const events = (dir: string, file = "memory.events") => Object.fromEntries(readFileSync(join(dir, file), "utf8").trim().split("\n").map((l) => { const [k, v] = l.split(" "); return [k, Number(v)]; }));
const workerGroups = (root: string) => readdirSync(root).filter((n) => /^app-0-\d+$/.test(n));

try {
  const first = await new Promise<string>((done) => { host.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
  if (!first.startsWith("{")) throw new Error(`the host did not start: ${stderr.slice(0, 300)}`);
  const port = JSON.parse(first.split("\n")[0]).port as number;
  let root = join("/sys/fs/cgroup", readFileSync(`/proc/${host.pid}/cgroup`, "utf8").trim().split("::").pop()!.replace(/^\//, ""));
  if (root.endsWith("/host")) root = root.slice(0, -5);
  const warm = await send(port, "GET", "/");
  check("the app answers", warm.status === 200 && warm.text === "ok", `${warm.status} ${warm.text}`);
  const group = join(root, workerGroups(root).sort().pop() ?? "none");
  check(`the worker's cgroup has the ${memoryMb === 32 ? "default " : ""}${memoryMb} MiB limit`, existsSync(group) && readFileSync(join(group, "memory.max"), "utf8").trim() === String(memoryMb << 20), existsSync(group) ? readFileSync(join(group, "memory.max"), "utf8").trim() : "no cgroup");

  const idle = stat(group);
  // The body: bytes filled with a per-request value, so an answer carries evidence of its own request.
  let next = 0, right = 0, wrong = 0, retried = 0;
  const failures: string[] = [];
  let peak = 0, peakStat = "";
  const sampler = setInterval(() => { for (const g of workerGroups(root)) { try { const now = Number(readFileSync(join(root, g, "memory.current"), "utf8")); if (now > peak) { peak = now; peakStat = stat(join(root, g)); } } catch {} } }, 20);
  const started = Date.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (;;) {
      const i = next++;
      if (i >= requests) return;
      const fill = (i % 250) + 1;
      const body = Buffer.alloc(bytes, fill);
      let answer = await send(port, "POST", `/burst?copies=${copies}`, body);
      // A killed worker restarts on the next request after a short backoff: one retry says the app recovered, the oom_kill check says it was killed.
      if (answer.status !== 200) { retried++; await Bun.sleep(300); answer = await send(port, "POST", `/burst?copies=${copies}`, body); }
      if (answer.status === 200 && answer.text === `${bytes}:${fill}:${fill}:${copies}`) right++;
      else { wrong++; if (failures.length < 3) failures.push(`#${i} ${answer.status} ${answer.text.slice(0, 80)}`); }
    }
  }));
  clearInterval(sampler);
  const took = (Date.now() - started) / 1000;
  const oom = events(root).oom_kill ?? 0;
  const groups = workerGroups(root).map((n) => Number(n.split("-")[2])).sort((a, b) => a - b);
  const restarts = groups.length ? groups[groups.length - 1] - Number(group.split("-").pop()) : 0;
  console.log(`burst: ${right}/${requests} correct in ${took.toFixed(1)} s (${(requests / took).toFixed(0)} req/s), worker cgroup peak sampled ${(peak / 1048576).toFixed(1)} MiB (${peakStat}), idle worker ${idle}, worker restarts ${restarts}, requests that needed a retry ${retried}, scope memory.events ${JSON.stringify(events(root))}`);
  check(`${requests} of ${requests} answers are correct`, right === requests && wrong === 0, failures.join("; ") || `${right}/${requests}`);
  check("no request was dropped (none needed a retry)", retried === 0, `${retried} retried`);
  check("the app's cgroup shows oom_kill 0", oom === 0, `oom_kill ${oom}`);
  check("the worker never restarted", restarts === 0, `${restarts} restarts`);
} catch (e) {
  check("the burst ran", false, String(e));
} finally {
  if (showLog) try { console.log(readFileSync(join(scratch, "apps/burst.log"), "utf8").split("\n").slice(-60).join("\n")); } catch (e) { console.log("no log", String(e)); }
  agent.destroy();
  spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });
  rmSync(scratch, { recursive: true, force: true });
  const passed = checks.filter((c) => c.ok).length;
  console.log(JSON.stringify({ checks, passed, total: checks.length }));
  process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
}
