// Per-object eviction (compatibility date 2026-11-21, plan 018): the same room, plus a plain accept() socket (it pins the object); see test/ws-hibernate.ts.
// Hibernation (compatibility date 2026-11-01): a Durable Object room whose sockets outlive its
// worker. Each time the object is constructed it counts a boot in storage, so a test sees the
// worker (and the object) come back, and what getWebSockets() lists at that point.
export class Room {
  constructor(state) {
    this.state = state;
    this.boot = 0;
    this.restored = [];
    state.blockConcurrencyWhile(async () => {
      this.boot = ((await state.storage.get("boots")) || 0) + 1;
      await state.storage.put("boots", this.boot);
      console.log("boot " + this.boot);
      this.restored = state.getWebSockets().map((w) => [state.getTags(w)[0], w.deserializeAttachment()]);
    });
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/closes") return Response.json((await this.state.storage.get("closes")) || []);
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a WebSocket upgrade", { status: 426 });
    if (url.searchParams.get("mode") === "plain") {
      // A plain accept() socket is not hibernatable: it keeps this object in memory.
      const [pc, ps] = Object.values(new WebSocketPair());
      ps.accept();
      ps.addEventListener("message", (e) => ps.send("plain boot " + this.boot + ": " + e.data));
      return new Response(null, { status: 101, webSocket: pc });
    }
    const name = url.searchParams.get("name") || "anon";
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server, [name]);
    server.serializeAttachment({ name, order: this.state.getWebSockets().length });
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, message) {
    if (message === "info")
      return ws.send(JSON.stringify({ boot: this.boot, restored: this.restored, open: this.state.getWebSockets().length, attachment: ws.deserializeAttachment(), tags: this.state.getTags(ws) }));
    if (message instanceof ArrayBuffer) return ws.send(message);
    for (const m of this.state.getWebSockets()) m.send(this.state.getTags(ws)[0] + ": " + message);
  }
  async webSocketClose(ws, code, reason, wasClean) {
    console.log("webSocketClose " + code + " boot " + this.boot);
    const closes = (await this.state.storage.get("closes")) || [];
    closes.push([this.state.getTags(ws)[0], code, reason, wasClean, this.boot]);
    await this.state.storage.put("closes", closes);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("ok");
    if (url.pathname === "/room" || url.pathname === "/closes" || url.pathname === "/plain") {
      const stub = env.ROOM.get(env.ROOM.idFromName(url.searchParams.get("room") || "r"));
      return stub.fetch(request);
    }
    if (url.pathname === "/echo") {
      // A plain Worker socket: not hibernatable, so it keeps the worker resident.
      if (request.headers.get("Upgrade") !== "websocket") return new Response("expected a WebSocket upgrade", { status: 426 });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.addEventListener("message", (e) => server.send("echo:" + e.data));
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("no route " + url.pathname, { status: 404 });
  },
};
