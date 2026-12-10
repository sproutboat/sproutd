// Design 048 (copies of a busy app): the head-to-head's routes (/, /cpu, /html: SHA-256 over 64 KiB twenty times, ~20 KB of HTML), a pure-JavaScript CPU
// route (/json: building, stringifying and parsing rows; no native builtin does the work), a request that recurses forever (/recurse: Porffor does not throw
// a RangeError, the worker dies on its stack), a slow route that waits without CPU (/sleep), and the identity of the worker that answered (header x-copy).
// /cpu?rounds=N hashes N times (default 20, the h2h's): a host with SHA-NI does the 20 in about a millisecond, one without in 17 to 24, so a bench on such a host asks for more.
// No bindings and no Durable Objects, so the deploy may flag it for copies.
let copy = "";
let counter = 0;
function identity() {
  if (!copy) copy = crypto.randomUUID().slice(0, 8);  // at the first request, not at init: every copy forks from one template
  return copy;
}
function makeBuffer(n) {
  const b = new Uint8Array(n);
  let x = 0x9e3779b9 | 0;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = x & 255;
  }
  return b;
}
const BUF = makeBuffer(65536);
function hex(buf) {
  const a = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < a.length; i++) s += (a[i] < 16 ? "0" : "") + a[i].toString(16);
  return s;
}
async function cpu(rounds) {
  const data = BUF.slice();
  let digest = "";
  for (let round = 0; round < rounds; round++) {
    const out = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    for (let i = 0; i < 32; i++) data[i] ^= out[i];
    digest = hex(out.buffer);
  }
  return digest;
}
function html() {
  let rows = "";
  for (let i = 0; i < 250; i++) {
    rows += `<tr><td>${i}</td><td>item-${i * 7919 % 10007}</td><td>${(i * 31 % 97) / 10}</td><td>row ${i} of the table</td></tr>\n`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>copies</title></head><body><h1>copies-app</h1><table>\n${rows}</table></body></html>`;
}
// Pure JavaScript: ROUNDS of building 300 rows, stringifying and parsing them, and summing a field.
function json(rounds) {
  let total = 0;
  for (let r = 0; r < rounds; r++) {
    const rows = [];
    for (let i = 0; i < 300; i++) rows.push({ id: i, name: "item-" + (i * 7919 % 10007), tags: ["a", "b", String(i % 7)], v: (i * 31 % 97) / 10 });
    const text = JSON.stringify(rows);
    const back = JSON.parse(text);
    for (let i = 0; i < back.length; i++) total += back[i].v + back[i].tags.length;
    total += text.length;
  }
  return total;
}
function recurse(n) { return recurse(n + 1) + 1; }
function reply(body, status) { return Response.json(body, { status: status || 200, headers: { "x-copy": identity() } }); }
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/") return reply({ app: "copies-app", ok: true });
    if (path === "/cpu") return reply({ sha256x20: await cpu(Number(url.searchParams.get("rounds") || 20)) });  // ?rounds=N: more rounds stand in for a host without SHA-NI
    if (path === "/json") return reply({ sum: json(Number(url.searchParams.get("rounds") || 10)) });
    if (path === "/html") return new Response(html(), { headers: { "content-type": "text/html; charset=utf-8", "x-copy": identity() } });
    if (path === "/sleep") { await new Promise((r) => setTimeout(r, Number(url.searchParams.get("ms") || 100))); return reply({ slept: true }); }
    if (path === "/counter") return reply({ counter: ++counter });
    if (path === "/recurse") return reply({ depth: recurse(0) });
    if (path === "/echo") return reply({ body: (await request.text()).length });
    return new Response("not found\n", { status: 404 });
  },
};
