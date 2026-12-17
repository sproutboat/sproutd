// S6, the soak: one engine, one hot app, steady load for an hour or more, watched for slow growth.
//
//   bun bench.ts soak PAYLOAD --engine E --route hello|heavy --trial T --out soak.jsonl
//        [--secs 3600] [--conns 32] [--rate 0]   closed loop with --conns, or open loop at --rate arrivals per second
//        [--sample-secs 10] [--window-secs 60]   memory and fd samples, and latency windows
//        [--skip-secs N]                         leave the first N seconds out of the slopes (default: 10% of --secs, at least one window)
//        [--max-error-pct 50] [--bad-windows 3]  abort after this many windows in a row with more errors than that
//
// Rows are appended as they happen, so a failure late in the hour keeps its earlier evidence:
//   soak-sample  every --sample-secs: PSS (anon, file), RSS, Anonymous, scope charge (current, anon, file), fds, threads
//   soak-window  every --window-secs: requests, rps, p50, p99, p99.9, max, errors
//   soak         once, last: status, totals, and per metric the start, end, delta, maximum and least-squares slope per hour
// A run shorter than half an hour is a harness check: its slopes are noise and the summary says so.
import { appendJsonl, round, sample, sleep } from "./lib.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { type Ctx, PATH_HOT, errorPct, fdsAndThreads, growth, optNum, runLoadgen, slopePerHour } from "./stage-lib.ts";

export const SHORT_SOAK_SECS = 1800;
export const SOAK_METRICS = ["pssMiB", "pssAnonMiB", "pssFileMiB", "anonymousMiB", "cgroupCurrentMiB", "cgroupAnonMiB", "cgroupFileMiB", "fds", "threads"] as const;

