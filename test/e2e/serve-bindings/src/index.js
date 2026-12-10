// One route per binding, so a request shows each one works: vars, a secret, KV, D1, R2, a Durable Object and static assets (files are served by sproutd before this
// code; /via-binding reads one through env.ASSETS). The cron writes its time into KV.
export class Counter {
  constructor(state) {
    this.state = state;
  }
  async fetch() {
    const next = ((await this.state.storage.get("n")) ?? 0) + 1;
    await this.state.storage.put("n", next);
    return new Response(String(next));
  }
}

export default {
  async scheduled(controller, env) {
    await env.KV.put("cron-last", String(controller.scheduledTime));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = url.searchParams.get("k") ?? "k";
    const value = url.searchParams.get("v") ?? "";
    switch (url.pathname) {
      case "/vars":
        return Response.json({ greeting: env.GREETING, mode: env.MODE, count: env.COUNT });
      case "/secret":
        // The value is never echoed: only whether it is the one the test set.
        return new Response(env.API_KEY === undefined ? "no secret" : env.API_KEY === url.searchParams.get("is") ? "secret ok" : "secret differs");
      case "/kv/put":
        await env.KV.put(key, value);
        return new Response("stored");
      case "/kv/get":
        return new Response((await env.KV.get(key)) ?? "null");
      case "/d1/add": {
        await env.DB.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)");
        await env.DB.prepare("INSERT INTO notes (body) VALUES (?)").bind(value).run();
        return new Response("added");
      }
      case "/d1/count": {
        await env.DB.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)");
        const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM notes").first();
        return new Response(String(row.n));
      }
      case "/r2/put":
        await env.BUCKET.put(key, value);
        return new Response("stored");
      case "/r2/get": {
        const object = await env.BUCKET.get(key);
        return new Response(object === null ? "null" : await object.text());
      }
      case "/via-binding":
        // A Request (or a string): the runtime's ASSETS shim does not take a URL object (it would read "/").
        return env.ASSETS.fetch(new Request(new URL("/about", url)));
      case "/do": {
        const stub = env.COUNTER.get(env.COUNTER.idFromName("main"));
        return stub.fetch("http://do/");
      }
      default:
        return new Response("bindings-demo\n");
    }
  },
};
