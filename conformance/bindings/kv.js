// KV binding conformance (gate 3), like d1.js: GET / runs every case on an emptied
// namespace, GET /?case=NAME one. A throw records its name and message.
const show = (v) => {
  if (v instanceof ArrayBuffer) v = new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return Object.prototype.toString.call(v) + ":" + Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).join(",");
  if (typeof v === "object" && v !== null) {
    let json; try { json = JSON.stringify(v); } catch { json = "unserializable"; }
    return Object.prototype.toString.call(v) + ":" + json;
  }
  return typeof v + ":" + String(v);
};
// list() results without the fields that depend on time or backend (cacheStatus, cursors).
const listed = (r) => ({ keys: r.keys.map((k) => ({ name: k.name, metadata: k.metadata, expires: k.expiration === undefined ? "none" : typeof k.expiration })), list_complete: r.list_complete, hasCursor: typeof r.cursor === "string" && r.cursor.length > 0 });
const later = () => Math.floor(Date.now() / 1000) + 3600;

let KV;
const reset = async () => {
  for (;;) {
    const r = await KV.list();
    for (const k of r.keys) await KV.delete(k.name);
    if (r.list_complete) break;
  }
};

const CASES = {
  // put and get
  putGetText: async () => { await KV.put("a", "hello"); return KV.get("a"); },
  getMissing: async () => KV.get("missing"),
  getTypeText: async () => { await KV.put("a", "x"); return KV.get("a", "text"); },
  getTypeJson: async () => { await KV.put("a", '{"n":1,"s":"x"}'); return KV.get("a", "json"); },
  getTypeJsonObject: async () => { await KV.put("a", "[1,2]"); return KV.get("a", { type: "json" }); },
  getTypeJsonInvalid: async () => { await KV.put("a", "not json"); return KV.get("a", "json"); },
  getTypeArrayBuffer: async () => { await KV.put("a", "hi"); const v = await KV.get("a", "arrayBuffer"); return [Object.prototype.toString.call(v), Array.from(new Uint8Array(v))]; },
  getTypeStream: async () => { await KV.put("a", "streamed"); const s = await KV.get("a", "stream"); return [s instanceof ReadableStream, await new Response(s).text()]; },
  getTypeInvalid: async () => KV.get("a", "nope"),
  getCacheTtl: async () => { await KV.put("a", "v"); return KV.get("a", { type: "text", cacheTtl: 60 }); },
  putBytes: async () => { await KV.put("a", new Uint8Array([0, 1, 255])); return Array.from(new Uint8Array(await KV.get("a", "arrayBuffer"))); },
  putArrayBuffer: async () => { await KV.put("a", new Uint8Array([7, 8]).buffer); return Array.from(new Uint8Array(await KV.get("a", "arrayBuffer"))); },
  putStream: async () => { await KV.put("a", new Response("from stream").body); return KV.get("a"); },
  putOverwrite: async () => { await KV.put("a", "one"); await KV.put("a", "two"); return KV.get("a"); },
  putEmptyValue: async () => { await KV.put("a", ""); return KV.get("a"); },
  putUnicode: async () => { await KV.put("é😀", "ü\u0000z"); return [await KV.get("é😀"), (await KV.list()).keys.map((k) => k.name)]; },
  putReturns: async () => KV.put("a", "v"),
  putNumber: async () => KV.put("a", 42),
  putObject: async () => KV.put("a", { a: 1 }),
  // keys
  keyEmpty: async () => KV.put("", "v"),
  keyDot: async () => KV.put(".", "v"),
  keyDotDot: async () => KV.put("..", "v"),
  keyTooLong: async () => KV.put("k".repeat(513), "v"),
  keyMaxLength: async () => { await KV.put("k".repeat(512), "v"); return KV.get("k".repeat(512)); },
  getKeyTooLong: async () => KV.get("k".repeat(513)),
  // metadata
  metadata: async () => { await KV.put("a", "v", { metadata: { n: 1, s: "x" } }); return KV.getWithMetadata("a"); },
  metadataMissingKey: async () => KV.getWithMetadata("missing"),
  metadataNone: async () => { await KV.put("a", "v"); return KV.getWithMetadata("a"); },
  metadataJsonType: async () => { await KV.put("a", '{"x":1}', { metadata: ["m"] }); return KV.getWithMetadata("a", "json"); },
  metadataTooLarge: async () => KV.put("a", "v", { metadata: { big: "x".repeat(1100) } }),
  // expiration
  expirationTtl: async () => { await KV.put("a", "v", { expirationTtl: 3600 }); return [await KV.get("a"), listed(await KV.list())]; },
  expirationTtlTooShort: async () => KV.put("a", "v", { expirationTtl: 30 }),
  expirationAbsolute: async () => { await KV.put("a", "v", { expiration: later() }); return [await KV.get("a"), listed(await KV.list())]; },
  expirationPast: async () => KV.put("a", "v", { expiration: 1000 }),
  expirationNaN: async () => KV.put("a", "v", { expirationTtl: "soon" }),
  // delete
  deleteKey: async () => { await KV.put("a", "v"); const r = await KV.delete("a"); return [r, await KV.get("a")]; },
  deleteMissing: async () => KV.delete("missing"),
  // list
  listEmpty: async () => listed(await KV.list()),
  listSorted: async () => { for (const k of ["b", "a", "c", "B", "aa"]) await KV.put(k, "v"); return listed(await KV.list()); },
  listPrefix: async () => { for (const k of ["user:1", "user:2", "post:1"]) await KV.put(k, "v"); return listed(await KV.list({ prefix: "user:" })); },
  listPrefixNone: async () => { await KV.put("a", "v"); return listed(await KV.list({ prefix: "zzz" })); },
  listLimit: async () => { for (const k of ["a", "b", "c"]) await KV.put(k, "v"); return listed(await KV.list({ limit: 2 })); },
  listCursor: async () => {
    for (const k of ["a", "b", "c"]) await KV.put(k, "v");
    const first = await KV.list({ limit: 2 });
    const rest = await KV.list({ limit: 2, cursor: first.cursor });
    return [first.keys.map((k) => k.name), rest.keys.map((k) => k.name), rest.list_complete];
  },
  listMetadata: async () => { await KV.put("a", "v", { metadata: { t: 1 } }); return listed(await KV.list()); },
  listLimitZero: async () => KV.list({ limit: 0 }),
  listLimitTooLarge: async () => KV.list({ limit: 1001 }),
  listResultKeys: async () => { await KV.put("a", "v"); return Object.keys(await KV.list()).sort(); },
  // shapes
  methods: async () => [typeof KV.get, typeof KV.put, typeof KV.delete, typeof KV.list, typeof KV.getWithMetadata],
  isPromise: async () => [KV.get("a") instanceof Promise, KV.put("a", "v") instanceof Promise, KV.list() instanceof Promise, KV.delete("a") instanceof Promise],
  getMany: async () => { await KV.put("a", "1"); await KV.put("b", "2"); const m = await KV.get(["a", "b", "missing"]); return m instanceof Map ? [...m.entries()] : m; },
};

export default {
  async fetch(request, env) {
    KV = env.KV;
    const only = new URL(request.url).searchParams.get("case");
    const out = {};
    for (const [name, run] of Object.entries(CASES)) {
      if (only !== null && name !== only) continue;
      try { await reset(); out[name] = show(await run()); } catch (e) { out[name] = "THROWS " + (e && e.name) + ": " + (e && e.message); }
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  },
};
