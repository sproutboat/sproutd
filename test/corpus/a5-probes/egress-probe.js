// B10 probe: fetch whatever ?url= names and report what came back.
export default {
  async fetch(request) {
    const target = new URL(request.url).searchParams.get("url");
    try {
      const res = await fetch(target, request.method === "POST" ? { method: "POST", body: await request.text(), headers: { "content-type": "text/plain" } } : {});
      return new Response(`${res.status} ${await res.text()}`);
    } catch (e) {
      return new Response(`error ${e.message}`, { status: 502 });
    }
  },
};
