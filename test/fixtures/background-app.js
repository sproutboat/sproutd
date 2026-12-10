export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/later") {
      ctx.waitUntil(new Promise((resolve) => setTimeout(() => { console.log("background done " + url.searchParams.get("n")); resolve(); }, 1500)));
      return new Response("scheduled");
    }
    if (url.pathname === "/forever") { setInterval(() => {}, 1000); return new Response("interval"); }
    return new Response("ok");
  },
};
