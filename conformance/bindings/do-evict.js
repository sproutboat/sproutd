// Durable Object eviction conformance (plan 018, design 07 stage 1c), like do.js: GET / runs every case, GET /?case=NAME one.
// Needs compatibility date 2026-11-21 and the parity runner's settings for this app on BOTH runtimes: an idle timeout of 300 ms
// (sproutd `limits conf do-idle-ms 300`, standalone SB_DO_IDLE_MS=300), at most 4 objects awake (`objects 4`, SB_DO_MAX=4) and a
// wait of 700 ms for a slot (`do-wait-ms 700`, SB_DO_WAIT_MS=700). Every case waits four times the idle timeout.
// The reference answers (do-evict.reference.json) are written from Cloudflare's documentation, not run on workerd: its local
// timeouts (10 s hibernation, 70 to 140 s) cannot be shortened. Pages: durable-object-lifecycle ("the first request or event after
// eviction runs the constructor again", "When hibernated, the in-memory state is discarded", a scheduled timer prevents hibernation),
// api/alarms ("the constructor is invoked before the alarm handler", retries with exponential backoff), api/state
// (blockConcurrencyWhile "If the callback throws an exception, the object will be terminated and reset"; waitUntil keeps the object),
// platform/limits (an object that cannot take more requests returns an overloaded error to the caller).
const IDLE = 300;
const WAIT = IDLE * 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v) + ":" + JSON.stringify(v);
const thrown = (e) => "THROWS " + (e && e.name) + ": " + (e && e.message);
const REL = {};
const ZOM = {};

export class EvObj {
  constructor(state) {
    this.state = state;
    this.mem = 0;
    this.ctor = 0;
    // blockConcurrencyWhile in the constructor: the first event of every wake waits for it
    state.blockConcurrencyWhile(async () => {
      this.ctor = ((await state.storage.get("ctor")) || 0) + 1;
      await state.storage.put("ctor", this.ctor);
    });
  }
  async fetch(request) {
    const url = new URL(request.url);
    const q = url.searchParams;
    const st = this.state.storage;
    switch (q.get("op")) {
      case "mem": this.mem++; return Response.json({ mem: this.mem, ctor: this.ctor });
      case "put": await st.put("k", q.get("v")); this.state.storage.sql.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)"); this.state.storage.sql.exec("INSERT INTO t VALUES (?)", q.get("v")); return Response.json({ ok: 1 });
      case "get": return Response.json({ k: (await st.get("k")) ?? null, rows: this.state.storage.sql.exec("SELECT v FROM t").toArray().map((r) => r.v), mem: this.mem });
      case "getz": return Response.json({ z: (await st.get("z")) ?? null });
      case "alarm": await st.setAlarm(Date.now() + Number(q.get("in"))); return Response.json({ ctor: this.ctor });
      case "failalarm": await st.put("fail", Number(q.get("n"))); await st.setAlarm(Date.now() + Number(q.get("in"))); return Response.json({ ok: 1 });
      case "alarmlog": return Response.json({ log: (await st.get("log")) || [], ctor: this.ctor });
      case "hold": await sleep(Number(q.get("ms"))); return Response.json({ mem: this.mem, ctor: this.ctor });
      case "waituntil": this.state.waitUntil(sleep(Number(q.get("ms"))).then(() => st.put("wu", "done"))); return Response.json({ ok: 1 });
      case "getwu": return Response.json({ wu: (await st.get("wu")) ?? null, mem: this.mem });
      case "timer": setTimeout(() => { this.fired = true; }, Number(q.get("ms"))); return Response.json({ ok: 1 });
      case "txn": await st.transaction(async (t) => { await t.put("t", 1); await sleep(Number(q.get("ms"))); }); return Response.json({ ok: 1 });
      case "gett": return Response.json({ t: (await st.get("t")) ?? null, mem: this.mem });
      case "abort": this.state.abort("conformance abort"); return Response.json({ unreachable: 1 });
      case "zombie": {
        const state = this.state, n = q.get("n");
        new Promise((resolve) => { REL[n] = resolve; }).then(async () => {
          try { await state.storage.put("z", "zombie"); ZOM[n] = "wrote"; } catch (e) { ZOM[n] = "rejected:" + /evicted/.test(e.message); }
        });
        return Response.json({ ok: 1 });
      }
      default: return new Response("no op", { status: 404 });
    }
  }
  async alarm(info) {
    const st = this.state.storage;
    const log = (await st.get("log")) || [];
    log.push({ retry: info.retryCount, ctor: this.ctor });
    await st.put("log", log);
    const fail = (await st.get("fail")) || 0;
    if (fail > 0) { await st.put("fail", fail - 1); throw new Error("on purpose"); }
  }
}

