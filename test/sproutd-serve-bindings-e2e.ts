// `sproutboat build --target sproutd` then `sproutd serve`, end to end with a real compiled app (test/e2e/serve-bindings: vars, a secret, KV, D1, R2 and a
// Durable Object): every binding answers, state survives a restart of serve, a var changed in wrangler.jsonc is live without a new module, and the
// operator API needs its token. Manual, on Linux as a normal user (box-b): it needs a built generation and the folder the CLI wrote, which CI does not have.
//   sproutboat build test/e2e/serve-bindings --target sproutd --out DIST --sproutd . --generation GENERATION
//   bun test/sproutd-serve-bindings-e2e.ts NATIVE_HOST_DIR DIST        (NATIVE_HOST_DIR: the generation's native-host/)
// Run it under `systemd-run --user --scope -p MemoryMax=...` and the bench lock on a shared machine. Prints one JSON line.
import { spawn } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";

const [hostArg, distArg] = process.argv.slice(2);
if (!hostArg || !distArg) { console.error("usage: bun test/sproutd-serve-bindings-e2e.ts NATIVE_HOST_DIR DIST"); process.exit(2); }
const hostDir = resolve(hostArg), dist = resolve(distArg);
for (const f of ["module.so", "wrangler.jsonc", "build.json"]) if (!existsSync(join(dist, f))) { console.error(`${dist} has no ${f}: run sproutboat build --target sproutd first`); process.exit(2); }
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-sproutd-e2e-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
mkdirSync(join(scratch, "bin"));
symlinkSync(join(hostDir, "native-host"), join(scratch, "bin/sproutd"));
const sproutd = join(scratch, "bin/sproutd");
const app = join(scratch, "app"), state = join(scratch, "state");
cpSync(dist, app, { recursive: true });
// `sproutboat build --target sproutd` writes module.so, the wrangler file and build.json; the files `assets.directory` names stay in the project, so they go beside the wrangler file.
const publicDir = resolve(import.meta.dir, "e2e/serve-bindings/public");
if (!existsSync(join(app, "public"))) cpSync(publicDir, join(app, "public"), { recursive: true });
const SECRET = "sekrit-" + Math.random().toString(36).slice(2, 10);
writeFileSync(join(app, ".dev.vars"), `API_KEY=${SECRET}\n`, { mode: 0o600 });

const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok, detail: detail.slice(0, 400) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail.slice(0, 400)}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => Promise<boolean> | boolean, ms: number) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; }

let port = 0;
function req(method: string, path: string, host = "bindings-demo.localhost"): Promise<{ status: number; body: string }> {
  return new Promise((done) => {
    const r = http.request({ host: "127.0.0.1", port, path, method, headers: { Host: `${host}:${port}` }, agent: false, timeout: 20000 }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    r.on("timeout", () => { r.destroy(); done({ status: 0, body: "timeout" }); });
    r.on("error", (e) => done({ status: 0, body: String(e.message) }));
    r.end();
  });
}
const get = (path: string) => req("GET", path);
const q = (s: string) => encodeURIComponent(s);

type Running = { pid: number; stderr: () => string; stop: () => Promise<number> };
async function start(): Promise<Running> {
  port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(sproutd, ["serve", app, "--verbose", "--state", state, "--runtime", hostDir, "--listen", `127.0.0.1:${port}`, "--experimental", "--shutdown-delay-ms", "0", "--reap-ms", "2000", "--rescan-ms", "200", "--memory-mb", "64"], { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH ?? "" } });
  let text = "";
  child.stderr!.on("data", (d) => (text += d));
  let exited: number | null = null;
  const done = new Promise<number>((r) => child.on("exit", (code) => { exited = code ?? 128; r(exited); }));
  if (!(await until(() => text.includes("admin API") || exited !== null, 120000)) || exited !== null) throw new Error(`sproutd did not start: ${text.slice(0, 800)}`);
  return { pid: child.pid!, stderr: () => text, stop: async () => { child.kill("SIGTERM"); const t = setTimeout(() => child.kill("SIGKILL"), 30000); const c = await done; clearTimeout(t); return c; } };
}
const apiGet = async (path: string, token: string | null) => {
  const r = await fetch(`http://sproutd${path}`, { unix: readFileSync(join(state, "admin.path"), "utf8").trim(), headers: token ? { Authorization: `Bearer ${token}` } : {} } as RequestInit);
  return { status: r.status, text: await r.text() };
};

