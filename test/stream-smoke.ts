// Streamed response bodies (B19) smoke: RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user.
//   bun test/stream-smoke.ts RUNTIME_DIR APP.so
//
// APP.so is test/fixtures/stream-app.js compiled with build/compile-app.ts. A ReadableStream
// body must reach the client chunk by chunk through the worker: /sse writes three chunks
// 300 ms apart, /big more than one IPC frame, /instant everything before the handler
// returns, and /ticks a chunk every 100 ms until the client goes away, which must cancel
// the source. With reap-ms 300, an open stream keeps its worker.
import { spawn } from "bun";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { request } from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) { console.error("usage: bun test/stream-smoke.ts RUNTIME_DIR APP.so"); process.exit(2); }
const runtime = resolve(runtimeArg);
const module = resolve(moduleArg);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : String(detail).slice(0, 200));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const firstLine = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return buf.split("\n")[0] ?? "";
    buf += new TextDecoder().decode(value);
    const i = buf.indexOf("\n");
    if (i >= 0) return buf.slice(0, i);
  }
};

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-st-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "reap-ms 300", "admin admin.sock", `app st ${module}`, "host st st.localhost", ""].join("\n"));
const admin = (...lines: string[]) => adminSocket(join(scratch, "admin.sock"), ...lines);
const unit = `sb-st-${process.pid}`;
const proc = spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=256M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) });
const log = () => (existsSync(join(scratch, "apps", "st.log")) ? readFileSync(join(scratch, "apps", "st.log"), "utf8") : "");

let port = 0;
type Get = { status: number; body: Buffer; headers: Record<string, string> };
const get = (path: string): Promise<Get> => new Promise((res) => {
  const r = request({ host: "127.0.0.1", port, path, headers: { Host: `st.localhost:${port}` }, timeout: 30000 }, (m) => {
    const chunks: Buffer[] = [];
    m.on("data", (d) => chunks.push(Buffer.from(d)));
    m.on("end", () => res({ status: m.statusCode ?? 0, body: Buffer.concat(chunks), headers: Object.fromEntries(Object.entries(m.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v)])) }));
  });
  r.on("error", (e) => res({ status: 0, body: Buffer.from(String(e)), headers: {} })); r.on("timeout", () => r.destroy()); r.end();
});
// A raw read of the response, timestamping each chunk as it arrives (the SSE chunks must arrive 300 ms apart).
const timed = (path: string): Promise<{ status: number; headers: Record<string, string>; arrivals: number[]; data: Buffer }> => new Promise((res) => {
  const t0 = Date.now(); const arrivals: number[] = []; const chunks: Buffer[] = [];
  const r = request({ host: "127.0.0.1", port, path, headers: { Host: `st.localhost:${port}` }, timeout: 30000 }, (m) => {
    m.on("data", (d) => { arrivals.push(Date.now() - t0); chunks.push(Buffer.from(d)); });
    m.on("end", () => res({ status: m.statusCode ?? 0, headers: Object.fromEntries(Object.entries(m.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v)])), arrivals, data: Buffer.concat(chunks) }));
  });
  r.on("error", (e) => res({ status: 0, headers: {}, arrivals, data: Buffer.from(String(e)) })); r.on("timeout", () => r.destroy()); r.end();
});

