export default {
  async fetch(request) {
    const url = new URL(request.url);
    console.log("log line for", url.pathname);
    console.error("error line", 42);
    if (url.pathname === "/boom") throw new TypeError("boom from handler");
    if (url.pathname === "/flood") { for (let i = 0; i < 2000; i++) console.log("flood " + i + " " + "x".repeat(100)); }
    // An app can set the header the runtime uses for its CPU stamp: a runtime that stamps replaces it, one that does not (an old compatibility date) leaves it to the host.
    if (url.pathname.startsWith("/spoof/")) return new Response("ok /spoof", { headers: { "x-sb-cpu-ms": url.pathname.slice(7) } });
    // A line that looks like the host's own stamp.
    if (url.pathname === "/forge") console.log("@1795452909999 forged stamp");
    return new Response("ok " + url.pathname);
  },
};
