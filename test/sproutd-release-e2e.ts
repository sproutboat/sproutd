// A real compiled app through the release layout and the reload result (docs/operations.md, section 6): the compile kit builds three versions of one Worker, each goes into
// apps/e2e/releases/TS/, `current` is switched by rename, and `POST /reload/ID` answers with the row. Not a CI test (it needs a kit and a compile, about a minute); run it on a
// Linux x86-64 machine you can throw away. The stand-in runtime of test/sproutd-serve-smoke.ts (section 14) covers the same ground quickly.
//   bun test/sproutd-release-e2e.ts NATIVE_HOST_DIR KIT_DIR
//     NATIVE_HOST_DIR  the generation's native-host/ (native-host, module-a.so, libsprout-native.so)
//     KIT_DIR          an unpacked compile kit (`bun build/kit.ts GENERATION VERSION --allow-new`, then tar -xzf), with its `compile` entry
// Checks: a good deploy answers "deployed" and serves; a version whose handler throws is swapped in, then rolled back by the daemon's probation with the reason on
// GET /apps, and the folder that still holds it is not deployed again; reload says "rolled_back"; a request that is in flight when `current` is switched is answered; a
// good version after the bad one deploys and clears the rollback.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const kit = resolve(process.argv[3] ?? "");
if (!existsSync(join(dir, "native-host")) || !existsSync(join(kit, "compile"))) {
  console.error("usage: bun test/sproutd-release-e2e.ts NATIVE_HOST_DIR KIT_DIR");
  process.exit(2);
}
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-release-e2e-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
const checks: { check: string; ok: boolean }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail.slice(0, 500)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => Promise<boolean> | boolean, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(100); }
  return false;
}
function get(port: number, host: string, path: string, timeout = 20000): Promise<{ status: number; body: string }> {
  return new Promise((done) => {
    const r = http.request({ host: "127.0.0.1", port, path, headers: { Host: `${host}:${port}` }, agent: false, timeout }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    r.on("timeout", () => { r.destroy(); done({ status: 0, body: "timeout" }); });
    r.on("error", (e) => done({ status: 0, body: String(e.message) }));
    r.end();
  });
}

// ---- three versions of one Worker, compiled by the kit ----
const sources: Record<string, string> = {
  t1: `export default { async fetch(request) { const url = new URL(request.url); if (url.pathname === "/slow") { await new Promise((r) => setTimeout(r, 1500)); return new Response("slow v1"); } return new Response("good v1"); } };`,
  t2: `export default { async fetch() { throw new Error("this version always throws"); } };`,
  t3: `export default { async fetch() { return new Response("good v3"); } };`,
};
const apps = join(scratch, "apps");
const app = join(apps, "e2e");
for (const [ts, source] of Object.entries(sources)) {
  const project = join(scratch, `src-${ts}`);
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "index.js"), source);
  writeFileSync(join(project, "wrangler.jsonc"), JSON.stringify({ name: "e2e", main: "index.js", compatibility_date: "2026-11-01", routes: ["e2e.test/*"], workers_dev: false }));
  const out = join(app, "releases", ts);
  const run = spawnSync(process.execPath, [join(kit, "compile"), "--wrangler", join(project, "wrangler.jsonc"), "--out", out], { encoding: "utf8", timeout: 600000, env: { ...process.env, TMPDIR: scratch } });
  if (run.status !== 0 || !existsSync(join(out, "module.so"))) { console.error(`compile of ${ts} failed:\n${run.stdout}\n${run.stderr}`); process.exit(1); }
  console.log(`compiled ${ts}`);
}
const vidOf = (ts: string) => createHash("sha256").update(readFileSync(join(app, "releases", ts, "module.so"))).digest("hex").slice(0, 16);
const point = (ts: string) => {
  const tmp = join(app, `.current.${Math.random().toString(36).slice(2)}`);
  symlinkSync(join("releases", ts), tmp);
  renameSync(tmp, join(app, "current"));
};
point("t1");
writeFileSync(join(app, "secrets.env"), "TOKEN=kept\n");

