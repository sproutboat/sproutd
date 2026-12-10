// Three request shapes for the collector A/B (test/gc-limit-ab.ts), one app so one build serves every arm.
//   GET  /small  a small JSON document built and stringified per request (about 100 KB of garbage, nothing kept)
//   GET  /live   keeps about 10 MiB of small objects alive for the life of the worker (built on first use), then allocates
//                about 200 KB of garbage per request: the case where a memory limit shortens the nursery the most
//   POST /burst  reads a request body (1 MiB in the burst smoke), copies it twice and answers its length
// Nothing here is sproutd-specific; it runs in workerd and as a standalone as well.
let live = null;
function build() {
  const out = [];
  for (let i = 0; i < 70000; i++) out.push({ id: i, name: "item-" + i, tags: [i, i + 1] });
  return out;
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("ok");
    if (url.pathname === "/small") {
      const rows = [];
      for (let i = 0; i < 200; i++) rows.push({ id: i, name: "row-" + i, values: [i, i * 2, i * 3], flag: i % 2 === 0 });
      return new Response(JSON.stringify({ n: rows.length, rows }), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/live") {
      if (live === null) live = build();
      let sum = 0;
      for (let round = 0; round < 8; round++) {
        const scratch = live.slice(round * 100, round * 100 + 400).map((o) => ({ id: o.id, label: o.name + "!", t: [o.tags[0], o.tags[1]] }));
        sum += scratch.length + scratch[scratch.length - 1].id;
      }
      return new Response(String(sum + live.length));
    }
    if (url.pathname === "/burst") {
      const body = await request.arrayBuffer();
      const held = [body.slice(0), body.slice(0)];
      return new Response(`${body.byteLength}:${held.length}`);
    }
    return new Response("not found", { status: 404 });
  },
};
