// W1 probe: each route tries one Request/fetch pattern and reports what happened.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const upstream = url.searchParams.get("up") || "";
    const step = async (fn) => {
      try { return await fn(); } catch (e) { return "THROWS " + (e && e.message); }
    };
    if (url.pathname === "/clone-init") {
      return new Response(await step(() => {
        const r = new Request(request, { method: "POST", body: "b", headers: { "x-a": "1" } });
        return `${r.method} ${r.url} ${r.headers.get("x-a")} ${r.text ? "text" : ""}`;
      }));
    }
    if (url.pathname === "/url-from-request") {
      return new Response(await step(() => {
        const inner = new Request(request, { method: "POST", body: "b" });
        const r = new Request("https://example.com/x", inner);
        return `${r.method} ${r.url}`;
      }));
    }
    if (url.pathname === "/fetch-request") {
      return new Response(await step(async () => {
        const r = new Request(upstream + "/echo", { method: "POST", body: "payload", headers: { "x-probe": "yes" } });
        const res = await fetch(r);
        return await res.text();
      }));
    }
    if (url.pathname === "/fetch-request-init") {
      return new Response(await step(async () => {
        const res = await fetch(new Request(upstream + "/echo", { method: "PUT", body: "one" }), { body: "two" });
        return await res.text();
      }));
    }
    if (url.pathname === "/response-undefined-init") {
      return await step(async () => new Response("x", undefined)) instanceof Response ? new Response("ok") : new Response("THROWS");
    }
    if (url.pathname === "/error-stack") {
      return new Response(await step(() => { const e = new Error("boom"); return typeof e.stack + " " + String(JSON.stringify(e.stack) || e); }));
    }
    return new Response("routes: /clone-init /url-from-request /fetch-request /fetch-request-init /response-undefined-init /error-stack");
  },
};
