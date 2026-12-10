// Queues conformance (gate 3), like kv.js and r2.js: GET / runs every case, GET /?case=NAME
// one. A throw records its name and message.
//
// Bindings: QUEUE produces to queue "q", DLQ to queue "dlq"; this worker consumes both
// (q: max_batch_timeout 1 s, max_retries 3, dead_letter_queue "dlq"; dlq: max_batch_timeout
// 1 s). KV (LOG) records every delivery so the producing request can wait for it. A body
// that can carry a tag ({ tag } objects, strings starting with the tag) names its case;
// other bodies are booked to the case in LOG key "current". Cases that retry run last, so
// a late redelivery cannot be booked to a later case.
const enc = (v, seen = 0) => {
  if (seen > 8) return "deep";
  if (v === undefined) return { $: "undefined" };
  if (typeof v === "bigint") return { $: "bigint", v: String(v) };
  if (typeof v === "number" && (Number.isNaN(v) || Object.is(v, -0) || !Number.isFinite(v))) return { $: "number", v: String(Object.is(v, -0) ? "-0" : v) };
  if (v instanceof Error) return { $: "Error", name: v.name, message: v.message, proto: Object.getPrototypeOf(v) === Error.prototype };
  if (v instanceof RegExp) return { $: "RegExp", v: String(v) };
  if (v instanceof Date) return { $: "Date", v: v.getTime() };
  if (v instanceof Map) return { $: "Map", v: [...v].map(([k, x]) => [enc(k, seen + 1), enc(x, seen + 1)]) };
  if (v instanceof Set) return { $: "Set", v: [...v].map((x) => enc(x, seen + 1)) };
  if (v instanceof ArrayBuffer) return { $: "ArrayBuffer", v: Array.from(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { $: Object.prototype.toString.call(v), v: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (Array.isArray(v)) return v.map((x) => enc(x, seen + 1));
  if (typeof v === "object" && v !== null) { const o = {}; for (const k of Object.keys(v)) o[k] = enc(v[k], seen + 1); return o; }
  return v;
};
const show = (v) => {
  let json; try { json = JSON.stringify(enc(v)); } catch { json = "unserializable"; }
  return (v === null ? "null" : Array.isArray(v) ? "array" : typeof v) + ":" + json;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let Q, DLQ, LOG, NONCE, TAG;
// Deliveries booked to the running case, oldest first.
const deliveries = async () => {
  const out = [];
  let cursor;
  for (;;) {
    const r = await LOG.list({ prefix: "d:" + TAG + "|", cursor });
    for (const k of r.keys) out.push(JSON.parse(await LOG.get(k.name)));
    if (r.list_complete) break;
    cursor = r.cursor;
  }
  return out.sort((a, b) => a.at - b.at || a.seq - b.seq);
};
const waitFor = async (count, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const d = await deliveries();
    if (d.length >= count || Date.now() > end) return d;
    await sleep(200);
  }
};
// After the wanted deliveries arrive, wait a little longer for unwanted extra ones.
const settle = async (count, ms, extra = 2500) => { await waitFor(count, ms); await sleep(extra); return deliveries(); };
const bodies = (d) => d.map((x) => x.body);
const attempts = (d) => d.map((x) => [x.queue, x.attempts]);
// Limits whose error text is backend-specific (miniflare: "Unknown Internal Error"): only whether the call is refused.
const rejected = async (f) => { try { await f(); return "accepted"; } catch (e) { return "rejected " + (e && e.name); } };

// The error a call raises, name and message.
const failure = async (f) => { try { await f(); return "accepted"; } catch (e) { return (e && e.name) + ": " + (e && e.message); } };

const CASES = {
  // producer shape
  methods: async () => [typeof Q.send, typeof Q.sendBatch],
  isPromise: async () => { const p = Q.send({ tag: TAG }); const b = Q.sendBatch([{ body: { tag: TAG } }]); const r = [p instanceof Promise, b instanceof Promise]; await p; await b; await settle(2, 5000, 0); return r; },
  sendReturns: async () => { const r = await Q.send({ tag: TAG }); await settle(1, 5000, 0); return r; },
  sendBatchReturns: async () => { const r = await Q.sendBatch([{ body: { tag: TAG } }]); await settle(1, 5000, 0); return r; },
  // bodies (default content type v8)
  sendObject: async () => { await Q.send({ tag: TAG, v: { n: 1, s: "x", a: [1, null] } }); return bodies(await settle(1, 5000)); },
  sendStructured: async () => { await Q.send({ tag: TAG, d: new Date(1000), m: new Map([["k", 1]]), u: new Uint8Array([1, 2]), big: 3n, un: undefined }); return bodies(await settle(1, 5000)); },
  sendString: async () => { await Q.send(TAG + " hello"); return (await settle(1, 5000)).map((x) => x.raw); },
  sendNumericString: async () => { await LOG.put("current", TAG); await Q.send("123"); return (await settle(1, 5000)).map((x) => x.raw); },
  sendJsonLookingString: async () => { await LOG.put("current", TAG); await Q.send('{"a":1}'); return (await settle(1, 5000)).map((x) => x.raw); },
  sendNumber: async () => { await LOG.put("current", TAG); await Q.send(42); return (await settle(1, 5000)).map((x) => x.raw); },
  sendBytes: async () => { await LOG.put("current", TAG); await Q.send(new Uint8Array([0, 1, 255])); return (await settle(1, 5000)).map((x) => x.raw); },
  sendNull: async () => { await LOG.put("current", TAG); await Q.send(null); return (await settle(1, 5000)).map((x) => x.raw); },
  sendUndefined: async () => { await LOG.put("current", TAG); await Q.send(undefined); return (await settle(1, 5000)).map((x) => x.raw); },
  sendFunction: async () => Q.send({ tag: TAG, f: () => 1 }),
  sendTooLarge: async () => rejected(() => Q.send({ tag: TAG, v: "x".repeat(128 * 1024 + 1) })),
  sendLarge: async () => { await Q.send({ tag: TAG, v: "x".repeat(100 * 1024) }); return (await settle(1, 5000)).map((x) => x.body.v.length); },
  // content types
  contentTypeText: async () => { await Q.send(TAG + " text", { contentType: "text" }); return (await settle(1, 5000)).map((x) => x.raw); },
  contentTypeJson: async () => { await Q.send({ tag: TAG, d: new Date(0) }, { contentType: "json" }); return bodies(await settle(1, 5000)); },
  contentTypeBytes: async () => { await LOG.put("current", TAG); await Q.send(new Uint8Array([7, 8]), { contentType: "bytes" }); return (await settle(1, 5000)).map((x) => x.raw); },
  contentTypeV8: async () => { await Q.send({ tag: TAG, m: new Map([[1, 2]]) }, { contentType: "v8" }); return bodies(await settle(1, 5000)); },
  contentTypeTextNotString: async () => Q.send({ tag: TAG }, { contentType: "text" }),
  contentTypeInvalid: async () => Q.send(TAG, { contentType: "xml" }),
  // batches
  sendBatch: async () => { await Q.sendBatch([0, 1, 2].map((i) => ({ body: { tag: TAG, i } }))); return bodies(await settle(3, 5000)).map((b) => b.i).sort(); },
  sendBatchContentTypes: async () => { await Q.sendBatch([{ body: TAG + " t", contentType: "text" }, { body: { tag: TAG, j: 1 }, contentType: "json" }]); return (await settle(2, 5000)).map((x) => x.raw.split(":")[0]).sort(); },
  sendBatchEmpty: async () => Q.sendBatch([]),
  sendBatchTooMany: async () => rejected(() => Q.sendBatch(Array.from({ length: 101 }, (_, i) => ({ body: { tag: TAG, i } })))),
  sendBatchMax: async () => { await Q.sendBatch(Array.from({ length: 100 }, (_, i) => ({ body: { tag: TAG, i } }))); const d = await settle(100, 10000); return [d.length, Math.max(...d.map((x) => x.batchLen)) <= 10]; },
  sendBatchNotArray: async () => Q.sendBatch({ body: 1 }),
  // delivery
  messageShape: async () => { await Q.send({ tag: TAG }); return (await settle(1, 5000)).map((x) => x.shape); },
  batchShape: async () => { await Q.send({ tag: TAG }); return (await settle(1, 5000)).map((x) => x.batch); },
  messageIdsUnique: async () => { await Q.sendBatch([0, 1, 2].map((i) => ({ body: { tag: TAG, i } }))); const d = await settle(3, 5000); return new Set(d.map((x) => x.id)).size; },
  timestampIsSendTime: async () => { const t = Date.now(); await Q.send({ tag: TAG }); await sleep(1200); const d = await settle(1, 5000); return d.map((x) => [x.ts >= t - 1000, x.ts <= t + 1000]); },
  consumerEnvCtx: async () => { await Q.send({ tag: TAG }); return (await settle(1, 5000)).map((x) => x.envCtx); },
  delaySeconds: async () => {
    const t = Date.now(); await Q.send({ tag: TAG }, { delaySeconds: 2 });
    await sleep(800); const early = (await deliveries()).length;
    const d = await waitFor(1, 8000); return [early, d.length, d.length ? d[0].at - t >= 1500 : null];
  },
  sendBatchDelaySeconds: async () => {
    const t = Date.now(); await Q.sendBatch([{ body: { tag: TAG } }, { body: { tag: TAG }, delaySeconds: 0 }], { delaySeconds: 2 });
    await sleep(800); const early = (await deliveries()).length;
    const d = await waitFor(2, 8000); return [early, d.length];
  },
  // --- gaps found by probing (2026-11-05) ---
  messageIdFormat: async () => { await Q.send({ tag: TAG }); return (await settle(1, 5000, 0)).map((x) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x.id) ? "uuid" : /^[0-9a-f]{32}$/.test(x.id) ? "hex32" : "other:" + x.id.length); },
  messageStable: async () => { await Q.send({ tag: TAG, o: { a: 1 } }); return (await settle(1, 5000, 0)).map((x) => x.stable); },
  batchMessagesIteration: async () => { await Q.sendBatch([0, 1].map((i) => ({ body: { tag: TAG, i } }))); return (await settle(2, 5000, 0)).map((x) => x.iter).slice(0, 1); },
  batchMetadata: async () => { await Q.send({ tag: TAG }); return (await settle(1, 5000, 0)).map((x) => x.meta); },
  timestampDelayed: async () => { const t = Date.now(); await Q.send({ tag: TAG }, { delaySeconds: 2 }); const d = await waitFor(1, 8000); return d.map((x) => [x.ts >= t - 1000, x.ts <= t + 1000, x.at - x.ts >= 1500]); },
  batchTimeoutWait: async () => { const t = Date.now(); await Q.send({ tag: TAG }); const d = await waitFor(1, 8000); return d.map((x) => [x.at - t >= 800, x.at - t < 4000]); },
  batchWindow: async () => { await Q.send({ tag: TAG, i: 0 }); await Q.send({ tag: TAG, i: 1 }); await Q.send({ tag: TAG, i: 2 }); return (await settle(3, 8000, 0)).map((x) => x.batchLen); },
  batchSplit25: async () => { await Q.sendBatch(Array.from({ length: 25 }, (_, i) => ({ body: { tag: TAG, i } }))); const d = await settle(25, 10000); return [d.length, [...new Set(d.map((x) => x.batchLen))].sort((a, b) => a - b)]; },
  exactlyOnce: async () => {
    await Promise.all([
      ...Array.from({ length: 4 }, (_, k) => Q.sendBatch(Array.from({ length: 10 }, (_, i) => ({ body: { tag: TAG, i: k * 10 + i } })))),
      ...Array.from({ length: 20 }, (_, i) => Q.send({ tag: TAG, i: 40 + i })),
    ]);
    const d = await settle(60, 12000); const ids = d.map((x) => x.body.i);
    return [d.length, new Set(ids).size, Math.min(...ids), Math.max(...ids), new Set(d.map((x) => x.id)).size];
  },
  // content types and exotic bodies
  v8Set: async () => { await Q.send({ tag: TAG, s: new Set([1, "a"]) }, { contentType: "v8" }); return bodies(await settle(1, 5000, 0)); },
  v8Error: async () => { await Q.send({ tag: TAG, e: new TypeError("boom") }, { contentType: "v8" }); return bodies(await settle(1, 5000, 0)); },
  v8RegExpDate: async () => { await Q.send({ tag: TAG, r: /a+/gi, d: new Date(NaN) }, { contentType: "v8" }); return bodies(await settle(1, 5000, 0)); },
  v8Numbers: async () => { await Q.send({ tag: TAG, a: NaN, b: -0, c: Infinity, d: -Infinity }, { contentType: "v8" }); return bodies(await settle(1, 5000, 0)); },
  v8Typed: async () => { await Q.send({ tag: TAG, u: new Uint8Array([3, 4]), v: new DataView(new ArrayBuffer(2)), ab: new Uint8Array([9, 8]).buffer }, { contentType: "v8" }); return bodies(await settle(1, 5000, 0)); },
  // Typed arrays other than Uint8Array: not supported (each one links into every app's build; the error is DataCloneError).
  v8Float64: async () => (await failure(() => Q.send({ tag: TAG, f: new Float64Array([1.5]) }, { contentType: "v8" }))).split(":")[0] === "DataCloneError" ? "refused" : bodies(await settle(1, 5000, 0)),
  v8Circular: async () => { const o = { tag: TAG, n: 1 }; o.self = o; await Q.send(o, { contentType: "v8" }); return (await settle(1, 5000, 0)).map((x) => [x.body && x.body.n, x.body && x.body.self === "deep"]); },
  v8SharedRef: async () => { const shared = { z: 1 }; await Q.send({ tag: TAG, a: shared, b: shared }, { contentType: "v8" }); return (await settle(1, 5000, 0)).map((x) => x.same); },
  v8NestedMap: async () => { await Q.send({ tag: TAG, m: new Map([[{ k: 1 }, new Map([["x", new Set([1])]])]]) }, { contentType: "v8" }); return bodies(await settle(1, 5000, 0)); },
  v8SparseArray: async () => { const a = [1]; a[3] = 4; await Q.send({ tag: TAG, a }, { contentType: "v8" }); return (await settle(1, 5000, 0)).map((x) => [x.body.a.length, 1 in x.body.a, JSON.stringify(x.body.a)]); },
  v8Primitive: async () => { await LOG.put("current", TAG); await Q.send(12345678901234567890n, { contentType: "v8" }); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  v8ClassInstance: async () => { class P { constructor() { this.x = 1; } get y() { return 2; } } await Q.send({ tag: TAG, p: new P() }, { contentType: "v8" }); return (await settle(1, 5000, 0)).map((x) => [x.body.p, x.pproto]); },
  // Only the error's name: its message quotes the value's source text, which engines print differently.
  v8Function: async () => (await failure(() => Q.send({ tag: TAG, f: () => 1 }, { contentType: "v8" }))).split(":")[0],
  v8Symbol: async () => (await failure(() => Q.send({ tag: TAG, s: Symbol("x") }, { contentType: "v8" }))).split(":")[0],
  jsonBigInt: async () => failure(() => Q.send({ tag: TAG, n: 1n })),
  // The start of the message: the rest of it describes the cycle in the engine's own words.
  jsonCircular: async () => { const o = { tag: TAG }; o.self = o; return (await failure(() => Q.send(o))).split("\n")[0]; },
  jsonSpecials: async () => { await Q.send({ tag: TAG, a: NaN, b: undefined, c: [undefined, () => 1], t: { toJSON: () => "j" } }); return bodies(await settle(1, 5000, 0)); },
  textUnicode: async () => { await Q.send(TAG + " h\u00e9llo \u2603 \ud83d\ude00 \n\"q\"", { contentType: "text" }); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  bytesArrayBuffer: async () => { await LOG.put("current", TAG); await Q.send(new Uint8Array([1, 2, 3]).buffer, { contentType: "bytes" }); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  bytesSubarray: async () => { await LOG.put("current", TAG); await Q.send(new Uint8Array([1, 2, 3, 4, 5]).subarray(1, 4), { contentType: "bytes" }); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  bytesDataView: async () => { await LOG.put("current", TAG); await Q.send(new DataView(new Uint8Array([4, 5, 6]).buffer), { contentType: "bytes" }); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  bytesFloat64: async () => { await LOG.put("current", TAG); await Q.send(new Float64Array([1.5]), { contentType: "bytes" }); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  bytesNotBuffer: async () => failure(() => Q.send("text", { contentType: "bytes" })),
  bytesEmpty: async () => { await LOG.put("current", TAG); await Q.send(new Uint8Array(0), { contentType: "bytes" }); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  textEmpty: async () => { await LOG.put("current", TAG); await Q.send("", { contentType: "text" }); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  jsonEmptyString: async () => { await LOG.put("current", TAG); await Q.send(""); return (await settle(1, 5000, 0)).map((x) => x.raw); },
  // argument validation (name and message)
  optionsNull: async () => failure(() => Q.send({ tag: TAG }, null)),
  optionsString: async () => failure(() => Q.send({ tag: TAG }, "x")),
  // The error text of a refused delay is backend-specific (miniflare: "Unknown Internal Error"): only whether it is refused.
  delayNegative: async () => rejected(() => Q.send({ tag: TAG }, { delaySeconds: -1 })),
  delayTooLarge: async () => rejected(() => Q.send({ tag: TAG }, { delaySeconds: 86401 })),
  delayFractional: async () => failure(() => Q.send({ tag: TAG }, { delaySeconds: 1.5 })),
  delayString: async () => failure(() => Q.send({ tag: TAG }, { delaySeconds: "1" })),
  delayNaN: async () => failure(() => Q.send({ tag: TAG }, { delaySeconds: NaN })),
  noArguments: async () => failure(() => Q.send()),
  batchOptionDelayTooLarge: async () => rejected(() => Q.sendBatch([{ body: { tag: TAG } }], { delaySeconds: 86401 })),
  batchItemDelayTooLarge: async () => rejected(() => Q.sendBatch([{ body: { tag: TAG }, delaySeconds: 86401 }])),
  batchItemNoBody: async () => failure(() => Q.sendBatch([{ contentType: "json" }])),
  batchItemBareValue: async () => failure(() => Q.sendBatch([1, 2])),
  batchNull: async () => failure(() => Q.sendBatch(null)),
  batchNoArguments: async () => failure(() => Q.sendBatch()),
  batchSet: async () => { const r = await failure(() => Q.sendBatch(new Set([{ body: { tag: TAG } }]))); await settle(1, 5000, 0); return r; },
  batchGenerator: async () => { const r = await failure(() => Q.sendBatch((function* () { yield { body: { tag: TAG } }; })())); await settle(1, 5000, 0); return r; },
  batchBadContentType: async () => failure(() => Q.sendBatch([{ body: { tag: TAG }, contentType: "xml" }])),
  batchTotalTooLarge: async () => rejected(() => Q.sendBatch(Array.from({ length: 3 }, () => ({ body: { tag: TAG, v: "x".repeat(100 * 1024) } })))),
  batchTotalJustFits: async () => { await LOG.put("current", TAG); const r = await rejected(() => Q.sendBatch([{ body: "a".repeat(100 * 1024), contentType: "text" }, { body: "b".repeat(100 * 1024), contentType: "text" }])); await settle(2, 8000, 0); return r; },
  sendTooLargeBytes: async () => rejected(() => Q.send(new Uint8Array(128 * 1024 + 1), { contentType: "bytes" })),
  sendMultibyteTooLarge: async () => rejected(() => Q.send("\u00e9".repeat(70 * 1024), { contentType: "text" })),
  metricsMethod: async () => [typeof Q.metrics],
  // consumer
  consumerCtxWaitUntil: async () => { await Q.send({ tag: TAG, act: "waitUntil" }); await settle(1, 5000, 1500); return [await LOG.get("wu:" + TAG)]; },
  consumerSendsBack: async () => { await Q.send({ tag: TAG, act: "forward", hop: 1 }); return bodies(await settle(2, 8000, 1500)).map((b) => b.hop).sort(); },
  consumerSendsToDlq: async () => { await Q.send({ tag: TAG, act: "toDlq" }); return (await settle(2, 8000, 1500)).map((x) => [x.queue, x.attempts]).sort(); },
  consumerBatchSendBatch: async () => { await Q.send({ tag: TAG, act: "forwardBatch" }); return bodies(await settle(3, 8000, 1500)).map((b) => b.hop).sort(); },
  consumerAcksLate: async () => { await Q.send({ tag: TAG, act: "ackLate" }); return attempts(await settle(1, 5000, 7000)).slice(0, 2); },
  consumerNeverSettles: async () => { await Q.send({ tag: TAG, act: "ackThenSend" }); return bodies(await settle(2, 8000, 1500)).map((b) => b.hop).sort(); },
  retryDelayZero: async () => { const t = Date.now(); await Q.send({ tag: TAG, act: "retryNoDelay" }); const d = await waitFor(2, 15000); return [d.length, d.length === 2 ? d[1].at - d[0].at < 3000 : null]; },
  retryAllDelay: async () => { await Q.send({ tag: TAG, act: "retryAllDelay" }); const d = await waitFor(2, 15000); return [d.length, d.length === 2 ? d[1].at - d[0].at >= 1500 : null]; },
  batchIsolation: async () => { await Q.sendBatch([{ body: { tag: TAG, i: 0, act: "retryOnlyFirst" } }, { body: { tag: TAG, i: 1, act: "retryOnlyFirst" } }]); return attempts(await settle(3, 20000)).length; },
  // retries (run last)
  // ack and retry (these run last; see the header)
  ackImplicit: async () => { await Q.send({ tag: TAG }); return attempts(await settle(1, 5000, 7000)).slice(0, 2); },
  retryOnce: async () => { await Q.send({ tag: TAG, act: "retryOnce" }); return attempts(await settle(2, 20000)); },
  retryAll: async () => { await Q.sendBatch([0, 1].map((i) => ({ body: { tag: TAG, i, act: "retryAll" } }))); return attempts(await settle(4, 20000)).sort(); },
  ackThenRetryAll: async () => { await Q.send({ tag: TAG, act: "ackThenRetryAll" }); return attempts(await settle(1, 5000, 7000)).slice(0, 2); },
  ackAllThenThrow: async () => { await Q.send({ tag: TAG, act: "ackAllThenThrow" }); return attempts(await settle(1, 5000, 7000)).slice(0, 2); },
  throwRetriesBatch: async () => { await Q.send({ tag: TAG, act: "throwOnce" }); return attempts(await settle(2, 20000)); },
  retryDelaySeconds: async () => {
    await Q.send({ tag: TAG, act: "retryDelay" });
    const d = await waitFor(2, 15000); return [d.length, d.length === 2 ? d[1].at - d[0].at >= 1500 : null];
  },
  retryLaterAcked: async () => { await Q.send({ tag: TAG, act: "retryThenAck" }); return attempts(await settle(2, 20000)); },
  maxRetriesToDlq: async () => { await Q.send({ tag: TAG, act: "alwaysRetry" }); return attempts(await settle(5, 45000, 3000)); },
  throwAlwaysToDlq: async () => { await Q.send({ tag: TAG, act: "alwaysThrow" }); return attempts(await settle(5, 45000, 3000)); },
  dlqProducer: async () => { await DLQ.send({ tag: TAG }); return attempts(await settle(1, 5000)); },
};

let seq = 0;
export default {
  async fetch(request, env) {
    Q = env.QUEUE; DLQ = env.DLQ; LOG = env.LOG; NONCE = crypto.randomUUID();
    const only = new URL(request.url).searchParams.get("case");
    const out = {};
    for (const [name, run] of Object.entries(CASES)) {
      if (only !== null && name !== only) continue;
      TAG = NONCE + "." + name;
      try { out[name] = show(await run()); } catch (e) { out[name] = "THROWS " + (e && e.name) + ": " + (e && e.message); }
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  },
  async queue(batch, env, ctx) {
    const log = env.LOG;
    const current = await log.get("current");
    let fail = false;
    for (const msg of batch.messages) {
      const b = msg.body;
      const tag = b && typeof b === "object" && typeof b.tag === "string" ? b.tag
        : typeof b === "string" && /^[0-9a-f-]{36}\.\w+/.test(b) ? b.split(" ")[0] : current;
      const scrub = (v) => JSON.parse(JSON.stringify(enc(v)).split(tag).join("TAG"));
      const ts = (() => { try { return msg.timestamp instanceof Date ? msg.timestamp.getTime() : -1; } catch { return -1; } })();
      // Field by field, each guarded: one expression the runtime gets wrong records ERR in its
      // field instead of losing the delivery (a throw here would fail the whole batch).
      const safe = (f) => { try { return f(); } catch (e) { return "ERR " + (e && e.name) + ": " + (e && e.message); } };
      const entry = {};
      entry.at = Date.now();
      entry.seq = seq++;
      entry.queue = safe(() => batch.queue);
      entry.attempts = safe(() => msg.attempts);
      entry.id = safe(() => String(msg.id));
      entry.ts = ts;
      entry.batchLen = safe(() => batch.messages.length);
      entry.body = safe(() => b && typeof b === "object" && !ArrayBuffer.isView(b) && !(b instanceof ArrayBuffer) ? scrub(b) : null);
      entry.raw = safe(() => (b === null ? "null" : typeof b) + ":" + JSON.stringify(scrub(b)) + ":" + Object.prototype.toString.call(b));
      entry.shape = safe(() => [typeof msg.id, String(msg.id).length > 0, msg.timestamp instanceof Date, typeof msg.attempts, typeof msg.ack, typeof msg.retry, Object.keys(msg).sort()]);
      entry.batch = safe(() => [batch.queue, Array.isArray(batch.messages), typeof batch.ackAll, typeof batch.retryAll, Object.keys(batch).sort()]);
      entry.envCtx = safe(() => [typeof env.QUEUE, typeof env.LOG, typeof ctx, ctx && typeof ctx.waitUntil]);
      entry.stable = safe(() => [msg.body === msg.body, JSON.stringify(Object.getOwnPropertyDescriptor(msg, "body") && Object.keys(Object.getOwnPropertyDescriptor(msg, "body")).sort()), Object.getOwnPropertyDescriptor(msg, "body") && Object.getOwnPropertyDescriptor(msg, "body").writable, Object.isFrozen(msg), Object.getPrototypeOf(msg) === Object.prototype]);
      entry.iter = safe(() => [Array.isArray(batch.messages), [...batch.messages].length, batch.messages[0] === msg || batch.messages.indexOf(msg) >= 0, typeof batch.messages.map, [...batch.messages.keys()].length]);
      entry.meta = safe(() => [typeof batch.metadata, Object.keys(batch.metadata || {}), Object.keys((batch.metadata || {}).metrics || {}).sort()]);
      entry.same = safe(() => b.a === b.b);
      entry.pproto = safe(() => b.p && Object.getPrototypeOf(b.p) === Object.prototype);
      await log.put("d:" + tag + "|" + String(entry.at).padStart(15, "0") + ":" + String(entry.seq).padStart(6, "0"), JSON.stringify(entry));
      if (batch.queue !== "q" && batch.queue !== "QUEUE") continue;
      const act = b && typeof b === "object" ? b.act : undefined;
      if (act === "retryOnce" && msg.attempts === 1) msg.retry();
      if (act === "retryAll" && msg.attempts === 1) batch.retryAll();
      if (act === "ackThenRetryAll") { msg.ack(); batch.retryAll(); }
      if (act === "ackAllThenThrow") { batch.ackAll(); fail = true; }
      if (act === "throwOnce" && msg.attempts === 1) fail = true;
      if (act === "retryDelay" && msg.attempts === 1) msg.retry({ delaySeconds: 2 });
      if (act === "retryThenAck") { if (msg.attempts === 1) msg.retry(); else msg.ack(); }
      if (act === "alwaysRetry") msg.retry();
      if (act === "alwaysThrow") fail = true;
      if (act === "waitUntil") ctx.waitUntil(sleep(300).then(() => log.put("wu:" + tag, "ran")));
      if (act === "forward") await env.QUEUE.send({ tag, hop: 2 });
      if (act === "toDlq") await env.DLQ.send({ tag, hop: 2 });
      if (act === "forwardBatch") await env.QUEUE.sendBatch([{ body: { tag, hop: 2 } }, { body: { tag, hop: 3 }, delaySeconds: 1 }]);
      if (act === "ackLate") { await sleep(1500); msg.ack(); }
      if (act === "ackThenSend") { msg.ack(); await env.QUEUE.send({ tag, hop: 2 }); }
      if (act === "retryNoDelay" && msg.attempts === 1) msg.retry({ delaySeconds: 0 });
      if (act === "retryAllDelay" && msg.attempts === 1) batch.retryAll({ delaySeconds: 2 });
      if (act === "retryOnlyFirst" && msg.attempts === 1 && b.i === 0) msg.retry();
    }
    if (fail) throw new Error("consumer failed on purpose");
  },
};
