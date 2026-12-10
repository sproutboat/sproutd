// Outbound WebSockets (compatibility date 2026-11-01): new WebSocket(url) and fetch() with
// Upgrade: websocket, against the upstream the test passes as ?up=PORT.
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond, ms) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await tick(10);
  return cond();
};
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const up = "ws://127.0.0.1:" + url.searchParams.get("up");
    if (url.pathname === "/") return new Response("ok");
    if (url.pathname === "/ctor") {
      const log = [];
      const ws = new WebSocket(up + "/proto", ["other", "chat"]);
      ws.binaryType = "arraybuffer";
      ws.addEventListener("open", () => {
        log.push("open " + ws.protocol + " " + ws.readyState);
        ws.send("hi");
        ws.send(new Uint8Array([1, 2, 3]));
      });
      ws.addEventListener("message", (e) => {
        log.push(typeof e.data === "string" ? "m:" + e.data : "b:" + Array.from(new Uint8Array(e.data)).join(","));
        if (log.length === 3) ws.close(1000, "done");
      });
      ws.addEventListener("close", (e) => log.push("close " + e.code + " " + e.reason + " " + e.wasClean));
      await waitFor(() => log.some((l) => l.indexOf("close") === 0), 8000);
      return Response.json(log);
    }
    if (url.pathname === "/fetch") {
      const res = await fetch(up.replace("ws:", "http:") + "/echo", { headers: { Upgrade: "websocket" } });
      const ws = res.webSocket;
      const log = [res.status];
      ws.accept();
      ws.addEventListener("message", (e) => log.push(e.data));
      ws.send("one");
      await waitFor(() => log.length >= 2, 8000);
      ws.close(1000, "bye");
      return Response.json(log);
    }
    if (url.pathname === "/proxy") return fetch(up.replace("ws:", "http:") + "/proto", request);
    return new Response("no route " + url.pathname, { status: 404 });
  },
};
