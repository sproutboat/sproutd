// Durable Objects conformance (gate 3), like kv.js and r2.js: GET / runs every case,
// GET /?case=NAME one. A throw records its name and message. Every request picks a fresh
// nonce, so each case talks to its own objects and nothing needs emptying.
//
// Bindings: DO -> class TestObject (key-value storage), SQL -> class SqlObject (SQLite
// storage, `new_sqlite_classes`). Cases named do* run inside the object (state.storage etc.);
// the rest run in the worker against the namespace and stubs. RPC (classes that extend
// DurableObject from "cloudflare:workers") is in do-rpc.js, so an unsupported import there
// cannot take these cases down with it.
const enc = (v, seen = 0) => {
  if (seen > 8) return "deep";
  if (v === undefined) return { $: "undefined" };
  if (typeof v === "bigint") return { $: "bigint", v: String(v) };
  if (typeof v === "number" && !Number.isFinite(v)) return { $: "number", v: String(v) };
  if (v instanceof Date) return { $: "Date", v: v.getTime() };
  if (v instanceof Map) return { $: "Map", v: [...v].map(([k, x]) => [enc(k, seen + 1), enc(x, seen + 1)]) };
  if (v instanceof Set) return { $: "Set", v: [...v].map((x) => enc(x, seen + 1)) };
  if (v instanceof RegExp) return { $: "RegExp", v: String(v) };
  if (v instanceof ArrayBuffer) return { $: "ArrayBuffer", v: Array.from(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { $: Object.prototype.toString.call(v), v: Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (Array.isArray(v)) return v.map((x) => enc(x, seen + 1));
  if (typeof v === "object" && v !== null) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = enc(v[k], seen + 1);
    return o;
  }
  return v;
};
const show = (v) => {
  let json; try { json = JSON.stringify(enc(v)); } catch { json = "unserializable"; }
  return (v === null ? "null" : Array.isArray(v) ? "array" : typeof v) + ":" + json;
};
const thrown = (e) => "THROWS " + (e && e.name) + ": " + (e && e.message);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (probe, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v || Date.now() > end) return v;
    await sleep(100);
  }
};
const fill = (s, keys) => Promise.all(keys.map((k, i) => s.put(k, i)));

