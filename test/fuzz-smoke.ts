// Fuzz smoke for the frontend's untrusted inputs (C9), in bun (it replaces test/fuzz-smoke.py): RUNTIME_DIR APP.so [SEED]. Linux, cgroup v2, systemd --user.
//
// Without SEED each run draws a new one and prints it (in the result line too), so repeated requalifications cover different inputs and any failure reproduces
// with that seed. Sends seeded malformed HTTP (garbage request lines, bad methods, NUL and control bytes, overlong lines and headers, conflicting or negative
// Content-Length, chunked smuggling, pipelining, truncated bodies, random binary) and random admin-socket lines, then checks the daemon is still running and a
// well-formed request to its app still answers correctly. APP.so is any module answering GET / (test/fixtures/logs-app.js is used).
import { mkdirSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import net from "node:net";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { randomInt } from "node:crypto";

const runtime = resolve(process.argv[2] ?? ""), module_ = resolve(process.argv[3] ?? "");
if (!existsSync(join(runtime, "native-host")) || !existsSync(module_)) {
  console.error("usage: bun test/fuzz-smoke.ts RUNTIME_DIR APP.so [SEED] (RUNTIME_DIR with native-host, module-a.so, libsprout-native.so)");
  process.exit(2);
}
const seed = process.argv[4] !== undefined ? parseInt(process.argv[4], 10) : randomInt(0, 0x100000000);
console.log("seed", seed);
// A deterministic PRNG (not Python's Mersenne Twister, but stable across runs for the same seed: a printed seed reproduces this port's run).
const rand = (s: number) => {
  let a = s >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const rng = rand(seed);
const rr = (a: number, b?: number) => (b === undefined ? Math.floor(rng() * a) : a + Math.floor(rng() * (b - a)));
const choice = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)];

