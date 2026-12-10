// A5 step 2: same requests to sproutd and workerd, compare. Linux, systemd --user.
//
//   bun test/a5-diff.ts BUILD_DIR RUNTIME_DIR WORKERD RESULT.json
//
// BUILD_DIR is a5-build.ts's output (modules/, workerd/, build.json). RUNTIME_DIR holds
// native-host, module-a.so and libsprout-native.so of the generation the modules were
// compiled for. Every admitted app runs in one sproutd (routed by hostname) and as its own
// service in one workerd (a socket per app, nodejs_compat). Each gets the same request
// plan with Host NAME.example.com; status, content-type, location and body are compared.
// workerd is the reference: an app matches when every request answers the same.
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
if (argv.length < 4) {
  console.error("usage: bun test/a5-diff.ts BUILD_DIR RUNTIME_DIR WORKERD RESULT.json");
  process.exit(2);
}
const build = resolve(argv[0]!), runtime = resolve(argv[1]!), workerd = resolve(argv[2]!), result = resolve(argv[3]!);
const buildJson = JSON.parse(readFileSync(join(build, "build.json"), "utf8")) as { apps: { name: string; stage: string; workerdBundle?: boolean }[] };
const apps = buildJson.apps.filter((r) => r.stage === "admitted" && r.workerdBundle).map((r) => r.name);
const PLAN: [string, string, Record<string, string>, Uint8Array | string][] = [
  ["GET", "/", {}, Buffer.alloc(0)],
  ["GET", "/some/path?name=sprout&id=42", {}, Buffer.alloc(0)],
  ["POST", "/", { "content-type": "application/json" }, '{"hello":"world","n":1}'],
  ["POST", "/", { "content-type": "application/x-www-form-urlencoded" }, "a=1&b=two"],
  ["POST", "/", { "content-type": "text/plain" }, "plain text body"],
  ["GET", "/", { authorization: "Basic YWRtaW46YWRtaW4=", cookie: "__uid=abc123; other=1", referer: "https://example.com/page", accept: "text/html" }, Buffer.alloc(0)],
];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const freePort = () => new Promise<number>((done) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => done(p)); }); });
const ask = (port: number, name: string, method: string, path: string, headers: Record<string, string>, body: Uint8Array | string) => new Promise<Record<string, unknown>>((done) => {
  const req = http.request({ host: "127.0.0.1", port, path, method, agent: false, timeout: 15000, headers: { host: `${name}.example.com`, ...headers } }, (r) => {
    const chunks: Buffer[] = [];
    r.on("data", (d) => chunks.push(Buffer.from(d)));
    r.on("end", () => done({ status: r.statusCode ?? 0, type: r.headers["content-type"] ?? null, location: r.headers.location ?? null, body: Buffer.concat(chunks).toString("utf8").slice(0, 4000) }));
  });
  req.on("error", (e) => done({ status: 0, error: String(e).slice(0, 300) }));
  req.on("timeout", () => req.destroy(new Error("timed out")));
  const b = body instanceof Uint8Array ? (body.length ? body : undefined) : body;
  req.end(b);
});

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-a5-${process.pid}`);
mkdirSync(scratch, { recursive: true });
const procs: ChildProcess[] = [], units: string[] = [];
const start = (unit: string, command: string[], cwd: string, extra: string[] = []) => {
  units.push(unit);
  const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "MemoryMax=1536M", "-p", "MemorySwapMax=0", ...extra, ...command],
    { cwd, stdio: ["ignore", "pipe", openSync(join(scratch, `${unit}.log`), "w")], detached: true });
  procs.push(proc);
  return proc;
};
const readLine = (proc: ChildProcess, ms: number) => new Promise<string>((done) => {
  let buf = "";
  proc.stdout!.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) done(buf.slice(0, i)); });
  proc.on("exit", () => done(""));
  setTimeout(() => done(""), ms);
});
const logOf = (unit: string) => { const p = join(scratch, `${unit}.log`); return existsSync(p) ? readFileSync(p, "utf8") : ""; };

try {
  // sproutd: every app in one host.
  for (const f of ["module-a.so", "libsprout-native.so"]) copyFileSync(join(runtime, f), join(scratch, f));
  const conf = [`runtime ${scratch}`, `state ${scratch}/state`, "port 0", "cgroup on"];
  for (const n of apps) conf.push(`app ${n} ${build}/modules/${n}.so`, `host ${n} ${n}.example.com`);
  writeFileSync(join(scratch, "sproutd.conf"), conf.join("\n") + "\n");
  const sp = start(`sb-a5-sproutd-${process.pid}`, [join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], scratch, ["-p", "Delegate=yes"]);
  const sproutdLine = await readLine(sp, 30000);
  sp.stdout!.resume();
  if (!sproutdLine.startsWith("{")) throw new Error("sproutd did not start: " + logOf(`sb-a5-sproutd-${process.pid}`).slice(-1500));
  const sproutdPort = JSON.parse(sproutdLine).port as number;
  // workerd: one service and socket per app.
  const ports: Record<string, number> = {};
  for (const n of apps) ports[n] = await freePort();
  // workerd embeds relative to the config file.
  cpSync(join(build, "workerd"), join(scratch, "workerd"), { recursive: true });
  const services = apps.map((n) => `(name = "${n}", worker = (modules = [(name = "worker.js", esModule = embed "workerd/${n}.js")], compatibilityDate = "2026-09-01", compatibilityFlags = ["nodejs_compat"]))`);
  const sockets = apps.map((n, i) => `(name = "s${i}", address = "127.0.0.1:${ports[n]}", http = (), service = "${n}")`);
  writeFileSync(join(scratch, "workerd.capnp"), `using Workerd = import "/workerd/workerd.capnp"; const config :Workerd.Config = (services = [${services.join(",")}], sockets = [${sockets.join(",")}]);`);
  start(`sb-a5-workerd-${process.pid}`, [workerd, "serve", join(scratch, "workerd.capnp")], scratch);
  const first = apps[0]!;
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && ((await ask(ports[first]!, first, "GET", "/", {}, Buffer.alloc(0))).status as number) === 0) await sleep(500);
  if (((await ask(ports[first]!, first, "GET", "/", {}, Buffer.alloc(0))).status as number) === 0) {
    throw new Error("workerd did not start: " + logOf(`sb-a5-workerd-${process.pid}`).slice(-1500));
  }
  const rows: Record<string, unknown>[] = [];
  for (const n of apps) {
    const pairs: Record<string, unknown>[] = [];
    for (const [method, path, headers, body] of PLAN) {
      const ref = await ask(ports[n]!, n, method, path, headers, body);
      const got = await ask(sproutdPort, n, method, path, headers, body);
      const same: Record<string, boolean> = {};
      for (const k of ["status", "type", "location", "body"]) same[k] = JSON.stringify(ref[k] ?? null) === JSON.stringify(got[k] ?? null);
      pairs.push({ request: `${method} ${path}`, workerd: ref, sproutd: got, same, match: Object.values(same).every(Boolean) });
    }
    const matched = pairs.filter((p) => p.match).length;
    const verdict = matched === pairs.length ? "match"
      : pairs.some((p) => {
        const s = (p.sproutd as { status: number }).status, w = (p.workerd as { status: number }).status;
        return [0, 500, 502, 503].includes(s) && ![0, 500, 502, 503].includes(w);
      }) ? "sproutd_fails" : "differs";
    rows.push({ name: n, verdict, matched: `${matched}/${pairs.length}`, requests: pairs });
    console.log(n, verdict, `${matched}/${pairs.length}`);
  }
  const verdicts: Record<string, number> = {};
  for (const r of rows) verdicts[r.verdict as string] = (verdicts[r.verdict as string] ?? 0) + 1;
  const versionRun = Bun.spawnSync([workerd, "--version"], { stdout: "pipe", stderr: "pipe" });
  writeFileSync(result, JSON.stringify({ apps: rows.length, verdicts, workerd: versionRun.stdout.toString().trim(),
    plan: PLAN.map(([m, p]) => `${m} ${p}`), rows, sproutdLog: logOf(`sb-a5-sproutd-${process.pid}`).slice(-3000) }, null, 1));
  console.log(JSON.stringify(verdicts));
} finally {
  for (const u of units) Bun.spawnSync(["systemctl", "--user", "stop", `${u}.scope`], { stdout: "ignore", stderr: "ignore" });
  for (const p of procs) { try { p.kill(); } catch {} }
  rmSync(scratch, { recursive: true, force: true });
}
// As the Python script: no exit status of its own.
process.exit(0);
