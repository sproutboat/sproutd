// WebSockets and streamed request bodies (B19) smoke: RUNTIME_DIR WS_APP.so [OLD_APP.so]. Linux, cgroup v2, systemd --user.
//   bun test/ws-smoke.ts RUNTIME_DIR WS_APP.so [OLD_APP.so]
//
// WS_APP.so is test/fixtures/ws-app (compatibility date 2026-10-30) compiled with build/compile-app.ts;
// OLD_APP.so, when given, any app before 2026-10-27 (test/fixtures/stream-app.js at 2026-10-01): its
// request bodies must stay buffered, 1 MiB. The app runs at the default memory limit (32 MiB), so the
// 100 MiB upload also shows that a streamed body does not accumulate in the worker. docs/websockets.md
// has the design; test/ws-diff.ts compares the same app with workerd.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";
import { postBody, uploadChunked } from "./http-chunked.ts";
import { WS, type Message } from "./wsclient.ts";

const argv = process.argv.slice(2);
if (argv.length < 2) {
  console.error("usage: bun test/ws-smoke.ts RUNTIME_DIR WS_APP.so [OLD_APP.so]");
  process.exit(2);
}
const runtime = resolve(argv[0]!), module = resolve(argv[1]!), old = argv[2] ? resolve(argv[2]) : null;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 200));
};
const HOST = "ws.localhost";

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-ws-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
const lines = [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "reap-ms 300", "admin admin.sock", `app ws ${module}`, `host ws ${HOST}`];
if (old) lines.push(`app old ${old}`, "host old old.localhost");
writeFileSync(join(scratch, "sproutd.conf"), lines.join("\n") + "\n");
const unit = `sb-ws-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", openSync(join(scratch, "stderr.log"), "w")], detached: true });

let port = 0;
const httpReq = (method: string, path: string, o: { body?: Uint8Array | string; headers?: Record<string, string>; host?: string; timeout?: number } = {}) => new Promise<{ status: number; body: Buffer }>((done) => {
  const req = http.request({ host: "127.0.0.1", port, path, method, agent: false, timeout: o.timeout ?? 120000,
    headers: { Host: o.host ?? HOST, ...(o.headers ?? {}) } }, (r) => {
    const chunks: Buffer[] = [];
    r.on("data", (d) => chunks.push(Buffer.from(d)));
    r.on("end", () => done({ status: r.statusCode ?? 0, body: Buffer.concat(chunks) }));
  });
  req.on("error", (e) => done({ status: 0, body: Buffer.from(String(e)) }));
  req.on("timeout", () => req.destroy(new Error("timed out")));
  req.end(o.body);
});
const ws = (path: string, opts: { protocols?: string[]; timeout?: number } = {}) => WS.connect(port, path, { host: HOST, ...opts });
const admin = (...lines: string[]) => adminSocket(join(scratch, "admin.sock"), ...lines);
const asleep = async (app = "ws") => (await admin("list")).split("\n").some((l) => l.startsWith("app ") && JSON.stringify(l.split(/\s+/).slice(1, 3)) === JSON.stringify([app, "asleep"]));
const closes = async (): Promise<any> => { await sleep(300); const r = await httpReq("GET", "/closes"); return r.status === 200 ? JSON.parse(r.body.toString("utf8")) : r.body.toString("utf8"); };
const wait = async (cond: () => boolean | Promise<boolean>, seconds: number) => {
  const deadline = performance.now() + seconds * 1000;
  while (performance.now() < deadline) { if (await cond()) return true; await sleep(100); }
  return cond();
};
const rssKib = (pid: number | undefined) => {
  try {
    const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((l) => l.startsWith("VmRSS"));
    return Number(line?.split(/\s+/)[1] ?? -1);
  } catch { return -1; }
};
const asTuple = (m: Message) => m.kind === "binary" ? ["binary", Array.from(m.bytes)] : m.kind === "text" ? ["text", m.text] : ["close", [m.code, m.reason]];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

try {
  const first = await new Promise<string>((done) => {
    let buf = "";
    proc.stdout!.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) done(buf.slice(0, i)); });
    proc.on("exit", () => done(""));
    setTimeout(() => done(""), 30000);
  });
  proc.stdout!.resume();
  if (!first.startsWith("{")) throw new Error("the daemon did not start");
  port = JSON.parse(first).port as number;
  const plainAnswer = await httpReq("GET", "/");
  check("plain request served", plainAnswer.status === 200 && plainAnswer.body.toString() === "ok");

  // --- WebSockets -----------------------------------------------------------------------
  let w = await ws("/echo");
  w.send("hi"); const a = await w.recv();
  w.send(new Uint8Array([0, 1, 255])); const b = await w.recv();
  w.send("héllo ✓"); const c = await w.recv();
  check("echo: text, binary and UTF-8 round-trip", same([asTuple(a), asTuple(b), asTuple(c)], [["text", "echo:hi"], ["binary", [0, 1, 255]], ["text", "echo:héllo ✓"]]), JSON.stringify([asTuple(a), asTuple(b), asTuple(c)]));
  check("the internal x-sb-websocket header never reaches the client", !("x-sb-websocket" in w.headers), JSON.stringify(w.headers));
  await w.close();
  w = await ws("/hello"); const hello = await w.recv(); await w.close();
  check("a message sent before the 101 follows the handshake", same(asTuple(hello), ["text", "hello before the response"]), asTuple(hello));
  w = await ws("/protocol", { protocols: ["chat.v2", "x"] }); const proto = w.headers["sec-websocket-protocol"]; await w.close();
  check("the subprotocol the app chose is in the handshake", proto === "chat.v2", proto);
  const plain = await httpReq("GET", "/echo");
  check("a request that is not an upgrade gets the app's plain answer", plain.status === 426 && plain.body.toString() === "expected a WebSocket upgrade", `${plain.status} ${plain.body.toString()}`);

  const room = await Promise.all(["a", "b", "c"].map((n) => ws(`/chat?room=r&name=${n}`)));
  for (let i = 0; i < room.length; i++) for (let j = 0; j < 3 - i; j++) await room[i]!.recv();  // join notices
  room[1]!.send("hello room");
  const got = await Promise.all(room.map((x) => x.recv()));
  check("a Durable Object chat room broadcasts to every member", same(got.map(asTuple), [["text", "b: hello room"], ["text", "b: hello room"], ["text", "b: hello room"]]), JSON.stringify(got.map(asTuple)));
  await room[2]!.close(4005, "off");
  const after = [await room[0]!.recv(), await room[1]!.recv()];
  check("a member leaving is seen by the rest (webSocketClose)", same(after.map(asTuple), [["text", "c left"], ["text", "c left"]]), JSON.stringify(after.map(asTuple)));
  for (const x of room.slice(0, 2)) await x.close();

  const many = await Promise.all(Array.from({ length: 12 }, () => ws("/echo")));
  const answered = await httpReq("GET", "/");
  for (let i = 0; i < many.length; i++) many[i]!.send(String(i));
  const replies = await Promise.all(many.map((x) => x.recv()));
  check("12 open sockets hold no request slot: a request is answered", answered.status === 200 && answered.body.toString() === "ok", `${answered.status} ${answered.body.toString()}`);
  check("and each of the 12 sockets answers", same(replies.map(asTuple), Array.from({ length: 12 }, (_, i) => ["text", `echo:${i}`])), JSON.stringify(replies.slice(0, 3).map(asTuple)));
  for (const x of many) await x.close();

  await closes();
  w = await ws("/close?code=4001&reason=bye"); w.send("close"); const closeMsg = await w.recv(); await w.close();
  check("the app's close code and reason reach the client", same(asTuple(closeMsg), ["close", [4001, "bye"]]), asTuple(closeMsg));
  await closes(); w = await ws("/echo"); const answer = await w.close(4002, "later"); const seen = await closes();
  check("the client's close code reaches the app (wasClean)", same(answer, [4002, "later"]) && same(seen, [["echo", 4002, "later", true]]), JSON.stringify([answer, seen]));
  w = await ws("/echo"); w.send("x"); await w.recv(); w.drop(); const dropped = await closes();
  check("a dropped connection is 1006, not clean", same(dropped, [["echo", 1006, "WebSocket disconnected without sending Close frame.", false]]), JSON.stringify(dropped));

  const payload = Buffer.alloc(256 * (3 << 12));
  for (let i = 0; i < payload.length; i++) payload[i] = i % 256;
  w = await ws("/echo"); w.send(payload); const echoed = await w.recv(); await w.close();
  check("a 3 MiB message (two IPC frames) round-trips intact", echoed.kind === "binary" && Buffer.from(echoed.bytes).equals(payload), `${echoed.kind} ${echoed.kind === "binary" ? echoed.bytes.length : 0}`);
  w = await ws("/size");
  let big: Message;
  try { w.send(new Uint8Array((32 << 20) + 1)); big = await w.recv(); }
  catch (e) { big = { kind: "close", code: -1, reason: String(e) }; }
  try { w.closeSocket(); } catch {}
  check("a message over 32 MiB closes the socket (1009)", big.kind === "close" && (big.code === -1 || big.code === 1009), `${big.kind} ${big.kind === "close" ? big.code : ""}`);
  const afterBig = await httpReq("GET", "/");
  check("the app answers after it", afterBig.status === 200 && afterBig.body.toString() === "ok");

  // A second open socket keeps the worker (and the app's record of closes) from being reaped
  // (reap-ms 300) while the flood's close event is still on its way.
  const keepAlive = await ws("/echo"); keepAlive.send("x"); await keepAlive.recv(); await closes();
  w = await ws("/flood?n=64&size=1048576", { timeout: 30 }); w.send("go"); await sleep(4000);
  const hostRss = rssKib(proc.pid);
  let n = 0, last: string | null = null;
  try {
    for (;;) {
      const m = await w.recv();
      if (m.kind === "close" || (m.kind === "text" && m.text === "done")) { last = m.kind === "text" ? m.text : "close"; break; }
      n++;
    }
  } catch { last = "dropped"; }
  // The app hears of it once its send loop has drained (sends wait while 8 MiB is queued).
  let floodSeen: any[] = [];
  for (let i = 0; i < 30; i++) { floodSeen = floodSeen.concat((await closes()) as any[]); if (floodSeen.length) break; }
  check("a client 8 MiB behind is dropped, not buffered without end", last === "dropped" && n < 64, `${n} ${last}`);
  check("the app sees it as 1006", same(floodSeen.slice(0, 1), [["flood", 1006, "WebSocket disconnected without sending Close frame.", false]]), JSON.stringify(floodSeen));
  check("the frontend held no more than about the cut-off", hostRss > 0 && hostRss < 160 * 1024, `${hostRss} KiB RSS`);
  const afterFlood = await httpReq("GET", "/");
  check("the app answers after a dropped flood", afterFlood.status === 200 && afterFlood.body.toString() === "ok");
  await keepAlive.close();

  w = await ws("/echo"); await sleep(1200);
  check("an open socket keeps its worker past the reap delay", !(await asleep()));
  w.send("still"); const still = await w.recv(); await w.close();
  check("and still answers on it", same(asTuple(still), ["text", "echo:still"]), asTuple(still));
  check("with every socket closed the worker is reaped", await wait(asleep, 3));
  w = await ws("/echo"); w.send("again"); const again = await w.recv();
  check("a reaped app wakes for an upgrade", same(asTuple(again), ["text", "echo:again"]), asTuple(again));
  const t0 = performance.now(); const reply = await admin(`deploy ws ${module}`);
  let swapped: Message;
  try { swapped = await w.recv(); } catch (e) { swapped = { kind: "close", code: -1, reason: String(e) }; }
  w.closeSocket();
  check("a redeploy closes open sockets with 1012 and swaps", reply === "ok replaced ws" && swapped.kind === "close" && swapped.code === 1012 && swapped.reason === "service restart",
    JSON.stringify([reply, swapped.kind === "close" ? [swapped.code, swapped.reason] : swapped, Math.round((performance.now() - t0) / 100) / 10]));
  w = await ws("/echo"); w.send("new"); const fresh = await w.recv(); await w.close();
  check("the new worker takes sockets", same(asTuple(fresh), ["text", "echo:new"]), asTuple(fresh));

  // --- Streamed request bodies -------------------------------------------------------------
  const total = 100 << 20;
  let want = 0;
  for (let at = 0; at < total; at += 65536) for (let i = 0; i < 65536; i += 4096) want = (want + (at + i) % 251) % 65521;
  const chunk64 = (at: number, chunk: Buffer) => { for (let i = 0; i < chunk.length; i += 4096) chunk[i] = (at + i) % 251; };
  const upStart = performance.now();
  const counted = await uploadChunked(port, HOST, "/count", total, chunk64);
  check("a 100 MiB chunked upload streams through a 32 MiB app", counted.status === 200 && same(JSON.parse(counted.body || "{}"), { bytes: total, sum: want }),
    JSON.stringify([counted.status, counted.body.slice(0, 120), `${((performance.now() - upStart) / 1000).toFixed(1)} s`]));
  const tooBig = await new Promise<string>((done) => {
    const s = net.connect(port, "127.0.0.1"); let head = "";
    s.on("connect", () => s.write(`POST /count HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: ${150 << 20}\r\n\r\n`));
    s.on("data", (d) => { head += d.toString("latin1"); if (head.includes("\r\n")) { done(head.split("\r\n")[0]!); s.destroy(); } });
    s.on("error", () => done(""));
    setTimeout(() => { done(head.split("\r\n")[0] ?? ""); s.destroy(); }, 10000);
  });
  check("a Content-Length over 100 MiB gets 413 before the handler runs", tooBig === "HTTP/1.1 413 Payload Too Large", tooBig);
  const upload = Buffer.alloc(256 * (5 << 12));
  for (let i = 0; i < upload.length; i++) upload[i] = i % 256;
  const echoBody = await httpReq("POST", "/echo-body", { body: upload });
  check("new Response(request.body) echoes a 5 MiB upload", echoBody.status === 200 && echoBody.body.equals(upload), `${echoBody.status} ${echoBody.body.length}`);
  const textBody = await httpReq("POST", "/text", { body: Buffer.from("héllo wörld ✓") });
  check("request.text() reads a streamed body", textBody.status === 200 && same(JSON.parse(textBody.body.toString("utf8")), { length: 13, head: "héllo wö" }), textBody.body.toString("utf8"));
  // The app answers without reading this body. Python's http.client had written all of it first;
  // Bun's node:http client drops the rest as soon as the answer arrives, and the host then never sees
  // the last chunk: the request stays counted as still arriving and the worker is never reaped.
  const ignored = await postBody(port, HOST, "/ignore", Buffer.alloc(4 << 20));
  const afterIgnore = await httpReq("POST", "/text", { body: Buffer.from("after") });
  check("a body nobody reads is discarded; the next request is answered", ignored.status === 200 && ignored.body === "ignored" && afterIgnore.status === 200,
    `${ignored.status} ${ignored.body} ${afterIgnore.status} ${afterIgnore.body.toString()}`);
  await new Promise<void>((done) => {
    const s = net.connect(port, "127.0.0.1");
    s.on("connect", () => { s.write(`POST /count HTTP/1.1\r\nHost: ${HOST}\r\nContent-Length: ${50 << 20}\r\n\r\n`); s.write(Buffer.alloc(1 << 20)); });
    setTimeout(() => { s.destroy(); done(); }, 300);
    s.on("error", () => done());
  });
  check("a client that leaves mid-upload does not wedge the app", (await httpReq("GET", "/")).status === 200 && (await httpReq("GET", "/")).body.toString() === "ok");
  check("and the worker is reaped afterwards", await wait(asleep, 4));
  if (old) {
    const oldBig = await httpReq("POST", "/", { body: Buffer.alloc(2 << 20), host: "old.localhost" });
    check("an app before 2026-10-27 keeps the buffered 1 MiB body (413)", oldBig.status === 413, `${oldBig.status} ${oldBig.body.toString().slice(0, 60)}`);
    const oldSmall = await httpReq("POST", "/", { body: "small", host: "old.localhost" });
    check("and is served as before", oldSmall.status === 200, `${oldSmall.status} ${oldSmall.body.toString().slice(0, 60)}`);
  }

  check("sproutd is still running", proc.exitCode === null && proc.signalCode === null);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`], { stdout: "ignore", stderr: "ignore" });
  try { proc.kill(); } catch {}
  rmSync(scratch, { recursive: true, force: true });
  // As the Python script: the summary is printed even when a check threw; the qualification run reads this JSON line.
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
}
// As the Python script: exit status 0 whatever the checks said (the JSON line carries the counts).
process.exit(0);
