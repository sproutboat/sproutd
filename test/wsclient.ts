// A small RFC 6455 client for the B19 smokes (stdlib only: box-a has no websockets module).
//
//   const ws = await WS.connect(port, "/echo", { host: "ws.localhost" });   // throws Refused(status, headers, body) on no 101
//   await ws.send("text"); await ws.send(bytes);                              // masked, as a client must
//   await ws.recv();                                                          // { kind: "text", text } | { kind: "binary", bytes } | { kind: "close", code, reason }; answers pings
//   await ws.close(code, reason) sends a close frame and waits for the answer (or EOF)
//
// Bun's own WebSocket cannot send a message past 32 MiB or read a raw close code with full control,
// so the B19 smokes drive RFC 6455 over a net socket, exactly as wsclient.py did.
import net from "node:net";
import { randomBytes } from "node:crypto";

/** Python's repr() of a bytes value, as Refused's message carried it (`b'...'`). */
const reprBytes = (body: Uint8Array): string => {
  let out = "b'";
  for (const byte of body) {
    if (byte === 0x5c) out += "\\\\";
    else if (byte === 0x27) out += "\\'";
    else if (byte === 0x0a) out += "\\n";
    else if (byte === 0x0d) out += "\\r";
    else if (byte === 0x09) out += "\\t";
    else if (byte >= 32 && byte < 127) out += String.fromCharCode(byte);
    else out += "\\x" + byte.toString(16).padStart(2, "0");
  }
  return out + "'";
};

export class Refused extends Error {
  constructor(public status: number, public headers: Record<string, string>, public body: Uint8Array) {
    super(`${status} ${reprBytes(body.slice(0, 80))}`);
    this.name = "Refused";
  }
}

/** Thrown when the peer closes the TCP connection (Python's EOFError; the name is kept so a case's THROWS text matches). */
export class WSClosed extends Error {
  constructor() {
    super("connection closed");
    this.name = "EOFError";
  }
}

export type Message =
  | { kind: "text"; text: string }
  | { kind: "binary"; bytes: Uint8Array }
  | { kind: "close"; code: number; reason: string };

export interface WSOptions {
  host?: string;
  protocols?: string[];
  timeout?: number;
  headers?: Record<string, string>;
}

export class WS {
  status = 0;
  headers: Record<string, string> = {};
  closed: [number, string] | null = null;
  private sock!: net.Socket;
  private buf: Buffer = Buffer.alloc(0);
  private eof = false;
  private socketError: Error | null = null;
  private notify: (() => void) | null = null;

  private constructor() {}

  static async connect(port: number, path: string, opts: WSOptions = {}): Promise<WS> {
    const ws = new WS();
    const { host = "localhost", protocols, timeout = 10, headers } = opts;
    ws.sock = net.createConnection({ port, host: "127.0.0.1" });
    ws.sock.setNoDelay(true);
    ws.sock.setTimeout(timeout * 1000);
    ws.sock.on("timeout", () => { ws.socketError = new Error("timed out"); ws.sock.destroy(); ws.signal(); });
    ws.sock.on("data", (chunk: Buffer | string) => { ws.buf = Buffer.concat([ws.buf, typeof chunk === "string" ? Buffer.from(chunk) : chunk]); ws.signal(); });
    ws.sock.on("end", () => { ws.eof = true; ws.signal(); });
    ws.sock.on("error", (e) => { ws.socketError = e; ws.signal(); });
    await new Promise<void>((res, rej) => { ws.sock.once("connect", res); ws.sock.once("error", rej); });
    const key = randomBytes(16).toString("base64");
    const lines = [
      `GET ${path} HTTP/1.1`, `Host: ${host}`, "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`, "Sec-WebSocket-Version: 13",
    ];
    if (protocols) lines.push("Sec-WebSocket-Protocol: " + protocols.join(", "));
    for (const [k, v] of Object.entries(headers ?? {})) lines.push(`${k}: ${v}`);
    ws.sock.write(lines.join("\r\n") + "\r\n\r\n");
    const head = await ws.readUntil("\r\n\r\n");
    const rest = head.toString("latin1").split("\r\n");
    ws.status = Number((rest.shift() ?? "").split(" ")[1] ?? 0);
    for (const l of rest) {
      const i = l.indexOf(":");
      if (i > 0) ws.headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim();
    }
    if (ws.status !== 101) {
      const n = Number(ws.headers["content-length"] ?? 0) || 0;
      let body = ws.takeRemaining();
      while (body.length < n) {
        try { body = Buffer.concat([body, await ws.readExactly(Math.min(65536, n - body.length))]); }
        catch { break; }
      }
      ws.sock.destroy();
      throw new Refused(ws.status, ws.headers, new Uint8Array(body));
    }
    return ws;
  }