// ---- cases that run inside the object: (state, env, self) -> value
const DO_CASES = {
  // get / put
  doGetMissing: async (st) => st.storage.get("nope"),
  doPutGetString: async (st) => { await st.storage.put("a", "hello"); return st.storage.get("a"); },
  doPutGetNumber: async (st) => { await st.storage.put("a", 1.5); return st.storage.get("a"); },
  doPutGetObject: async (st) => { await st.storage.put("a", { n: 1, s: "x", nested: { a: [1, 2] } }); return st.storage.get("a"); },
  doPutGetNull: async (st) => { await st.storage.put("a", null); return st.storage.get("a"); },
  doPutGetDate: async (st) => { await st.storage.put("a", new Date(86400000)); const v = await st.storage.get("a"); return [v instanceof Date, v]; },
  doPutGetMap: async (st) => { await st.storage.put("a", new Map([["k", 1]])); const v = await st.storage.get("a"); return [v instanceof Map, v]; },
  doPutGetSet: async (st) => { await st.storage.put("a", new Set([1, 2])); const v = await st.storage.get("a"); return [v instanceof Set, v]; },
  doPutGetBytes: async (st) => { await st.storage.put("a", new Uint8Array([0, 1, 255])); return st.storage.get("a"); },
  doPutGetBigInt: async (st) => { await st.storage.put("a", 10n); return st.storage.get("a"); },
  doPutGetUndefined: async (st) => { await st.storage.put("a", undefined); return [await st.storage.get("a"), (await st.storage.list()).size]; },
  doPutFunction: async (st) => st.storage.put("a", () => 1),
  doPutReturns: async (st) => st.storage.put("a", 1),
  doPutOverwrite: async (st) => { await st.storage.put("a", 1); await st.storage.put("a", 2); return st.storage.get("a"); },
  doPutUnicodeKey: async (st) => { await st.storage.put("é😀", "ü\u0000z"); return [await st.storage.get("é😀"), [...(await st.storage.list()).keys()]]; },
  doPutEmptyKey: async (st) => { await st.storage.put("", "v"); return st.storage.get(""); },
  // multi-key
  doGetMany: async (st) => { await fill(st.storage, ["a", "b"]); return st.storage.get(["a", "b", "zz"]); },
  doPutMany: async (st) => { await st.storage.put({ a: 1, b: 2 }); return st.storage.get(["a", "b"]); },
  // delete
  doDelete: async (st) => { await st.storage.put("a", 1); return [await st.storage.delete("a"), await st.storage.get("a")]; },
  doDeleteMissing: async (st) => st.storage.delete("nope"),
  doDeleteMany: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [await st.storage.delete(["a", "b", "zz"]), [...(await st.storage.list()).keys()]]; },
  doDeleteAll: async (st) => { await fill(st.storage, ["a", "b"]); return [await st.storage.deleteAll(), (await st.storage.list()).size]; },
  // list
  doListEmpty: async (st) => st.storage.list(),
  doListSorted: async (st) => { await fill(st.storage, ["b", "a", "B", "é", "aa", "10", "9"]); return [...(await st.storage.list()).keys()]; },
  doListValues: async (st) => { await st.storage.put({ a: { x: 1 }, b: [2] }); return st.storage.list(); },
  doListPrefix: async (st) => { await fill(st.storage, ["user:1", "user:2", "post:1"]); return [...(await st.storage.list({ prefix: "user:" })).keys()]; },
  doListStartEnd: async (st) => { await fill(st.storage, ["a", "b", "c", "d"]); return [...(await st.storage.list({ start: "b", end: "d" })).keys()]; },
  doListStartAfter: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [...(await st.storage.list({ startAfter: "a" })).keys()]; },
  doListLimit: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [...(await st.storage.list({ limit: 2 })).keys()]; },
  doListReverse: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [...(await st.storage.list({ reverse: true, limit: 2 })).keys()]; },
  doListLimitZero: async (st) => st.storage.list({ limit: 0 }),
  doListIsMap: async (st) => { await st.storage.put("a", 1); const m = await st.storage.list(); return [m instanceof Map, Object.prototype.toString.call(m)]; },
  // limits (the 2 KiB key, 128 KiB value and 128-key caps are not enforced by local workerd, so not scored)
  doKeyMaxLength: async (st) => { await st.storage.put("k".repeat(2048), 1); return st.storage.get("k".repeat(2048)); },
  doValueLarge: async (st) => { await st.storage.put("a", "x".repeat(120000)); return (await st.storage.get("a")).length; },
  // transactions
  doTransactionCommit: async (st) => { const r = await st.storage.transaction(async (txn) => { await txn.put("a", 1); return "done"; }); return [r, await st.storage.get("a")]; },
  doTransactionRollback: async (st) => { await st.storage.transaction(async (txn) => { await txn.put("a", 1); txn.rollback(); }); return st.storage.get("a"); },
  doTransactionThrows: async (st) => {
    let err; try { await st.storage.transaction(async (txn) => { await txn.put("a", 1); throw new RangeError("nope"); }); } catch (e) { err = thrown(e); }
    return [err, await st.storage.get("a")];
  },
  doTransactionReadsOwnWrites: async (st) => st.storage.transaction(async (txn) => { await txn.put("a", 7); return [await txn.get("a"), [...(await txn.list()).keys()]]; }),
  // gates and caching
  doPutNoAwaitThenGet: async (st) => { st.storage.put("a", 1); return st.storage.get("a"); },
  doDeleteNoAwaitThenGet: async (st) => { await st.storage.put("a", 1); st.storage.delete("a"); return st.storage.get("a"); },
  doSync: async (st) => [typeof st.storage.sync, await st.storage.sync()],
  doIsPromise: async (st) => [st.storage.get("a") instanceof Promise, st.storage.put("a", 1) instanceof Promise, st.storage.list() instanceof Promise, st.storage.delete("a") instanceof Promise],
  doBlockConcurrencyWhile: async (st) => st.blockConcurrencyWhile(async () => { await sleep(10); return 42; }),
  doBlockConcurrencyWhileThrows: async (st) => st.blockConcurrencyWhile(async () => { throw new TypeError("inside"); }),
  // alarms
  doGetAlarmNone: async (st) => st.storage.getAlarm(),
  doSetGetAlarm: async (st) => { const t = Date.now() + 600000; const r = await st.storage.setAlarm(t); return [r, (await st.storage.getAlarm()) === t]; },
  doSetAlarmDate: async (st) => { const t = Date.now() + 600000; await st.storage.setAlarm(new Date(t)); return (await st.storage.getAlarm()) === t; },
  doDeleteAlarm: async (st) => { await st.storage.setAlarm(Date.now() + 600000); const r = await st.storage.deleteAlarm(); return [r, await st.storage.getAlarm()]; },
  doSetAlarmInvalid: async (st) => st.storage.setAlarm("soon"),
  doDeleteAllKeepsAlarm: async (st) => { const t = Date.now() + 600000; await st.storage.setAlarm(t); await st.storage.deleteAll(); return (await st.storage.getAlarm()) === t; },
  // state shape
  doStateShape: async (st) => [typeof st.id, typeof st.storage, typeof st.blockConcurrencyWhile, typeof st.waitUntil, typeof st.acceptWebSocket, typeof st.getWebSockets, typeof st.setWebSocketAutoResponse],
  doStorageShape: async (st) => ["get", "put", "delete", "deleteAll", "list", "transaction", "getAlarm", "setAlarm", "deleteAlarm", "sync"].map((m) => typeof st.storage[m]),
  doEnvInObject: async (st, env) => [typeof env.DO, typeof env.SQL, typeof env.DO.idFromName],
  // alarms: edge cases (added with the 2026-11-04 parity work)
  doSetAlarmPast: async (st) => { const t = Date.now() - 1000; await st.storage.setAlarm(t); return typeof (await st.storage.getAlarm()); },
  doSetAlarmTwice: async (st) => { const a = Date.now() + 600000; await st.storage.setAlarm(a); await st.storage.setAlarm(a + 5); return (await st.storage.getAlarm()) === a + 5; },
  doSetAlarmFloat: async (st) => { const t = Date.now() + 600000.7; await st.storage.setAlarm(t); const g = await st.storage.getAlarm(); return [Number.isInteger(g), Math.abs(g - t) < 2]; },
  doSetAlarmNaN: async (st) => st.storage.setAlarm(NaN),
  doSetAlarmNull: async (st) => st.storage.setAlarm(null),
  doSetAlarmInvalidDate: async (st) => st.storage.setAlarm(new Date("x")),
  doSetAlarmNegative: async (st) => { await st.storage.setAlarm(-5); return typeof (await st.storage.getAlarm()); },
  doDeleteAlarmNone: async (st) => [await st.storage.deleteAlarm(), await st.storage.getAlarm()],
  doAlarmInTransaction: async (st) => { const t = Date.now() + 600000; await st.storage.transaction(async (txn) => { await txn.setAlarm(t); }); return (await st.storage.getAlarm()) === t; },
  doSetAlarmOptions: async (st) => { const t = Date.now() + 600000; await st.storage.setAlarm(t, { allowConcurrency: true, allowUnconfirmed: true }); return (await st.storage.getAlarm({ allowConcurrency: true })) === t; },
  // list option combinations
  doListPrefixReverseLimit: async (st) => { await fill(st.storage, ["p1", "p2", "p3", "q1"]); return [...(await st.storage.list({ prefix: "p", reverse: true, limit: 2 })).keys()]; },
  doListPrefixStart: async (st) => { await fill(st.storage, ["p1", "p2", "p3", "q1"]); return [...(await st.storage.list({ prefix: "p", start: "p2" })).keys()]; },
  doListPrefixStartBeforePrefix: async (st) => { await fill(st.storage, ["p1", "p2", "q1"]); return [...(await st.storage.list({ prefix: "p", start: "a" })).keys()]; },
  doListPrefixEnd: async (st) => { await fill(st.storage, ["p1", "p2", "p3", "q1"]); return [...(await st.storage.list({ prefix: "p", end: "p3" })).keys()]; },
  doListPrefixEndPastPrefix: async (st) => { await fill(st.storage, ["p1", "q1", "r1"]); return [...(await st.storage.list({ prefix: "p", end: "z" })).keys()]; },
  doListStartAfterStart: async (st) => { await fill(st.storage, ["a", "b", "c", "d"]); const out = []; for (const o of [{ start: "a", startAfter: "b" }, { start: "c", startAfter: "b" }]) { try { out.push([...(await st.storage.list(o)).keys()]); } catch (e) { out.push(thrown(e)); } } return out; },
  doListStartAfterEnd: async (st) => { await fill(st.storage, ["a", "b", "c", "d"]); return [...(await st.storage.list({ startAfter: "a", end: "c" })).keys()]; },
  doListEndBeforeStart: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [...(await st.storage.list({ start: "c", end: "a" })).keys()]; },
  doListEndEqualsStart: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [...(await st.storage.list({ start: "b", end: "b" })).keys()]; },
  doListReverseRange: async (st) => { await fill(st.storage, ["a", "b", "c", "d", "e"]); return [...(await st.storage.list({ reverse: true, start: "b", end: "e" })).keys()]; },
  doListReverseStartAfter: async (st) => { await fill(st.storage, ["a", "b", "c", "d"]); return [...(await st.storage.list({ reverse: true, startAfter: "b" })).keys()]; },
  doListLimitNegative: async (st) => { await fill(st.storage, ["a", "b"]); return st.storage.list({ limit: -1 }); },
  doListLimitFraction: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [...(await st.storage.list({ limit: 1.9 })).keys()]; },
  doListLimitString: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [...(await st.storage.list({ limit: "2" })).keys()]; },
  doListLimitUndefined: async (st) => { await fill(st.storage, ["a", "b"]); return [...(await st.storage.list({ limit: undefined })).keys()]; },
  doListPrefixEmpty: async (st) => { await fill(st.storage, ["a", "b"]); return [...(await st.storage.list({ prefix: "" })).keys()]; },
  doListPrefixSpecial: async (st) => { await fill(st.storage, ["a%b", "a_b", "axb", "a\\b"]); return [[...(await st.storage.list({ prefix: "a%" })).keys()], [...(await st.storage.list({ prefix: "a_" })).keys()], [...(await st.storage.list({ prefix: "a\\" })).keys()]]; },
  doListOptionsFlags: async (st) => { await fill(st.storage, ["a", "b"]); return [...(await st.storage.list({ allowConcurrency: true, noCache: true })).keys()]; },
  doListNullOptions: async (st) => [(await st.storage.list(null)).size, (await st.storage.list(undefined)).size],
  doListValuesTypes: async (st) => { await st.storage.put({ d: new Date(5), m: new Map([[1, 2]]), s: new Set(["x"]) }); const l = await st.storage.list(); return [...l.values()].map((v) => Object.prototype.toString.call(v)); },
  doListAfterDelete: async (st) => { await fill(st.storage, ["a", "b", "c"]); await st.storage.delete("b"); await st.storage.put("d", 9); return [...(await st.storage.list()).entries()]; },
  doListOrderBytes: async (st) => { await fill(st.storage, ["a", "a\u0000", "a\u0001", "a￿", "a😀", "aé", "A"]); return [...(await st.storage.list()).keys()].map((k) => k.length + ":" + [...k].map((c) => c.codePointAt(0).toString(16)).join("-")); },
  // get / put / delete argument handling
  doGetNumberKey: async (st) => { await st.storage.put("1", "one"); return st.storage.get(1); },
  doGetUndefinedKey: async (st) => st.storage.get(undefined),
  doGetNullKey: async (st) => st.storage.get(null),
  doGetObjectKey: async (st) => st.storage.get({}),
  doPutNumberKey: async (st) => { await st.storage.put(5, "five"); return [...(await st.storage.list()).keys()]; },
  doPutMissingValue: async (st) => st.storage.put("a"),
  doPutNoArgs: async (st) => st.storage.put(),
  doPutObjectWithOptions: async (st) => { await st.storage.put({ a: 1, b: 2 }, { allowUnconfirmed: true }); return st.storage.get(["a", "b"]); },
  doPutObjectNested: async (st) => { await st.storage.put({ a: { b: 1 } }); return [[...(await st.storage.list()).keys()], await st.storage.get("a")]; },
  doPutArrayArg: async (st) => { await st.storage.put(["a", 1]); return [...(await st.storage.list()).keys()]; },
  doPutOptions: async (st) => { await st.storage.put("a", 1, { allowUnconfirmed: true, noCache: true }); return st.storage.get("a", { allowConcurrency: true, noCache: true }); },
  doPutManyUndefinedValue: async (st) => { await st.storage.put({ a: 1, b: undefined }); return [await st.storage.get(["a", "b"]), (await st.storage.list()).size]; },
  doPutManyOverLimit: async (st) => { const o = {}; for (let i = 0; i < 129; i++) o["k" + i] = i; try { await st.storage.put(o); } catch (e) { return thrown(e); } return (await st.storage.list()).size; },
  doGetManyOverLimit: async (st) => { const k = []; for (let i = 0; i < 129; i++) k.push("k" + i); try { return (await st.storage.get(k)).size; } catch (e) { return thrown(e); } },
  doDeleteManyOverLimit: async (st) => { const k = []; for (let i = 0; i < 129; i++) k.push("k" + i); try { return await st.storage.delete(k); } catch (e) { return thrown(e); } },
  doGetEmptyArray: async (st) => { const m = await st.storage.get([]); return [m instanceof Map, m.size]; },
  doDeleteEmptyArray: async (st) => st.storage.delete([]),
  doGetManyDuplicates: async (st) => { await st.storage.put("a", 1); const m = await st.storage.get(["a", "a"]); return [m.size, [...m.keys()]]; },
  doGetManyOrder: async (st) => { await fill(st.storage, ["a", "b", "c"]); return [...(await st.storage.get(["c", "a", "b"])).keys()]; },
  doDeleteManyDuplicates: async (st) => { await st.storage.put("a", 1); return st.storage.delete(["a", "a"]); },
  doDeleteAllReturn: async (st) => { await st.storage.put("a", 1); return [await st.storage.deleteAll(), await st.storage.deleteAll({ allowUnconfirmed: true })]; },
  doGetReturnsCopy: async (st) => { const o = { n: 1 }; await st.storage.put("a", o); o.n = 2; const g = await st.storage.get("a"); g.n = 3; return [o.n, g.n, (await st.storage.get("a")).n]; },
  doPutCircular: async (st) => { const o = {}; o.self = o; return st.storage.put("a", o); },
  doPutSymbol: async (st) => st.storage.put("a", Symbol("s")),
  doPutClassInstance: async (st) => { class P { constructor() { this.x = 1; } get y() { return 2; } } await st.storage.put("a", new P()); const v = await st.storage.get("a"); return [Object.getPrototypeOf(v) === Object.prototype, v]; },
  doPutErrorValue: async (st) => { await st.storage.put("a", new RangeError("m")); const v = await st.storage.get("a"); return [v instanceof RangeError, v.name, v.message]; },
  doPutSparseArray: async (st) => { await st.storage.put("a", [1, , 3]); const v = await st.storage.get("a"); return [v.length, 1 in v]; },
  doPutArrayProps: async (st) => { const a = [1]; a.extra = "x"; await st.storage.put("a", a); const v = await st.storage.get("a"); return [v, v.extra]; },
  doPutNegativeZero: async (st) => { await st.storage.put("a", -0); return Object.is(await st.storage.get("a"), -0); },
  doPutNaN: async (st) => { await st.storage.put("a", [NaN, Infinity, -Infinity]); return st.storage.get("a"); },
  doPutRegExp: async (st) => { await st.storage.put("a", /x+/gi); const v = await st.storage.get("a"); return [v instanceof RegExp, v.source, v.flags]; },
  doPutArrayBuffer: async (st) => { await st.storage.put("a", new Uint8Array([1, 2, 3]).buffer); const v = await st.storage.get("a"); return [v instanceof ArrayBuffer, v.byteLength]; },
  doPutTypedFloat: async (st) => { await st.storage.put("a", new Float64Array([1.5])); const v = await st.storage.get("a"); return [Object.prototype.toString.call(v), v[0]]; },
  doPutDateInvalid: async (st) => { await st.storage.put("a", new Date("x")); const v = await st.storage.get("a"); return [v instanceof Date, v.getTime()]; },
  doPutBoxed: async (st) => { await st.storage.put("a", [new Number(1), new String("s"), new Boolean(false)]); const v = await st.storage.get("a"); return v.map((x) => typeof x); },
  doPutSharedReference: async (st) => { const s = { n: 1 }; await st.storage.put("a", [s, s]); const v = await st.storage.get("a"); return v[0] === v[1]; },
  doPutObjectNullProto: async (st) => { const o = Object.create(null); o.k = 1; await st.storage.put("a", o); return st.storage.get("a"); },
  doPutGetterProp: async (st) => { await st.storage.put("a", { get g() { return 7; } }); return st.storage.get("a"); },
  doPutHugeKeyCount: async (st) => { const o = {}; for (let i = 0; i < 100; i++) o["k" + String(i).padStart(3, "0")] = i; await st.storage.put(o); return [(await st.storage.list()).size, (await st.storage.list({ start: "k050", limit: 3 })).size]; },
  // transactions: more
  doTransactionNested: async (st) => st.storage.transaction(async (txn) => { await txn.put("a", 1); const inner = await txn.transaction?.(async (t2) => { await t2.put("b", 2); return "inner"; }); return [typeof txn.transaction, inner]; }),
  doTransactionList: async (st) => { await fill(st.storage, ["a", "b"]); return st.storage.transaction(async (txn) => { await txn.delete("a"); await txn.put("c", 1); return [...(await txn.list()).keys()]; }); },
  doTransactionDeleteInside: async (st) => { await st.storage.put("a", 1); const r = await st.storage.transaction(async (txn) => [await txn.delete("a"), await txn.delete("a"), await txn.get("a")]); return [r, await st.storage.get("a")]; },
  doTransactionRollbackThenWrite: async (st) => { await st.storage.transaction(async (txn) => { await txn.put("a", 1); txn.rollback(); await txn.put("b", 2); }); return [await st.storage.get("a"), await st.storage.get("b")]; },
  doTransactionReturnsValue: async (st) => st.storage.transaction(async () => ({ ok: [1, 2] })),
  doTransactionSyncFn: async (st) => st.storage.transaction(() => "sync-fn"),
  doTransactionShape: async (st) => st.storage.transaction(async (txn) => ["get", "put", "delete", "list", "rollback", "getAlarm", "setAlarm", "deleteAlarm", "deleteAll", "sync", "transaction", "sql", "transactionSync"].map((m) => m + ":" + typeof txn[m])),
  doTransactionDeleteAll: async (st) => { await st.storage.put("a", 1); try { await st.storage.transaction(async (txn) => { await txn.deleteAll(); }); } catch (e) { return thrown(e); } return st.storage.get("a"); },
  doTransactionPutManyThenGet: async (st) => st.storage.transaction(async (txn) => { await txn.put({ a: 1, b: 2 }); return [...(await txn.get(["a", "b", "c"])).entries()]; }),
  doTransactionTwoConcurrent: async (st) => { await st.storage.put("n", 0); const bump = () => st.storage.transaction(async (txn) => { const v = await txn.get("n"); await txn.put("n", v + 1); }); await Promise.all([bump(), bump(), bump()]); return st.storage.get("n"); },
  doTransactionRolledBackOps: async (st) => { await st.storage.put("z", 1); const out = {}; await st.storage.transaction(async (txn) => { txn.rollback(); for (const [n, f] of [["get", () => txn.get("z")], ["put", () => txn.put("a", 1)], ["delete", () => txn.delete("z")], ["list", () => txn.list()], ["getAlarm", () => txn.getAlarm()], ["deleteAlarm", () => txn.deleteAlarm()], ["rollback", () => txn.rollback()]]) { try { await f(); out[n] = "ok"; } catch (e) { out[n] = e.name + ": " + e.message; } } }); return out; },
  doTransactionUsedAfterCommit: async (st) => { let t; await st.storage.transaction(async (txn) => { t = txn; await txn.put("a", 1); }); const out = {}; for (const [n, f] of [["get", () => t.get("a")], ["put", () => t.put("b", 1)]]) { try { await f(); out[n] = "ok"; } catch (e) { out[n] = e.name + ": " + e.message; } } return out; },
  doSetAlarmZero: async (st) => st.storage.setAlarm(0),
  doGetAlarmAfterSetPast: async (st) => { await st.storage.setAlarm(1); return typeof (await st.storage.getAlarm()); },
  // blockConcurrencyWhile, waitUntil, state
  doBlockConcurrencyWhileSync: async (st) => st.blockConcurrencyWhile(() => 7),
  doBlockConcurrencyWhileNested: async (st) => st.blockConcurrencyWhile(async () => st.blockConcurrencyWhile(async () => "nested")),
  doBlockConcurrencyWhileStorage: async (st) => st.blockConcurrencyWhile(async () => { await st.storage.put("a", 1); return st.storage.get("a"); }),
  doBlockConcurrencyWhileIsPromise: async (st) => st.blockConcurrencyWhile(async () => 1) instanceof Promise,
  doBlockConcurrencyWhileNoFn: async (st) => st.blockConcurrencyWhile(5),
  doWaitUntil: async (st) => [st.waitUntil(Promise.resolve(1)), typeof st.waitUntil],
  doWaitUntilNoPromise: async (st) => { try { return st.waitUntil(5); } catch (e) { return thrown(e); } },
  doStateIdShape: async (st) => [typeof st.id.toString(), st.id.toString().length, typeof st.id.equals, typeof st.id.name, st.id.constructor.name],
  doStateExtra: async (st) => ["abort", "getTags", "getWebSockets", "acceptWebSocket", "setHibernatableWebSocketEventTimeout", "getHibernatableWebSocketEventTimeout", "container", "props"].map((m) => m + ":" + typeof st[m]),
  doStorageExtra: async (st) => ["transactionSync", "sql", "kv", "getCurrentBookmark", "getBookmarkForTime", "onNextSessionRestoreBookmark", "deleteAll", "sync"].map((m) => m + ":" + typeof st.storage[m]),
  doConstructorSeesState: async (st, env, self) => [typeof self.state.storage.get, self.state === st, self.env === env],
};

