// B18 probe: /wait?ms=N awaits a timer, /spin never returns, anything else answers at once.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/wait") {
      await new Promise((resolve) => setTimeout(resolve, Number(url.searchParams.get("ms") || "0")));
      return new Response("waited");
    }
    if (url.pathname === "/spin") {
      let n = 0;
      while (Date.now() > 0) n++;
      return new Response(String(n));
    }
    return new Response("fast");
  },
};
