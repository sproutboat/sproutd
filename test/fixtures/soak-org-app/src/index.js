// One Durable Object per org: an in-memory counter, events and daily rollups in SQLite, a nightly rollup alarm.
//   GET|POST /ingest/ORG[?arm=MS]   insert one event; the first call sets the alarm MS from now (default: none)
//   GET /stats/ORG                  counts, boot count, alarm runs
//   GET /rollup/ORG                 run the rollup now (what the alarm does)
//   GET /alarmat/ORG?at=EPOCH_MS    set the alarm to an exact time (the soak's alarm storm)
//   GET /hold/ORG?ms=N              a request that stays in the object for N ms
//   GET /ctor/ORG                   the boot count only
//   GET /empty/ID                   a call to the Empty class (no storage)
// Every answer carries x-sb-wake-us (the constructor, schema check included, when this request woke the object, else 0),
// x-sb-reopen-us (the first statement of that wake) and x-sb-boots (constructions of this object so far).
const DAY = 86400000;
export class Org {
  constructor(state, env) {
    this.state = state;
    this.sql = state.storage.sql;
    this.n = 0;
    this.woke = 0;
    this.reopen = 0;
    const t0 = performance.now();
    this.ready = state.blockConcurrencyWhile(async () => {
      // PRAGMA user_version is not authorized in object SQL (SQLITE_AUTH), so the schema check is IF NOT EXISTS: the
      // first statement of a wake, which also pays the SQLite open.
      const t1 = performance.now();
      this.sql.exec("CREATE TABLE IF NOT EXISTS events (ts INTEGER NOT NULL, name TEXT NOT NULL, props TEXT)");
      this.reopen = Math.round((performance.now() - t1) * 1000);
      this.sql.exec("CREATE INDEX IF NOT EXISTS events_ts ON events (ts)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS daily (day INTEGER NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, name))");
      this.boots = ((await state.storage.get("boots")) || 0) + 1;
      await state.storage.put("boots", this.boots);
      this.woke = Math.round((performance.now() - t0) * 1000);
    });
  }
  head(extra) {
    const h = { "content-type": "application/json", "x-sb-wake-us": String(this.woke), "x-sb-reopen-us": String(this.reopen), "x-sb-boots": String(this.boots), ...extra };
    this.woke = 0; this.reopen = 0;
    return h;
  }
  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    const [, verb] = url.pathname.split("/");
    if (verb === "ingest") {
      this.n++;
      this.sql.exec("INSERT INTO events (ts, name, props) VALUES (?, ?, ?)", Date.now(), "pageview", JSON.stringify({ path: "/x", n: this.n }));
      const arm = Number(url.searchParams.get("arm") || 0);
      if (arm > 0 && (await this.state.storage.getAlarm()) === null) await this.state.storage.setAlarm(Date.now() + arm + Math.floor(Math.random() * arm));
      const total = this.sql.exec("SELECT count(*) AS c FROM events").one().c + (this.sql.exec("SELECT coalesce(sum(n), 0) AS s FROM daily").one().s);
      return new Response(JSON.stringify({ n: this.n, total }), { headers: this.head() });
    }
    if (verb === "stats") {
      const events = this.sql.exec("SELECT count(*) AS c FROM events").one().c, rolled = this.sql.exec("SELECT coalesce(sum(n), 0) AS s FROM daily").one().s;
      return new Response(JSON.stringify({ n: this.n, events, rolled, total: events + rolled, runs: (await this.state.storage.get("runs")) || 0, boots: this.boots }), { headers: this.head() });
    }
    if (verb === "alarmat") { await this.state.storage.setAlarm(Number(url.searchParams.get("at"))); return new Response(JSON.stringify({ ok: true }), { headers: this.head() }); }
    if (verb === "rollup") { await this.rollup(); return new Response(JSON.stringify({ ok: true }), { headers: this.head() }); }
    if (verb === "hold") { await new Promise((r) => setTimeout(r, Number(url.searchParams.get("ms") || 100))); return new Response(JSON.stringify({ n: this.n }), { headers: this.head() }); }
    if (verb === "ctor") return new Response(JSON.stringify({ n: this.n, boots: this.boots }), { headers: this.head() });
    return new Response("not found", { status: 404 });
  }
  async rollup() {
    // Roll every event older than a day up into daily counts, delete it, and count the run. The soak's events are all
    // fresh, so the rollup treats "older than the alarm period" as yesterday (cutoff in the query string of the arm).
    const cutoff = Date.now() - (Number(this.cutoffMs) || 0);
    this.sql.exec("INSERT INTO daily (day, name, n) SELECT ts / ? AS day, name, count(*) FROM events WHERE ts < ? GROUP BY day, name ON CONFLICT (day, name) DO UPDATE SET n = n + excluded.n", DAY, cutoff);
    this.sql.exec("DELETE FROM events WHERE ts < ?", cutoff);
    await this.state.storage.put("runs", ((await this.state.storage.get("runs")) || 0) + 1);
  }
  async alarm(info) {
    await this.ready;
    await this.rollup();
    const log = (await this.state.storage.get("alarmLog")) || [];
    log.push([Date.now(), info && info.retryCount]);
    await this.state.storage.put("alarmLog", log.slice(-8));
  }
}

// A class with no storage use at all: what an idle instance costs without any SQLite behind it.
export class Empty {
  constructor(state) { this.state = state; }
  async fetch() { return new Response("ok"); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const [, verb, org] = url.pathname.split("/");
    if (url.pathname === "/") return new Response("ok");
    if (!org) return new Response("not found", { status: 404 });
    const ns = verb === "empty" ? env.EMPTY : env.ORG;
    const stub = ns.get(ns.idFromName(org));
    return stub.fetch(request);
  },
};