// ---- SQLite-backed object cases: (state) -> value
const SQL_CASES = {
  sqlExecSelect: async (st) => {
    const sql = st.storage.sql;
    sql.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
    sql.exec("INSERT INTO t (name) VALUES (?), (?)", "a", "b");
    return sql.exec("SELECT * FROM t ORDER BY id").toArray();
  },
  sqlOne: async (st) => { st.storage.sql.exec("CREATE TABLE t (v)"); st.storage.sql.exec("INSERT INTO t VALUES (1)"); return st.storage.sql.exec("SELECT v FROM t").one(); },
  sqlOneNoRows: async (st) => { st.storage.sql.exec("CREATE TABLE t (v)"); return st.storage.sql.exec("SELECT v FROM t").one(); },
  sqlCursorMeta: async (st) => {
    st.storage.sql.exec("CREATE TABLE t (a, b)");
    const w = st.storage.sql.exec("INSERT INTO t VALUES (1, 2), (3, 4)"); w.toArray();
    const c = st.storage.sql.exec("SELECT a, b FROM t"); const rows = c.toArray();
    return [rows.length, c.columnNames, c.rowsRead, w.rowsWritten];
  },
  sqlRaw: async (st) => { st.storage.sql.exec("CREATE TABLE t (a, b)"); st.storage.sql.exec("INSERT INTO t VALUES (1, 'x')"); return [...st.storage.sql.exec("SELECT a, b FROM t").raw()]; },
  sqlIterate: async (st) => { st.storage.sql.exec("CREATE TABLE t (a)"); st.storage.sql.exec("INSERT INTO t VALUES (1), (2), (3)"); const out = []; for (const r of st.storage.sql.exec("SELECT a FROM t ORDER BY a")) out.push(r.a); return out; },
  sqlBlob: async (st) => { st.storage.sql.exec("CREATE TABLE t (b BLOB)"); st.storage.sql.exec("INSERT INTO t VALUES (?)", new Uint8Array([1, 2, 3])); const v = st.storage.sql.exec("SELECT b FROM t").one().b; return [Object.prototype.toString.call(v), v]; },
  sqlSyntaxError: async (st) => st.storage.sql.exec("SELEKT 1"),
  sqlTransactionBlocked: async (st) => st.storage.sql.exec("BEGIN TRANSACTION"),
  sqlDatabaseSize: async (st) => { st.storage.sql.exec("CREATE TABLE t (a)"); return typeof st.storage.sql.databaseSize; },
  sqlTransactionSync: async (st) => {
    st.storage.sql.exec("CREATE TABLE t (a)");
    try { st.storage.transactionSync(() => { st.storage.sql.exec("INSERT INTO t VALUES (1)"); throw new Error("undo"); }); } catch {}
    const r = st.storage.transactionSync(() => { st.storage.sql.exec("INSERT INTO t VALUES (2)"); return "ok"; });
    return [r, st.storage.sql.exec("SELECT a FROM t").toArray()];
  },
  sqlKvApiOnSqlite: async (st) => { await st.storage.put("a", { x: 1 }); return [await st.storage.get("a"), [...(await st.storage.list()).keys()]]; },
  // multi-statement exec and cursor behaviour (added with the 2026-11-04 parity work)
  sqlMultiStatements: async (st) => { const sql = st.storage.sql; const c = sql.exec("CREATE TABLE a(x); INSERT INTO a VALUES (1),(2); SELECT x FROM a; INSERT INTO a VALUES (3)"); return [c.columnNames, c.toArray(), c.rowsWritten, sql.exec("SELECT x FROM a ORDER BY x").toArray()]; },
  sqlMultiLastSelect: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); const c = sql.exec("INSERT INTO a VALUES (1),(2); SELECT x*10 AS y FROM a"); return [c.columnNames, c.toArray(), c.rowsWritten]; },
  sqlMultiSchema: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x); CREATE TABLE b(y); CREATE INDEX i ON a(x);"); return sql.exec("SELECT name FROM sqlite_master ORDER BY name").toArray(); },
  sqlMultiErrorMid: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x UNIQUE)"); let e; try { sql.exec("INSERT INTO a VALUES (1); INSERT INTO a VALUES (1); INSERT INTO a VALUES (2)"); } catch (x) { e = thrown(x); } return [e, sql.exec("SELECT x FROM a").toArray()]; },
  sqlMultiSyntaxMid: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); let e; try { sql.exec("INSERT INTO a VALUES (1); BOGUS; INSERT INTO a VALUES (2)"); } catch (x) { e = thrown(x); } return [e, sql.exec("SELECT x FROM a").toArray()]; },
  sqlMultiBindings: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); const out = []; try { sql.exec("INSERT INTO a VALUES (?); INSERT INTO a VALUES (?)", 1, 2); } catch (x) { out.push(thrown(x)); } sql.exec("INSERT INTO a VALUES (0); INSERT INTO a VALUES (?)", 9); out.push(sql.exec("SELECT x FROM a").toArray()); return out; },
  sqlMultiTrailingSemicolon: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x);"); const c = sql.exec("INSERT INTO a VALUES (1);  "); return [c.rowsWritten, sql.exec("SELECT x FROM a;").toArray()]; },
  sqlEmptyStatement: async (st) => st.storage.sql.exec(""),
  sqlCommentOnly: async (st) => st.storage.sql.exec("-- nothing"),
  sqlSemicolonInString: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); sql.exec("INSERT INTO a VALUES ('a;b'); INSERT INTO a VALUES ('c;d')"); return sql.exec("SELECT x FROM a ORDER BY x").toArray(); },
  sqlDoubleQuotedString: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); sql.exec("INSERT INTO a VALUES (\"d;e\")"); return sql.exec("SELECT x FROM a").toArray(); },
  sqlCursorNextDone: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x, y)"); sql.exec("INSERT INTO a VALUES (1,'a'),(2,'b'),(3,'c')"); const c = sql.exec("SELECT x, y FROM a ORDER BY x"); const n1 = c.next(); const rest = [...c.raw()]; const n2 = c.next(); return [n1, rest, n2, "value" in n2, c.columnNames]; },
  sqlCursorSelfIterator: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); const c = sql.exec("SELECT x FROM a"); return [typeof c[Symbol.iterator], c[Symbol.iterator]() === c, typeof c.next, typeof c.toArray, typeof c.one, typeof c.raw]; },
  sqlCursorToStringTag: async (st) => Object.prototype.toString.call(st.storage.sql.exec("SELECT 1")),
  sqlCursorToArrayTwice: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); sql.exec("INSERT INTO a VALUES (1),(2)"); const c = sql.exec("SELECT x FROM a ORDER BY x"); return [c.toArray(), c.toArray()]; },
  sqlCursorOneThenMore: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); sql.exec("INSERT INTO a VALUES (1),(2)"); const c = sql.exec("SELECT x FROM a ORDER BY x"); const first = c.next().value; return [first, c.one()]; },
  sqlCursorRawIterator: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x, y)"); sql.exec("INSERT INTO a VALUES (1,2),(3,4)"); const r = sql.exec("SELECT x, y FROM a ORDER BY x").raw(); return [typeof r.next, typeof r.toArray, r[Symbol.iterator]() === r, r.next(), r.toArray()]; },
  sqlColumnNamesDup: async (st) => { const c = st.storage.sql.exec("SELECT 1 AS a, 2 AS a"); return [c.columnNames, c.toArray(), [...st.storage.sql.exec("SELECT 1 AS a, 2 AS a").raw()]]; },
  sqlColumnNamesExpr: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); sql.exec("INSERT INTO a VALUES (1)"); return [sql.exec("SELECT x, x+1, count(*), 'lit', NULL FROM a").columnNames, sql.exec("SELECT * FROM a").columnNames, sql.exec("SELECT a.x FROM a").columnNames]; },
  sqlColumnNamesNoRows: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x, y)"); return [sql.exec("SELECT * FROM a").columnNames, sql.exec("INSERT INTO a VALUES (1,2)").columnNames]; },
  sqlValueTypes: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(i, r, t, b, n)"); sql.exec("INSERT INTO a VALUES (?,?,?,?,?)", 1, 1.5, "s", new Uint8Array([1, 2]), null); const r = sql.exec("SELECT i, r, t, b, n, typeof(i) ti, typeof(r) tr FROM a").one(); return [r.i, r.r, r.t, Object.prototype.toString.call(r.b), r.n, r.ti, r.tr]; },
  sqlBindTypes: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(v)"); const out = []; for (const v of [true, false, undefined, new Date(5), { a: 1 }, [1], new ArrayBuffer(2), NaN, -0, 2 ** 53, "x", 1.5, null, new DataView(new ArrayBuffer(1))]) { try { sql.exec("INSERT INTO a VALUES (?)", v); out.push("ok"); } catch (x) { out.push(thrown(x)); } } return [out, sql.exec("SELECT typeof(v) t, CASE WHEN typeof(v)='blob' THEN hex(v) WHEN typeof(v)='text' AND v LIKE 'Thu Jan 01 1970%' THEN 'date-string' ELSE v END v FROM a").toArray()]; },
  sqlBindBigInt: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(v)"); try { sql.exec("INSERT INTO a VALUES (?)", 10n); } catch (x) { return thrown(x); } return sql.exec("SELECT v, typeof(v) t FROM a").toArray(); },
  sqlBigIntegerRead: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(v)"); sql.exec("INSERT INTO a VALUES (9007199254740993)"); const r = sql.exec("SELECT v, typeof(v) t FROM a").one(); return [String(r.v), typeof r.v, r.t]; },
  sqlWrongBindingCount: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(v)"); const out = []; for (const args of [[1, 2], []]) { try { sql.exec("INSERT INTO a VALUES (?)", ...args); out.push("ok"); } catch (x) { out.push(thrown(x)); } } return out; },
  sqlNamedAndNumberedBindings: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(v, w)"); const out = []; try { sql.exec("INSERT INTO a VALUES (:v, :w)", 1, 2); } catch (x) { out.push(thrown(x)); } sql.exec("INSERT INTO a VALUES (?2, ?1)", "one", "two"); out.push(sql.exec("SELECT v, w FROM a").toArray()); return out; },
  sqlErrorNames: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x NOT NULL UNIQUE)"); sql.exec("INSERT INTO a VALUES (1)"); const out = []; for (const q of ["SELECT * FROM nope", "SELEC 1", "INSERT INTO a VALUES (NULL)", "INSERT INTO a VALUES (1)", "SELECT nope FROM a", "SELECT sqlite_version()", "PRAGMA user_version", "ATTACH DATABASE ':memory:' AS z", "VACUUM", "DROP TABLE nope"]) { try { sql.exec(q).toArray(); out.push("ok"); } catch (x) { out.push(thrown(x)); } } return out; },
  sqlPragmaAllowed: async (st) => { const sql = st.storage.sql; const out = []; for (const q of ["PRAGMA foreign_keys", "PRAGMA table_list", "PRAGMA table_info(sqlite_schema)"]) { try { out.push(sql.exec(q).toArray().length > 0); } catch (x) { out.push(thrown(x)); } } return out; },
  sqlForeignKeys: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(pid REFERENCES p(id))"); try { sql.exec("INSERT INTO c VALUES (5)"); } catch (x) { return thrown(x); } return "inserted"; },
  sqlReturning: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); const c = sql.exec("INSERT INTO a VALUES (1),(2) RETURNING x"); return [c.toArray(), c.rowsWritten]; },
  sqlLastInsertRowid: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(id INTEGER PRIMARY KEY, x)"); sql.exec("INSERT INTO a(x) VALUES (1)"); return sql.exec("SELECT last_insert_rowid() AS id, changes() AS c").toArray(); },
  sqlRowsWrittenKinds: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); const ins = sql.exec("INSERT INTO a VALUES (1),(2),(3)"); const upd = sql.exec("UPDATE a SET x = x + 1 WHERE x > 1"); const del = sql.exec("DELETE FROM a"); const sel = sql.exec("SELECT * FROM a"); return [ins.rowsWritten, upd.rowsWritten, del.rowsWritten, sel.rowsWritten]; },
  sqlRowsReadNoScan: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); sql.exec("INSERT INTO a VALUES (1),(2),(3)"); const c = sql.exec("SELECT x FROM a WHERE x = 2"); c.toArray(); return [c.rowsRead, sql.exec("SELECT count(*) FROM a").rowsRead]; },
  sqlTransactionSyncNested: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); st.storage.transactionSync(() => { sql.exec("INSERT INTO a VALUES (1)"); try { st.storage.transactionSync(() => { sql.exec("INSERT INTO a VALUES (2)"); throw new Error("inner"); }); } catch {} sql.exec("INSERT INTO a VALUES (3)"); }); return sql.exec("SELECT x FROM a ORDER BY x").toArray(); },
  sqlTransactionSyncAsync: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); let r, e; try { r = st.storage.transactionSync(async () => { sql.exec("INSERT INTO a VALUES (1)"); return 5; }); } catch (x) { e = thrown(x); } return [r instanceof Promise, e, sql.exec("SELECT x FROM a").toArray()]; },
  sqlTransactionSyncReturns: async (st) => st.storage.transactionSync(() => ({ a: [1, 2] })),
  sqlTransactionBlockedVariants: async (st) => { const out = []; for (const q of ["COMMIT", "ROLLBACK", "SAVEPOINT s", "RELEASE s", "END", "BEGIN IMMEDIATE", "  begin"]) { try { st.storage.sql.exec(q); out.push("ok"); } catch (x) { out.push(thrown(x).slice(0, 60)); } } return out; },
  sqlDeleteAll: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); sql.exec("INSERT INTO a VALUES (1)"); await st.storage.put("k", 1); await st.storage.deleteAll(); let e, rows; try { rows = sql.exec("SELECT x FROM a").toArray(); } catch (x) { e = thrown(x); } return [e, rows, await st.storage.get("k")]; },
  sqlKvSync: async (st) => { const kv = st.storage.kv; if (!kv) return "no kv"; kv.put("a", { n: 1 }); kv.put("b", 2); return [kv.get("a"), kv.get("zz"), [...kv.list()].map((e) => e[0]), kv.delete("a"), kv.delete("a"), kv.get("a")]; },
  sqlKvList: async (st) => { const kv = st.storage.kv; kv.put("a", 1); kv.put("b", { x: [1] }); kv.put("c", new Date(0)); const rev = [...kv.list({ reverse: true, limit: 2 })].map((e) => e[0]); return [[...kv.list({ prefix: "a" })], [...kv.list()].map((e) => e[0]), rev, kv.delete("a"), kv.get("a")]; },
  sqlKvAndAsyncSameStore: async (st) => { await st.storage.put("a", 1); const kv = st.storage.kv; return kv ? kv.get("a") : "no kv"; },
  sqlTables: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x)"); sql.exec("CREATE INDEX i ON a(x)"); return sql.exec("SELECT type, name FROM sqlite_master ORDER BY name").toArray(); },
  sqlStrictAndJson: async (st) => { const sql = st.storage.sql; sql.exec("CREATE TABLE a(x INTEGER, j TEXT) STRICT"); sql.exec("INSERT INTO a VALUES (1, '{\"k\":[1,2]}')"); return [sql.exec("SELECT json_extract(j, '$.k[1]') v FROM a").one().v, (() => { try { sql.exec("INSERT INTO a VALUES ('z', '')"); } catch (x) { return thrown(x); } return "ok"; })()]; },
  sqlLimitedFunctions: async (st) => { const out = []; for (const q of ["SELECT random() IS NOT NULL AS r", "SELECT lower('A') l", "SELECT date('2020-01-02') d", "SELECT unixepoch('2020-01-02') u", "SELECT printf('%03d', 7) p", "SELECT randomblob(2) IS NOT NULL AS b", "SELECT load_extension('x')"]) { try { out.push(st.storage.sql.exec(q).toArray()); } catch (x) { out.push(thrown(x)); } } return out; },
  sqlPersistsAcrossRequests: null, // worker-side, below
};

