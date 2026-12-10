// An un-awaited D1 call that fails must not take the worker down (Workers reports an unhandled
// rejection and keeps serving). Build with d1_databases ["DB"] at compatibility date 2026-10-24
// or later: the project in this directory (test/unhandled-rejection-smoke.ts).
let served = 0;
let heard = 0;
// Runtimes without the global (before runtime 0.34.1) just never count.
if (typeof addEventListener === "function") {
  addEventListener("unhandledrejection", () => {
    heard++;
  });
}
export default {
  async fetch(request, env) {
    served++;
    const path = new URL(request.url).pathname;
    await env.DB.exec("PRAGMA foreign_keys = ON");
    await env.DB.exec("CREATE TABLE IF NOT EXISTS parent (id INTEGER PRIMARY KEY)");
    await env.DB.exec("CREATE TABLE IF NOT EXISTS child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id))");
    if (path === "/bad") {
      try {
        env.DB.prepare("INSERT INTO child (parent_id) VALUES (?)").bind(999).run();
      } catch (error) {
        return new Response("caught " + error.message, { status: 500 });
      }
      return new Response("fired");
    }
    if (path === "/stats") return new Response(JSON.stringify({ served, heard }));
    return new Response("pong");
  },
};
