// B19: WebSockets and streamed request bodies (compatibility date 2026-10-30). The same code
// runs in workerd for test/ws-diff.ts, so it uses nothing sproutd-specific.
const closes = [];
const plainRoom = [];
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const describe = (data) => (typeof data === "string" ? "text:" + data.length : "binary:" + new Uint8Array(data).length);

function upgrade(request, setup, headers) {
  if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a WebSocket upgrade", { status: 426 });
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  setup(server);
  return new Response(null, { status: 101, webSocket: client, headers });
}

async function sumBody(body) {
  // Every 4096th byte of the whole body, wherever it was split into chunks.
  const reader = body.getReader();
  let bytes = 0, sum = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    for (let i = (4096 - (bytes % 4096)) % 4096; i < value.length; i += 4096) sum = (sum + value[i]) % 65521;
    bytes += value.length;
  }
  return { bytes, sum };
}

// A chat room: every member's message goes to every member, with the hibernation API.
export class ChatRoom {
  constructor(state) {
    this.state = state;
  }
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a WebSocket upgrade", { status: 426 });
    const name = new URL(request.url).searchParams.get("name") || "anon";
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server, [name]);
    const members = this.state.getWebSockets();
    for (const m of members) m.send(name + " joined (" + members.length + ")");
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(ws, message) {
    const name = this.state.getTags(ws)[0];
    for (const m of this.state.getWebSockets()) m.send(name + ": " + (typeof message === "string" ? message : "binary " + message.byteLength));
  }
  webSocketClose(ws, code, reason, wasClean) {
    const name = this.state.getTags(ws)[0];
    closes.push(["room", code, reason, wasClean]);
    for (const m of this.state.getWebSockets()) if (m !== ws) m.send(name + " left");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/") return new Response("ok");
    if (path === "/echo")
      return upgrade(request, (ws) => {
        ws.binaryType = "arraybuffer";
        ws.addEventListener("message", (e) => ws.send(typeof e.data === "string" ? "echo:" + e.data : e.data));
        ws.addEventListener("close", (e) => closes.push(["echo", e.code, e.reason, e.wasClean]));
      });
    if (path === "/blob")
      // Binary messages are Blobs by default (workerd's standard binary type).
      return upgrade(request, (ws) => ws.addEventListener("message", async (e) => ws.send(e.data instanceof Blob ? "blob " + (await e.data.arrayBuffer()).byteLength : "not a blob")));
    if (path === "/size")
      return upgrade(request, (ws) => {
        ws.binaryType = "arraybuffer";
        ws.addEventListener("message", (e) => ws.send(describe(e.data)));
      });
    if (path === "/hello")
      // Sent before the 101 goes out: it must follow the handshake.
      return upgrade(request, (ws) => ws.send("hello before the response"));
    if (path === "/chat") {
      const room = url.searchParams.get("room") || "lobby";
      return env.CHAT.get(env.CHAT.idFromName(room)).fetch(request);
    }
    if (path === "/plain-chat")
      // Sockets of other requests, from a plain Worker: workerd refuses that I/O (a Durable
      // Object is the way); sproutd allows it.
      return upgrade(request, (ws) => {
        plainRoom.push(ws);
        for (const m of plainRoom) m.send("joined " + plainRoom.length);
      });
    if (path === "/close") {
      const code = Number(url.searchParams.get("code") || 1000);
      const reason = url.searchParams.get("reason") || "";
      return upgrade(request, (ws) => {
        ws.addEventListener("message", (e) => {
          if (e.data === "close") ws.close(code, reason);
        });
        ws.addEventListener("close", (e) => closes.push(["close", e.code, e.reason, e.wasClean]));
      });
    }
    if (path === "/flood") {
      const n = Number(url.searchParams.get("n") || 64);
      const size = Number(url.searchParams.get("size") || 1048576);
      return upgrade(request, (ws) => {
        ws.addEventListener("message", () => {
          const chunk = "x".repeat(size);
          for (let i = 0; i < n; i++) ws.send(chunk);
          ws.send("done");
        });
        ws.addEventListener("close", (e) => closes.push(["flood", e.code, e.reason, e.wasClean]));
      });
    }
    if (path === "/protocol")
      return upgrade(request, (ws) => ws.addEventListener("message", (e) => ws.send(e.data)), { "Sec-WebSocket-Protocol": "chat.v2" });
    if (path === "/closes") return json(closes.splice(0, closes.length));
    if (path === "/count") return json(await sumBody(request.body));
    if (path === "/text") {
      const text = await request.text();
      return json({ length: text.length, head: text.slice(0, 8) });
    }
    if (path === "/echo-body") return new Response(request.body);
    if (path === "/ignore") return new Response("ignored");
    return new Response("no route " + path, { status: 404 });
  },
};
