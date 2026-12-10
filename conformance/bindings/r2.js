// R2 binding conformance (gate 3), like d1.js and kv.js: GET / runs every case on an
// emptied bucket, GET /?case=NAME one. A throw records its name and message.
const show = (v) => {
  if (v instanceof ArrayBuffer) v = new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return Object.prototype.toString.call(v) + ":" + Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).join(",");
  if (typeof v === "object" && v !== null) {
    let json; try { json = JSON.stringify(v); } catch { json = "unserializable"; }
    return Object.prototype.toString.call(v) + ":" + json;
  }
  return typeof v + ":" + String(v);
};
// An R2Object without the fields that depend on time or backend (uploaded, version).
const object = (o) => o === null ? null : ({
  key: o.key, size: o.size, etag: o.etag, httpEtag: o.httpEtag, checksumKeys: Object.keys((o.checksums && o.checksums.toJSON ? o.checksums.toJSON() : o.checksums) || {}).sort(),
  httpMetadata: o.httpMetadata, customMetadata: o.customMetadata, uploadedIsDate: o.uploaded instanceof Date, storageClass: o.storageClass, range: o.range,
});
const listed = (r) => ({ keys: r.objects.map((o) => o.key), truncated: r.truncated, hasCursor: typeof r.cursor === "string" && r.cursor.length > 0, delimitedPrefixes: r.delimitedPrefixes });

let B;
const reset = async () => {
  for (;;) {
    const r = await B.list();
    for (const o of r.objects) await B.delete(o.key);
    if (!r.truncated) break;
  }
};

