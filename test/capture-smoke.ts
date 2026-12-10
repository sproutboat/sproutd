// LTX capture on sproutd (docs/bindings.md), in bun (it replaces test/capture-smoke.py): RUNTIME_DIR D1_APP.so [RESULT.json]. Linux, cgroup v2, systemd --user.
//
// D1_APP.so is conformance/bindings/d1.js compiled with `"d1_databases": ["DB"]` at a compatibility date of 2026-10-22 or later. Two copies run under
// `native-host serve`: `cap` with `capture cap DB`, `plain` without. Checks capture starts lazily, each committed write adds LTX files, a writing batch adds
// exactly one, the spool keeps growing and the database passes quick_check after a SIGKILL, a reap and remove-then-deploy, an app without `capture` gets no
// spool, no stray `index-*` or `.ltx.tmp` is left, a planted `index-abc123` is removed by the next worker, the worker holds nothing open outside its own state,
// and with a 1 MiB storage quota writes past it are refused and a captured database is frozen.
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import http from "node:http";
import { spawn } from "node:child_process";
import { join, relative, resolve } from "node:path";

const runtime = resolve(process.argv[2] ?? ""), module_ = resolve(process.argv[3] ?? "");
const resultPath = process.argv[4] ? resolve(process.argv[4]) : "";
if (!existsSync(join(runtime, "native-host")) || !existsSync(module_)) {
  console.error("usage: bun test/capture-smoke.ts RUNTIME_DIR D1_APP.so [RESULT.json] (RUNTIME_DIR with native-host, module-a.so, libsprout-native.so)");
  process.exit(2);
}
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok, detail: d.slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : d.slice(0, 300));
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-cap-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock", "reap-ms 1000",
  `app cap ${module_}`, "host cap cap.localhost", "capture cap DB", `app plain ${module_}`, "host plain plain.localhost",
  `app capq ${module_}`, "host capq capq.localhost", "capture capq DB", "limits capq storage-mb 1", ""].join("\n"));
