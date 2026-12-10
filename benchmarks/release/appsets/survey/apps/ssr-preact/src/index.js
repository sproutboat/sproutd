// The same medium page as apps/ssr, rendered with preact-render-to-string. Written
// with h() rather than JSX so the file means the same thing under every bundler.
import { h } from "preact";
import { renderToString } from "preact-render-to-string";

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

function card(product) {
  return h("article", { class: "card" }, [
    h("span", { class: `tag tag-${product.tag}` }, product.tag),
    h("h2", null, product.name),
    h("p", null, product.blurb),
    h("strong", null, `$${product.price.toFixed(2)}`),
  ]);
}

function table(rows) {
  return h("table", null, [
    h("thead", null, h("tr", null, [h("th", null, "Order"), h("th", null, "Customer"), h("th", null, "Total"), h("th", null, "State")])),
    h(
      "tbody",
      null,
      rows.map((row) =>
        h("tr", { key: row.id }, [h("td", null, row.id), h("td", null, row.customer), h("td", null, `$${row.total.toFixed(2)}`), h("td", null, row.state)]),
      ),
    ),
  ]);
}

function page(id) {
  return h("html", { lang: "en" }, [
    h("head", null, [h("meta", { charSet: "utf-8" }), h("title", null, `Survey page ${id}`)]),
    h("body", null, [
      h("header", null, h("nav", null, ["Home", "Products", "Orders", "About"].map((label) => h("a", { href: `/${label.toLowerCase()}` }, label)))),
      h("main", null, [
        h("section", { class: "hero" }, [
          h("h1", null, `Everything for your desk, page ${id}`),
          h("p", null, "Sixty products and forty orders rendered on the server for this request."),
          h("a", { class: "cta", href: "/products" }, "Browse all"),
        ]),
        h("section", { class: "grid" }, products.map((product) => card(product))),
        h("section", { class: "orders" }, [h("h2", null, "Recent orders"), table(orders)]),
      ]),
      h("footer", null, h("p", null, "Rendered on the request, cached for a minute.")),
    ]),
  ]);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname !== "/page" && url.pathname !== "/") return new Response("not found", { status: 404 });
    const id = url.searchParams.get("id") || "1";
    const html = renderToString(page(id));
    return new Response(`<!doctype html>${html}`, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" },
    });
  },
};
