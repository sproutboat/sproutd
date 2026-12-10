// Durable Objects RPC conformance (gate 3), split from do.js because it needs
// `extends DurableObject` from "cloudflare:workers": GET / runs every case, GET /?case=NAME
// one. A throw records its name and message. Binding: RPC -> class RpcObject.
import { DurableObject } from "cloudflare:workers";

const enc = (v, seen = 0) => {
  if (seen > 8) return "deep";
  if (v === undefined) return { $: "undefined" };
  if (typeof v === "bigint") return { $: "bigint", v: String(v) };
  if (v instanceof Date) return { $: "Date", v: v.getTime() };
  if (v instanceof Map) return { $: "Map", v: [...v].map(([k, x]) => [enc(k, seen + 1), enc(x, seen + 1)]) };
  if (v instanceof Set) return { $: "Set", v: [...v].map((x) => enc(x, seen + 1)) };
  if (ArrayBuffer.isView(v)) return { $: Object.prototype.toString.call(v), v: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (Array.isArray(v)) return v.map((x) => enc(x, seen + 1));
  if (typeof v === "object" && v !== null) { const o = {}; for (const k of Object.keys(v)) o[k] = enc(v[k], seen + 1); return o; }
  return v;
};
const show = (v) => {
  let json; try { json = JSON.stringify(enc(v)); } catch { json = "unserializable"; }
  return (v === null ? "null" : Array.isArray(v) ? "array" : typeof v) + ":" + json;
};

export class RpcObject extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.count = 0; }
  add(a, b) { return a + b; }
  async slowAdd(a, b) { await new Promise((r) => setTimeout(r, 10)); return a + b; }
  increment() { return ++this.count; }
  async store(k, v) { await this.ctx.storage.put(k, v); return this.ctx.storage.get(k); }
  structured() { return { d: new Date(0), m: new Map([["k", 1]]), u: new Uint8Array([1, 2]), big: 5n, nested: [{ x: undefined }] }; }
  echo(v) { return v; }
  fail() { throw new RangeError("rpc failed"); }
  async failAsync() { throw new TypeError("rpc failed async"); }
  shape() { return [typeof this.ctx, typeof this.env, typeof this.ctx.storage, typeof this.env.RPC, this.ctx.id.toString().length]; }
  callBack(fn) { return fn(20); }
  get prop() { return "getter"; }
  _private() { return "private"; }
  async alarmWithoutHandler() { try { await this.ctx.storage.setAlarm(Date.now() + 600000); return "ok"; } catch (e) { return e.name + ": " + e.message; } }
  async fetch(request) { return new Response("fetch:" + new URL(request.url).pathname); }
}

let NS, NONCE;
const stub = (name) => NS.get(NS.idFromName(NONCE + ":" + name));
const CASES = {
  rpcSync: async () => stub("a").add(1, 2),
  rpcAsync: async () => stub("a").slowAdd(2, 3),
  rpcReturnsPromise: async () => { const p = stub("a").add(1, 1); return [typeof p.then, await p]; },
  rpcState: async () => { const s = stub("c"); await s.increment(); await s.increment(); return stub("c").increment(); },
  rpcStorage: async () => stub("st").store("k", { v: [1, 2] }),
  rpcStructuredReturn: async () => stub("a").structured(),
  rpcStructuredArgs: async () => stub("a").echo({ d: new Date(5), m: new Map([[1, "one"]]), b: new Uint8Array([9]) }),
  rpcThrows: async () => stub("a").fail(),
  rpcThrowsAsync: async () => stub("a").failAsync(),
  rpcMissingMethod: async () => stub("a").nope(),
  rpcPrivateMethod: async () => stub("a")._private(),
  rpcGetter: async () => stub("a").prop,
  rpcCtxEnv: async () => stub("a").shape(),
  rpcCallback: async () => stub("a").callBack((x) => x + 1),
  rpcFetchStillWorks: async () => (await stub("a").fetch("https://do.example/path")).text(),
  rpcNonSerializable: async () => stub("a").echo(Symbol("s")),
  rpcSetAlarmWithoutHandler: async () => stub("noalarm").alarmWithoutHandler(),
  rpcGetByName: async () => NS.getByName(NONCE + ":n").add(4, 4),
};

export default {
  async fetch(request, env) {
    NS = env.RPC; NONCE = crypto.randomUUID();
    const only = new URL(request.url).searchParams.get("case");
    const out = {};
    for (const [name, run] of Object.entries(CASES)) {
      if (only !== null && name !== only) continue;
      try { out[name] = show(await run()); } catch (e) { out[name] = "THROWS " + (e && e.name) + ": " + (e && e.message); }
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  },
};