let s = await start();
try {
  // ---- 1. every binding answers ----
  const vars = JSON.parse((await get("/vars")).body || "{}");
  check("vars from wrangler.jsonc at serve time: strings reach env, a number stays what the build compiled", vars.greeting === "hello" && vars.mode === "dev" && vars.count === 3, JSON.stringify(vars));
  check("the secret from .dev.vars reaches env (its value is never echoed)", (await get(`/secret?is=${q(SECRET)}`)).body === "secret ok" && (await get("/secret?is=wrong")).body === "secret differs");
  check("KV: put and get", (await get(`/kv/put?k=color&v=${q("sea green")}`)).body === "stored" && (await get("/kv/get?k=color")).body === "sea green" && (await get("/kv/get?k=nope")).body === "null");
  for (const note of ["one", "two"]) await get(`/d1/add?v=${note}`);
  check("D1: two rows inserted and counted", (await get("/d1/count")).body === "2", (await get("/d1/count")).body);
  check("R2 on local disk: put and get", (await get(`/r2/put?k=obj&v=${q("blob bytes")}`)).body === "stored" && (await get("/r2/get?k=obj")).body === "blob bytes");
  const counts: string[] = [];
  for (let i = 0; i < 3; i++) counts.push((await get("/do")).body);
  check("a Durable Object counts across requests", counts.join(",") === "1,2,3", counts.join(","));
  check("the secret is not in serve's output, and its staged file is 0600", !s.stderr().includes(SECRET) && readdirSync(join(state, "mods")).filter((n) => n.endsWith(".secrets")).every((n) => (lstatSync(join(state, "mods", n)).mode & 0o777) === 0o600));
  check("the data is under the state directory, per app", existsSync(join(state, "data", "bindings-demo")) && readdirSync(join(state, "data", "bindings-demo")).length > 0, readdirSync(join(state, "data")).join(","));

  // ---- 1b. static assets: the frontend serves public/ before the worker; the worker reads a file through env.ASSETS ----
  const page = await get("/");
  check("assets: / is public/index.html, served by sproutd (not the worker)", page.status === 200 && page.body === "<h1>bindings-demo home</h1>\n", page.body);
  check("assets: /about is about.html; /about.html redirects to /about", (await get("/about")).body === "<h1>about</h1>\n" && (await req("GET", "/about.html")).status === 307);
  check("assets: a path that is not a file reaches the worker (the bindings still answer)", JSON.parse((await get("/vars")).body).greeting === "hello" && (await get("/nope")).body === "bindings-demo\n");
  check("assets: env.ASSETS.fetch in the worker reads a file (the copy the build baked in)", (await get("/via-binding")).body === "<h1>about</h1>\n", (await get("/via-binding")).body);
  check("assets: the 404 page for a navigation", await new Promise<boolean>((done) => { const r = http.request({ host: "127.0.0.1", port, path: "/missing", headers: { Host: `bindings-demo.localhost:${port}`, "Sec-Fetch-Mode": "navigate" }, agent: false }, (res) => { let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => done(res.statusCode === 404 && b === "<h1>nothing here</h1>\n")); }); r.on("error", () => done(false)); r.end(); }));

  // ---- 2. the operator API ----
  const token = readFileSync(join(state, "admin.token"), "utf8").trim();
  check("the API refuses a missing and a wrong token and accepts the right one", (await apiGet("/status", null)).status === 401 && (await apiGet("/status", "0".repeat(64))).status === 401 && (await apiGet("/status", token)).status === 200);
  const apps = JSON.parse((await apiGet("/apps", token)).text);
  check("GET /apps lists the app with its hosts and version", apps.length === 1 && apps[0].id === "bindings-demo" && apps[0].hosts.includes("bindings-demo.localhost"), JSON.stringify(apps));
  const versionBefore = apps[0].version;

  // ---- 3. state survives a restart of serve ----
  const code = await s.stop();
  check("serve stops cleanly on SIGTERM", code === 0, `exit ${code}`);
  s = await start();
  check("after a restart: KV, D1, R2 and the Durable Object kept their state", (await get("/kv/get?k=color")).body === "sea green" && (await get("/d1/count")).body === "2" && (await get("/r2/get?k=obj")).body === "blob bytes" && (await get("/do")).body === "4", `${(await get("/kv/get?k=color")).body} ${(await get("/d1/count")).body} ${(await get("/r2/get?k=obj")).body}`);
  check("after a restart: the assets are served again", (await get("/about")).body === "<h1>about</h1>\n");
  check("after a restart: vars and the secret are still there", JSON.parse((await get("/vars")).body).greeting === "hello" && (await get(`/secret?is=${q(SECRET)}`)).body === "secret ok");
  check("the token is the same after a restart", readFileSync(join(state, "admin.token"), "utf8").trim() === token && (await apiGet("/status", token)).status === 200);

  // ---- 4. a var changed in wrangler.jsonc: live, no new module ----
  const wrangler = readFileSync(join(app, "wrangler.jsonc"), "utf8");
  writeFileSync(join(app, "wrangler.jsonc"), wrangler.replace('"GREETING": "hello"', '"GREETING": "bonjour"'));
  check("a var changed in wrangler.jsonc is live within seconds, with the module and the data untouched", await until(async () => JSON.parse((await get("/vars")).body).greeting === "bonjour", 20000) && JSON.parse((await apiGet("/apps", token)).text)[0].version === versionBefore && (await get("/d1/count")).body === "2" && (await get("/do")).body === "5", s.stderr().split("\n").slice(-3).join("|"));
  check("serve said it was an environment change", s.stderr().includes("redeployed (environment changed) bindings-demo"));
  // A secret changed in .dev.vars, the same way.
  writeFileSync(join(app, ".dev.vars"), `API_KEY=${SECRET}-rotated\n`, { mode: 0o600 });
  check("a secret changed in .dev.vars is live", await until(async () => (await get(`/secret?is=${q(SECRET + "-rotated")}`)).body === "secret ok", 20000));
  // A var that is not a string is compiled in: the file changes, the module does not, and serve says a build is needed.
  writeFileSync(join(app, "wrangler.jsonc"), readFileSync(join(app, "wrangler.jsonc"), "utf8").replace('"COUNT": 3', '"COUNT": 4'));
  check("a non-string var changed in the file is said to need a rebuild, and stays what the build compiled", await until(() => s.stderr().includes("var COUNT is not a string"), 15000) && JSON.parse((await get("/vars")).body).count === 3);
  // A binding added to the file is said to need a rebuild.
  writeFileSync(join(app, "wrangler.jsonc"), readFileSync(join(app, "wrangler.jsonc"), "utf8").replace('"r2_buckets"', '"queues": { "producers": [{ "binding": "JOBS", "queue": "jobs" }] },\n  "r2_buckets"'));
  check("a binding added to the file is said to need a rebuild", await until(() => s.stderr().includes("queue binding JOBS is in the wrangler file but the module was built without it"), 15000));

  // ---- 5. it sleeps and wakes with everything ----
  check("the app goes to sleep and wakes with its bindings, vars and secret", (await until(async () => JSON.parse((await apiGet("/status", token)).text).awake === 0, 20000)) && (await get("/kv/get?k=color")).body === "sea green" && JSON.parse((await get("/vars")).body).greeting === "bonjour" && (await get(`/secret?is=${q(SECRET + "-rotated")}`)).body === "secret ok");
  // ---- 6. the cron compiled into the module wakes the sleeping app at the next UTC minute ----
  check("the cron trigger from the build runs and wakes the sleeping app (within 100 s)", await until(async () => (await get("/kv/get?k=cron-last")).body !== "null", 100000));
} finally {
  await s.stop().catch(() => 0);
}

rmSync(scratch, { recursive: true, force: true });
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, failed: checks.filter((c) => !c.ok).map((c) => c.check) }));
process.exit(passed === checks.length ? 0 : 1);
