const attempt = async (call) => {
  try {
    return { ok: true, value: await call() };
  } catch (e) {
    return { ok: false, name: e.name, message: String(e.message) };
  }
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/fetch") {
      const r = await env.PEER.fetch("https://callee.example/hello?x=1", {
        method: "POST",
        body: "ping",
        // Forged markers: the host removes them from a ticketed request.
        headers: { "x-via": "caller", "x-sb-edge-token": "forged", "x-sb-binding-call": "0", "x-sb-rpc": "add" },
      });
      return Response.json({ status: r.status, body: await r.json() });
    }
    if (url.pathname === "/rpc") {
      const echo = await env.PEER.echo({ list: [1, 2], when: new Date(0) });
      return Response.json({ sum: await env.PEER.add(2, 3), list: echo.list, when: echo.when.getTime() });
    }
    if (url.pathname === "/rpc-throw") return Response.json(await attempt(() => env.PEER.boom()));
    if (url.pathname === "/throw") return Response.json(await attempt(async () => (await env.PEER.fetch("https://callee.example/throw")).status));
    if (url.pathname === "/other") return Response.json(await attempt(async () => (await env.OTHER.fetch("https://ghost.example/")).status));
    if (url.pathname === "/big") {
      return Response.json(await attempt(async () => (await (await env.PEER.fetch("https://callee.example/big?n=" + url.searchParams.get("n"))).text()).length));
    }
    if (url.pathname === "/upload") {
      return Response.json(
        await attempt(async () => {
          const r = await env.PEER.fetch("https://callee.example/size", { method: "POST", body: "z".repeat(Number(url.searchParams.get("n"))) });
          return r.status === 200 ? (await r.json()).bytes : r.status;
        }),
      );
    }
    if (url.pathname === "/loop") return new Response(await (await env.PEER.fetch("https://callee.example/loop")).text());
    if (url.pathname === "/parallel") {
      const calls = await Promise.all([1, 2, 3, 4].map((n) => env.PEER.add(n, n)));
      return Response.json(calls);
    }
    return new Response("caller");
  },
};
