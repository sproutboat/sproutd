// Outbound WebSockets on sproutd (compatibility date 2026-11-01): RUNTIME_DIR APP.so. Linux, cgroup v2, systemd --user.
//   bun test/ws-outbound.ts RUNTIME_DIR APP.so
//
// APP.so is test/fixtures/ws-out-app compiled with build/compile-app.ts. The upstream is a small
// echo server here (node:net only). The worker connects out through the frontend's egress socket
// (egress-allow 127.0.0.1), and wakes on the connection's thread through the async pipe.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join, resolve } from "node:path";
import { WS } from "./wsclient.ts";

const argv = process.argv.slice(2);
if (argv.length < 2) {
  console.error("usage: bun test/ws-outbound.ts RUNTIME_DIR APP.so");
  process.exit(2);
}
const runtime = resolve(argv[0]!), module = resolve(argv[1]!);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 200));
};

/** A buffered reader over a socket, as Python's `read(c, n)` was. */
class Reader {
  private buf = Buffer.alloc(0);
  private eof = false;
  private notify: (() => void) | null = null;
  constructor(private sock: net.Socket) {
    sock.on("data", (d: Buffer | string) => { this.buf = Buffer.concat([this.buf, typeof d === "string" ? Buffer.from(d) : d]); this.signal(); });
    sock.on("end", () => { this.eof = true; this.signal(); });
    sock.on("error", () => { this.eof = true; this.signal(); });
  }
  private signal() { if (this.notify) { const n = this.notify; this.notify = null; n(); } }
  async read(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.eof) throw new Error("EOF");
      await new Promise<void>((r) => (this.notify = r));
    }
    const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out;
  }
  async until(delim: string): Promise<Buffer> {
    const d = Buffer.from(delim);
    for (;;) {
      const i = this.buf.indexOf(d);
      if (i >= 0) { const out = this.buf.subarray(0, i + d.length); this.buf = this.buf.subarray(i + d.length); return out; }
      if (this.eof) throw new Error("EOF");
      await new Promise<void>((r) => (this.notify = r));
    }
  }
}

/** The upstream: a small echo server for outbound WebSockets (the Python script's serve_upstream). */
const serveUpstream = () => new Promise<number>((listening) => {
  const srv = net.createServer((c) => {
    const r = new Reader(c);
    void (async () => {
      try {
        const head = (await r.until("\r\n\r\n")).toString("latin1");
        const lines = head.split("\r\n");
        const path = lines[0]!.split(" ")[1]!;
        const hdr: Record<string, string> = {};
        for (const l of lines.slice(1)) { const i = l.indexOf(":"); if (i > 0) hdr[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
        const accept = createHash("sha1").update((hdr["sec-websocket-key"] ?? "") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        const proto = path === "/proto" ? "\r\nSec-WebSocket-Protocol: chat" : "";
        c.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}${proto}\r\n\r\n`);
        for (;;) {
          const b = await r.read(2);
          const op = b[0]! & 15;
          let n = b[1]! & 127;
          if (n === 126) n = (await r.read(2)).readUInt16BE(0);
          else if (n === 127) n = Number((await r.read(8)).readBigUInt64BE(0));
          const mask = (b[1]! & 128) ? await r.read(4) : Buffer.alloc(4);
          const data = Buffer.from(await r.read(n));
          if (b[1]! & 128) for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i & 3]!;
          if (op === 8) { c.write(Buffer.concat([Buffer.from([0x88, data.length]), data])); break; }
          if (op === 1 || op === 2) {
            const reply = op === 1 ? Buffer.concat([Buffer.from("echo:"), data]) : data;
            const head2 = reply.length < 126 ? Buffer.from([0x80 | op, reply.length])
              : reply.length < 65536 ? Buffer.concat([Buffer.from([0x80 | op, 126]), Buffer.from([(reply.length >> 8) & 0xff, reply.length & 0xff])])
                : (() => { const l = Buffer.alloc(8); l.writeBigUInt64BE(BigInt(reply.length)); return Buffer.concat([Buffer.from([0x80 | op, 127]), l]); })();
            c.write(Buffer.concat([head2, reply]));
          }
        }
      } catch { /* the peer went away */ }
      finally { c.destroy(); }
    })();
  });
  srv.listen(0, "127.0.0.1", () => listening((srv.address() as net.AddressInfo).port));
});

const up = await serveUpstream();
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-wsout-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
const HOST = "out.localhost";
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "egress-allow 127.0.0.1", "admin admin.sock", `app out ${module}`, `host out ${HOST}`, ""].join("\n"));
const unit = `sb-wsout-${process.pid}`;
const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", openSync(join(scratch, "stderr.log"), "w")], detached: true });

let port = 0;
const get = (path: string) => new Promise<{ status: number; body: Buffer }>((done) => {
  const req = http.request({ host: "127.0.0.1", port, path, agent: false, timeout: 60000, headers: { Host: HOST } }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (d) => chunks.push(Buffer.from(d)));
    res.on("end", () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
  });
  req.on("error", (e) => done({ status: 0, body: Buffer.from(String(e)) }));
  req.on("timeout", () => req.destroy(new Error("timed out")));
  req.end();
});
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
  const plain = await get("/");
  check("plain request served", plain.status === 200 && plain.body.toString() === "ok");
  const ctor = await get(`/ctor?up=${up}`);
  check("new WebSocket(url): open with the chosen subprotocol, text and bytes echoed, close with its code",
    ctor.status === 200 && JSON.stringify(JSON.parse(ctor.body.toString("utf8"))) === JSON.stringify(["open chat 1", "m:echo:hi", "b:1,2,3", "close 1000 done true"]), ctor.body.toString());
  const fetched = await get(`/fetch?up=${up}`);
  check("fetch() with Upgrade: websocket gives a 101 and a socket", fetched.status === 200 && JSON.stringify(JSON.parse(fetched.body.toString("utf8"))) === JSON.stringify([101, "echo:one"]), fetched.body.toString());
  const w = await WS.connect(port, `/proxy?up=${up}`, { host: HOST, protocols: ["chat"] });
  w.send("via proxy"); const m = await w.recv(); await w.close();
  check("returning the upstream upgrade relays the client to it", m.kind === "text" && m.text === "echo:via proxy" && w.headers["sec-websocket-protocol"] === "chat", JSON.stringify([m, w.headers]));
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { proc.kill(); } catch {}
  if (checks.some((c) => !c.ok)) {
    const log = join(scratch, "apps", "out.log");
    console.log("--- app log"); console.log(existsSync(log) ? readFileSync(log, "utf8").slice(-3000) : "(none)");
    console.log("--- stderr"); console.log(readFileSync(join(scratch, "stderr.log"), "utf8").slice(-2000));
  }
  rmSync(scratch, { recursive: true, force: true });
}
const failed = checks.filter((c) => !c.ok);
console.log(JSON.stringify({ checks: checks.length, failed: failed.length }));
process.exit(failed.length ? 1 : 0);
