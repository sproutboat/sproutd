// Per request: read the whole body (about 1 MiB), copy it ?copies= times (default 2), keep nothing and
// answer "length:first:last:copies" so the caller can tell a right answer from a half-served one.
// Nothing survives a request, so the heap is garbage only: an app at its memory limit is killed by
// collecting too late, never by a leak. It uses nothing sproutd-specific and runs in workerd as well.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("ok");
    const copies = Number(url.searchParams.get("copies") || 2);
    const body = await request.arrayBuffer();
    const held = [];
    for (let i = 0; i < copies; i++) held.push(body.slice(0));
    const view = new Uint8Array(held.length ? held[held.length - 1] : body);
    const last = view.length ? view[view.length - 1] : -1;
    return new Response(`${body.byteLength}:${view.length ? view[0] : -1}:${last}:${held.length}`);
  },
};
