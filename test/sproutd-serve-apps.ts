// `sproutd serve` with REAL compiled apps (Porffor modules built against the generation): a hello and three example apps behind hostnames checked with
// `curl --resolve`, hot deploys under load, and the memory of many sleeping apps as a normal user. Manual, on Linux (box-b): it needs a built generation and
// compiled modules, which CI does not have; test/sproutd-serve-smoke.ts is the CI half, with stand-in modules.
//   bun test/sproutd-serve-apps.ts NATIVE_HOST_DIR MODULES_DIR [--apps N] [--deploys N] [--only routing|deploy|density]
// NATIVE_HOST_DIR: the generation's native-host/ (native-host, module-a.so, libsprout-native.so). MODULES_DIR: hello.so, hello-v2.so, hello-v3.so (the same app
// with another GREETING), cf-json.so, cf-redirects.so, cf-headers.so, built with build/compile-app.ts from test/corpus/realapps/*.generated.js.
// Prints one JSON line with the measurements. Run it under `systemd-run --user --scope -p MemoryMax=...` and the bench lock on a shared machine.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1]! : fallback; };
const [hostDirArg, modulesArg] = argv;
if (!hostDirArg || !modulesArg) { console.error("usage: bun test/sproutd-serve-apps.ts NATIVE_HOST_DIR MODULES_DIR [--apps N] [--deploys N] [--only routing|deploy|density]"); process.exit(2); }
const hostDir = resolve(hostDirArg), modules = resolve(modulesArg);
const count = Number(flag("--apps", "100")), deploys = Number(flag("--deploys", "30")), only = flag("--only", "");
for (const m of ["hello", "hello-v2", "hello-v3", "cf-json", "cf-redirects", "cf-headers"]) if (!existsSync(join(modules, `${m}.so`))) { console.error(`missing ${m}.so in ${modules}`); process.exit(2); }
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-sproutd-apps-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
const bin = join(scratch, "bin");
mkdirSync(bin);
symlinkSync(join(hostDir, "native-host"), join(bin, "sproutd"));
const sproutd = join(bin, "sproutd");
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok, detail: detail.slice(0, 400) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail.slice(0, 400)}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const result: Record<string, unknown> = {};

function put(root: string, folder: string, module: string, wrangler: string) {
  mkdirSync(join(root, folder), { recursive: true });
  copyFileSync(join(modules, `${module}.so`), join(root, folder, "module.so"));
  writeFileSync(join(root, folder, "wrangler.jsonc"), wrangler);
}
function dropModule(root: string, folder: string, module: string) {
  const tmp = join(root, folder, `.module.so.${Math.random().toString(36).slice(2)}`);
  copyFileSync(join(modules, `${module}.so`), tmp);
  renameSync(tmp, join(root, folder, "module.so"));
}
async function until(fn: () => Promise<boolean> | boolean, ms: number) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; }
function get(port: number, host: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((done) => {
    const r = http.request({ host: "127.0.0.1", port, path, headers: { Host: `${host}:${port}` }, agent: false, timeout: 20000 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    r.on("timeout", () => { r.destroy(); done({ status: 0, body: "timeout" }); });
    r.on("error", (e) => done({ status: 0, body: String(e.message) }));
    r.end();
  });
}
// curl --resolve HOST:PORT:127.0.0.1 URL
const curl = (port: number, host: string, path: string, ...extra: string[]) =>
  spawnSync("curl", ["-s", "-m", "20", "--resolve", `${host}:${port}:127.0.0.1`, "-i", ...extra, `http://${host}:${port}${path}`], { encoding: "utf8" }).stdout;

type Running = { port: number; pid: number; state: string; stderr: () => string; stop: () => Promise<number> };
let n = 0;
async function serve(root: string, args: string[]): Promise<Running> {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const state = join(scratch, `state-${n++}`);
  const child = spawn(sproutd, ["serve", root, "--verbose", "--state", state, "--runtime", hostDir, "--listen", `127.0.0.1:${port}`, "--shutdown-delay-ms", "0", ...args], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH ?? "" } });
  let text = "";
  child.stderr!.on("data", (d) => (text += d));
  let exited: number | null = null;
  const done = new Promise<number>((r) => child.on("exit", (code, sig) => { exited = code ?? 128; r(exited); }));
  if (!(await until(() => text.includes("admin API") || exited !== null, 120000)) || exited !== null) throw new Error(`sproutd did not start: ${text.slice(0, 800)}`);
  return { port, pid: child.pid!, state, stderr: () => text, stop: async () => { child.kill("SIGTERM"); const t = setTimeout(() => child.kill("SIGKILL"), 30000); const c = await done; clearTimeout(t); return c; } };
}

