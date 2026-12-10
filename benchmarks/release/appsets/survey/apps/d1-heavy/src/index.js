// A D1-backed catalogue: 10,000 rows, queries that scan them (search), page
// them (offset), and aggregate them (group by). The state a real app keeps in D1.
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, price REAL NOT NULL, quantity INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS items_category ON items(category)",
  "CREATE INDEX IF NOT EXISTS items_price ON items(price)",
];
const CATEGORIES = ["books", "garden", "kitchen", "toys", "outdoor", "office"];
const ROWS = 10_000;

function json(value, status) {
  return new Response(JSON.stringify(value), {
    status: status || 200,
    headers: { "content-type": "application/json" },
  });
}

async function count(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM items").first();
  return (row && row.n) || 0;
}

async function seed(env) {
  await env.DB.batch(SCHEMA.map((sql) => env.DB.prepare(sql)));
  let have = await count(env);
  while (have < ROWS) {
    const statements = [];
    for (let i = have; i < Math.min(ROWS, have + 100); i++) {
      statements.push(
        env.DB.prepare("INSERT INTO items (id, name, category, price, quantity, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(
          i + 1,
          `Product number ${i + 1}`,
          CATEGORIES[i % CATEGORIES.length],
          Math.round(((i * 37) % 977) * 1.37 * 100) / 100,
          (i * 7) % 113,
          1765000000 + i * 60,
        ),
      );
    }
    await env.DB.batch(statements);
    have += statements.length;
  }
  return have;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/seed") return json({ rows: await seed(env) });

    if (url.pathname === "/search") {
      const q = url.searchParams.get("q") || "";
      const rows = await env.DB.prepare(
        "SELECT id, name, category, price, quantity FROM items WHERE name LIKE ? ORDER BY price DESC LIMIT 50",
      )
        .bind(`%${q}%`)
        .all();
      return json({ q, count: rows.results.length, rows: rows.results });
    }

    if (url.pathname === "/list") {
      const limit = Math.min(100, Number(url.searchParams.get("limit") || 50));
      const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
      const rows = await env.DB.prepare("SELECT id, name, category, price, quantity FROM items ORDER BY id LIMIT ? OFFSET ?")
        .bind(limit, offset)
        .all();
      return json({ limit, offset, rows: rows.results });
    }

    if (url.pathname === "/agg") {
      const rows = await env.DB.prepare(
        "SELECT category, COUNT(*) AS n, SUM(price) AS total, AVG(price) AS average, MAX(price) AS highest FROM items GROUP BY category ORDER BY n DESC",
      ).all();
      return json({ rows: rows.results });
    }

    if (url.pathname === "/item") {
      const id = Number(url.searchParams.get("id") || 1);
      const row = await env.DB.prepare("SELECT * FROM items WHERE id = ?").bind(id).first();
      return row ? json(row) : json({ error: "not found" }, 404);
    }

    return json({ error: "not found" }, 404);
  },
};
