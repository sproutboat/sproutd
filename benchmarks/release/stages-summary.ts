// The ramp (S5) and soak (S6) sections of summarize.ts, in the same style: one table per question, every cell a median over
// the trials with the range in brackets, and the same rows in summary.json. summarize.ts calls `addRampSoak` once.
import { median, round } from "./lib.ts";

type Row = Record<string, any>;
export type SummaryCtx = {
  rows: (stage: string) => Row[];
  cell: (v: number[], d?: number) => string;
  table: (head: string[], body: (string | number)[][]) => string;
  out: string[];
  section: (name: string, data: unknown) => unknown;
  engines: string[];
};
const num = (r: Row[], k: string) => r.map((x) => x[k] as number).filter((v) => v !== null && v !== undefined);
const by = <T>(a: T[], f: (x: T) => string) => [...new Set(a.map(f))];
const dur = (s: number) => (s >= 3600 ? `${round(s / 3600, 2)} h` : s >= 120 ? `${round(s / 60, 1)} min` : `${s} s`);

export function addRampSoak(c: SummaryCtx) {
  const { cell, table, out, engines: E } = c;
  const rampAll = c.rows("ramp");
  const steps = rampAll.filter((r) => r.kind === "ramp"), ends = rampAll.filter((r) => r.kind === "ramp-end");
  const rampData: unknown[] = [];
  for (const route of by(steps, (r) => r.route))
    for (const mode of ["closed", "open"]) {
      const g = steps.filter((r) => r.route === route && r.mode === mode);
      if (!g.length) continue;
      const secs = g[0].stepSecs;
      out.push(mode === "closed" ? `## Ramp, closed loop, route ${route}: connections stepped up, ${secs} s per step, server on one core` : `## Ramp, open loop, route ${route}: fixed arrival rates, ${secs} s per step, ${g.find((r) => !r.probe)?.conns ?? "?"} connections in the pool, server on one core`, "");
      out.push(
        mode === "closed"
          ? "Each connection waits for its answer before sending the next request. Latency is the client's time per request."
          : "Arrivals follow a fixed schedule whatever the server does; latency counts from the scheduled time, so a slow server cannot hide its queue. The first row is a closed-loop probe (32 connections) that sets 100%.",
        "",
      );
      const body: (string | number)[][] = [];
      for (const i of [...new Set(g.map((r) => r.step as number))].sort((a, b) => a - b))
        for (const e of E) {
          const r = g.filter((x) => x.engine === e && x.step === i);
          if (!r.length) continue;
          const first = r[0];
          const label = mode === "closed" ? `${first.conns}` : first.probe ? "probe (32 conns, closed)" : `${round(median(num(r, "rate")), 0)}${first.frac ? ` (${round(first.frac * 100, 0)}%)` : ""}`;
          const notes = [...new Set(r.flatMap((x) => [x.stop ? `stopped: ${x.stop}` : "", x.clientSaturated ? "client near saturation" : "", x.bodyAfter === false ? "wrong body after" : ""]).filter(Boolean))];
          body.push([label, e, mode === "open" && !first.probe ? cell(num(r, "offeredRps"), 0) : "–", cell(num(r, "rps"), 0), cell(num(r, "p50"), 3), cell(num(r, "p99"), 3), cell(num(r, "p999"), 3), cell(num(r, "errorPct"), 2), cell(num(r, "serverBusyPct"), 0), cell(num(r, "clientBusyPct"), 0), first.fdsMid === undefined ? "–" : cell(num(r, "fdsMid"), 0), notes.join("; ") || ""]);
          rampData.push({ route, mode, engine: e, step: i, conns: first.conns, rate: median(num(r, "rate")), rps: median(num(r, "rps")), p50: median(num(r, "p50")), p99: median(num(r, "p99")), p999: median(num(r, "p999")), errorPct: median(num(r, "errorPct")), serverBusyPct: median(num(r, "serverBusyPct")), clientBusyPct: median(num(r, "clientBusyPct")), trials: r.length, stop: r.find((x) => x.stop)?.stop ?? null, probe: !!first.probe });
        }
      out.push(table([mode === "closed" ? "connections" : "target req/s", "engine", "offered req/s", "req/s", "p50 ms", "p99 ms", "p99.9 ms", "errors %", "server core busy %", "client cores busy %", "scope fds", "notes"], body), "");
      const stops = E.map((e) => {
        const r = ends.filter((x) => x.engine === e && x.route === route && x.mode === mode);
        if (!r.length) return "";
        const bad = r.filter((x) => x.status !== "done").length;
        const why = by(r.filter((x) => x.stop), (x) => x.stop);
        return `${e}: ${bad ? `${bad} of ${r.length} runs failed` : why.length ? `stopped (${why.join("; ")})` : "completed the ladder"}`;
      }).filter(Boolean);
      if (stops.length) out.push(stops.join(". ") + ".", "");
    }
  if (rampData.length) c.section("ramp", rampData);

  const soakAll = c.rows("soak");
  const fin = soakAll.filter((r) => r.kind === "soak");
  if (fin.length) {
    const f0 = fin[0];
    out.push(`## Soak: steady load, route ${f0.route}, ${f0.rate ? `open loop at ${f0.rate} req/s` : `closed loop, ${f0.conns} connections`}, ${dur(f0.secs)}`, "");
    out.push(`Memory is sampled every ${f0.sampleSecs} s, latency per ${f0.windowSecs} s window. Slope is a least-squares line over the samples after the first ${dur(f0.skipSecs)}, per hour; start and end are medians of the first and last six samples.`);
    if (fin.some((r) => r.shortRun)) out.push("", "**This run is shorter than 30 minutes: a harness check, not a result. Its slopes are mostly noise.**");
    out.push("");
    const m = (r: Row, k: string, f: string) => r.metrics?.[k]?.[f];
    const at = (v: unknown, d = 1) => (typeof v === "number" ? round(v, d) : "–");
    const body = E.map((e) => {
      const r = fin.find((x) => x.engine === e);
      if (!r) return [e, "–", "–", "–", "–", "–", "–", "–", "–", "–"];
      const span = (k: string) => `${at(m(r, k, "start"))} → ${at(m(r, k, "end"))}`;
      return [e, `${r.status}${r.error ? ` (${String(r.error).slice(0, 60)})` : ""}`, r.requests, r.errors ?? "–", span("pssMiB"), at(m(r, "pssMiB", "perHour"), 2), at(m(r, "pssAnonMiB", "perHour"), 2), at(m(r, "pssFileMiB", "perHour"), 2), `${span("cgroupCurrentMiB")} (${at(m(r, "cgroupCurrentMiB", "perHour"), 2)}/h)`, `${span("fds")} (${at(m(r, "fds", "perHour"), 1)}/h), ${at(m(r, "threads", "end"), 0)} threads`];
    });
    out.push(table(["engine", "status", "requests", "errors", "PSS MiB start → end", "PSS MiB/h", "anon PSS MiB/h", "file PSS MiB/h", "scope charge MiB start → end", "fds start → end, threads"], body), "");
    out.push(table(["engine", "windows", "first window p99 ms", "last window p99 ms", "worst window p99 ms", "p99 slope ms/h", "req/s slope per h"], E.map((e) => {
      const r = fin.find((x) => x.engine === e);
      return r ? [e, r.latency.windows, at(r.latency.firstP99, 3), at(r.latency.lastP99, 3), at(r.latency.worstP99, 3), at(r.latency.p99SlopePerHour, 3), at(r.latency.rpsSlopePerHour, 0)] : [e, "–", "–", "–", "–", "–", "–"];
    })), "");
    c.section("soak", E.map((e) => {
      const r = fin.find((x) => x.engine === e);
      if (!r) return { engine: e };
      const pick = (k: string) => c.rows("soak").filter((x) => x.kind === k && x.engine === e && x.trial === r.trial);
      return { ...r, windowRows: pick("soak-window").map((w) => ({ t: w.t, rps: w.rps, p50: w.p50, p99: w.p99, errors: w.errors })), sampleRows: pick("soak-sample").map((s) => ({ t: s.t, pssMiB: s.pssMiB, pssAnonMiB: s.pssAnonMiB, pssFileMiB: s.pssFileMiB, cgroupCurrentMiB: s.cgroupCurrentMiB, fds: s.fds, threads: s.threads })) };
    }));
  }
}
