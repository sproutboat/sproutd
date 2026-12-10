export default {
  async fetch(request) {
    const url = new URL(request.url);
    const n = Number(url.searchParams.get("n") || 0);
    if (url.pathname === "/spin") { const end = Date.now() + n; let x = 0; while (Date.now() < end) x++; return new Response("spun " + (x > 0)); }
    if (url.pathname === "/sleep") { await new Promise((r) => setTimeout(r, n)); return new Response("slept"); }
    if (url.pathname === "/alloc") { const keep = []; for (let i = 0; i < n; i++) keep.push(new Uint8Array(1 << 20).fill(1)); return new Response("allocated " + keep.length); }
    return new Response("ok");
  },
};
