// One row per density trial (test/bench-distinct.ts result files), in bun (it replaces test/density-table.py): status,
// idle / after-traffic / after-idle PSS, scope peak, OOM kills, req/s and latency, and the per-worker split the harness
// records since 2026-11-05 (Anonymous, Private_Dirty, private and shared file-backed) plus the fork server's.
//   bun test/density-table.ts RESULT.json...
import { readFileSync } from "node:fs";

// Python's format(v, ",.0f") / (v, ".1f"): no separator unless asked, and round-half-even.
const pyRound = (v: number, digits: number): number => {
  const scaled = v * 10 ** digits, floor = Math.floor(scaled), diff = scaled - floor;
  const n = Math.abs(diff - 0.5) < 1e-9 ? (floor % 2 === 0 ? floor : floor + 1) : Math.round(scaled);
  return n / 10 ** digits;
};
const fixed = (v: number, digits: number) => pyRound(v, digits).toFixed(digits);
const kib = (v: number) => pyRound(v / 1024, 0).toLocaleString("en-US", { maximumFractionDigits: 0 });
const filled = (o: Record<string, any>) => Object.keys(o).length > 0;
const firstNonEmpty = (...objects: Record<string, any>[]): Record<string, any> => objects.find(filled) ?? {};

console.log("| trial | status | idle PSS MiB | after traffic | after idle | peak MiB | oom | req/s | p50 / p95 ms | ready s | worker anon KiB (median) | worker Private_Dirty | worker private clean (file) | worker shared clean | fork server anon / private dirty KiB |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const f of process.argv.slice(2)) {
  for (const r of (JSON.parse(readFileSync(f, "utf8")) as { runs: Record<string, any>[] }).runs) {
    const idle = r.idle ?? {}, after = r.afterTraffic ?? {}, quiet = r.afterIdle ?? {};
    const t = r.throughput ?? {}, w = idle.workers ?? {}, wq = quiet.workers ?? {};
    const ev = firstNonEmpty(quiet, after, idle).memoryEvents ?? {};
    const fs = (idle.hostProcesses ?? []).find((p: Record<string, any>) => p.role === "fork-server") ?? {};
    const anon = filled(w) ? `${w.anonymousKiB?.median ?? ""} / ${wq.anonymousKiB?.median ?? ""}` : "";
    const pd = filled(w) ? `${w.privateDirtyKiB?.median ?? ""} / ${wq.privateDirtyKiB?.median ?? ""}` : "";
    const pc = filled(w) ? `${w.privateCleanKiB?.median ?? ""}` : "";
    const sc = filled(w) ? `${w.sharedCleanKiB?.median ?? ""}` : "";
    const name = f.split("/").at(-1)!.replace(".json", "");
    const status = r.status + (r.error ? ` (${r.error.slice(0, 60)})` : "");
    const peak = (firstNonEmpty(quiet, after, idle).peakBytes ?? 0) / 2 ** 20;
    console.log(`| ${name} | ${status} | ${filled(idle) ? kib(idle.pssKiB) : ""} | ${filled(after) ? kib(after.pssKiB) : ""} | ${filled(quiet) ? kib(quiet.pssKiB) : ""} | `
      + `${fixed(peak, 0)} | ${ev.oom_kill ?? ""} | ${fixed(t.reqPerSec ?? 0, 0)} | ${fixed(t.p50ms ?? 0, 1)} / ${fixed(t.p95ms ?? 0, 1)} | ${fixed((r.readyMs ?? 0) / 1000, 1)} | ${anon} | ${pd} | ${pc} | ${sc} | ${fs.Anonymous ?? ""} / ${fs.Private_Dirty ?? ""} |`);
  }
}