const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok, detail: d.slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : d.slice(0, 300));
};
// A fuzz message read waits at most READ_TIMEOUT for a reply: a malformed or truncated request often gets none, and 2 s per such read was most of the smoke's
// 151 s. The health checks keep the full 2 s.
const READ_TIMEOUT = 250;

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-fuzz-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock", `app app ${module_}`, "host app app.localhost", ""].join("\n"));
const unit = `sb-fuzz-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderrLog = "";
proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); });

let port = 0;
const send = (data: Buffer, read = true, timeoutMs = READ_TIMEOUT): Promise<Buffer | null> => new Promise((resolve) => {
  let settled = false; const fin = (v: Buffer | null) => { if (!settled) { settled = true; resolve(v); } };
  const s = net.createConnection({ host: "127.0.0.1", port }, () => {
    s.write(data);
    if (!read) { s.end(); return fin(Buffer.alloc(0)); }
    s.setTimeout(timeoutMs);
    s.once("data", (d: Buffer) => { s.end(); fin(d); });
  });
  s.on("timeout", () => { s.destroy(); fin(Buffer.alloc(0)); });
  s.on("end", () => fin(Buffer.alloc(0)));
  s.on("error", () => fin(null));
  s.setTimeout(2000);
});
const healthy = async () => {
  const r = await send(Buffer.from("GET / HTTP/1.1\r\nHost: app.localhost\r\nConnection: close\r\n\r\n"), true, 2000);
  return r !== null && r.toString("latin1").startsWith("HTTP/1.1 200") && r.includes(Buffer.from("ok /"));
};
const admin = (data: Buffer): Promise<Buffer | null> => new Promise((resolve) => {
  let settled = false; const fin = (v: Buffer | null) => { if (!settled) { settled = true; resolve(v); } };
  const s = net.createConnection(join(scratch, "admin.sock"), () => {
    s.end(data);
    const chunks: Buffer[] = [];
    s.setTimeout(2000);
    s.on("data", (d: Buffer) => chunks.push(d));
    s.on("end", () => fin(Buffer.concat(chunks)));
  });
  s.on("timeout", () => { s.destroy(); fin(null); });
  s.on("error", () => fin(null));
  s.setTimeout(2000);
});

const HOST = Buffer.from("Host: app.localhost\r\n");
const fuzzHttp = (): Buffer => {
  const kind = rr(12);
  if (kind === 0) return Buffer.from(Array.from({ length: rr(1, 600) }, () => rr(256)));
  if (kind === 1) return Buffer.concat([choice([Buffer.from("GET"), Buffer.from("G\x00T"), Buffer.from("PO ST"), Buffer.from("\xff\xfe"), Buffer.from("get"), Buffer.from("X".repeat(300))]),
    Buffer.from(" / HTTP/1.1\r\n"), HOST, Buffer.from("\r\n")]);
  if (kind === 2) return Buffer.concat([Buffer.from("GET /"), Buffer.from("a".repeat(choice([100, 8000, 70000]))), Buffer.from(" HTTP/1.1\r\n"), HOST, Buffer.from("\r\n")]);
  if (kind === 3) return Buffer.concat([Buffer.from("GET / HTTP/1.1\r\n"), HOST, Buffer.from("X-Big: "), Buffer.from("v".repeat(choice([5000, 70000]))), Buffer.from("\r\n\r\n")]);
  if (kind === 4) return Buffer.concat([Buffer.from("GET / HTTP/1.1\r\n"), HOST, Buffer.from(Array.from({ length: choice([50, 200, 2000]) }, (_, i) => `H${i}: x\r\n`).join("")), Buffer.from("\r\n")]);
  if (kind === 5) return Buffer.concat([Buffer.from("POST / HTTP/1.1\r\n"), HOST, Buffer.from("Content-Length: "), choice([Buffer.from("-1"), Buffer.from("99999999999999999999"), Buffer.from("abc"), Buffer.from("5, 6"), Buffer.from("10")]), Buffer.from("\r\n\r\nhello")]);
  if (kind === 6) return Buffer.from("POST / HTTP/1.1\r\n" + "Host: app.localhost\r\n" + "Content-Length: 5\r\nContent-Length: 7\r\n\r\nhello!!");
  if (kind === 7) return Buffer.concat([Buffer.from("POST / HTTP/1.1\r\n"), HOST, Buffer.from("Transfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n"),
    choice([Buffer.from("0\r\n\r\nGET /smuggled HTTP/1.1\r\n\r\n"), Buffer.from("zz\r\nxx\r\n"), Buffer.from("5\r\nhel")])]);
  if (kind === 8) return Buffer.from((Buffer.concat([Buffer.from("GET / HTTP/1.1\r\n"), HOST, Buffer.from("\r\n")]).toString("latin1")).repeat(rr(2, 40)), "latin1");
  if (kind === 9) return Buffer.concat([Buffer.from("GET / HTTP/1.1\r\n"), HOST, Buffer.from("Header\x00Name: v\r\nBad Header: v\r\nX: a\rb\r\n\r\n")]);
  if (kind === 10) return Buffer.concat([Buffer.from("GET / HTTP/"), choice([Buffer.from("0.9"), Buffer.from("2.0"), Buffer.from("1.1x"), Buffer.from("")]), Buffer.from("\r\n"), HOST, Buffer.from("\r\n")]);
  return Buffer.concat([Buffer.from("POST / HTTP/1.1\r\n"), HOST, Buffer.from("Content-Length: 100000\r\n\r\n"), Buffer.from("x".repeat(rr(0, 5000)))]);
};

try {
  const first: string = await new Promise((done, fail) => {
    let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderrLog.slice(-300))), 15000);
    proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
    proc.on("error", fail); proc.on("exit", (c) => fail(new Error("host exited " + c)));
  });
  port = JSON.parse(first).port as number;

  check("healthy before fuzzing", await healthy());
  const t0 = performance.now(); const n = 3000;
  for (let i = 0; i < n; i++) await send(fuzzHttp(), rng() < 0.3);
  check(`the daemon survives ${n} malformed HTTP messages`, proc.exitCode === null && (await healthy()), `${((performance.now() - t0) / 1000).toFixed(1)} s, seed ${seed}`);
  const words = [Buffer.from("deploy"), Buffer.from("remove"), Buffer.from("host"), Buffer.from("unhost"), Buffer.from("list"), Buffer.from("logs"), Buffer.from("limits"), Buffer.from("rate"), Buffer.from("suspend"), Buffer.from("resume"), Buffer.from("app"), Buffer.from("/etc/passwd"), Buffer.from(".."), Buffer.from("\x00"), Buffer.from("\xff".repeat(10)), Buffer.from("9".repeat(30)), Buffer.from("-1"), Buffer.from("x".repeat(70000))];
  for (let i = 0; i < 1000; i++) {
    let line = Buffer.from(Array.from({ length: rr(0, 6) }, () => choice(words).toString("latin1")).join(" "));
    if (rng() < 0.2) line = Buffer.from(Array.from({ length: rr(1, 300) }, () => rr(256)));
    await admin(Buffer.concat([line, rng() < 0.9 ? Buffer.from("\n") : Buffer.alloc(0)]));
  }
  const listing = (await admin(Buffer.from("list\n"))) ?? Buffer.alloc(0);
  check("the daemon survives 1000 random admin lines", proc.exitCode === null && listing.toString("latin1").trim().split("\n").pop()!.startsWith("ok "), listing.subarray(-80).toString("latin1"));
  // Random lines can be valid commands (remove, unhost, suspend): put the app back first.
  await admin(Buffer.from("resume app\n")); await admin(Buffer.from(`deploy app ${module_}\n`)); await admin(Buffer.from("host app app.localhost\n"));
  check("a well-formed request is answered after the admin fuzzing", await healthy());
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { process.kill(-proc.pid!, "SIGKILL"); } catch {}
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ checks, passed, total: checks.length, seed }));
process.exit(0); // the original fuzz-smoke.py always exits 0; the qualification run reads passed/total from the last line
