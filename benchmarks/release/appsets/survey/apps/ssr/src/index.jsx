// Server-rendered React: renderToString of a medium marketing/dashboard page
// (nav, hero, 60 cards, a 40-row table, footer). The shape of an SSR Worker.
import React from "react";
import { renderToString } from "react-dom/server";

const products = [];
for (let i = 1; i <= 60; i++) {
  products.push({
    id: i,
    name: `Product ${i}`,
    blurb: `A short description for product ${i}, the kind a marketing page renders server-side.`,
    price: Math.round(((i * 41) % 900) * 10) / 100 + 1,
    tag: ["new", "popular", "sale"][i % 3],
  });
}
const orders = [];
for (let i = 1; i <= 40; i++) {
  orders.push({ id: 1000 + i, customer: `Customer ${i}`, total: Math.round(((i * 73) % 5000) * 10) / 100, state: i % 4 ? "paid" : "pending" });
}

function Card({ product }) {
  return (
    <article className="card">
      <span className={`tag tag-${product.tag}`}>{product.tag}</span>
      <h2>{product.name}</h2>
      <p>{product.blurb}</p>
      <strong>${product.price.toFixed(2)}</strong>
    </article>
  );
}

function Table({ rows }) {
  return (
    <table>
      <thead>
        <tr>
          <th>Order</th>
          <th>Customer</th>
          <th>Total</th>
          <th>State</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <td>{row.id}</td>
            <td>{row.customer}</td>
            <td>${row.total.toFixed(2)}</td>
            <td>{row.state}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Page({ id }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <title>{`Survey page ${id}`}</title>
      </head>
      <body>
        <header>
          <nav>
            <a href="/">Home</a>
            <a href="/products">Products</a>
            <a href="/orders">Orders</a>
            <a href="/about">About</a>
          </nav>
        </header>
        <main>
          <section className="hero">
            <h1>{`Everything for your desk, page ${id}`}</h1>
            <p>Sixty products and forty orders rendered on the server for this request.</p>
            <a className="cta" href="/products">
              Browse all
            </a>
          </section>
          <section className="grid">
            {products.map((product) => (
              <Card key={product.id} product={product} />
            ))}
          </section>
          <section className="orders">
            <h2>Recent orders</h2>
            <Table rows={orders} />
          </section>
        </main>
        <footer>
          <p>Rendered on the request, cached for a minute.</p>
        </footer>
      </body>
    </html>
  );
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname !== "/page" && url.pathname !== "/") return new Response("not found", { status: 404 });
    const id = url.searchParams.get("id") || "1";
    const html = renderToString(<Page id={id} />);
    return new Response(`<!doctype html>${html}`, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" },
    });
  },
};