const CASES = {
  // put / get / head
  putReturnsObject: async () => object(await B.put("a.txt", "hello")),
  getText: async () => { await B.put("a.txt", "hello"); const o = await B.get("a.txt"); return [object(o), await o.text()]; },
  getMissing: async () => B.get("missing"),
  headMissing: async () => B.head("missing"),
  head: async () => { await B.put("a.txt", "hello"); const o = await B.head("a.txt"); return [object(o), "body" in o]; },
  getArrayBuffer: async () => { await B.put("b", new Uint8Array([0, 1, 255])); return Array.from(new Uint8Array(await (await B.get("b")).arrayBuffer())); },
  getJson: async () => { await B.put("j", '{"a":[1]}'); return (await B.get("j")).json(); },
  getBlob: async () => { await B.put("t", "blob me"); const b = await (await B.get("t")).blob(); return [b.size, await b.text()]; },
  getBodyStream: async () => { await B.put("s", "streamed"); const o = await B.get("s"); return [o.body instanceof ReadableStream, await new Response(o.body).text()]; },
  bodyUsed: async () => { await B.put("u", "x"); const o = await B.get("u"); const before = o.bodyUsed; await o.text(); return [before, o.bodyUsed]; },
  putArrayBuffer: async () => object(await B.put("ab", new Uint8Array([7, 8, 9]).buffer)),
  putStream: async () => { await B.put("st", new Response("from a stream").body); return (await B.get("st")).text(); },
  putEmpty: async () => { await B.put("e", ""); const o = await B.get("e"); return [o.size, await o.text()]; },
  putNull: async () => { await B.put("n", null); const o = await B.get("n"); return [o.size, await o.text()]; },
  putOverwrite: async () => { await B.put("o", "one"); await B.put("o", "two!"); const o = await B.get("o"); return [o.size, await o.text()]; },
  putUnicodeKey: async () => { await B.put("dir/é😀 key", "v"); return [(await B.get("dir/é😀 key")) !== null, listed(await B.list())]; },
  etagIsMd5: async () => (await B.put("m", "hello")).etag,
  httpEtagQuoted: async () => { const o = await B.put("m", "hello"); return o.httpEtag === '"' + o.etag + '"'; },
  // metadata
  httpMetadata: async () => { await B.put("h", "v", { httpMetadata: { contentType: "text/plain", cacheControl: "max-age=60", contentLanguage: "en", contentDisposition: "inline", contentEncoding: "identity" } }); return (await B.head("h")).httpMetadata; },
  httpMetadataFromHeaders: async () => { await B.put("hh", "v", { httpMetadata: new Headers({ "content-type": "application/json" }) }); return (await B.head("hh")).httpMetadata; },
  customMetadata: async () => { await B.put("c", "v", { customMetadata: { a: "1", b: "two" } }); return (await B.head("c")).customMetadata; },
  writeHttpMetadata: async () => { await B.put("w", "v", { httpMetadata: { contentType: "text/html", cacheControl: "no-cache" } }); const h = new Headers(); (await B.get("w")).writeHttpMetadata(h); return [...h.entries()].sort(); },
  noMetadata: async () => { await B.put("x", "v"); const o = await B.head("x"); return [o.httpMetadata, o.customMetadata]; },
  // ranges and conditionals
  rangeOffsetLength: async () => { await B.put("r", "0123456789"); const o = await B.get("r", { range: { offset: 2, length: 3 } }); return [await o.text(), o.range, o.size]; },
  rangeOffset: async () => { await B.put("r", "0123456789"); const o = await B.get("r", { range: { offset: 7 } }); return [await o.text(), o.range]; },
  rangeSuffix: async () => { await B.put("r", "0123456789"); const o = await B.get("r", { range: { suffix: 4 } }); return [await o.text(), o.range]; },
  rangeHeaders: async () => { await B.put("r", "0123456789"); const o = await B.get("r", { range: new Headers({ range: "bytes=1-2" }) }); return [await o.text(), o.range]; },
  onlyIfEtagMatches: async () => { const p = await B.put("i", "v"); const o = await B.get("i", { onlyIf: { etagMatches: p.etag } }); return ["body" in o, await o.text()]; },
  onlyIfEtagDoesNotMatch: async () => { const p = await B.put("i", "v"); const o = await B.get("i", { onlyIf: { etagDoesNotMatch: p.etag } }); return [o === null ? "null" : "body" in o ? "body" : "no body"]; },
  onlyIfPutConditional: async () => { await B.put("p", "first"); const r = await B.put("p", "second", { onlyIf: { etagMatches: "nope" } }); return [r, await (await B.get("p")).text()]; },
  // delete
  deleteKey: async () => { await B.put("d", "v"); const r = await B.delete("d"); return [r, await B.get("d")]; },
  deleteMany: async () => { for (const k of ["d1", "d2", "d3"]) await B.put(k, "v"); await B.delete(["d1", "d2"]); return listed(await B.list()); },
  deleteMissing: async () => B.delete("missing"),
  // list
  listEmpty: async () => listed(await B.list()),
  listSorted: async () => { for (const k of ["b", "a", "c", "B"]) await B.put(k, "v"); return listed(await B.list()); },
  listPrefix: async () => { for (const k of ["img/1", "img/2", "doc/1"]) await B.put(k, "v"); return listed(await B.list({ prefix: "img/" })); },
  listLimitCursor: async () => {
    for (const k of ["a", "b", "c"]) await B.put(k, "v");
    const first = await B.list({ limit: 2 });
    const rest = await B.list({ limit: 2, cursor: first.cursor });
    return [listed(first), listed(rest)];
  },
  listDelimiter: async () => { for (const k of ["a/1", "a/2", "b/1", "c"]) await B.put(k, "v"); return listed(await B.list({ delimiter: "/" })); },
  listIncludeMetadata: async () => { await B.put("m", "v", { httpMetadata: { contentType: "text/plain" }, customMetadata: { k: "v" } }); const r = await B.list({ include: ["httpMetadata", "customMetadata"] }); return [r.objects[0].httpMetadata, r.objects[0].customMetadata]; },
  listWithoutInclude: async () => { await B.put("m", "v", { customMetadata: { k: "v" } }); const r = await B.list(); return r.objects[0].customMetadata; },
  listObjectFields: async () => { await B.put("f", "abc"); const o = (await B.list()).objects[0]; return [o.key, o.size, typeof o.etag, o.uploaded instanceof Date]; },
  listResultKeys: async () => { await B.put("k", "v"); return Object.keys(await B.list()).sort(); },
  // multipart
  multipart: async () => {
    const up = await B.createMultipartUpload("mp", { customMetadata: { m: "1" } });
    const p1 = await up.uploadPart(1, "a".repeat(5 * 1024 * 1024));
    const p2 = await up.uploadPart(2, "tail");
    const o = await up.complete([p1, p2]);
    const got = await B.get("mp");
    return [o.key, o.size, typeof up.uploadId, (await got.text()).length, (await B.head("mp")).customMetadata];
  },
  multipartAbort: async () => { const up = await B.createMultipartUpload("ab"); await up.uploadPart(1, "x"); await up.abort(); return B.get("ab"); },
  // shapes
  methods: async () => [typeof B.get, typeof B.put, typeof B.head, typeof B.delete, typeof B.list, typeof B.createMultipartUpload, typeof B.resumeMultipartUpload],
  isPromise: async () => [B.get("x") instanceof Promise, B.put("x", "v") instanceof Promise, B.head("x") instanceof Promise, B.list() instanceof Promise, B.delete("x") instanceof Promise],
  // errors
  putObjectValue: async () => B.put("bad", { a: 1 }),
  keyTooLong: async () => B.put("k".repeat(1025), "v"),
};

export default {
  async fetch(request, env) {
    B = env.BUCKET;
    const only = new URL(request.url).searchParams.get("case");
    const out = {};
    for (const [name, run] of Object.entries(CASES)) {
      if (only !== null && name !== only) continue;
      try { await reset(); out[name] = show(await run()); } catch (e) { out[name] = "THROWS " + (e && e.name) + ": " + (e && e.message); }
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  },
};