  private signal() { if (this.notify) { const n = this.notify; this.notify = null; n(); } }

  private async waitData(seen: number): Promise<void> {
    // Nothing new arrived and the connection is open: wait for the next event. (Checking `buf.length`
    // alone spun when a partial read was larger than zero but smaller than the read, as a 3 MiB
    // message split over TCP reads was: the await resolved at once, forever.)
    if (this.buf.length !== seen || this.eof || this.socketError) return;
    await new Promise<void>((resolve) => { this.notify = resolve; });
  }

  private async readExactly(n: number): Promise<Buffer> {
    while (this.buf.length < n) {
      if (this.eof) throw new WSClosed();
      if (this.socketError) throw this.socketError;
      await this.waitData(this.buf.length);
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  private async readUntil(delim: string): Promise<Buffer> {
    const db = Buffer.from(delim);
    for (;;) {
      const idx = this.buf.indexOf(db);
      if (idx >= 0) {
        const out = this.buf.subarray(0, idx + db.length);
        this.buf = this.buf.subarray(idx + db.length);
        return out;
      }
      if (this.eof) throw new WSClosed();
      if (this.socketError) throw this.socketError;
      await this.waitData(this.buf.length);
    }
  }

  private takeRemaining(): Buffer { const b = this.buf; this.buf = Buffer.alloc(0); return b; }

  private frame(opcode: number, payload: Uint8Array, fin = true): void {
    const head: number[] = [(fin ? 0x80 : 0) | opcode];
    const n = payload.length;
    if (n < 126) head.push(0x80 | n);
    else if (n < 65536) { head.push(0x80 | 126, (n >> 8) & 0xff, n & 0xff); }
    else { head.push(0x80 | 127); const len = Buffer.alloc(8); len.writeBigUInt64BE(BigInt(n)); for (const b of len) head.push(b); }
    const mask = randomBytes(4);
    let masked = payload;
    if (n) {
      const out = Buffer.alloc(n);
      for (let i = 0; i < n; i++) out[i] = payload[i]! ^ mask[i & 3]!;
      masked = out;
    }
    this.sock.write(Buffer.concat([Buffer.from(head), mask, Buffer.from(masked)]));
  }

  send(data: string | Uint8Array): void {
    if (typeof data === "string") this.frame(1, new TextEncoder().encode(data));
    else this.frame(2, new Uint8Array(data));
  }

  async recv(): Promise<Message> {
    let message = Buffer.alloc(0);
    let kind: 1 | 2 | null = null;
    for (;;) {
      const b = await this.readExactly(2);
      const b0 = b[0]!, b1 = b[1]!;
      const fin = b0 & 0x80, opcode = b0 & 0x0f;
      let n = b1 & 0x7f;
      if (n === 126) n = (await this.readExactly(2)).readUInt16BE(0);
      else if (n === 127) n = Number((await this.readExactly(8)).readBigUInt64BE(0));
      if (b1 & 0x80) throw new Error("a server must not mask");
      const payload = await this.readExactly(n);
      if (opcode === 9) { this.frame(10, payload); continue; }
      if (opcode === 10) continue;
      if (opcode === 8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.subarray(2).toString("utf8");
        this.closed = [code, reason];
        return { kind: "close", code, reason };
      }
      if (opcode === 1 || opcode === 2) kind = opcode;
      message = Buffer.concat([message, payload]);
      if (fin) return kind === 1 ? { kind: "text", text: message.toString("utf8") } : { kind: "binary", bytes: new Uint8Array(message) };
    }
  }

  async close(code: number | null = 1000, reason = ""): Promise<[number, string] | null> {
    let payload = new Uint8Array(0);
    if (code !== null) {
      const c = Buffer.alloc(2); c.writeUInt16BE(code);
      payload = new Uint8Array(Buffer.concat([c, Buffer.from(reason)]));
    }
    try {
      this.frame(8, payload);
      while (this.closed === null) await this.recv();
    } catch {
      /* EOF or a socket error: the peer is gone */
    }
    this.sock.destroy();
    return this.closed;
  }

  /** Close the TCP connection without a close frame (a dropped connection). */
  drop(): void {
    this.sock.end();
  }

  /** Drop the TCP connection at once, whatever the WebSocket state (Python's `w.sock.close()`). */
  closeSocket(): void {
    this.sock.destroy();
  }
}