const unit = `sb-cap-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderrLog = "";
proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); });

let port = 0;
const ask = (host: string, path: string, method = "GET") => new Promise<{ status: number; body: string }>((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, path, method, headers: { Host: `${host}:${port}` }, timeout: 30000 }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout" }); });
  req.end();
});
const admin = (...lines: string[]) => new Promise<string>((resolve, reject) => {
  const s = net.connect(join(scratch, "admin.sock")); let buf = "";
  s.on("connect", () => { s.write(lines.map((l) => l + "\n").join("")); s.end(); });
  s.on("data", (d) => { buf += d.toString(); });
  s.on("end", () => resolve(buf.trim())); s.on("error", reject);
});
const state = async (app: string) => {
  const lines = (await admin("list")).split("\n");
  const line = lines.find((l) => l.startsWith(`app ${app} `)) ?? "";
  return line ? line.split(/\s+/)[2] : "";
};
const pid = async (app: string) => { const s = await state(app); return s.startsWith("pid:") ? parseInt(s.slice(4), 10) : null; };
const waitFor = async (cond: () => Promise<boolean> | boolean, seconds: number) => {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) { if (await cond()) return true; await sleep(100); }
  return await cond();
};

const spool = join(scratch, "apps", "cap", "d1", "DB.sqlite.ltx");
const files = (): string[] => {
  try {
    const epoch = readFileSync(join(spool, "position"), "utf8").split("\n")[1];
    return readdirSync(join(spool, epoch)).filter((n) => n.endsWith(".ltx")).sort();
  } catch { return []; }
};
const leftovers = (base = spool): string[] => {
  if (!existsSync(base)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.startsWith("index-") || e.name.endsWith(".ltx.tmp")) out.push(relative(base, p));
    }
  };
  walk(base);
  return out.sort();
};
const outside = async (app: string): Promise<string[]> => {
  const p = await pid(app);
  if (!p) return ["(no worker)"];
  const allowed = [join(scratch, "apps", app) + "/", join(scratch, "apps", app + ".log"), module_, runtime, scratch, "/dev/urandom", "/dev/null"];
  const bad: string[] = [];
  const fdDir = `/proc/${p}/fd`;
  if (!existsSync(fdDir)) return bad;
  for (const fd of readdirSync(fdDir)) {
    let t = "";
    try { t = readlinkSync(join(fdDir, fd)); } catch { continue; }
    if (t.startsWith("/") && !allowed.some((a) => t.startsWith(a))) bad.push(t);
  }
  return bad;
};
const persist = async (app: string, v?: string): Promise<[number, any]> => {
  const path = "/persist" + (v ? `?v=${v}` : "");
  const r = await ask(`${app}.localhost`, path, v ? "POST" : "GET");
  try { return [r.status, JSON.parse(r.body)]; } catch { return [r.status, { raw: r.body.slice(0, 200) }]; }
};

try {
  const first: string = await new Promise((done, fail) => {
    let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderrLog.slice(-300))), 15000);
    proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
    proc.on("error", fail); proc.on("exit", (c) => fail(new Error("host exited " + c)));
  });
  port = JSON.parse(first).port as number;

  check("no spool before the first request", !existsSync(spool));
  const [s1, got1] = await persist("cap", "one");
  check("the first write starts capture: position, an epoch, LTX files", s1 === 200 && existsSync(join(spool, "position")) && files().length >= 1, `${s1} ${JSON.stringify(got1)} ${files()}`);
  check("the worker holds nothing open outside its state directory", (await outside("cap")).length === 0, await outside("cap"));
  const before = files().length; await persist("cap", "two");
  check("a committed write adds LTX files", files().length > before, `${before} -> ${files().length}`);
  await ask("cap.localhost", "/?case=allEmpty"); // creates the case table, so the next reset drops and creates it
  const before2 = files().length; const batch = await ask("cap.localhost", "/?case=batchBound");
  check("a writing batch is one LTX file", batch.status === 200 && files().length === before2 + 3, `${batch.status} ${before2} -> ${files().length} ${batch.body.slice(0, 120)}`);
  for (const [label, end] of [["SIGKILL", "kill"], ["reaping", "reap"]] as const) {
    const before3 = files().length; const victim = await pid("cap");
    if (end === "kill" && victim) process.kill(victim, "SIGKILL");
    else await waitFor(async () => (await state("cap")) === "asleep", 10);
    await waitFor(async () => (await pid("cap")) !== victim, 5); await sleep(300);
    const [status, got] = await persist("cap", "after-" + end);
    check(`after ${label}, capture resumes in the next worker and the database is sound`,
      status === 200 && got.v === "after-" + end && got.check === "ok" && files().length > before3, `${status} ${JSON.stringify(got)} ${before3} -> ${files().length}`);
    check(`no index-* or .ltx.tmp left after ${label}`, leftovers().length === 0, leftovers());
  }
  // A stray scratch index planted while the app is reaped is removed by the next worker's first D1 call, and nothing else changes.
  await waitFor(async () => (await state("cap")) === "asleep", 10);
  writeFileSync(join(spool, "index-abc123"), "stray");
  const filesBefore = files(), positionBefore = readFileSync(join(spool, "position"), "utf8");
  const [s2, got2] = await persist("cap");
  check("a planted index-abc123 is removed by the next worker, LTX files and position unchanged",
    s2 === 200 && got2.v === "after-reap" && !existsSync(join(spool, "index-abc123")) && files().join() === filesBefore.join() && readFileSync(join(spool, "position"), "utf8") === positionBefore,
    `${s2} ${JSON.stringify(got2)} stray=${existsSync(join(spool, "index-abc123"))} files ${filesBefore.length}->${files().length}`);
  const before4 = files().length;
  check("remove, then deploy again (the restart path for a capturing app)", (await admin("remove cap")).startsWith("ok removed") && (await admin(`deploy cap ${module_}`, "host cap cap.localhost")).startsWith("ok deployed"));
  const [s3, got3] = await persist("cap", "redeployed");
  check("after remove and deploy, capture resumes", s3 === 200 && got3.v === "redeployed" && got3.check === "ok" && files().length > before4, `${s3} ${JSON.stringify(got3)} ${before4} -> ${files().length}`);
  check("no index-* or .ltx.tmp left after remove and deploy", leftovers().length === 0, leftovers());
  // The quota with capture on: past 1 MiB the database refuses writes; once the scan sees the app over its quota a captured database is frozen.
  const qspool = join(scratch, "apps", "capq", "d1", "DB.sqlite.ltx");
  const fill = await ask("capq.localhost", "/fill?n=64");
  const fillJson: any = fill.status === 200 ? JSON.parse(fill.body) : {};
  check("with capture on, a D1 write past the quota is refused", fill.status === 200 && (fillJson.error ?? "").includes("SQLITE_FULL"), fill.body.slice(0, 200));
  await sleep(1200);
  const qfiles = (): string[] => {
    try {
      const epoch = readFileSync(join(qspool, "position"), "utf8").split("\n")[1];
      return readdirSync(join(qspool, epoch)).filter((n) => n.endsWith(".ltx")).sort();
    } catch { return []; }
  };
  const spoolBefore = qfiles();
  const fill1 = await ask("capq.localhost", "/fill?n=1");
  const persistQ = await ask("capq.localhost", "/persist");
  check("over the quota, a captured database is frozen: the quota error, reads work, no new LTX file",
    fill1.status === 200 && fill1.body.includes("storage quota exceeded") && persistQ.status === 200 && qfiles().join() === spoolBefore.join(),
    `${fill1.body.slice(0, 160)} | ${persistQ.status} | ${spoolBefore.length}->${qfiles().length}`);
  check("no index-* or .ltx.tmp in the quota app's spool", leftovers(qspool).length === 0, leftovers(qspool));
  const [s4, got4] = await persist("plain", "x");
  check("an app without capture gets no spool", s4 === 200 && !existsSync(join(scratch, "apps", "plain", "d1", "DB.sqlite.ltx")) && !existsSync(join(scratch, "apps", "plain", "d1", "DB.sqlite.ltx.lock")));
  const appLog = existsSync(join(scratch, "apps", "cap.log")) ? readFileSync(join(scratch, "apps", "cap.log"), "utf8") : "";
  check("no capture failure logged", !appLog.includes("LTX") && !stderrLog.includes("LTX"), appLog.slice(-300));
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { process.kill(-proc.pid!, "SIGKILL"); } catch {}
}
const passed = checks.filter((c) => c.ok).length;
if (resultPath) writeFileSync(resultPath, JSON.stringify({ checks, passed, total: checks.length }, null, 2));
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(0); // the original capture-smoke.py always exits 0; the qualification run reads passed/total from the last line
