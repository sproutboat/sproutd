// Hand-written reduction of what an Alchemy v2 Worker (a Rolldown bundle of Effect, with its own copies of node:events and
// node:stream inlined) makes the shared generation carry, found by the 026 spike. The compiler dispatches a method call on an unknown
// receiver to every function of that name in the program, so calling these names pulls in the shared units' versions: the web stream
// bridge (toWeb, fromWeb), Event methods, EventEmitter methods, Readable accessors. Plus the two declarations the compiler resolves
// program-wide (a class named like a builtin, a getter named like a local) and property reads on Buffer, process and util.
// Admitted only while the template anchor (build/a21/anchor.js) carries the same names. Everything above the marker line is discarded by
// the scan (it is the CLI's own prelude copy), so it is left out. Not third-party code: no license.
globalThis.__sbCompat = "2026-11-18";
globalThis.__sbAppName = "alchemy-shape";
const env = {};
globalThis.env = env;
__sbInstallFetch();
const __sbUserHandlers = (() => {
class AggregateError extends Error {
  constructor(errors, message) { super(message); this.name = "AggregateError"; this.errors = errors; }
}
const sizes = { get bytes() { return 8; } };
const __toESMCache_node = new WeakMap(), __toESMCache_esm = new WeakMap();
class Readable {
  static ReadableState = class {};
  static toWeb(r) { return r; }
  static fromWeb(w) { return w; }
  get readable() { return true; } get readableDidRead() { return false; } get readableAborted() { return false; }
  get readableHighWaterMark() { return 1; } get readableFlowing() { return null; } get readableLength() { return 0; }
  get readableObjectMode() { return false; } get readableEncoding() { return null; } get readableEnded() { return false; }
  get errored() { return null; } get closed() { return false; } get destroyed() { return false; }
}
class Writable { static WritableState = class {}; }
class Emitter {
  prependOnceListener() { return this; } removeAllListeners() { return this; } rawListeners() { return []; } eventNames() { return []; }
}
class Evt { preventDefault() {} stopPropagation() {} stopImmediatePropagation() {} }
const custom = { promisify: { custom: Symbol("p") }, inspect: { custom: Symbol("i") } };

function wrap(label, work) {
  try { return work(); } catch (e) { return new AggregateError([e], label); }
}

var src_default = {
  async fetch(request) {
    const url = new URL(request.url);
    const e = new Evt(); e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    const ee = new Emitter(); ee.prependOnceListener("a"); ee.removeAllListeners("a"); ee.rawListeners("a"); ee.eventNames();
    const r = Readable.fromWeb(Readable.toWeb(new Readable()));
    const flags = [r.readable, r.readableFlowing, r.readableLength, r.destroyed, Readable.ReadableState, Writable.WritableState];
    const env = [process.stdin, process.config, Buffer.poolSize, custom.promisify.custom, custom.inspect.custom];
    __toESMCache_node.set(url, flags); __toESMCache_esm.set(url, env);
    const agg = wrap("alchemy-shape", () => { if (url.pathname === "/boom") throw new Error("boom"); return sizes.bytes; });
    return new Response(agg instanceof AggregateError ? agg.message : String(agg));
  },
};
const __sbHandlers = src_default;

return __sbHandlers;
})();
export default {
  port: 8080,
  fetch(request) { return __sbEntry(__sbUserHandlers, request); }
};
