Symbol.asyncDispose ??= Symbol.for("Symbol.asyncDispose");
const __zod_registry = { styles: new Map(), refresh() {}, disable() {} };
const __COMPILER_RUNTIME = 1;
const __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED = 2;
const json = (value) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/url") return json({ url: request.url, cf: { clientIp: request.cf.clientIp, httpProtocol: request.cf.httpProtocol ?? null, tlsVersion: request.cf.tlsVersion ?? null } });
    if (url.pathname === "/form") {
      const form = await request.formData();
      return json({ entries: [...form.entries()].map(([k, v]) => [k, typeof v === "string" ? v : "file:" + v.name]) });
    }
    if (url.pathname === "/d1date") {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS stamps (at TEXT, bad TEXT)").run();
      // workerd's d1-api bind() throws D1_TYPE_ERROR for a Date; an adapter converts first (Better Auth does: it binds the ISO string)
      let refused = "";
      try { env.DB.prepare("INSERT INTO stamps (at, bad) VALUES (?, ?)").bind(new Date("2026-11-26T01:02:03.456Z"), "x"); } catch (e) { refused = e.message; }
      await env.DB.prepare("INSERT INTO stamps (at, bad) VALUES (?, ?)").bind(new Date("2026-11-26T01:02:03.456Z").toISOString(), String(new Date("nope"))).run();
      return json({ refused, row: await env.DB.prepare("SELECT at, bad FROM stamps ORDER BY rowid DESC LIMIT 1").first() });
    }
    if (url.pathname === "/dates") {
      const shapes = ["11/25/2026, 6:22:39 PM", "Nov 26, 2026", "Thu, 26 Nov 2026 10:00:00 +0100", "Thu Nov 26 2026 10:00:00 GMT-0500 (EST)", "garbage"];
      return json(shapes.map((s) => new Date(s).getTime()));
    }
    if (url.pathname === "/scrypt") {
      // RFC 7914, section 12: scrypt("password", "NaCl", N = 1024, r = 8, p = 16, 64)
      const key = new Uint8Array(globalThis.__sbScrypt("password", "NaCl", 1024, 8, 16, 64));
      return json({ hex: [...key].map((b) => b.toString(16).padStart(2, "0")).join("") });
    }
    if (url.pathname === "/scrypt-ba") {
      // Better Auth's hash (@better-auth/utils password.node: N 16384, r 16, p 1, 64 bytes) in the default 32 MiB worker, COUNT times; N and R override
      const n = Number(url.searchParams.get("n") ?? 16384), r = Number(url.searchParams.get("r") ?? 16), count = Number(url.searchParams.get("count") ?? 1);
      let hex = "";
      try {
        for (let i = 0; i < count; i++) hex = [...new Uint8Array(globalThis.__sbScrypt("correct horse battery staple", "0123456789abcdef", n, r, 1, 64))].map((b) => b.toString(16).padStart(2, "0")).join("");
      } catch (e) { return json({ error: e.name + ": " + e.message }); }
      return json({ hex });
    }
    if (url.pathname === "/names") {
      const parameters = []; parameters["2"] = Object.create(null);
      return json({ length: parameters.length, relative: new Intl.RelativeTimeFormat("en").format(-1, "day"), names: __zod_registry.styles.size + __COMPILER_RUNTIME + __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED });
    }
    return new Response("compat2");
  },
};