// The PSS (kB) of a process tree, the way 075 measured: every process under the daemon, shared pages split fairly.
function descendants(root: number): number[] {
  const parent = new Map<number, number>();
  for (const e of readdirSync("/proc")) {
    if (!/^\d+$/.test(e)) continue;
    try { const stat = readFileSync(`/proc/${e}/stat`, "utf8"); parent.set(Number(e), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1])); } catch {}
  }
  const out = [root];
  for (let i = 0; i < out.length; i++) for (const [pid, ppid] of parent) if (ppid === out[i] && !out.includes(pid)) out.push(pid);
  return out;
}
function pss(pids: number[]): { kb: number; processes: number } {
  let kb = 0, processes = 0;
  for (const pid of pids) {
    try { const m = /Pss:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")); if (m) { kb += Number(m[1]); processes++; } } catch {}
  }
  return { kb, processes };
}
const mib = (kb: number) => Math.round((kb / 1024) * 10) / 10;

// ---- A. hello and three example apps behind hostnames ----
if (!only || only === "routing") {
  const apps = join(scratch, "routing");
  put(apps, "hello", "hello", `{"name": "hello", "routes": ["hello.test/*", "multi.test/hello/*"]}`);
  put(apps, "json", "cf-json", `{"name": "json", "routes": ["json.test/*"], "workers_dev": false}`);
  put(apps, "redirects", "cf-redirects", `{"name": "redirects", "routes": ["multi.test/*"], "workers_dev": false}`);
  put(apps, "headers", "cf-headers", `{"name": "headers"}`);  // no routes: headers.localhost
  const s = await serve(apps, ["--cpu-ms", "2000"]);
  try {
    const h = curl(s.port, "hello.test", "/?name=sprout");
    check("curl --resolve hello.test: the hello app", /^HTTP\/1.1 200/.test(h) && h.endsWith("Hello, sprout!\n"), h);
    const j = curl(s.port, "json.test", "/");
    check("curl --resolve json.test: the JSON app", /^HTTP\/1.1 200/.test(j) && /content-type: application\/json/i.test(j) && j.endsWith('{"hello":"world"}'), j);
    const r = curl(s.port, "multi.test", "/old-guide");
    check("curl --resolve multi.test/old-guide: the redirects app, by a bare hostname route", /^HTTP\/1.1 301/.test(r) && r.includes(`location: http://multi.test:${s.port}/guide`), r);
    const p = curl(s.port, "multi.test", "/hello/anything?name=prefix");
    check("curl --resolve multi.test/hello/...: the hello app, by a path prefix on the shared hostname", p.endsWith("Hello, prefix!\n"), p);
    const x = curl(s.port, "headers.localhost", "/");
    check("curl --resolve headers.localhost: the headers app on its NAME.localhost default", /x-frame-options: DENY/i.test(x), x);
    check("curl --resolve nope.test: an unknown host is a 404", /^HTTP\/1.1 404/.test(curl(s.port, "nope.test", "/")));
    check("curl --resolve json.localhost: workers_dev false hides the default name", /^HTTP\/1.1 404/.test(curl(s.port, "json.localhost", "/")));
    result.routing = { apps: 4, isolation: /isolation (shared-uid[^\n)]*)/.exec(s.stderr())?.[1] };
  } finally { await s.stop(); }
}

