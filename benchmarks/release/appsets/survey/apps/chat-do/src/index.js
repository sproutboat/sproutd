// A chat room as a Durable Object with hibernatable WebSockets: 50 clients joined
// to one object, each message broadcast to all of them. No `extends DurableObject`:
// `cloudflare:workers` cannot be resolved by the compile (the kit refuses it), so
// the class is plain and gets `ctx`/`env` in its constructor.
export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.received = 0;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/count")) {
      return Response.json({ received: this.received, sockets: this.ctx.getWebSockets().length });
    }
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("expected a WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    this.received++;
    const text = typeof message === "string" ? message : "binary message";
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(text);
      } catch (error) {
        // a closed socket must not stop the broadcast
      }
    }
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch (error) {
      // already closed
    }
  }

  async webSocketError(ws) {
    try {
      ws.close(1011, "error");
    } catch (error) {
      // already closed
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname.startsWith("/room/")) {
      const name = url.pathname.slice("/room/".length);
      return env.ROOMS.get(env.ROOMS.idFromName(name)).fetch(request);
    }
    return new Response("not found", { status: 404 });
  },
};
