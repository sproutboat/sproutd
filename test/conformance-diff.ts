// W2 (gate 2): differential API conformance, sproutd against workerd, in bun (it replaces test/conformance-diff.py): BUILD_DIR RUNTIME_DIR WORKERD RESULT.json.
// Linux, systemd --user.
//
// BUILD_DIR is a5-build's output for conformance/ (one app per API). Each app answers GET / with a JSON object, one string per case. Both runtimes run every
// app (as a5-diff does); a case passes when sproutd's string equals workerd's. Apps that did not build or were not admitted score zero; when an app's whole
// answer fails, each case is asked for alone and the ones that still fail are listed as crashed. Prints and writes a score per API.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const build = resolve(process.argv[2] ?? ""), runtime = resolve(process.argv[3] ?? ""), workerd = resolve(process.argv[4] ?? ""), resultPath = resolve(process.argv[5] ?? "");
if (!existsSync(join(build, "build.json")) || !existsSync(join(runtime, "native-host")) || !existsSync(workerd) || !resultPath) {
  console.error("usage: bun test/conformance-diff.ts BUILD_DIR RUNTIME_DIR WORKERD RESULT.json (BUILD_DIR with build.json, modules/ and workerd/)");
  process.exit(2);
}
type Row = { name: string; stage: string; workerdBundle?: string | null };
const built: Row[] = (JSON.parse(readFileSync(join(build, "build.json"), "utf8")) as { apps: Row[] }).apps;
const apps = built.filter((r) => r.stage === "admitted" && r.workerdBundle).map((r) => r.name);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const freePort = () => new Promise<number>((done, fail) => {
  const s = net.createServer();
  s.on("error", fail);
  s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); });
});
type Reply = { status: number; type?: string; location?: string; body?: string; error?: string };
const ask = (port: number, name: string, method: string, path: string, headers: Record<string, string>, body?: Buffer | string) =>
  new Promise<Reply>((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: { host: `${name}.example.com`, ...headers }, timeout: 15000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: res.headers["content-type"], location: res.headers["location"], body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", (e) => resolve({ status: 0, error: e.message.slice(0, 300) }));
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, error: "timeout" }); });
    req.end(body ?? undefined);
  });

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-conf-${process.pid}`);
mkdirSync(scratch, { recursive: true });
const units: string[] = [];
const procs: ReturnType<typeof spawn>[] = [];
const logs: Record<string, string> = {};
const start = (unit: string, command: string[], cwd: string, extra: string[] = []) => {
  units.push(unit);
  logs[unit] = "";
  const p = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "MemoryMax=1536M", "-p", "MemorySwapMax=0", ...extra, ...command],
    { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
  p.stderr!.on("data", (d: Buffer) => { logs[unit] += d.toString(); });
  procs.push(p);
  return p;
};
const firstLine = (p: ReturnType<typeof spawn>) => new Promise<string>((done, fail) => {
  let buf = "";
  const timer = setTimeout(() => fail(new Error("process did not start")), 60000);
  p.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
  p.on("error", fail);
  p.on("exit", (c) => { clearTimeout(timer); fail(new Error("process exited " + c)); });
});

try {
  // sproutd: every app in one host.
  for (const f of ["module-a.so", "libsprout-native.so"]) copyFileSync(join(runtime, f), join(scratch, f));
  const conf = [`runtime ${scratch}`, `state ${scratch}/state`, "port 0", "cgroup on"];
  for (const n of apps) conf.push(`app ${n} ${build}/modules/${n}.so`, `host ${n} ${n}.example.com`);
  writeFileSync(join(scratch, "sproutd.conf"), conf.join("\n") + "\n");
  const sproutdUnit = `sb-conf-sproutd-${process.pid}`;
  const sp = start(sproutdUnit, [join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], scratch, ["-p", "Delegate=yes"]);
  const sproutdPort = JSON.parse(await firstLine(sp)).port as number;
  // workerd: one service and socket per app.
  const ports: Record<string, number> = {};
  for (const r of built) if (r.workerdBundle) ports[r.name] = await freePort();
  // workerd embeds relative to the config file.
  cpSync(join(build, "workerd"), join(scratch, "workerd"), { recursive: true });
  const workerdApps = built.filter((r) => r.workerdBundle).map((r) => r.name);
  const services = workerdApps.map((n) => `(name = "${n}", worker = (modules = [(name = "worker.js", esModule = embed "workerd/${n}.js")], compatibilityDate = "2026-09-01", compatibilityFlags = ["nodejs_compat"]))`);
  const sockets = workerdApps.map((n, i) => `(name = "s${i}", address = "127.0.0.1:${ports[n]}", http = (), service = "${n}")`);
  writeFileSync(join(scratch, "workerd.capnp"),
    `using Workerd = import "/workerd/workerd.capnp"; const config :Workerd.Config = (services = [${services.join(",")}], sockets = [${sockets.join(",")}]);`);
  const workerdUnit = `sb-conf-workerd-${process.pid}`;
  start(workerdUnit, [workerd, "serve", join(scratch, "workerd.capnp")], scratch);
  const anyName = workerdApps[0];
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && (await ask(ports[anyName], anyName, "GET", "/", {})).status === 0) await sleep(500);
  if ((await ask(ports[anyName], anyName, "GET", "/", {})).status === 0) {
    throw new Error("workerd did not start: " + (logs[workerdUnit] ?? "").slice(-1500));
  }
  const cases = (reply: Reply): Record<string, unknown> | null => {
    if (reply.status !== 200) return null;
    try { return JSON.parse(reply.body ?? "") as Record<string, unknown>; } catch { return null; }
  };
  const apis: Record<string, any> = {};
  for (const r of built) {
    const n = r.name;
    const ref = r.workerdBundle ? await ask(ports[n], n, "GET", "/", {}) : { status: 0 };
    const want = cases(ref);
    if (want === null) { apis[n] = { error: "workerd: " + JSON.stringify(ref).slice(0, 300) }; console.log(n, "workerd failed"); continue; }
    let got = apps.includes(n) ? cases(await ask(sproutdPort, n, "GET", "/", {})) : null;
    const crashed: string[] = [];
    if (got === null && apps.includes(n)) {
      // One case can take the worker down; ask for each alone (it restarts, C1).
      got = {};
      for (const k of Object.keys(want)) {
        const one = cases(await ask(sproutdPort, n, "GET", `/?case=${k}`, {}));
        if (one === null) crashed.push(k);
        else Object.assign(got, one);
      }
    }
    const rows = Object.entries(want).map(([k, v]) => ({ case: k, workerd: v, sproutd: got ? (got as Record<string, unknown>)[k] : undefined, pass: got !== null && (got as Record<string, unknown>)[k] === v }));
    const passed = rows.filter((x) => x.pass).length;
    apis[n] = { passed, total: rows.length, stage: r.stage, crashed, cases: rows };
    console.log(`${n.padEnd(16)} ${String(passed).padStart(3)}/${String(rows.length).padEnd(3)} ${r.stage}` + (crashed.length ? `  crashed: ${crashed.join(",")}` : ""));
  }
  const total = Object.values(apis).reduce((a: number, x: any) => a + (x.total ?? 0), 0);
  const passed = Object.values(apis).reduce((a: number, x: any) => a + (x.passed ?? 0), 0);
  const summary: Record<string, string> = {};
  for (const [n, a] of Object.entries<any>(apis)) summary[n] = a.total !== undefined ? `${a.passed}/${a.total}` : a.error;
  const version = Bun.spawnSync([workerd, "--version"]).stdout.toString().trim();
  writeFileSync(resultPath, JSON.stringify({ passed, total, summary, workerd: version, apis,
    sproutdLog: (logs[sproutdUnit] ?? "").slice(-3000) }, null, 1));
  console.log(`TOTAL ${passed}/${total}`);
} finally {
  for (const u of units) Bun.spawnSync(["systemctl", "--user", "stop", `${u}.scope`]);
  for (const p of procs) { try { process.kill(-p.pid!, "SIGKILL"); } catch {} }
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
