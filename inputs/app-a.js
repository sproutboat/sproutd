import "./shared-prelude.js";
globalThis.__sbCompat = "2026-09-28";
globalThis.__sbAppName = "app";
const env = {"BENCH_UPSTREAM":"http://127.0.0.1:18081"};
globalThis.env = env;
__sbInstallFetch();
const __sbUserHandlers = (() => {
const __spikeStreams = (() => { const app = { async fetch(request) {
  if (new URL(request.url).pathname === "/null") return new Response(null);
  const stream = new ReadableStream({start(c){c.enqueue("hello");c.close();}});
  const reader = stream.getReader(); let lockError = false;
  try { stream.getReader(); } catch { lockError = true; }
  const first = await reader.read(); const done = (await reader.read()).done;
  reader.releaseLock();
  const chunks = []; await ReadableStream.from(["a", "b"]).pipeTo(new WritableStream({write(x){chunks.push(x);}}));
  const transformed = [];
  await ReadableStream.from(["x", "y"]).pipeThrough(new TransformStream({transform(x,c){c.enqueue(x.toUpperCase());}}))
    .pipeTo(new WritableStream({write(x){transformed.push(x);}}));
  let cancelReason; await new ReadableStream({cancel(reason){cancelReason=reason;}}).cancel("stop");
  let error; const broken = new ReadableStream({start(c){c.error(new Error("broken"));}}).getReader();
  try { await broken.read(); } catch(e) { error=e.message; }
  const branches=ReadableStream.from([1,2]).tee(); const tee=[[],[]];
  await Promise.all(branches.map((branch,i)=>branch.pipeTo(new WritableStream({write(x){tee[i].push(x);}}))));
  let value=3; const pulled=[];
  await new ReadableStream({pull(c){if(value===5)c.close();else c.enqueue(value++);}})
    .pipeTo(new WritableStream({write(x){pulled.push(x);}}));
  let controller; const pendingReader=new ReadableStream({start(c){controller=c;}}).getReader();
  const read=pendingReader.read(); controller.enqueue("later");controller.close();const pending=(await read).value;
  const byteReader=new ReadableStream({type:"bytes",start(c){c.enqueue(new Uint8Array([7,8]));c.close();}}).getReader();
  const bytes=Array.from((await byteReader.read()).value);
  const byobReader=new ReadableStream({type:"bytes",start(c){c.enqueue(new Uint8Array([9,10]));c.close();}}).getReader({mode:"byob"});
  const byob=Array.from((await byobReader.read(new Uint8Array(2))).value);
  return Response.json({bytes,byob,chunks, transformed, first, done, locked:stream.locked,lockError,cancelReason,error,tee,pulled,pending});
} }; return app; })();
const __spikeState = {bytes:new Uint8Array([7,19,31]),map:new Map([["key",73]]),timer:0};
__spikeState.self = __spikeState;
// examples/runtime-comparison/fixtures/app.js
var TEST_KEY = "benchmark-test-key";
var buffers = ["x".repeat(4096), "x".repeat(65536), "x".repeat(524288)];
function reply(body, status = 200, type = "application/json") {
  return new Response(body, { status, headers: { "content-type": type } });
}
function order(body) {
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return reply('{"error":"json"}', 400);
  }
  if (!value || typeof value.id !== "string" || value.id.length === 0 || !Array.isArray(value.items) || value.items.length === 0 || value.items.length > 100) {
    return reply('{"error":"order"}', 422);
  }
  let total = 0;
  for (let i = 0;i < value.items.length; i++) {
    const item = value.items[i];
    if (!item || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100 || !Number.isInteger(item.price) || item.price < 0 || item.price > 1e6) {
      return reply('{"error":"item"}', 422);
    }
    total += item.quantity * item.price;
  }
  return reply(JSON.stringify({ id: value.id, count: value.items.length, total }));
}
async function signedOrder(body, signature) {
  if (signature.length !== 64 || !/^[0-9a-f]+$/.test(signature))
    return reply('{"error":"signature"}', 401);
  const bytes = new Uint8Array(32);
  for (let i = 0;i < 32; i++)
    bytes[i] = parseInt(signature.slice(i * 2, i * 2 + 2), 16);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(TEST_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("HMAC", key, bytes, new TextEncoder().encode(body));
  if (!valid)
    return reply('{"error":"signature"}', 401);
  return order(body);
}
function escape(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
async function upstreamResponse(base, url) {
  const delay = url.searchParams.get("delay") || "0";
  if (!["0", "10", "50", "200"].includes(delay))
    return reply('{"error":"delay"}', 400);
  try {
    const response = await fetch(base + "/data?delay=" + delay + "&fail=" + (url.searchParams.get("fail") === "1" ? "1" : "0"));
    if (!response.ok)
      return reply('{"error":"upstream"}', 502);
    const text = await response.text();
    return reply(JSON.stringify({ bytes: text.length, first: text.slice(0, 1) }));
  } catch {
    return reply('{"error":"upstream"}', 502);
  }
}
function dispatch(request, body, upstream) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/upstream")
    return upstreamResponse(upstream, url);
  if (path === "/health")
    return reply("ok", 200, "text/plain");
  if (path === "/order" || path === "/signed-order") {
    if (request.method !== "POST")
      return reply('{"error":"method"}', 405);
    if (path === "/signed-order")
      return signedOrder(body, request.headers.get("x-signature") || "");
    return order(body);
  }
  if (path === "/page") {
    const name = escape(url.searchParams.get("name") || "visitor");
    return reply("<!doctype html><title>Hello</title><h1>Hello, " + name + "</h1><p>" + "small page ".repeat(800) + "</p>", 200, "text/html; charset=utf-8");
  }
  if (path === "/bytes") {
    const size = Number(url.searchParams.get("size") || 4096);
    if (size === 4096)
      return reply(buffers[0], 200, "application/octet-stream");
    if (size === 65536)
      return reply(buffers[1], 200, "application/octet-stream");
    if (size === 524288)
      return reply(buffers[2], 200, "application/octet-stream");
    return reply('{"error":"size"}', 400);
  }
  return reply('{"error":"route"}', 404);
}

// examples/runtime-comparison/linux/density-app.js
var calls = 0;
var density_app_default = {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/runtime-streams") return __spikeStreams.fetch(request);
    if (new URL(request.url).pathname === "/runtime-timer") { await new Promise(resolve => setTimeout(resolve, 50)); __spikeState.timer++; return new Response(String(__spikeState.timer)); }
    if (new URL(request.url).pathname === "/runtime-state") return new Response(String(__spikeState.self === __spikeState)+":"+__spikeState.bytes[1]+":"+__spikeState.map.get("key")+":"+__spikeState.timer);

    if (new URL(request.url).pathname === "/runtime-math") return new Response(String(Number(new URL(request.url).searchParams.get("x")) + 7));
    if (new URL(request.url).pathname === "/runtime-app") return new Response("a");
    if (new URL(request.url).pathname === "/density-counter") {
      calls++;
      return new Response(String(calls), { headers: { "content-type": "text/plain" } });
    }
    const body = request.method === "POST" ? await request.text() : "";
    return dispatch(request, body, env.BENCH_UPSTREAM);
  }
};
const __sbHandlers = density_app_default;

return __sbHandlers;
})();
export default {
  port: 18082,
  fetch(request) { return __sbEntry(__sbUserHandlers, request); }
};