// a constructor whose blockConcurrencyWhile rejects the first time it runs for an object
export class EvFlaky {
  constructor(state) {
    state.blockConcurrencyWhile(async () => {
      const n = ((await state.storage.get("n")) || 0) + 1;
      await state.storage.put("n", n);
      if (n === 1) throw new Error("first construction fails");
      this.n = n;
    });
  }
  async fetch() { return Response.json({ n: this.n }); }
}

// a constructor that holds the gate: events queue behind it
export class EvSlow {
  constructor(state) { state.blockConcurrencyWhile(async () => { await sleep(500); this.ready = true; }); }
  async fetch() { return Response.json({ ready: this.ready === true }); }
}

let NS, FLAKY, SLOW, NONCE;
const stub = (name) => NS.get(NS.idFromName(NONCE + ":" + name));
const call = async (s, query) => (await s.fetch("https://do.example/x?" + query)).json();
const until = async (probe, ms) => { const end = Date.now() + ms; for (;;) { const v = await probe(); if (v || Date.now() > end) return v; await sleep(100); } };

const CASES = {
  evictMem: async () => { const s = stub("mem"); const a = (await call(s, "op=mem")).mem; const b = (await call(s, "op=mem")).mem; await sleep(WAIT); return [a, b, (await call(s, "op=mem")).mem]; },
  evictCtor: async () => { const s = stub("ctor"); let first = 0; for (let i = 0; i < 5; i++) first = (await call(s, "op=mem")).ctor; await sleep(WAIT); return [first, (await call(s, "op=mem")).ctor]; },
  evictStorage: async () => { const s = stub("st"); await call(s, "op=put&v=kept"); await sleep(WAIT); return (await call(s, "op=get")).k; },
  evictSql: async () => { const s = stub("sql"); await call(s, "op=put&v=row1"); await sleep(WAIT); const r = await call(s, "op=get"); return [r.rows, r.mem]; },
  evictBusy: async () => { const s = stub("busy"); await call(s, "op=mem"); const held = await call(s, "op=hold&ms=" + WAIT * 2); return [held.ctor, (await call(s, "op=mem")).mem]; },
  evictWaitUntil: async () => { const s = stub("wu"); await call(s, "op=mem"); await call(s, "op=waituntil&ms=" + WAIT); await sleep(IDLE * 2); const kept = (await call(s, "op=mem")).mem; await sleep(WAIT * 2); const r = await call(s, "op=getwu"); return [kept, r.wu, r.mem]; },
  evictTimerPin: async () => { const s = stub("tp"); await call(s, "op=mem"); await call(s, "op=timer&ms=" + WAIT * 2); await sleep(WAIT); const pinned = (await call(s, "op=mem")).mem; await sleep(WAIT * 2 + IDLE); return [pinned, (await call(s, "op=mem")).mem]; },
  evictBcw: async () => { const s = stub("bcw"); await call(s, "op=mem"); await sleep(WAIT); return (await call(s, "op=mem")).ctor; },
  evictBcwThrow: async () => {
    const s = FLAKY.get(FLAKY.idFromName(NONCE + ":flaky"));
    let first; try { first = (await (await s.fetch("https://do.example/x")).json()).n; } catch (e) { first = "failed"; }
    return [first, (await (await s.fetch("https://do.example/x")).json()).n];
  },
  evictTxn: async () => { const s = stub("txn"); await call(s, "op=mem"); await call(s, "op=txn&ms=" + WAIT * 2); const r = await call(s, "op=gett"); return [r.t, r.mem]; },
  evictZombie: async () => {
    const s = stub("zom"); await call(s, "op=zombie&n=" + NONCE); await sleep(WAIT);
    REL[NONCE](); await sleep(100);
    return [ZOM[NONCE], (await call(s, "op=getz")).z];
  },
  evictAbort: async () => { const s = stub("abort"); await call(s, "op=put&v=a"); await call(s, "op=mem"); let r; try { await call(s, "op=abort"); r = "ok"; } catch (e) { r = "threw"; } const g = await call(s, "op=get"); return [r, g.mem, g.k, g.rows]; },
  evictAlarm: async () => {
    const s = stub("alarm"); await call(s, "op=alarm&in=" + WAIT * 2); await sleep(WAIT);
    // This read wakes the object (a new instance); then nothing touches it, so it is evicted again before the alarm is due.
    const before = await call(s, "op=alarmlog");
    await sleep(WAIT * 2);
    const l = await until(async () => { const x = await call(s, "op=alarmlog"); return x.log.length ? x : null; }, 6000);
    return [before.log.length, l.log.length, l.log[0].ctor > before.ctor, l.log[0].retry];
  },
  evictAlarmRetry: async () => {
    const s = stub("retry"); await call(s, "op=failalarm&n=2&in=100");
    const l = await until(async () => { const x = await call(s, "op=alarmlog"); return x.log.length >= 3 ? x : null; }, 30000);
    return l ? l.log.map((e) => e.retry) : "timed out";
  },
  evictManyAlarms: async () => {
    // 40 objects, every alarm due at the same moment; the app holds 4 objects at once, so they drain through the cap.
    const names = Array.from({ length: 40 }, (_, i) => "many" + i);
    const target = Date.now() + 3000;
    for (const n of names) await call(stub(n), "op=alarm&in=" + Math.max(100, target - Date.now()));
    await sleep(9000);
    const runs = [];
    for (const n of names) runs.push((await call(stub(n), "op=alarmlog")).log.length);
    return [runs.length, runs.every((r) => r === 1)];
  },
  capWait: async () => {
    const names = Array.from({ length: 8 }, (_, i) => "cap" + i);
    const answers = await Promise.all(names.map((n) => call(stub(n), "op=hold&ms=150").then(() => "ok", (e) => "failed")));
    return answers.every((a) => a === "ok");
  },
  capOverloaded: async () => {
    const holding = ["h1", "h2", "h3", "h4"].map((n) => call(stub(n), "op=hold&ms=2500").then(() => "ok", () => "failed"));
    await sleep(300);
    let fifth;
    try { await call(stub("fifth"), "op=mem"); fifth = "answered"; } catch (e) { fifth = e && e.overloaded === true ? "overloaded" : "other:" + thrown(e); }
    return [fifth, (await Promise.all(holding)).every((a) => a === "ok")];
  },
  queueLimit: async () => {
    const s = SLOW.get(SLOW.idFromName(NONCE + ":slow"));
    const out = await Promise.all(Array.from({ length: 1100 }, () => s.fetch("https://do.example/x").then((r) => r.json(), (e) => ({ overloaded: e && e.overloaded === true }))));
    return [out.filter((o) => o.ready === true).length > 900, out.filter((o) => o.overloaded === true).length > 0];
  },
};

export default {
  async fetch(request, env) {
    NS = env.EV; FLAKY = env.FLAKY; SLOW = env.SLOW; NONCE = crypto.randomUUID();
    const only = new URL(request.url).searchParams.get("case");
    const out = {};
    for (const [name, run] of Object.entries(CASES)) {
      if (only !== null && name !== only) continue;
      try { out[name] = show(await run()); } catch (e) { out[name] = thrown(e); }
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  },
};
