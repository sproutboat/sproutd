// Large-object conformance (test/r2-large-smoke.ts). Nothing here buffers an object: get() bodies go
// straight into the Response, uploads and downloads of 100 MB go through tickets, and Range requests
// pass the window to get(). It uses nothing sproutd-specific, so the same source runs as a standalone
// executable and in workerd.
const text = (body, status, headers) => new Response(body, { status: status || 200, headers: headers || {} });

// "bytes=A-B", "bytes=A-" or "bytes=-N" on an object of SIZE: { offset, length }, or null when it cannot be served.
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let first, last;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return null;
    first = Math.max(size - n, 0);
    last = size - 1;
  } else {
    first = Number(m[1]);
    last = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (first >= size || last < first) return null;
  return { offset: first, length: last - first + 1 };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const key = decodeURIComponent(path.split("/")[2] || "");
    if (path === "/") return text("ok");

    if (path === "/ticket/upload" && request.method === "POST") {
      const max = Number(url.searchParams.get("max") || 0);
      const sha256 = url.searchParams.get("sha256") || undefined;
      const ticket = await env.BUCKET.createUploadUrl(url.searchParams.get("key"), {
        maxBytes: max > 0 ? max : undefined,
        sha256,
        httpMetadata: { contentType: "application/x-conformance" },
      });
      return text(JSON.stringify(ticket), 200, { "content-type": "application/json" });
    }
    if (path === "/ticket/download" && request.method === "POST") {
      const ticket = await env.BUCKET.createDownloadUrl(url.searchParams.get("key"));
      return text(JSON.stringify(ticket), 200, { "content-type": "application/json" });
    }

    if (path.startsWith("/obj/") && (request.method === "GET" || request.method === "HEAD")) {
      const head = await env.BUCKET.head(key);
      if (!head) return text("not found", 404);
      const base = { etag: head.httpEtag, "accept-ranges": "bytes", "content-type": "application/octet-stream" };
      const header = request.headers.get("range");
      const range = header ? parseRange(header, head.size) : { offset: 0, length: head.size };
      if (!range) return text("range not satisfiable", 416, { "content-range": "bytes */" + head.size });
      const partial = header != null;
      const headers = Object.assign({}, base, { "content-length": String(range.length) });
      if (partial) headers["content-range"] = "bytes " + range.offset + "-" + (range.offset + range.length - 1) + "/" + head.size;
      if (request.method === "HEAD") return new Response(null, { status: partial ? 206 : 200, headers });
      const object = await env.BUCKET.get(key, partial ? { range: { offset: range.offset, length: range.length } } : undefined);
      if (!object) return text("not found", 404);
      return new Response(object.body, { status: partial ? 206 : 200, headers });
    }
    // /seed?key=K&mib=N: an object of N MiB (a repeating pattern) written as 5 MiB multipart parts, the way an app
    // without tickets has to. Only for measuring a runtime that cannot take an upload through a ticket.
    if (path === "/seed" && request.method === "POST") {
      const mib = Number(url.searchParams.get("mib") || 1);
      const upload = await env.BUCKET.createMultipartUpload(url.searchParams.get("key"));
      const size = 5 << 20;
      const part = new Uint8Array(size);
      for (let i = 0; i < size; i++) part[i] = i % 251;
      const parts = [];
      for (let n = 1; n * 5 <= mib; n++) parts.push(await upload.uploadPart(n, part));
      if (mib % 5 !== 0) parts.push(await upload.uploadPart(parts.length + 1, part.subarray(0, (mib % 5) << 20)));
      await upload.complete(parts);
      return text("seeded " + mib);
    }
    // /put/K: the body stored as one object, the way an app that has no tickets takes an upload (a chunk of a file).
    if (path.startsWith("/put/") && request.method === "PUT") {
      const bytes = await request.arrayBuffer();
      await env.BUCKET.put(key, bytes);
      return text("stored " + bytes.byteLength);
    }
    if (path.startsWith("/delete/") && request.method === "POST") {
      await env.BUCKET.delete(key);
      return text("deleted");
    }
    return text("not found", 404);
  },
};
