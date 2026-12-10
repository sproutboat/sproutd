// An ingest endpoint: an 8 MB JSON batch in, a summary out. This is the shape of
// a webhook/analytics receiver, and its memory goes on the body, the string and
// the parsed objects.
function json(value, status) {
  return new Response(JSON.stringify(value), {
    status: status || 200,
    headers: { "content-type": "application/json" },
  });
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname !== "/ingest" || request.method !== "POST") return new Response("not found", { status: 404 });

    const body = await request.arrayBuffer();
    const text = new TextDecoder().decode(body);
    const doc = JSON.parse(text);
    const rows = doc.rows;
    if (!Array.isArray(rows)) return json({ error: "rows must be an array" }, 400);

    const byCategory = {};
    let total = 0;
    let quantity = 0;
    let lowStock = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const bucket = byCategory[row.category] || (byCategory[row.category] = { count: 0, total: 0, max: 0 });
      bucket.count++;
      bucket.total += row.price;
      if (row.price > bucket.max) bucket.max = row.price;
      total += row.price * row.quantity;
      quantity += row.quantity;
      if (row.quantity < 5) lowStock++;
    }

    const top = rows.slice().sort((a, b) => b.price - a.price).slice(0, 5);
    const categories = Object.keys(byCategory).map((name) => ({
      name,
      count: byCategory[name].count,
      total: Math.round(byCategory[name].total * 100) / 100,
      max: byCategory[name].max,
    }));
    categories.sort((a, b) => b.total - a.total);

    return json({
      batch: doc.batch,
      rows: rows.length,
      bytes: body.byteLength,
      value: Math.round(total * 100) / 100,
      quantity,
      lowStock,
      categories,
      top: top.map((row) => ({ sku: row.sku, name: row.name, price: row.price })),
    });
  },
};
