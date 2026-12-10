// The sproutboat.jsonc fields that give each conformance/bindings app its bindings (the same ones reference.ts gives miniflare).
// Shared by standalone-score.ts and parity-build.ts, so the two runtimes are always built from one config.
export function bindingConfigs(queuesPlain = false): Record<string, object> {
  return {
    kv: { kv_namespaces: ["KV"] },
    d1: { d1_databases: ["DB"] },
    r2: { r2_buckets: ["BUCKET"] },
    // SqlObject is SQLite-backed in workerd (new_sqlite_classes); sproutboat.jsonc has no such switch.
    do: { durable_objects: { DO: "TestObject", SQL: "SqlObject" } },
    "do-rpc": { durable_objects: { RPC: "RpcObject" } },
    // Plan 018: eviction cases, at compatibility date 2026-11-21 (parity-build.ts) and the settings of parity-answers.ts APP_SETTINGS.
    "do-evict": { durable_objects: { EV: "EvObj", FLAKY: "EvFlaky", SLOW: "EvSlow" } },
    // The queue names and consumer settings reference.ts gives miniflare (sproutboat.jsonc takes
    // them from @sproutboat/config 0.6; an older CLI refuses this config, so SB_QUEUES_PLAIN=1
    // scores one with bare bindings).
    queues: queuesPlain
      ? { kv_namespaces: ["LOG"], queues: ["QUEUE", "DLQ"] }
      : {
          kv_namespaces: ["LOG"],
          queues: [
            { binding: "QUEUE", queue: "q", max_batch_size: 10, max_batch_timeout: 1, max_retries: 3, dead_letter_queue: "dlq" },
            { binding: "DLQ", queue: "dlq", max_batch_timeout: 1 },
          ],
        },
  };
}
