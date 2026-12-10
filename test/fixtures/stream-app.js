const encoder = new TextEncoder();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default {
  async fetch(request) {
    const url = new URL(request.url);
    // Three chunks 300 ms apart, as a Server-Sent Events feed.
    if (url.pathname === "/sse") {
      const body = new ReadableStream({
        async start(controller) {
          for (let i = 0; i < 3; i++) {
            if (i) await sleep(300);
            controller.enqueue(encoder.encode("data: " + i + "\n\n"));
          }
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    // n chunks of 64 KiB, each filled with its index: larger than one IPC frame (2 MiB).
    if (url.pathname === "/big") {
      const n = Number(url.searchParams.get("n") || "80");
      let i = 0;
      const body = new ReadableStream({
        async pull(controller) {
          if (i === n) { controller.close(); return; }
          if (i % 8 === 7) await sleep(1);
          controller.enqueue(new Uint8Array(65536).fill(97 + (i % 26)));
          i++;
        },
      });
      return new Response(body);
    }
    // Every chunk is written before the handler returns: held until the reply is sent.
    if (url.pathname === "/instant") {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("one,"));
          controller.enqueue(encoder.encode("two,"));
          controller.enqueue(encoder.encode("three"));
          controller.close();
        },
      });
      return new Response(body, { status: 201, headers: { "x-kind": "instant" } });
    }
    // A chunk every 100 ms until the client goes away.
    if (url.pathname === "/ticks") {
      const id = url.searchParams.get("id");
      let n = 0, timer;
      const body = new ReadableStream({
        start(controller) {
          timer = setInterval(() => controller.enqueue(encoder.encode("tick " + n++ + "\n")), 100);
        },
        cancel() {
          clearInterval(timer);
          console.log("cancelled " + id + " after " + n);
        },
      });
      return new Response(body);
    }
    // Byte bodies that are not streams: the bridge reads the view's length (it once read the buffer's
    // flags word and sent Content-Length: 2147483647).
    if (url.pathname === "/u8") return new Response(new Uint8Array([104, 105, 0, 255, 10]), { headers: { "content-type": "application/octet-stream" } });
    if (url.pathname === "/ab") return new Response(new Uint8Array(70000).fill(98).buffer);
    if (url.pathname === "/u8view") return new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).subarray(2, 5));
    if (url.pathname === "/u8empty") return new Response(new Uint8Array(0));
    return new Response("ok");
  },
};
