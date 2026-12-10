import { WorkerEntrypoint } from "cloudflare:workers";

export default class Callee extends WorkerEntrypoint {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/hello") {
      return Response.json({
        url: request.url,
        method: request.method,
        body: await request.text(),
        via: request.headers.get("x-via"),
        // What a peer or a client could have forged: none of it reaches the app.
        marker: request.headers.get("x-sb-binding-call"),
        token: request.headers.get("x-sb-edge-token"),
        rpc: request.headers.get("x-sb-rpc"),
      });
    }
    if (url.pathname === "/throw") throw new TypeError("callee exploded");
    if (url.pathname === "/big") return new Response("x".repeat(Number(url.searchParams.get("n") || 0)));
    if (url.pathname === "/size") return Response.json({ bytes: (await request.arrayBuffer()).byteLength });
    if (url.pathname === "/loop") return new Response(await (await env.BACK.fetch("https://caller/loop")).text());
    return new Response("callee");
  }

  add(a, b) {
    return a + b;
  }

  async echo(value) {
    return value;
  }

  boom() {
    throw new RangeError("rpc exploded");
  }
}