class Base {
  constructor(state, env) { this.state = state; this.env = env; this.mem = 0; this.alarms = []; }
  async fetch(request) {
    const u = new URL(request.url);
    const op = u.searchParams.get("op");
    const st = this.state, s = st.storage;
    const json = (v) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    const table = this instanceof SqlObject ? SQL_CASES : DO_CASES;
    if (op === "case") {
      const name = u.searchParams.get("name");
      try { return new Response(show(await table[name](st, this.env, this))); } catch (e) { return new Response(thrown(e)); }
    }
    switch (op) {
      case "echo": return json({ method: request.method, path: u.pathname, query: u.searchParams.get("q"), header: request.headers.get("x-test"), body: await request.text() });
      case "status": return new Response("teapot", { status: 418, statusText: "I'm a teapot", headers: { "x-from": "do" } });
      case "throw": throw new RangeError("boom");
      case "id": return json({ id: st.id.toString(), name: st.id.name === undefined ? "(undefined)" : st.id.name });
      case "mem": return json(++this.mem);
      case "put": await s.put(u.searchParams.get("k"), u.searchParams.get("v")); return json("ok");
      case "get": return json((await s.get(u.searchParams.get("k"))) ?? null);
      case "incr": { const v = (await s.get("n")) ?? 0; await s.put("n", v + 1); return json(v + 1); }
      case "env": return json([typeof this.env.DO, typeof this.env.SQL]);
      case "alarm": await s.put("alarmMode", u.searchParams.get("mode") || "ok"); await s.setAlarm(Date.now() + Number(u.searchParams.get("in") || 100)); return json("set");
      case "alarmLog": return json({ log: (await s.get("alarmLog")) ?? [], next: await s.getAlarm() });
      case "unalarm": await s.deleteAlarm(); return json("deleted");
      case "sqlInsert": s.sql.exec("CREATE TABLE IF NOT EXISTS t (v)"); s.sql.exec("INSERT INTO t VALUES (?)", u.searchParams.get("v")); return json("ok");
      case "sqlRead": return json(s.sql.exec("SELECT v FROM t").toArray());
      case "ws": return this.websocket(request, u.searchParams.get("mode"));
      case "wsLog": return json({ log: (await s.get("wsLog")) ?? [], open: st.getWebSockets ? st.getWebSockets().length : -1 });
    }
    return new Response("unknown op", { status: 400 });
  }
  websocket(request, mode) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    if (mode === "plain") {
      server.accept();
      server.addEventListener("message", (e) => server.send("echo:" + e.data));
    } else {
      this.state.acceptWebSocket(server, ["t1", "t2"]);
      if (mode === "attach") server.serializeAttachment({ user: 7, tags: ["x"] });
      if (mode === "auto") this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    }
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, message) {
    const st = this.state;
    if (message === "count") return ws.send(JSON.stringify([st.getWebSockets().length, st.getWebSockets("t1").length, st.getWebSockets("nope").length, st.getTags(ws)]));
    if (message === "attachment") return ws.send(JSON.stringify(ws.deserializeAttachment()));
    if (message === "auto") { const r = st.getWebSocketAutoResponse(); return ws.send(JSON.stringify(r ? [r.request, r.response] : null)); }
    if (message instanceof ArrayBuffer) return ws.send("bytes:" + new Uint8Array(message).join(","));
    ws.send("hib:" + message);
  }
  async webSocketClose(ws, code, reason, wasClean) {
    const log = (await this.state.storage.get("wsLog")) ?? [];
    log.push(["close", code, reason, wasClean]);
    await this.state.storage.put("wsLog", log);
  }
  async alarm(info) {
    const s = this.state.storage;
    const log = (await s.get("alarmLog")) ?? [];
    log.push(info ? { retryCount: info.retryCount, isRetry: info.isRetry } : "no-info");
    await s.put("alarmLog", log);
    if ((await s.get("alarmMode")) === "fail" && log.length === 1) throw new Error("alarm failed once");
  }
}
export class TestObject extends Base {}
export class SqlObject extends Base {}

