#!/usr/bin/env bun
/**
 * The scope apps of the alpha 21 port (jose, yaml, Temporal: CLI-bundled apps admitted on the shared
 * template) served on Linux through the alpha 21 host: each answers with the values the package computes.
 *   bun test/a21-scope-smoke.ts RUNTIME_DIR MODULES_DIR [PORT]
 * RUNTIME_DIR holds native-host, module-a.so and libsprout-native.so; MODULES_DIR jose-app.so, yaml-app.so and
 * temporal-app.so. Prints one line per check and a JSON summary; exit 1 when a check fails.
 */
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";

const [runtimeArg, modulesArg, portArg] = process.argv.slice(2);
if (!runtimeArg || !modulesArg) {
  console.error("usage: bun test/a21-scope-smoke.ts RUNTIME_DIR MODULES_DIR [PORT]");
  process.exit(2);
}
const runtime = resolve(runtimeArg), modules = resolve(modulesArg);
const port = portArg ? Number(portArg) : 18441;
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-a21s-${process.pid}`);
mkdirSync(scratch);
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
const apps = ["jose", "yaml", "temporal"];
writeFileSync(
  join(scratch, "sproutd.conf"),
  [`runtime ${scratch}`, "state apps", `port ${port}`, "request-log on", ...apps.flatMap((a) => [`app ${a} ${modules}/${a}-app.so`, `host ${a} ${a}.localhost`])].join("\n") + "\n",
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
function get(app: string, path = "/"): Promise<Resp> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { Host: `${app}.localhost` }, timeout: 20000, agent: false }, (res) => {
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
    req.end();
  });
}
const equal = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object), kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};
const parse = (body: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(body);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const appLog = (a: string) => join(scratch, "apps", `${a}.log`);
const log = (a: string) => (existsSync(appLog(a)) ? readFileSync(appLog(a), "utf8") : "");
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
  check("host started", line !== "" && host.exitCode === null, line || readFileSync(join(scratch, "stderr.log"), "utf8").slice(0, 300));
  let r = await get("jose");
  let j = parse(r.body);
  check(
    "jose: HS256 SignJWT then jwtVerify round-trips (crypto.subtle over BearSSL)",
    r.status === 200 && j.sub === "u1" && j.role === "admin" && j.decoded === "u1" && j.len === true,
    `${r.status} ${JSON.stringify(r.body.slice(0, 160))}`,
  );
  r = await get("yaml");
  const y = parse(r.body);
  check(
    "yaml: parse and stringify",
    r.status === 200 && equal(y.doc, { a: 1, b: ["x", "y"], c: { d: true } }) && String(y.text ?? "").includes("list:") && String(y.text ?? "").includes("- 1"),
    `${r.status} ${JSON.stringify(r.body.slice(0, 160))}`,
  );
  r = await get("temporal");
  const t = parse(r.body);
  check(
    "Temporal: Now.instant, PlainDate arithmetic, zoned hour, Duration.round",
    r.status === 200 && t.ok === true && t.date === "2026-12-05" && t.hour === 11 && t.days === 1,
    `${r.status} ${JSON.stringify(r.body.slice(0, 160))}`,
  );
  const headers = r.headers;
  check("x-sb-cpu-ms stamped on a response", "x-sb-cpu-ms" in headers || "x-sb-cpu-ms" in (await get("jose")).headers, JSON.stringify(headers));
  for (let i = 0; i < 30; i++) await get(apps[i % 3]);
  r = await get("jose");
  check("30 requests later the apps still answer", r.status === 200, `${r.status} ${JSON.stringify(r.body.slice(0, 60))}`);
  const text = apps.map(log).join("");
  check("no uncaught error or abort in the app logs", !text.includes("Uncaught") && !text.includes("abort") && !text.includes("ABI rejected"), text.slice(-300));
} finally {
  host.kill();
  const exited = await Promise.race([host.exited.then(() => true), Bun.sleep(5000).then(() => false)]);
  if (!exited) { try { host.kill(9); } catch {} }
  console.error("--- app logs tail:\n" + apps.map(log).join("").slice(-1200));
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, checks }));
process.exit(passed === checks.length ? 0 : 1);