// ---- serve ----
const sproutd = join(scratch, "sproutd");
symlinkSync(join(dir, "native-host"), sproutd);
const state = join(scratch, "state");
const port = 20000 + Math.floor(Math.random() * 12000);
const child = Bun.spawn([sproutd, "serve", apps, "--runtime", dir, "--state", state, "--listen", `127.0.0.1:${port}`, "--shutdown-delay-ms", "0", "--verbose", "--rescan-ms", "200"], { stdout: "ignore", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
let log = "";
(async () => { const reader = child.stderr.getReader(); for (;;) { const { value, done } = await reader.read(); if (done) break; log += new TextDecoder().decode(value); } })();
try {
  if (!(await until(() => log.includes("admin API") || child.exitCode !== null, 60000)) || child.exitCode !== null) throw new Error(`serve did not start: ${log.slice(0, 600)}`);
  const sock = readFileSync(join(state, "admin.path"), "utf8").trim();
  const token = readFileSync(join(state, "admin.token"), "utf8").trim();
  const api = async (method: string, path: string) => {
    const r = await fetch(`http://sproutd${path}`, { unix: sock, method, headers: { Authorization: `Bearer ${token}` } } as RequestInit);
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const row = async () => ((await api("GET", "/apps")).json ?? []).find((a: any) => a.id === "e2e");
  const g = (path = "/") => get(port, "e2e.test", path);

  check("a compiled app is served from current/", await until(async () => (await g()).body === "good v1", 30000) && (await row())?.version === vidOf("t1"), log.slice(-400));
  const same = await api("POST", "/reload/e2e");
  check("reload of an app that did not change is unchanged", same.json?.result === "unchanged" && same.json.version === vidOf("t1"), same.text);

  // The bad version: swapped in (deployed), then rolled back by the probation, and not sent again.
  point("t2");
  const bad = await api("POST", "/reload/e2e");
  check("a deploy that swaps answers deployed, with the new version", bad.json?.result === "deployed" && bad.json.version === vidOf("t2") && (await row())?.probation === true, bad.text);
  for (let i = 0; i < 6; i++) await g();
  const rolled = await until(async () => (await row())?.rolledBackAt != null, 15000);
  const after = await row();
  check("the daemon rolls it back: GET /apps shows the version, the reason and the version that serves", rolled && after.version === vidOf("t1") && after.rolledBackVersion === vidOf("t2") && /\d+ of the first \d+ requests failed/.test(after.rolledBackReason), JSON.stringify(after));
  await sleep(4000);
  const deploysOfBad = (log.match(new RegExp(`redeployed (\\(environment changed\\) )?e2e ${vidOf("t2")}`, "g")) ?? []).length;
  check("the folder still holds the bad version and it is not deployed again", deploysOfBad === 1 && (await g()).body === "good v1", `${deploysOfBad} deploys`);
  const again = await api("POST", "/reload/e2e");
  check("reload says rolled_back with the reason", again.json?.result === "rolled_back" && /requests failed/.test(again.json.reason), again.text);

  // A request in flight when the link is switched is answered.
  const slow = get(port, "e2e.test", "/slow");
  await sleep(300);
  point("t3");
  const good = await api("POST", "/reload/e2e");
  const slept = await slow;
  check("a request in flight during the swap is answered, and reload says deployed", slept.status === 200 && slept.body === "slow v1" && good.json?.result === "deployed" && good.json.version === vidOf("t3"), `${slept.status} ${slept.body} ${good.text}`);
  check("the next request is the new version, and the rollback record is gone", (await g()).body === "good v3" && (await row())?.rolledBackAt === null, JSON.stringify(await row()));
} finally {
  child.kill("SIGTERM");
  await Promise.race([child.exited, sleep(20000)]);
  if (child.exitCode === null) child.kill("SIGKILL");
}
rmSync(scratch, { recursive: true, force: true });
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, failed: checks.filter((c) => !c.ok).map((c) => c.check) }));
process.exit(passed === checks.length ? 0 : 1);
