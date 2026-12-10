// Raw-socket requests for the B19 smokes where Bun's node:http client does not behave as Python's
// http.client did. Two shapes:
//   - a chunked (Transfer-Encoding: chunked) upload, as http.client with `encode_chunked=True` wrote
//     it: node:http closed the connection mid-way through a 100 MiB body ("The socket connection was
//     closed unexpectedly"). It asks for Connection: close, so the answer ends at EOF.
//   - a Content-Length body written to the end before the answer is read, as http.client did for every
//     request: node:http takes an answer that arrives before the body is done (an app that responds
//     without reading it) and then drops the rest of the body. The host then never delivers the last
//     chunk, and its streamed request stays counted as still arriving, so the worker never reaps.
import net from "node:net";

type Answer = { status: number; body: string };

const decode = (raw: Buffer): Answer => {
  const at = raw.indexOf("\r\n\r\n");
  if (at < 0) return { status: 0, body: raw.toString("utf8").slice(0, 200) };
  const head = raw.subarray(0, at).toString("latin1").split("\r\n");
  const status = Number(head[0]?.split(" ")[1] ?? 0);
  let body = raw.subarray(at + 4);
  const headers = new Map<string, string>();
  for (const line of head.slice(1)) { const i = line.indexOf(":"); if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()); }
  if (String(headers.get("transfer-encoding") ?? "").toLowerCase().includes("chunked")) {
    const parts: Buffer[] = [];
    let rest = body;
    for (;;) {
      const nl = rest.indexOf("\r\n");
      if (nl < 0) break;
      const size = parseInt(rest.subarray(0, nl).toString("latin1"), 16);
      if (!Number.isFinite(size) || size === 0) break;
      parts.push(rest.subarray(nl + 2, nl + 2 + size));
      rest = rest.subarray(nl + 2 + size + 2);
    }
    body = Buffer.concat(parts);
  }
  return { status, body: body.toString("utf8") };
};

/** POST `total` bytes as 64 KiB chunks (or CHUNK), each filled by `fill(at, chunk)`; returns the answer. */
export const uploadChunked = (port: number, host: string, path: string, total: number, fill: (at: number, chunk: Buffer) => void, chunkSize = 65536): Promise<Answer> =>
  new Promise<Answer>((done) => {
    const sock = net.connect(port, "127.0.0.1");
    let raw = Buffer.alloc(0), settled = false;
    const finish = () => { if (settled) return; settled = true; sock.destroy(); done(decode(raw)); };
    sock.on("data", (d: Buffer | string) => { raw = Buffer.concat([raw, typeof d === "string" ? Buffer.from(d) : d]); });
    sock.on("end", finish);
    sock.on("close", finish);
    sock.on("error", finish);
    setTimeout(finish, 300_000);
    sock.on("connect", () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: ${host}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`);
      let at = 0;
      const pump = () => {
        while (at < total) {
          const size = Math.min(chunkSize, total - at);
          const chunk = Buffer.alloc(size);
          fill(at, chunk);
          sock.write(size.toString(16) + "\r\n");
          sock.write(chunk);
          sock.write("\r\n");
          at += size;
          if (sock.writableLength > 8 << 20) { sock.once("drain", pump); return; }  // keep the buffer bounded
        }
        sock.write("0\r\n\r\n");
      };
      pump();
    });
  });

/**
 * POST `body` with a Content-Length, all of it written before the answer is read (Python's http.client
 * `sendall` then `getresponse`). Used where the app answers without reading the body: Bun's node:http
 * client otherwise abandons the rest of the body when that answer arrives, and the host keeps the
 * streamed request counted as still arriving (the worker is never reaped).
 */
export const postBody = (port: number, host: string, path: string, body: Uint8Array): Promise<Answer> =>
  new Promise<Answer>((done) => {
    const sock = net.connect(port, "127.0.0.1");
    let raw = Buffer.alloc(0), settled = false, written = false;
    const finish = () => { if (settled) return; settled = true; sock.destroy(); done(decode(raw)); };
    const answerComplete = () => {
      const at = raw.indexOf("\r\n\r\n");
      if (at < 0) return false;
      const length = /content-length:\s*(\d+)/i.exec(raw.subarray(0, at).toString("latin1"));
      return length !== null && raw.length >= at + 4 + Number(length[1]);  // B19 answers carry one
    };
    const settleIfDone = () => { if (written && answerComplete()) finish(); };
    sock.on("data", (d: Buffer | string) => {
      raw = Buffer.concat([raw, typeof d === "string" ? Buffer.from(d) : d]);
      settleIfDone();
    });
    sock.on("end", finish);  // the peer closed after the answer
    sock.on("close", finish);
    sock.on("error", finish);
    setTimeout(finish, 120_000);
    sock.on("connect", () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: ${host}\r\nContent-Length: ${body.length}\r\n\r\n`);
      let at = 0;
      const pump = () => {
        while (at < body.length) {
          const end = Math.min(at + 65536, body.length);
          const ok = sock.write(body.subarray(at, end));
          at = end;
          if (!ok) { sock.once("drain", pump); return; }
        }
        written = true;
        settleIfDone();  // the answer may have arrived while the body was still going out
      };
      pump();
    });
  });
