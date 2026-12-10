#!/usr/bin/env bun
/**
 * Bindings smoke (docs/bindings.md): RUNTIME_DIR D1_APP.so PLAIN_APP.so REFERENCE.json [RESULT.json]
 * [--expect-pass N]. Linux, cgroup v2, systemd --user.
 *
 * D1_APP.so is conformance/bindings/d1.js compiled with `"d1_databases": ["DB"]`; PLAIN_APP.so
 * an app with no bindings that answers /hello (test/fixtures/logs-app.js); REFERENCE.json
 * conformance/bindings/d1.reference.json. Runs both under `native-host serve` with cgroups and
 * idle reaping, and checks:
 * - D1 answers every conformance case; the score against miniflare is reported, and with
 *   --expect-pass it must not fall below N;
 * - the database lives in the app's own state directory (STATE/ID/d1/DB.sqlite, directory 0700);
 * - an app without bindings creates no storage file and holds no SQLite descriptor;
 * - committed data survives reaping, a killed worker, a redeploy and remove-then-deploy, and
 *   the database passes PRAGMA quick_check each time;
 * - `limits ID storage-mb 1` refuses D1 writes past 1 MiB (SQLITE_FULL), leaves reads and the
 *   other apps alone, and lets writes resume after DELETE and VACUUM;
 * - admin `purge ID` refuses a deployed app, and after `remove` deletes the app's state
 *   directory and logs, so the app starts empty when deployed again.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const expectAt = argv.indexOf("--expect-pass");
const expect = expectAt >= 0 ? Number(argv[expectAt + 1]) : null;
const positional = argv.filter((a) => !a.startsWith("--"));
if (expect !== null) {
  const at = positional.indexOf(String(expect));
  if (at >= 0) positional.splice(at, 1);
}
if (positional.length < 4) {
  console.error("usage: bun test/bindings-smoke.ts RUNTIME_DIR D1_APP.so PLAIN_APP.so REFERENCE.json [RESULT.json] [--expect-pass N]");
  process.exit(2);
}
const runtime = resolve(positional[0]), d1 = resolve(positional[1]), plain = resolve(positional[2]), reference = resolve(positional[3]);
const result = positional[4] ? resolve(positional[4]) : undefined;
let port = 0;
const checks: { check: string; ok: boolean; detail: string }[] = [];
const facts: Record<string, unknown> = {};
const show = (d: unknown) => (typeof d === "string" ? d : JSON.stringify(d));
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: show(detail).slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${String(show(detail)).slice(0, 200)}`);
};
function ask(host: string, path: string, method = "GET"): Promise<[number, string]> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { Host: `${host}:${port}` }, timeout: 30000, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done([res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8")]));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => done([0, String(error)]));
    req.end();
  });
}
function admin(...lines: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const s = createConnection({ path: join(scratch, "admin.sock") });
    let data = "";
    s.setEncoding("utf8");
    s.on("data", (d) => (data += d));
    s.on("error", fail);
    s.on("close", () => done(data.trim()));
    s.write(lines.map((l) => l + "\n").join(""));
    s.end();
  });
}
const state = async (app: string): Promise<string> => {
  const line = (await admin("list")).split("\n").find((l) => l.startsWith(`app ${app} `)) ?? "";
  return line ? line.split(/\s+/)[2] ?? "" : "";
};
const pid = async (app: string): Promise<number | null> => {
  const s = await state(app);
  return s.startsWith("pid:") ? Number(s.slice(4)) : null;
};
const fds = (p: number): string[] => {
  const out: string[] = [];
  try {
    for (const fd of readdirSync(`/proc/${p}/fd`)) {
      try { out.push(readlinkSync(`/proc/${p}/fd/${fd}`)); } catch {}
    }
  } catch {}
  return out;
};
const parse = (body: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(body);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const persisted = async (want: string, label: string) => {
  const [status, body] = await ask("d1.localhost", "/persist");
  const got = parse(body);
  check(`data survives ${label}`, status === 200 && got.v === want && got.check === "ok", `${status} ${body.slice(0, 200)}`);
};
async function waitFor(cond: () => Promise<boolean> | boolean, seconds: number): Promise<boolean> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await cond()) return true;
    await Bun.sleep(100);
  }
  return cond();
}
const walk = (dir: string, base = dir): string[] => {
  let out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    out.push(p.slice(base.length + 1));
    if (e.isDirectory()) out = out.concat(walk(p, base));
  }
  return out;
};
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-bind-${process.pid}`);
mkdirSync(scratch);
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(
  join(scratch, "sproutd.conf"),
  [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock", "reap-ms 1000", `app d1 ${d1}`, "host d1 d1.localhost", `app plain ${plain}`, "host plain plain.localhost", `app quota ${d1}`, "host quota quota.localhost", "limits quota storage-mb 1"].join("\n") + "\n",
);
const unit = `sb-bind-${process.pid}`;
const host = Bun.spawn(
  ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) },
);
function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const pump = async (): Promise<string> => {
    while (!buffered.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) return buffered;
      buffered += decoder.decode(value, { stream: true });
    }
    return buffered.slice(0, buffered.indexOf("\n"));
  };
  return pump();
}
try {
  port = (JSON.parse(await firstLine(host.stdout)) as { port: number }).port;
  const apps = join(scratch, "apps");
  // Conformance against the miniflare reference.
  const [status, body] = await ask("d1.localhost", "/");
  const answer = parse(body);
  const ref = JSON.parse(readFileSync(reference, "utf8")) as { reference: string; cases: Record<string, string> };
  writeFileSync(join(scratch, "answer.json"), JSON.stringify(answer));
  const score = Bun.spawnSync([process.execPath, join(import.meta.dir, "bindings", "compare.ts"), reference, join(scratch, "answer.json"), join(scratch, "score.json")], { stdout: "pipe", stderr: "pipe" });
  const scoreOut = score.stdout.toString();
  const lastLine = scoreOut.trim().split("\n").pop() ?? "";
  let summary: { pass?: number; cases?: number } | null = null;
  try { summary = lastLine ? (JSON.parse(lastLine) as { pass?: number; cases?: number }) : null; } catch { summary = null; }
  facts.conformance = existsSync(join(scratch, "score.json")) ? JSON.parse(readFileSync(join(scratch, "score.json"), "utf8")) : null;
  check(
    "D1 answers every conformance case",
    status === 200 && Object.keys(answer).sort().join() === Object.keys(ref.cases).sort().join(),
    `${status} ${Object.keys(answer).length}/${Object.keys(ref.cases).length}`,
  );
  check(
    `D1 conformance against ${ref.reference}: ${summary?.pass}/${summary?.cases}` + (expect !== null ? ` (expected at least ${expect})` : ""),
    !!summary && (expect === null || (summary.pass ?? -1) >= expect),
    scoreOut.slice(-1500),
  );
  // Where the data lives, and what the app holds open.
  const db = join(apps, "d1", "d1", "DB.sqlite");
  const modeOk = existsSync(join(apps, "d1")) && (statSync(join(apps, "d1")).mode & 0o777) === 0o700;
  check("the database is in the app's own state directory", existsSync(db) && modeOk, `${db} ${existsSync(join(apps, "d1")) ? "0o" + (statSync(join(apps, "d1")).mode & 0o777).toString(8) : "missing"}`);
  const d1Pid = await pid("d1");
  const held = d1Pid ? fds(d1Pid).filter((f) => f.includes(".sqlite")) : [];
  facts.d1Files = existsSync(join(apps, "d1")) ? walk(join(apps, "d1")).sort() : [];
  facts.d1WorkerSqliteFds = held.map((f) => f.replace(apps, "STATE"));
  facts.d1StoreOpened = held.some((f) => f.endsWith("/store.sqlite"));
  check("the D1 worker holds its database open", held.some((f) => f.endsWith("/d1/DB.sqlite")), facts.d1WorkerSqliteFds);
  check("a plain app answers", (await ask("plain.localhost", "/hello"))[0] === 200);
  const plainPid = await pid("plain");
  const plainFds = plainPid ? fds(plainPid) : ["(no worker)"];
  facts.plainFiles = existsSync(join(apps, "plain")) ? walk(join(apps, "plain")).sort() : [];
  facts.plainWorkerFds = plainFds.sort();
  check("an app without bindings creates no storage and holds no SQLite descriptor", (facts.plainFiles as string[]).length === 0 && !plainFds.some((f) => f.includes(".sqlite")), facts);
  // Durability across the ways a worker ends, on a fresh worker: before 2026-10-24 the
  // conformance case beginTransaction leaves a transaction open in the worker it ran in
  // (D1 refuses BEGIN; older dates did not), and writes inside it are lost when it ends.
  check("fresh worker", (await admin(`deploy d1 ${d1}`)).startsWith("ok "));
  check("write", (await ask("d1.localhost", "/persist?v=one", "POST"))[0] === 200);
  check("the idle app is reaped", await waitFor(async () => (await state("d1")) === "asleep", 10), await state("d1"));
  await persisted("one", "reaping (SIGKILL of an idle worker)");
  await ask("d1.localhost", "/persist?v=two", "POST");
  const victim = await pid("d1");
  if (victim) { try { process.kill(victim, "SIGKILL"); } catch {} }
  await waitFor(async () => (await pid("d1")) !== victim, 5);
  await Bun.sleep(300);
  await persisted("two", "a killed worker (crash restart, C1)");
  check("redeploy", (await admin(`deploy d1 ${d1}`)).startsWith("ok "));
  await persisted("two", "a redeploy");
  check("remove, then deploy again", (await admin("remove d1")).startsWith("ok removed") && (await admin(`deploy d1 ${d1}`, "host d1 d1.localhost")).startsWith("ok deployed"));
  await persisted("two", "remove and deploy (state is kept)");
  // An app that leaves a transaction open (BEGIN without COMMIT, possible before 2026-10-24)
  // must not block the next worker: SIGKILL and reaping drop its locks with it, and the
  // fork server (the reaper) never opens a database. Its uncommitted write is gone.
  for (const [label, end] of [["a killed worker", "kill"], ["a reaped worker", "reap"]] as const) {
    const [, beginBody] = await ask("d1.localhost", "/begin", "POST");
    const victimPid = await pid("d1");
    if (end === "kill" && victimPid) { try { process.kill(victimPid, "SIGKILL"); } catch {} }
    else await waitFor(async () => (await state("d1")) === "asleep", 10);
    await waitFor(async () => (await pid("d1")) !== victimPid, 5);
    await Bun.sleep(200);
    const started = Date.now() / 1000;
    const [s2, b2] = await ask("d1.localhost", "/persist?v=after-" + end, "POST");
    const took = Date.now() / 1000 - started;
    check(
      `after ${label} with an open transaction (${beginBody.slice(0, 40)}), the next worker writes at once`,
      s2 === 200 && parse(b2).v === "after-" + end && took < 1.5,
      `${s2} ${b2.slice(0, 120)} ${took.toFixed(2)}s`,
    );
  }
  // The storage quota (limits ID storage-mb N): past 1 MiB, D1 writes are refused with the
  // quota's error and reads still work; emptying the table and VACUUM make room again.
  const [fillStatus, fillBody] = await ask("quota.localhost", "/fill?n=64");
  const fill = fillStatus === 200 ? parse(fillBody) : {};
  check("past the quota a D1 write is refused, with SQLITE_FULL", fillStatus === 200 && Number(fill.rows ?? 0) >= 8 && Number(fill.rows ?? 0) < 20 && String(fill.error ?? "").includes("SQLITE_FULL"), fillBody.slice(0, 200));
  check("reads still work over the quota", (await ask("quota.localhost", "/persist"))[0] === 200);
  check("the quota is the app's own: another app still writes", (await ask("d1.localhost", "/persist?v=other", "POST"))[0] === 200);
  await Bun.sleep(1100);
  const [emptyStatus, emptyBody] = await ask("quota.localhost", "/empty");
  await Bun.sleep(1100);
  const [refillStatus, refillBody] = await ask("quota.localhost", "/fill?n=2");
  check("after DELETE and VACUUM, writes resume", emptyStatus === 200 && refillStatus === 200 && parse(refillBody).rows === 2, `${emptyStatus} ${emptyBody.slice(0, 80)} ${refillStatus} ${refillBody.slice(0, 120)}`);
  // Admin purge: refused while deployed; after remove, the state directory and logs go.
  check("purge refuses a deployed app", (await admin("purge d1")) === "error app deployed; remove it first");
  check(
    "purge after remove deletes the state directory and logs",
    (await admin("remove d1")).startsWith("ok removed") && (await admin("purge d1")) === "ok purged d1" && !existsSync(join(apps, "d1")) && !existsSync(join(apps, "d1.log")),
    existsSync(apps) ? readdirSync(apps).sort() : "no apps dir",
  );
  check("the other app's state is untouched", existsSync(join(apps, "plain")) || (facts.plainFiles as string[]).length === 0);
  check("a purged app deployed again starts empty", (await admin(`deploy d1 ${d1}`, "host d1 d1.localhost")).startsWith("ok deployed") && parse((await ask("d1.localhost", "/persist"))[1] || "{}").v == null);
  check("purge of an unknown id is harmless", (await admin("purge nope")) === "ok purged nope");
  facts.daemonStderr = readFileSync(join(scratch, "stderr.log"), "utf8").slice(-600);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", unit + ".scope"], { stdout: "ignore", stderr: "ignore" });
  const out = { checks, facts, passed: checks.filter((c) => c.ok).length, total: checks.length };
  if (result) writeFileSync(result, JSON.stringify(out, null, 2));
  const { facts: _facts, ...summary } = out;
  console.log(JSON.stringify(summary));
}
