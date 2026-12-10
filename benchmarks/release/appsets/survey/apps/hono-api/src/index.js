// A Hono API of the shape most Workers apps have: a small in-memory store behind
// request id, logging, CORS, timing, bearer auth and a per-IP rate limit.
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";

const categories = ["books", "garden", "kitchen", "toys", "outdoor", "office"];
const items = [];
for (let i = 1; i <= 500; i++) {
  items.push({
    id: i,
    name: `Item ${i}`,
    category: categories[i % categories.length],
    price: Math.round(((i * 37) % 900) * 10) / 100 + 1,
    stock: (i * 13) % 140,
    created: 1765000000 + i * 3600,
  });
}
const hits = new Map();

const app = new Hono();

app.use("*", async (c, next) => {
  c.set("requestId", crypto.randomUUID());
  c.header("x-request-id", c.get("requestId"));
  await next();
});

app.use("*", async (c, next) => {
  const started = Date.now();
  await next();
  c.header("x-response-time", `${Date.now() - started}ms`);
  console.log(`${c.req.method} ${c.req.path} ${c.res.status}`);
});

app.use("/api/*", cors({ origin: "https://example.com", allowMethods: ["GET", "POST"], allowHeaders: ["authorization", "content-type"] }));

app.use("/api/*", async (c, next) => {
  const header = c.req.header("authorization") || "";
  if (!header.startsWith("Bearer ") || header.length < 12) throw new HTTPException(401, { message: "unauthorized" });
  await next();
});

app.use("/api/*", async (c, next) => {
  const ip = c.req.header("cf-connecting-ip") || "127.0.0.1";
  const now = Date.now();
  let bucket = hits.get(ip);
  if (!bucket || now - bucket.start > 60_000) {
    bucket = { start: now, count: 0 };
    hits.set(ip, bucket);
  }
  bucket.count++;
  c.header("x-ratelimit-remaining", String(Math.max(0, 10000000 - bucket.count)));
  if (bucket.count > 10000000) return c.json({ error: "rate limited" }, 429);
  await next();
});

app.use("/api/*", async (c, next) => {
  if (c.req.method === "POST") {
    const type = c.req.header("content-type") || "";
    if (!type.includes("application/json")) return c.json({ error: "expected JSON" }, 415);
  }
  await next();
});

app.get("/health", (c) => c.text("ok"));

app.get("/api/items", (c) => {
  const limit = Math.min(100, Number(c.req.query("limit") || 20));
  const offset = Math.max(0, Number(c.req.query("offset") || 0));
  const rows = items.slice(offset, offset + limit);
  return c.json({ total: items.length, limit, offset, rows });
});

app.get("/api/items/:id", (c) => {
  const id = Number(c.req.param("id"));
  const item = items.find((row) => row.id === id);
  if (!item) return c.json({ error: "not found" }, 404);
  return c.json(item);
});

app.post("/api/items", async (c) => {
  const body = await c.req.json();
  if (!body || typeof body.name !== "string") return c.json({ error: "name is required" }, 400);
  const item = {
    id: items.length + 1,
    name: body.name,
    category: body.category || "office",
    price: Number(body.price) || 0,
    stock: Number(body.quantity) || 0,
    created: Math.floor(Date.now() / 1000),
  };
  items.push(item);
  return c.json(item, 201);
});

app.get("/api/search", (c) => {
  const q = (c.req.query("q") || "").toLowerCase();
  if (!q) return c.json({ rows: [] });
  const rows = [];
  for (const item of items) {
    if (item.name.toLowerCase().includes(q) || item.category.includes(q)) rows.push(item);
    if (rows.length >= 50) break;
  }
  return c.json({ q, rows });
});

app.get("/api/stats", (c) => {
  const byCategory = {};
  let value = 0;
  for (const item of items) {
    const bucket = byCategory[item.category] || (byCategory[item.category] = { count: 0, value: 0 });
    bucket.count++;
    bucket.value += item.price * item.stock;
    value += item.price * item.stock;
  }
  return c.json({ items: items.length, value: Math.round(value * 100) / 100, byCategory });
});

app.onError((error, c) => {
  if (error instanceof HTTPException) return error.getResponse();
  return c.json({ error: "internal" }, 500);
});

export default {
  fetch(request, env, ctx) {
    return app.fetch(request, env, ctx);
  },
};
