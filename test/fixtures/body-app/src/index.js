// Request bodies at compatibility date 2026-11-01 (streamed, B19), for test/request-body-smoke.ts.
//   /ignore     answers without reading the body (the memory survey's conditional-response, 2026-12-07)
//   /terminate  pipes request.body through a transform that terminates on its first chunk, as @streamparser/json-whatwg 0.0.20
//               does once its JSON is complete (the survey's streaming-json): the pipe cancels the body while a read waits on it
//   /pipe       reads request.body through a plain pipeThrough
//   /reader     reads request.body with getReader()
//   /text       reads it with request.text()
async function drain(stream) {
  const reader = stream.getReader();
  let bytes = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return bytes;
    bytes += value.length;
  }
}

export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/ignore") return new Response("ok");
    if (path === "/terminate") {
      const first = new TransformStream({
        transform(chunk, controller) {
          controller.enqueue(chunk);
          controller.terminate();
        },
      });
      return new Response("bytes:" + (await drain(request.body.pipeThrough(first))));
    }
    if (path === "/pipe") return new Response("bytes:" + (await drain(request.body.pipeThrough(new TransformStream()))));
    if (path === "/reader") return new Response("bytes:" + (await drain(request.body)));
    if (path === "/text") return new Response("bytes:" + (await request.text()).length);
    return new Response("no route " + path, { status: 404 });
  },
};
