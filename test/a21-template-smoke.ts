#!/usr/bin/env bun
/**
 * M3 smoke of the alpha 21 shared template on Linux: the host prepares the fork template
 * (module-a.so), forks a worker per app and each worker loads its own app module (app-0.so and
 * app-2.so, two of the three template variants) through the alpha 21 bridge.
 *   bun test/a21-template-smoke.ts RUNTIME_DIR [PORT]
 * RUNTIME_DIR holds native-host, module-a.so, libsprout-native.so, app-0.so and app-2.so. Prints one
 * line per check and a JSON summary; exit 1 when a check fails.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";

const [runtimeArg, portArg] = process.argv.slice(2);
if (!runtimeArg) {
  console.error("usage: bun test/a21-template-smoke.ts RUNTIME_DIR [PORT]");
  process.exit(2);
}
const runtime = resolve(runtimeArg);
const port = portArg ? Number(portArg) : 18431;
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-a21t-${process.pid}`);
mkdirSync(scratch);
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(
  join(scratch, "sproutd.conf"),
  [`runtime ${scratch}`, "state apps", `port ${port}`, "request-log on", `app zero ${runtime}/app-0.so`, "host zero zero.localhost", `app two ${runtime}/app-2.so`, "host two two.localhost"].join("\n") + "\n",
);
const host = Bun.spawn([join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], {
  cwd: scratch,
  stdout: "pipe",
  stderr: Bun.file(join(scratch, "stderr.log")),
});
type Resp = { status: number; body: string; headers: Record<string, string> };
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail ?? "").slice(0, 400) });
  console.log(`${ok ? "PASS " : "FAIL "}${name}${detail === "" || detail === undefined ? "" : " " + String(detail).slice(0, 200)}`);
};
function get(app: string, path: string, method = "GET", body?: string, extra: Record<string, string> = {}): Promise<Resp> {
  return new Promise((done) => {
    const hdrs: Record<string, string> = { Host: `${app}.localhost`, ...extra };
    if (body !== undefined) hdrs["content-length"] = String(Buffer.byteLength(body));
    const req = request({ host: "127.0.0.1", port, path, method, headers: hdrs, timeout: 10000, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
        done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => done({ status: 0, body: String(error), headers: {} }));
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const log = (app: string) => {
  const path = join(scratch, "apps", `${app}.log`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};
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
  const line = (await firstLine(host.stdout)).trim();
  check("host started with the prepared template", line !== "" && host.exitCode === null, line || readFileSync(join(scratch, "stderr.log"), "utf8").slice(0, 300));
  let r = await get("zero", "/runtime-app");
  check("app 0 answers its own route text", r.status === 200 && r.body === "independent-0", `${r.status} ${JSON.stringify(r.body.slice(0, 80))} ${JSON.stringify(r.headers)}`);
  r = await get("two", "/runtime-app");
  check("app 2 answers its own route text (two apps, one template)", r.status === 200 && r.body === "independent-2", `${r.status} ${JSON.stringify(r.body.slice(0, 80))}`);
  r = await get("zero", "/runtime-init");
  check("the app initializer ran exactly once in the worker", r.status === 200 && r.body === "1", `${r.status} ${JSON.stringify(r.body.slice(0, 80))}`);
  r = await get("two", "/runtime-extra");
  check("app 2's extra closure (a function only it has) answers 84", r.status === 200 && r.body === "84", `${r.status} ${JSON.stringify(r.body.slice(0, 80))}`);
  r = await get("zero", "/runtime-extra");
  check("app 0 has no such route (its own 404, not app 2's function)", r.status === 404, `${r.status} ${JSON.stringify(r.body.slice(0, 80))}`);
  const r0 = await get("zero", "/runtime-random"), r2 = await get("two", "/runtime-random");
  check(
    "Math.random and randomUUID differ between workers (reseeded after fork)",
    r0.status === 200 && r2.status === 200 && r0.body !== r2.body && r0.body.split(":")[1] !== r2.body.split(":")[1],
    `${JSON.stringify(r0.body.slice(0, 60))} ${JSON.stringify(r2.body.slice(0, 60))}`,
  );
  r = await get("zero", "/runtime-store?value=hello");
  check("KV put and get through the embedded storage (SQLite in the worker)", r.status === 200 && r.body === "hello", `${r.status} ${JSON.stringify(r.body.slice(0, 80))}`);
  r = await get("two", "/runtime-store");
  check("the other app's store is separate", r.status === 200 && r.body === "missing", `${r.status} ${JSON.stringify(r.body.slice(0, 80))}`);
  r = await get("zero", "/runtime-math");
  check("/runtime-math", r.status === 200 && r.body === "7", `${r.status} ${JSON.stringify(r.body.slice(0, 60))}`);
  r = await get("two", "/runtime-math");
  check("/runtime-math on app 2 (x + 27)", r.status === 200 && r.body === "27", `${r.status} ${JSON.stringify(r.body.slice(0, 60))}`);
  r = await get("zero", "/runtime-timer");
  check("/runtime-timer (host-driven timer)", r.status === 200, `${r.status} ${JSON.stringify(r.body.slice(0, 60))}`);
  r = await get("two", "/runtime-streams");
  check("/runtime-streams (async handler, streams)", r.status === 200 && r.body.includes('"done":true'), `${r.status} ${JSON.stringify(r.body.slice(0, 120))}`);
  r = await get("zero", "/runtime-token");
  check("/runtime-token reads the tenant token from the environment", r.status === 200 && r.body.startsWith("tenant-"), `${r.status} ${JSON.stringify(r.body.slice(0, 60))}`);
  for (let i = 0; i < 150; i++) await get(i % 2 ? "zero" : "two", "/runtime-math");
  r = await get("zero", "/runtime-math");
  check("150 interleaved requests later both still answer", r.status === 200 && r.body === "7", `${r.status} ${JSON.stringify(r.body.slice(0, 60))}`);
  await Bun.sleep(3000);
  r = await get("two", "/runtime-math");
  check("after 3 s quiet it still answers", r.status === 200 && r.body === "27", `${r.status} ${JSON.stringify(r.body.slice(0, 60))}`);
  const text = log("zero") + log("two");
  check("no uncaught error or abort in the app logs", !text.includes("Uncaught") && !text.includes("abort") && !text.includes("ABI rejected"), text.slice(-300));
} finally {
  host.kill();
  const exited = await Promise.race([host.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
  if (!exited) { try { host.kill(9); } catch {} }
  console.error("--- app logs tail:\n" + (log("zero") + log("two")).slice(-1200));
  console.error("--- host stderr tail:\n" + readFileSync(join(scratch, "stderr.log"), "utf8").slice(-1200));
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, checks }));
process.exit(passed === checks.length ? 0 : 1);