try {
  const first = await firstLine(proc.stdout);
  port = JSON.parse(first).port as number;
  const asleep = async () => (await admin("list")).includes("asleep");

  const plain = await get("/");
  check("plain request served", plain.status === 200 && plain.body.toString() === "ok");

  const sse = await timed("/sse");
  check("an SSE body arrives in full", sse.data.toString() === "data: 0\n\ndata: 1\n\ndata: 2\n\n", sse.data.toString());
  check("its chunks arrive as they are written", sse.arrivals.length >= 3 && sse.arrivals[0]! < 250 && sse.arrivals[sse.arrivals.length - 1]! - sse.arrivals[0]! > 400, JSON.stringify(sse.arrivals));
  check("it is sent chunked, with its own headers", sse.headers["transfer-encoding"] === "chunked" && sse.headers["content-type"] === "text/event-stream", JSON.stringify(sse.headers));
  check("the internal x-sb-stream header never reaches the client", !("x-sb-stream" in sse.headers), JSON.stringify(sse.headers));

  const big = await get("/big?n=80");
  const expected = Buffer.alloc(80 * 65536);
  for (let i = 0; i < 80; i++) expected.fill(97 + (i % 26), i * 65536, (i + 1) * 65536);
  check("a 5 MiB stream (more than one 2 MiB IPC frame) arrives intact", big.status === 200 && big.body.equals(expected), `${big.status} ${big.body.length} bytes`);

  const instant = await get("/instant");
  check("chunks written before the reply are held and sent after it", instant.status === 201 && instant.body.toString() === "one,two,three" && instant.headers["x-kind"] === "instant", `${instant.status} ${instant.body.toString()} ${JSON.stringify(instant.headers)}`);

  for (const [path, want] of [["/u8", Buffer.from([104, 105, 0, 255, 10])], ["/ab", Buffer.alloc(70000, 0x62)], ["/u8view", Buffer.from([3, 4, 5])], ["/u8empty", Buffer.alloc(0)]] as const) {
    const g = await get(path);
    check(`a byte body (${path}) is sent with its own length`, g.status === 200 && g.body.equals(want) && g.headers["content-length"] === String(want.length), `${g.status} ${g.body.length} bytes, content-length ${g.headers["content-length"]}`);
  }

  const streams = [0, 1, 2, 3].map(() => get("/sse").then((g) => g.body));
  await sleep(100);
  const whileOpen = await get("/");
  const results = await Promise.all(streams);
  check("four streams at once each arrive intact", results.every((b) => b.toString() === "data: 0\n\ndata: 1\n\ndata: 2\n\n"), JSON.stringify(results.map((b) => b.length)));
  check("a plain request is answered while streams are open", whileOpen.status === 200 && whileOpen.body.toString() === "ok", `${whileOpen.status} ${whileOpen.body.toString()}`);

  // /ticks: read the first chunk, hold the connection, then close it abruptly.
  const ticks = await new Promise<{ first: string; destroy: () => void }>((res) => {
    const r = request({ host: "127.0.0.1", port, path: "/ticks?id=1", headers: { Host: `st.localhost:${port}` }, timeout: 30000 }, (m) => {
      let first = "";
      const onData = (d: Buffer) => { first += d.toString(); if (first.length >= 6) { m.off("data", onData); res({ first, destroy: () => m.destroy() }); } };
      m.on("data", onData);
      m.on("end", () => res({ first, destroy: () => {} }));
      m.on("error", () => res({ first, destroy: () => {} }));
    });
    r.on("error", () => res({ first: "", destroy: () => {} }));
    r.end();
  });
  await sleep(1200);
  check("an open stream keeps its worker past the reap delay", !(await asleep()) && ticks.first.startsWith("tick 0"), ticks.first);
  ticks.destroy();
  const deadline = Date.now() + 3000;
  while (!log().includes("cancelled 1") && Date.now() < deadline) await sleep(100);
  check("a client that goes away cancels the source", log().includes("cancelled 1"), log().slice(-200));
  check("the app still answers afterwards", (await get("/")).body.toString() === "ok");
  await sleep(1500);
  check("with every stream closed the worker is reaped", await asleep());
  check("the app wakes again and streams", (await get("/instant")).body.toString() === "one,two,three");
  check("sproutd is still running", proc.exitCode === null, readFileSync(join(scratch, "stderr.log"), "utf8").slice(-300));
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { proc.kill(); } catch {}
  await proc.exited;
  rmSync(scratch, { recursive: true, force: true });
  // As the Python script: the summary is printed even when a check threw; the qualification run reads this JSON line.
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
// As the Python script: exit status 0 whatever the checks said (the JSON line carries the counts).
process.exit(0);