// ---- worker-side cases: (env, nonce) -> value
let NS, SQLNS, NONCE;
const stub = (name) => NS.get(NS.idFromName(NONCE + ":" + name));
const call = async (s, query, init) => {
  const r = await s.fetch("https://do.example/x?" + query, init);
  return r.headers.get("content-type") === "application/json" ? r.json() : r.text();
};
const openWs = async (s, mode) => {
  const r = await s.fetch("https://do.example/x?op=ws&mode=" + mode, { headers: { Upgrade: "websocket" } });
  const ws = r.webSocket;
  if (!ws) return [r.status, null];
  ws.accept();
  const inbox = [];
  let wake = null;
  ws.addEventListener("message", (e) => { inbox.push(e.data); if (wake) wake(); });
  const next = async () => {
    const end = Date.now() + 3000;
    while (!inbox.length && Date.now() < end) await new Promise((r) => { wake = r; setTimeout(r, 100); });
    return inbox.length ? inbox.shift() : "(no message)";
  };
  return [r.status, ws, next];
};

const CASES = {
  // namespace and ids
  nsMethods: async () => [typeof NS.idFromName, typeof NS.idFromString, typeof NS.newUniqueId, typeof NS.get, typeof NS.getByName, typeof NS.jurisdiction],
  idFromNameStable: async () => NS.idFromName("a").toString() === NS.idFromName("a").toString(),
  idFromNameDiffers: async () => NS.idFromName("a").toString() !== NS.idFromName("b").toString(),
  idFromNamePerNamespace: async () => NS.idFromName("a").toString() !== SQLNS.idFromName("a").toString(),
  idHex: async () => { const s = NS.idFromName("a").toString(); return [s.length, /^[0-9a-f]+$/.test(s)]; },
  idEquals: async () => [NS.idFromName("a").equals(NS.idFromName("a")), NS.idFromName("a").equals(NS.idFromName("b"))],
  idName: async () => [NS.idFromName("named").name, NS.newUniqueId().name],
  uniqueIdDistinct: async () => { const a = NS.newUniqueId(), b = NS.newUniqueId(); return [a.toString() !== b.toString(), a.toString().length]; },
  idFromStringRoundTrip: async () => { const id = NS.newUniqueId(); const back = NS.idFromString(id.toString()); return [back.toString() === id.toString(), back.equals(id)]; },
  idFromStringInvalid: async () => NS.idFromString("not-an-id"),
  idFromStringOtherNamespace: async () => NS.idFromString(SQLNS.newUniqueId().toString()),
  idFromNameEmpty: async () => NS.idFromName("").toString().length,
  // stubs and fetch
  stubShape: async () => { const id = NS.idFromName(NONCE + ":s"); const s = NS.get(id); return [typeof s.fetch, s.id.toString() === id.toString(), s.name === undefined ? "(undefined)" : s.name.startsWith(NONCE)]; },
  stubFetchEcho: async () => call(stub("echo"), "op=echo&q=1", { method: "POST", headers: { "x-test": "yes" }, body: "payload" }),
  stubFetchRequestObject: async () => call(stub("echo"), "op=echo&q=2", { method: "PUT", body: "via request" }).then((r) => r.method + " " + r.body),
  stubFetchStatus: async () => { const r = await stub("status").fetch("https://do.example/x?op=status"); return [r.status, r.statusText, r.headers.get("x-from"), await r.text()]; },
  stubFetchThrows: async () => stub("throw").fetch("https://do.example/x?op=throw"),
  stubFetchRelativeUrl: async () => stub("echo").fetch("/x?op=echo"),
  getByName: async () => { const s = NS.getByName(NONCE + ":byname"); await call(s, "op=put&k=a&v=1"); return call(stub("byname"), "op=get&k=a"); },
  stateId: async () => { const id = NS.idFromName(NONCE + ":id"); const r = await call(NS.get(id), "op=id"); return [r.id === id.toString(), r.name === NONCE + ":id"]; },
  stateIdUnique: async () => { const id = NS.newUniqueId(); const r = await call(NS.get(id), "op=id"); return [r.id === id.toString(), r.name]; },
  envInObject: async () => call(stub("env"), "op=env"),
  // one instance per id
  sameIdSharesMemory: async () => [await call(stub("m"), "op=mem"), await call(stub("m"), "op=mem"), await call(NS.get(NS.idFromName(NONCE + ":m")), "op=mem")],
  differentIdsIsolated: async () => [await call(stub("m1"), "op=mem"), await call(stub("m2"), "op=mem"), await call(stub("m1"), "op=mem")],
  storageAcrossStubs: async () => { await call(stub("p"), "op=put&k=a&v=persisted"); return call(stub("p"), "op=get&k=a"); },
  storageIsolatedById: async () => { await call(stub("p1"), "op=put&k=a&v=one"); return call(stub("p2"), "op=get&k=a"); },
  inputGate: async () => { const s = stub("gate"); await Promise.all(Array.from({ length: 10 }, () => call(s, "op=incr"))); return call(s, "op=get&k=n"); },
  concurrentStubsOneObject: async () => { await Promise.all(Array.from({ length: 5 }, () => call(stub("gate2"), "op=incr"))); return call(stub("gate2"), "op=get&k=n"); },
  // alarms
  alarmFires: async () => { const s = stub("alarm"); await call(s, "op=alarm&in=100"); const r = await until(async () => { const l = await call(s, "op=alarmLog"); return l.log.length ? l : null; }, 5000); return r; },
  alarmRetries: async () => { const s = stub("alarm2"); await call(s, "op=alarm&in=50&mode=fail"); return until(async () => { const l = await call(s, "op=alarmLog"); return l.log.length >= 2 ? l : null; }, 20000); },
  alarmDeleted: async () => { const s = stub("alarm3"); await call(s, "op=alarm&in=300"); await call(s, "op=unalarm"); await sleep(800); return call(s, "op=alarmLog"); },
  // websockets
  wsPlain: async () => { const [status, ws, next] = await openWs(stub("ws"), "plain"); if (!ws) return status; ws.send("hi"); const m = await next(); ws.close(1000, "done"); return [status, m]; },
  wsHibernation: async () => { const [status, ws, next] = await openWs(stub("wsh"), "hib"); if (!ws) return status; ws.send("hi"); const m = await next(); ws.close(1000, "done"); return [status, m]; },
  wsHibernationBinary: async () => { const [, ws, next] = await openWs(stub("wsb"), "hib"); if (!ws) return "no socket"; ws.send(new Uint8Array([1, 2, 3])); const m = await next(); ws.close(1000); return m; },
  wsGetWebSockets: async () => { const [, ws, next] = await openWs(stub("wsc"), "hib"); if (!ws) return "no socket"; ws.send("count"); const m = await next(); ws.close(1000); return m; },
  wsAttachment: async () => { const [, ws, next] = await openWs(stub("wsa"), "attach"); if (!ws) return "no socket"; ws.send("attachment"); const m = await next(); ws.close(1000); return m; },
  wsAutoResponse: async () => { const [, ws, next] = await openWs(stub("wsr"), "auto"); if (!ws) return "no socket"; ws.send("ping"); const a = await next(); ws.send("auto"); const b = await next(); ws.close(1000); return [a, b]; },
  wsClose: async () => {
    const s = stub("wsx"); const [, ws] = await openWs(s, "hib"); if (!ws) return "no socket";
    ws.close(4001, "bye");
    return until(async () => { const l = await call(s, "op=wsLog"); return l.log.length ? l.log : null; }, 3000);
  },
  wsNoUpgrade: async () => { const r = await stub("wsn").fetch("https://do.example/x?op=ws&mode=hib"); return [r.status, r.webSocket]; },
  // SQLite-backed storage across requests
  // id and stub edge cases (added with the 2026-11-04 parity work; jurisdictions are not here: local workerd throws "Jurisdiction restrictions are not implemented in workerd.")
  idToJSON: async () => { const id = NS.idFromName("a"); return [JSON.stringify(id) === JSON.stringify(id.toString()), typeof id.toJSON, id.constructor.name]; },
  idFromStringWrongLength: async () => NS.idFromString("abcd"),
  idFromStringUpperCase: async () => { const id = NS.newUniqueId(); try { return NS.idFromString(id.toString().toUpperCase()).equals(id); } catch (e) { return thrown(e); } },
  idEqualsForeign: async () => { try { return NS.idFromName("a").equals("a"); } catch (e) { return thrown(e); } },
  getWithBadId: async () => NS.get("notanid"),
  getWithLocationHint: async () => { const s = NS.get(NS.idFromName(NONCE + ":hint"), { locationHint: "wnam" }); return call(s, "op=mem"); },
  getByNameLocationHint: async () => call(NS.getByName(NONCE + ":hint2", { locationHint: "weur" }), "op=mem"),
  stubFetchRequestInstance: async () => { const r = await stub("echo").fetch(new Request("https://do.example/x?op=echo&q=3", { method: "POST", body: "in-request" })); return (await r.json()).body; },
  stubFetchMethods: async () => { const out = []; for (const m of ["GET", "DELETE", "PATCH", "HEAD"]) { const r = await stub("echo").fetch("https://do.example/x?op=echo", { method: m }); out.push(m === "HEAD" ? r.status : (await r.json()).method); } return out; },
  stubFetchHeadersPass: async () => { const r = await call(stub("echo"), "op=echo", { headers: { "X-Test": "Mixed-Case" } }); return r.header; },
  stubFetchBodyBinary: async () => { const r = await call(stub("echo"), "op=echo", { method: "POST", body: new Uint8Array([104, 105]) }); return r.body; },
  stubFetchOnePathSegment: async () => { const r = await call(stub("echo"), "op=echo"); return r.path; },
  stubProperties: async () => { const s = stub("props"); return [typeof s.id, typeof s.name, typeof s.fetch, typeof s.connect, typeof s.then]; },
  uniqueIdStubNameUndefined: async () => NS.get(NS.newUniqueId()).name,
  newUniqueIdOptionsUndefined: async () => NS.newUniqueId(undefined).toString().length,
  namespaceExtra: async () => ["jurisdiction", "getByName", "idFromString", "idFromName", "newUniqueId", "get"].map((m) => m + ":" + typeof NS[m]),
  sqlPersistsAcrossRequests: async () => { const s = SQLNS.get(SQLNS.idFromName(NONCE + ":sql")); await call(s, "op=sqlInsert&v=a"); await call(s, "op=sqlInsert&v=b"); return call(s, "op=sqlRead"); },
};
for (const name of Object.keys(DO_CASES)) CASES[name] = async () => ({ raw: await stub(name).fetch("https://do.example/x?op=case&name=" + name).then((r) => r.text()) });
for (const [name, run] of Object.entries(SQL_CASES)) if (run) CASES[name] = async () => ({ raw: await SQLNS.get(SQLNS.idFromName(NONCE + ":" + name)).fetch("https://do.example/x?op=case&name=" + name).then((r) => r.text()) });

export default {
  async fetch(request, env) {
    NS = env.DO; SQLNS = env.SQL; NONCE = crypto.randomUUID();
    const only = new URL(request.url).searchParams.get("case");
    const out = {};
    for (const [name, run] of Object.entries(CASES)) {
      if (only !== null && name !== only) continue;
      try { const v = await run(); out[name] = v && typeof v === "object" && "raw" in v && Object.keys(v).length === 1 ? v.raw : show(v); } catch (e) { out[name] = thrown(e); }
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  },
};
