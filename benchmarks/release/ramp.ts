// S5, the ramp: one engine, one hot app, load stepped up until it breaks.
//
//   bun bench.ts ramp PAYLOAD --engine E --route hello|heavy --mode closed|open --trial T --out ramp.jsonl
//        [--ladder 32,64,128,256,512,1024]       closed loop: connections per step
//        [--rates auto | 5000,10000,...]          open loop: arrivals per second per step ("auto": fractions of a closed-loop probe)
//        [--fracs 0.25,0.5,0.75,0.9,1,1.1,1.25]  the fractions "auto" uses
//        [--conns 256]                            open loop: connections in the pool (the most requests in flight)
//        [--step-secs 10] [--warm-secs 2] [--max-error-pct 1] [--max-p99-ms 1000]
//
// Closed loop (every connection waits for its answer before the next request) shows throughput and the queueing that more
// connections add. Open loop (arrivals on a fixed schedule, latency counted from the scheduled time) shows what a client
// that does not slow down sees near the knee, without coordinated omission. One row per step, written as it finishes; the
// row that trips the stop rule is kept and carries `stop`. The server is one core (the hot-app stage's pinning) and the client
// runs on its own CPUs, as in the `load` stage; `clientBusyPct` near the top means the step measured the client.
import { appendJsonl, cpuUsec, round, sample } from "./lib.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { type Ctx, PATH_HOT, busyPct, errorPct, fdsAndThreads, nofile, optNum, parseLadder, portRange, runLoadgen, statCpu, stopReason } from "./stage-lib.ts";

/** A client core average above this means the step is probably limited by the load generator, not the server. */
export const CLIENT_SATURATED_PCT = 85;

export async function ramp(ctx: Ctx, args: string[]) {
  const opt = (n: string, d: string) => {
    const i = args.indexOf(n);
    return i < 0 ? d : (args[i + 1] ?? d);
  };
  const mode = opt("--mode", "closed");
  if (mode !== "closed" && mode !== "open") throw new Error("--mode closed|open");
  const stepSecs = optNum(args, "--step-secs", 10), warm = optNum(args, "--warm-secs", 2);
  const maxErr = optNum(args, "--max-error-pct", 1), maxP99 = optNum(args, "--max-p99-ms", 1000);
  const pool = optNum(args, "--conns", 256);
  const ladder = mode === "closed" ? parseLadder(opt("--ladder", "32,64,128,256,512,1024")) : [];
  const fracs = opt("--fracs", "0.25,0.5,0.75,0.9,1,1.1,1.25").split(",").map(Number);
  const ratesArg = opt("--rates", "auto");
  const base = { schema: SCHEMA_VERSION, kind: "ramp", engine: ctx.engine, route: ctx.route, trial: ctx.trial, mode, stepSecs };
  const s = await ctx.startApp(ctx.route);
  let stop: string | undefined, steps = 0;
  try {
    const r = await ctx.waitReady(s, "app", PATH_HOT);
    if (r.body !== ctx.program.expected) throw new Error(`wrong body ${r.body.slice(0, 80)}`);
    const limits = { serverNofile: nofile(s.pid)?.soft, clientNofile: nofile(process.pid)?.soft, ephemeralPorts: portRange() };

    // One step: a fresh load-generator process (its own connections), counters and busy percentages over exactly that span.
    const step = async (index: number, conns: number, rate: number | undefined, extra: Record<string, unknown>) => {
      const a = statCpu(), c0 = cpuUsec(s.cg!);
      // fds and threads are read in the middle of the step, while the connections are open (after it they are gone).
      let mid = { fds: 0, threads: 0 };
      const timer = setTimeout(() => (mid = fdsAndThreads(s.cg!)), ((stepSecs + warm) / 2 + warm / 2) * 1000);
      const j = (await runLoadgen(ctx, s, "app", PATH_HOT, { conns, secs: stepSecs, warm, rate }).done).summary;
      clearTimeout(timer);
      const b = statCpu(), c1 = cpuUsec(s.cg!);
      const alive = s.child.exitCode === null && s.child.signalCode === null;
      const check = alive ? await ctx.ask(s, "app", PATH_HOT) : { body: "" };
      const res = { ok: j.ok as number, bad: j.badStatus as number, errors: j.errors as number, dropped: (j.dropped ?? 0) as number, p99: j.p99ms as number };
      const clientBusyPct = busyPct(a, b, ctx.clientCpus);
      const row = {
        ...base,
        step: index,
        conns,
        rate: rate ?? null,
        offeredRps: rate ? round((j.offered ?? 0) / j.secs, 0) : null,
        rps: round(j.rps, 0),
        p50: j.p50ms,
        p95: j.p95ms ?? null,
        p99: j.p99ms,
        p999: j.p999ms ?? null,
        max: j.maxms ?? null,
        ok: j.ok,
        bad: j.badStatus,
        errors: j.errors,
        dropped: res.dropped,
        errorPct: errorPct(res),
        cpuUsPerReq: round((c1 - c0) / Math.max(1, j.all), 1),
        serverBusyPct: busyPct(a, b, ctx.serverCpus),
        clientBusyPct,
        clientSaturated: clientBusyPct >= CLIENT_SATURATED_PCT,
        mem: alive ? sample(s.cg!, s.pid).pssMiB : null,
        fdsMid: mid.fds,
        threadsMid: mid.threads,
        ...limits,
        bodyAfter: check.body === ctx.program.expected,
        serverAlive: alive,
        ...extra,
      } as Record<string, unknown>;
      stop = alive ? stopReason(res, maxErr, maxP99) : "server died";
      if (stop) row.stop = stop;
      appendJsonl(ctx.out, row);
      steps++;
      console.log("ramp", ctx.engine, ctx.route, mode, index, conns, rate ?? "-", row.rps, row.p50, row.p99, `err ${row.errorPct}%`, `srv ${row.serverBusyPct}%`, `cli ${clientBusyPct}%`, stop ?? "");
      return row;
    };

    if (mode === "closed") {
      for (let i = 0; i < ladder.length && !stop; i++) await step(i, ladder[i]!, undefined, {});
    } else {
      // Rates: given, or fractions of the capacity a closed-loop probe (32 connections, one step) measured on this engine.
      let rates: { rate: number; frac?: number }[];
      let capacity: number | undefined;
      if (ratesArg === "auto") {
        const probe = await step(0, 32, undefined, { probe: true });
        capacity = probe.rps as number;
        if (!probe.serverAlive) throw new Error("server died in the capacity probe");
        rates = fracs.map((f) => ({ rate: Math.max(1, Math.round(capacity! * f)), frac: f }));
      } else rates = parseLadder(ratesArg).map((rate) => ({ rate }));
      for (let i = 0; i < rates.length && !stop; i++) await step(i + 1, pool, rates[i]!.rate, { frac: rates[i]!.frac ?? null, capacityRps: capacity ?? null });
    }
  } catch (e) {
    appendJsonl(ctx.out, { ...base, kind: "ramp-end", status: "error", error: String(e).slice(0, 400), steps, stop: stop ?? null });
    throw e;
  } finally {
    await s.stop();
  }
  appendJsonl(ctx.out, { ...base, kind: "ramp-end", status: "done", steps, stop: stop ?? null });
}