// ---- B. hot deploys under load ----
if (!only || only === "deploy") {
  const apps = join(scratch, "deploy");
  put(apps, "hello", "hello", `{"name": "hello", "routes": ["hello.test/*"]}`);
  put(apps, "json", "cf-json", `{"name": "json", "routes": ["json.test/*"]}`);
  const s = await serve(apps, ["--rescan-ms", "200"]);
  try {
    const seen: { status: number; body: string }[] = [];
    const neighbour: { status: number }[] = [];
    let stop = false;
    const client = async () => { while (!stop) seen.push(await get(s.port, "hello.test", "/")); };
    const bystander = async () => { while (!stop) { neighbour.push(await get(s.port, "json.test", "/")); await sleep(5); } };
    const loaders = [...Array.from({ length: 8 }, client), bystander()];
    await sleep(500);
    const cycle = ["hello-v2", "hello-v3", "hello"];
    const t0 = Date.now();
    for (let i = 0; i < deploys; i++) { dropModule(apps, "hello", cycle[i % cycle.length]!); await sleep(700); }
    const want = { "hello-v2": "Howdy", "hello-v3": "Hola", hello: "Hello" }[cycle[(deploys - 1) % cycle.length]!]!;
    const landed = await until(async () => (await get(s.port, "hello.test", "/")).body === `${want}, world!\n`, 20000);
    stop = true;
    await Promise.all(loaders);
    const seconds = (Date.now() - t0) / 1000;
    const bad = seen.filter((r) => r.status !== 200 || !/^(Hello|Howdy|Hola), world!\n$/.test(r.body));
    const greetings = new Set(seen.map((r) => r.body.split(",")[0]));
    check(`hot deploy: ${deploys} drops of a new module under 8 clients: ${seen.length} requests, ${bad.length} failed`, bad.length === 0 && landed && seen.length > 500, JSON.stringify(bad.slice(0, 3)));
    check("the clients saw every version", greetings.size === 3, [...greetings].join(","));
    check("the neighbour app on the same daemon dropped nothing during the deploys", neighbour.length > 100 && neighbour.every((r) => r.status === 200), `${neighbour.filter((r) => r.status !== 200).length} of ${neighbour.length}`);
    const deployed = (s.stderr().match(/redeployed hello /g) ?? []).length;
    result.deploy = { drops: deploys, deploysMade: deployed, requests: seen.length, failed: bad.length, seconds: Math.round(seconds), requestsPerSecond: Math.round(seen.length / seconds), neighbourRequests: neighbour.length };
  } finally { await s.stop(); }
}

// ---- C. many sleeping apps, as a normal user ----
if (!only || only === "density") {
  const apps = join(scratch, "density");
  const id = (i: number) => `app${String(i).padStart(4, "0")}`;
  for (let i = 0; i < count; i++) put(apps, id(i), "hello", `{"name": "${id(i)}", "routes": ["${id(i)}.test/*"], "workers_dev": false}`);
  const before = Date.now();
  const s = await serve(apps, ["--reap-ms", "2000"]);
  const startMs = Date.now() - before;
  try {
    const settle = async () => { await sleep(4000); };
    await settle();
    const health = () => JSON.parse(spawnSync(sproutd, ["health", "--state", s.state], { encoding: "utf8" }).stdout);
    check(`${count} apps are deployed and asleep after start`, health().apps === count && health().awake === 0, JSON.stringify(health()));
    const tree = descendants(s.pid);
    const all = pss(tree);
    const daemon = pss(tree.filter((p) => p !== s.pid));
    result.density = { apps: count, startMs, asleep: { processes: all.processes, treePssMiB: mib(all.kb), daemonPssMiB: mib(daemon.kb), launcherPssMiB: mib(all.kb - daemon.kb), perAppKiB: Math.round(daemon.kb / count) } };
    // wake every app once, in turn, and check each answer
    const lat: number[] = [];
    let wrong = 0;
    for (let i = 0; i < count; i++) {
      const t = performance.now();
      const r = await get(s.port, `${id(i)}.test`, "/?name=" + i);
      lat.push(performance.now() - t);
      if (r.status !== 200 || r.body !== `Hello, ${i}!\n`) wrong++;
    }
    lat.sort((a, b) => a - b);
    check(`each of ${count} sleeping apps woke and answered correctly`, wrong === 0, `${wrong} wrong`);
    const awake = pss(descendants(s.pid));
    (result.density as Record<string, unknown>).wake = { p50Ms: Math.round(lat[Math.floor(count / 2)]! * 10) / 10, p99Ms: Math.round(lat[Math.floor(count * 0.99)]! * 10) / 10, maxMs: Math.round(lat[count - 1]! * 10) / 10 };
    (result.density as Record<string, unknown>).allAwake = { processes: awake.processes, treePssMiB: mib(awake.kb), perAppMiB: Math.round((awake.kb / 1024 / count) * 100) / 100 };
    await sleep(4000);
    const after = pss(descendants(s.pid));
    (result.density as Record<string, unknown>).afterReap = { processes: after.processes, treePssMiB: mib(after.kb) };
    check("apps go back to sleep after waking", health().awake === 0, JSON.stringify(health()));
  } finally { await s.stop(); }
}

rmSync(scratch, { recursive: true, force: true });
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, failed: checks.filter((c) => !c.ok).map((c) => c.check), ...result }));
process.exit(passed === checks.length ? 0 : 1);
