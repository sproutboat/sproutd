// B7 (CPU limits): /spin?n=MS burns CPU for MS milliseconds and then ANSWERS (a worker that replies quickly never
// reaches a budget that every reply resets); /loop never answers; / is the well-behaved neighbour.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const n = Number(url.searchParams.get("n") || 0);
    if (url.pathname === "/spin") { const end = Date.now() + n; let x = 0; while (Date.now() < end) x++; return new Response("spun " + (x > 0)); }
    if (url.pathname === "/loop") { let x = 0; for (;;) x++; }
    return new Response("ok");
  },
};