export async function soak(ctx: Ctx, args: string[]) {
  const secs = optNum(args, "--secs", 3600), conns = optNum(args, "--conns", 32), rate = optNum(args, "--rate", 0);
  const sampleSecs = optNum(args, "--sample-secs", 10), windowSecs = optNum(args, "--window-secs", 60);
  const skip = optNum(args, "--skip-secs", Math.max(windowSecs, Math.round(secs * 0.1)));
  const maxErr = optNum(args, "--max-error-pct", 50), badLimit = optNum(args, "--bad-windows", 3);
  const base = { schema: SCHEMA_VERSION, engine: ctx.engine, route: ctx.route, trial: ctx.trial };
  const s = await ctx.startApp(ctx.route);
  const samples: Record<string, number>[] = [], windows: any[] = [];
  let status = "passed", error: string | undefined, badRun = 0, summary: any, t0 = 0;
  const take = () => {
    const m = sample(s.cg!, s.pid);
    const probe = fdsAndThreads(s.cg!);
    const row = {
      kind: "soak-sample", ...base, t: round((performance.now() - t0) / 1000, 1), processes: m.processes, workers: m.workers,
      pssMiB: m.pssMiB, pssAnonMiB: m.pssAnonMiB, pssFileMiB: m.pssFileMiB, rssMiB: m.rssMiB, anonymousMiB: m.anonymousMiB,
      cgroupCurrentMiB: m.cgroupCurrentMiB, cgroupAnonMiB: m.memoryStatMiB.anon, cgroupFileMiB: m.memoryStatMiB.file, ...probe,
    } as Record<string, number | string>;
    appendJsonl(ctx.out, row);
    samples.push(row as Record<string, number>);
  };
  try {
    const r = await ctx.waitReady(s, "app", PATH_HOT);
    if (r.body !== ctx.program.expected) throw new Error(`wrong body ${r.body.slice(0, 80)}`);
    t0 = performance.now();
    take(); // t = 0, before load: the idle floor
    const lg = runLoadgen(ctx, s, "app", PATH_HOT, { conns, secs, warm: 2, rate: rate || undefined, interval: windowSecs }, (w) => {
      const row = {
        kind: "soak-window", ...base, window: w.interval, t: round(w.t, 1), ok: w.ok, bad: w.badStatus, errors: w.errors, dropped: w.dropped ?? 0,
        rps: round(w.rps, 0), p50: w.p50ms, p95: w.p95ms ?? null, p99: w.p99ms, p999: w.p999ms, max: w.maxms, errorPct: errorPct({ ok: w.ok, bad: w.badStatus, errors: w.errors, dropped: w.dropped ?? 0 }),
      };
      appendJsonl(ctx.out, row);
      windows.push(row);
      badRun = row.errorPct > maxErr ? badRun + 1 : 0;
      console.log("soak", ctx.engine, `w${row.window}`, row.rps, row.p50, row.p99, `err ${row.errorPct}%`);
    });
    let finished = false;
    lg.done.then(() => (finished = true), () => (finished = true));
    // Sample until the generator is done. A dead server or a run of broken windows ends the soak early, by killing only
    // the load generator we started (recorded PID).
    while (!finished) {
      await sleep(sampleSecs * 1000);
      if (finished) break;
      if (s.child.exitCode !== null || s.child.signalCode !== null) {
        status = "server-died";
        error = s.stderr().slice(-400);
        lg.kill();
        break;
      }
      take();
      if (badRun >= badLimit) {
        status = "errors";
        error = `${badRun} windows in a row above ${maxErr}% errors`;
        lg.kill();
        break;
      }
    }
    try {
      summary = (await lg.done).summary;
    } catch (e) {
      if (status === "passed") {
        status = "loadgen-failed";
        error = String(e).slice(0, 300);
      }
    }
    if (s.child.exitCode === null) take(); // the end of the run
    const check = s.child.exitCode === null ? await ctx.ask(s, "app", PATH_HOT) : { body: "" };
    if (status === "passed" && check.body !== ctx.program.expected) {
      status = "incorrect";
      error = `wrong body after the soak: ${check.body.slice(0, 80)}`;
    }
  } catch (e) {
    status = "error";
    error = String(e).slice(0, 400);
  }
  // Slopes: least squares over the samples after the warm-up, per hour. Start and end are medians of the first and last six.
  const metrics: Record<string, unknown> = {};
  for (const k of SOAK_METRICS) metrics[k] = growth(samples.map((x) => ({ t: x.t!, y: x[k]! })), skip);
  const ws = windows.filter((w) => w.t >= skip && w.ok > 0);
  const p99s = windows.filter((w) => w.ok > 0).map((w) => w.p99 as number);
  const latency = {
    windows: windows.length,
    firstP99: p99s[0] ?? null,
    lastP99: p99s.at(-1) ?? null,
    worstP99: p99s.length ? Math.max(...p99s) : null,
    p99SlopePerHour: slopePerHour(ws.map((w) => ({ t: w.t, y: w.p99 }))) ?? null,
    rpsSlopePerHour: slopePerHour(ws.map((w) => ({ t: w.t, y: w.rps }))) ?? null,
  };
  const row = {
    kind: "soak", ...base, status, ...(error ? { error } : {}),
    secs, conns, rate: rate || null, windowSecs, sampleSecs, skipSecs: skip, shortRun: secs < SHORT_SOAK_SECS,
    samples: samples.length, requests: summary?.ok ?? windows.reduce((a, w) => a + w.ok, 0), errors: summary?.errors ?? null, bad: summary?.badStatus ?? null, dropped: summary?.dropped ?? null,
    metrics, latency,
  };
  appendJsonl(ctx.out, row);
  console.log("soak", ctx.engine, status, `${samples.length} samples, ${windows.length} windows`, JSON.stringify((metrics.pssMiB as any)?.perHour), error ?? "");
  await s.stop();
  if (status !== "passed") throw new Error(`soak ${status}: ${error ?? ""}`); // bench.ts exits non-zero; the rows are already written
}
