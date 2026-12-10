#!/usr/bin/env bun
/**
 * AsyncLocalStorage smoke: RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user.
 *
 * APP.so is test/fixtures/als-app compiled (build/compile-app.ts) against a generation whose runtime
 * has AsyncLocalStorage (sproutboat-packages #202). The store must follow awaits, timers, intervals,
 * microtasks and ctx.waitUntil in a worker, and 64 requests the worker serves at once (up to 8 in
 * flight) must each see only their own store at every await. The expected answers are workerd's.
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) {
  console.error("usage: bun test/als-smoke.ts RUNTIME_DIR APP.so");
  process.exit(2);
}
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-als-${process.pid}`);
mkdirSync(scratch);
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(
  join(scratch, "sproutd.conf"),
  [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", `app a ${module}`, "host a a.localhost"].join("\n") + "\n",
);
const unit = `sb-als-${process.pid}`;
const host = Bun.spawn(
  ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) },
);
let port = 0;
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail ?? "").slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${String(detail ?? "").slice(0, 200)}`);
};
function get(path: string): Promise<[number, string]> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { Host: `a.localhost:${port}` }, timeout: 30000, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done([res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8")]));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => done([0, String(error)]));
    req.end();
  });
}
const steps = (i: string | number) => [i, i, i, i, i, i, i, `q${i}`, `i${i}`, `i${i}`, `c${i}`, `s${i}`];
const equalJson = (text: string, want: unknown) => JSON.stringify(JSON.parse(text)) === JSON.stringify(want);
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
async function mapLimit<T, R>(items: T[], limit: number, f: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await f(items[i]);
      }
    }),
  );
  return out;
}
try {
  port = (JSON.parse(await firstLine(host.stdout)) as { port: number }).port;
  let [s, b] = await get("/basic");
  check(
    "run, exit, nesting, two instances, a throwing callback and arguments",
    s === 200 ? equalJson(b, [null, "a", "b", null, ["a", "x"], null, ["threw", "boom", null], ["args", 1, 2], 7]) : false,
    `${s} ${b}`,
  );
  [s, b] = await get("/await?id=one&d=2");
  check("the store follows awaits, timers, intervals, microtasks and rejections", s === 200 && equalJson(b, steps("one")), `${s} ${b}`);
  [s, b] = await get("/bind");
  check("snapshot() keeps the frame it was taken in", s === 200 && equalJson(b, ["captured", "captured", "snap", null, "captured"]), `${s} ${b}`);
  [s, b] = await get("/nested-async?d=2");
  check("nested run() in async functions", s === 200 && equalJson(b, ["outer", "inner", "outer", "outer"]), `${s} ${b}`);
  [s, b] = await get("/leak?d=2");
  check("a finished run() leaves nothing behind", s === 200 && equalJson(b, [null, null]), `${s} ${b}`);
  await get("/wu?id=wu1&d=20");
  await Bun.sleep(300);
  check("ctx.waitUntil work keeps the store", (await get("/wu-read"))[1] === "wu1", (await get("/wu-read"))[1]);
  const ids = Array.from({ length: 64 }, (_, i) => `req${i}`);
  const indexed = ids.map((id, i) => ({ id, i }));
  const answerPairs = await mapLimit(indexed, 24, ({ id, i }) => get(`/await?id=${id}&d=${1 + (i % 7)}`));
  const nestedPairs = await mapLimit(indexed, 24, ({ id, i }) => get(`/nested-async?id=${id}&d=${1 + (i % 5)}`));
  const bad: string[] = [];
  const badDetail: unknown[] = [];
  for (let i = 0; i < ids.length; i++) {
    const a = answerPairs[i], n = nestedPairs[i];
    let okA = false, okN = false;
    try { okA = a[0] === 200 && equalJson(a[1], steps(ids[i])); } catch { okA = false; }
    try { okN = n[0] === 200 && equalJson(n[1], ["outer", "inner", "outer", "outer"]); } catch { okN = false; }
    if (!okA || !okN) {
      bad.push(ids[i]);
      if (badDetail.length < 2) badDetail.push([ids[i], a, n]);
    }
  }
  check("64 interleaved requests each see only their own store at every await", bad.length === 0, badDetail);
  check("the daemon is still running", host.exitCode === null);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", unit + ".scope"], { stdout: "ignore", stderr: "ignore" });
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
process.exit(checks.every((c) => c.ok) ? 0 : 1);
