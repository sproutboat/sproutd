#!/usr/bin/env bun
/**
 * The binding conformance reference (gate 3): run conformance/bindings/NAME.js in
 * miniflare, which serves D1, KV and R2 the way `wrangler dev` does (workerd plus
 * Cloudflare's own binding simulators), and write the answers to
 * conformance/bindings/NAME.reference.json. Commit the file; test/bindings-smoke.ts
 * compares sproutd against it on Linux.
 *
 *   bun test/bindings/reference.ts NAME [MINIFLARE_DIR]
 *
 * MINIFLARE_DIR holds node_modules/miniflare (default out/mf: `bun add miniflare` there).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const name = process.argv[2];
if (!name) { console.error("usage: bun test/bindings/reference.ts NAME [MINIFLARE_DIR]"); process.exit(2); }
const root = resolve(import.meta.dir, "../..");
const mfDir = resolve(process.argv[3] ?? join(root, "out/mf"));
const { Miniflare } = await import(join(mfDir, "node_modules/miniflare/dist/src/index.js"));
const version = (p: string) => JSON.parse(readFileSync(join(mfDir, "node_modules", p, "package.json"), "utf8")).version as string;
const script = readFileSync(join(root, "conformance/bindings", `${name}.js`), "utf8");
// Bindings beyond D1, KV and R2, per app. They mirror what conformance/bindings/NAME.js
// documents in its header (and the sproutboat.jsonc used to build it).
const extra: Record<string, object> = {
  do: { durableObjects: { DO: "TestObject", SQL: { className: "SqlObject", useSQLite: true } } },
  "do-rpc": { durableObjects: { RPC: "RpcObject" } },
  queues: {
    kvNamespaces: ["LOG"],
    queueProducers: { QUEUE: "q", DLQ: "dlq" },
    queueConsumers: { q: { maxBatchSize: 10, maxBatchTimeout: 1, maxRetries: 3, deadLetterQueue: "dlq" }, dlq: { maxBatchTimeout: 1 } },
  },
};
const mf = new Miniflare({
  modules: true,
  script,
  compatibilityDate: "2026-07-01",
  d1Databases: ["DB"],
  kvNamespaces: ["KV"],
  r2Buckets: ["BUCKET"],
  ...extra[name],
});
try {
  const all = await (await mf.dispatchFetch("http://localhost/")).json() as Record<string, string>;
  // Each case alone too: the reference must not depend on running in order.
  const alone: Record<string, string> = {};
  for (const k of Object.keys(all)) Object.assign(alone, await (await mf.dispatchFetch(`http://localhost/?case=${k}`)).json());
  const differ = Object.keys(all).filter((k) => all[k] !== alone[k]);
  if (differ.length) console.error(`order-dependent cases: ${differ.join(", ")}`);
  const out = { reference: `miniflare ${version("miniflare")}, workerd ${version("workerd")}`, compatibilityDate: "2026-07-01", cases: all };
  writeFileSync(join(root, "conformance/bindings", `${name}.reference.json`), JSON.stringify(out, null, 2) + "\n");
  console.log(`${Object.keys(all).length} cases, ${out.reference}`);
} finally {
  await mf.dispose();
}
