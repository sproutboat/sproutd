// Rebuild inputs/shared-prelude.js and inputs/transport.js.txt from a sproutboat-packages
// checkout: its runtime prelude with the embedded transport inlined, storage initialized
// lazily (not on fetch), cut at the runtime/application boundary. Replaces hand-porting
// each runtime fix into a snapshot that started from a frozen 2026-10-16 prelude.
// usage: bun build/sync-prelude.ts PACKAGES_DIR   (then rebuild the generation)
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const packages = resolve(process.argv[2] ?? join(import.meta.dir, "../../sproutboat-packages"));
const runtime = join(packages, "packages/runtime/src");
const { preludePath, TRANSPORT_MARKER, wrapNativeFetchHandler, EMPTY_BINDINGS } = await import(join(runtime, "wrap.ts"));
let transport = readFileSync(join(runtime, "transport-embedded.js"), "utf8");
const anchor = "function __sbEmbeddedDispatch(msg) {\n  __sbEnsureSchema();";
if (transport.split(anchor).length !== 2) throw new Error("embedded storage initialization anchor changed");
// D1 lives in its own files (d1/NAME.sqlite): a D1-only app need not open store.sqlite,
// which costs about 0.5 MiB idle per worker (A4), nor create the KV/R2/queue tables.
transport = transport.replace(anchor, 'function __sbEmbeddedDispatch(msg) {\n  if (msg.op !== "fetch" && String(msg.op).slice(0, 3) !== "d1.") __sbEnsureSchema();');
const prelude = readFileSync(preludePath, "utf8").replace(TRANSPORT_MARKER, transport);
const wrapped = wrapNativeFetchHandler("export default { fetch() { return new Response(\"\"); } };", prelude, {}, EMPTY_BINDINGS, 18082, "2026-09-28", "app", undefined, "embedded");
const boundary = wrapped.indexOf('globalThis.__sbCompat = "2026-09-28";');
if (boundary < 0) throw new Error("runtime/application boundary changed");
const out = join(import.meta.dir, "../inputs");
writeFileSync(join(out, "shared-prelude.js"), wrapped.slice(0, boundary));
writeFileSync(join(out, "transport.js.txt"), transport);
console.log(JSON.stringify({ packages, bytes: boundary }));
