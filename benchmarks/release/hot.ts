// Pure pieces of two stage options, kept out of bench.ts (which runs its command on import) so a test can load them:
//
//   idle --hot N        N of the apps are driven closed-loop by loadgen (by Host header) while the rest stay asleep
//   idle --cpu-split    the window's CPU split into the main (frontend) process and everything else in the scope
//   wake --first-timeline   one line per first request: request index, app index, start offset, latency
//
// Nothing here starts a process or reads /proc except through arguments, so the tests run anywhere.

/** What `loadgen` prints on its one JSON line (the fields the hot arm uses). */
export type LoadgenResult = {
  ok: number;
  all: number;
  badStatus: number;
  errors: number;
  secs: number;
  rps: number;
  p50ms: number;
  p95ms: number;
  p99ms: number;
  p999ms: number;
  maxms: number;
  c: number;
  targets: number;
};

/** Seconds of load before the measured window; the hot apps wake on their first request in this time. */
export const HOT_WARM_SECS = 3;
/** The CPU and memory window starts this long after the measured window opens and ends this long before it closes. */
export const HOT_MARGIN_MS = 150;

/**
 * `--hot` as typed ("" when absent) to a whole number of hot apps. 0 means today's behaviour. More than 0 needs the sproutd
 * engine and a reap time (without reaping no app is ever asleep) and cannot exceed the app count.
 */
export function parseHot(raw: string, count: number, engine: string, reapMs: number | undefined): number {
  if (raw === "") return 0;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n)) throw new Error(`--hot needs a whole number of apps, 0 or more (got ${JSON.stringify(raw)})`);
  if (n === 0) return 0;
  if (engine !== "sproutd") throw new Error("--hot is for --engine sproutd (workerd has no asleep apps)");
  if (!reapMs || reapMs <= 0) throw new Error("--hot needs --reap-ms: without reaping no app is ever asleep");
  if (n > count) throw new Error(`--hot ${n} is more than --count ${count}`);
  return n;
}

/**
 * `--hot-conns` as typed to the number of loadgen workers (closed loop, each with one keep-alive connection to the daemon and a
 * random hot app per request): one per hot app by default.
 */
export function parseHotConns(raw: string, hot: number): number {
  if (raw === "") return hot;
  const c = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(c) || c < 1) throw new Error(`--hot-conns needs a whole number of 1 or more, got ${JSON.stringify(raw)}`);
  return c;
}

/** Positions of the hot apps in the app list: spread evenly over the whole list, so no app range is favoured. */
export function hotPositions(count: number, hot: number): number[] {
  if (!Number.isInteger(hot) || hot < 0 || hot > count) throw new Error(`cannot pick ${hot} hot apps from ${count}`);
  return Array.from({ length: hot }, (_, i) => Math.floor((i * count) / hot));
}

/**
 * loadgen's arguments for the hot apps: `-c` workers in a closed loop over the targets, one `-target` per hot app (the same
 * address, a different Host header). loadgen keeps one connection per worker and address, so the connection count is `conns`
 * however many apps there are, and the daemon routes by the Host header of each request.
 */
export function hotLoadgenArgs(o: { conns: number; secs: number; warmSecs: number; path: string; targets: string[] }): string[] {
  return ["-c", String(o.conns), "-d", `${o.secs}s`, "-warm", `${o.warmSecs}s`, "-path", o.path, ...o.targets.flatMap((t) => ["-target", t])];
}

/** user + system time of one process in microseconds, from the text of /proc/PID/stat (100 clock ticks a second). */
export function procCpuUsec(stat: string): number {
  // The command name sits in parentheses and may hold spaces or parentheses: the numbers start after the last ")".
  const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // utime and stime are fields 14 and 15 of the whole line; the first field after the name (state) is field 3, so indices 11 and 12.
  const ticks = Number(f[11]) + Number(f[12]);
  return Number.isFinite(ticks) ? ticks * 10_000 : NaN;
}

/** Microseconds of CPU over `secs` seconds as milliseconds per minute. */
export const msPerMin = (usec: number, secs: number) => +(((usec / 1000) * (60 / secs))).toFixed(1);

/** The CPU window split into the main process and everything else the scope charged (workers that exited count as everything else). */
export function cpuSplit(o: { scopeUsec: number; mainUsec: number; secs: number }) {
  return {
    windowSecs: +o.secs.toFixed(2),
    mainMsPerMin: msPerMin(o.mainUsec, o.secs),
    otherMsPerMin: msPerMin(o.scopeUsec - o.mainUsec, o.secs),
  };
}

/** The `hot` object of an idle row: what was driven, what loadgen saw, and whether the other apps stayed asleep. */
export function hotField(o: { n: number; apps: string[]; conns: number; warmSecs: number; windowSecs: number; lg: LoadgenResult; workersStart: number; workersEnd: number }) {
  const { lg, n } = o;
  // A hot app has one worker while it is awake; more than n workers means a cold app was running during the window.
  const restAsleep = o.workersStart <= n && o.workersEnd <= n;
  const clean = lg.errors === 0 && lg.badStatus === 0 && lg.ok > 0 && lg.targets === n;
  return {
    n,
    apps: o.apps,
    conns: o.conns,
    warmSecs: o.warmSecs,
    windowSecs: +o.windowSecs.toFixed(2),
    loadgen: { secs: +lg.secs.toFixed(2), ok: lg.ok, badStatus: lg.badStatus, errors: lg.errors, rps: +lg.rps.toFixed(1), p50ms: lg.p50ms, p95ms: lg.p95ms, p99ms: lg.p99ms, maxms: lg.maxms },
    rpsPerApp: +(lg.rps / n).toFixed(2),
    workersStart: o.workersStart,
    workersEnd: o.workersEnd,
    restAsleep,
    status: !clean ? "bad-load" : !restAsleep ? "not-asleep" : "passed",
  };
}

/** One first request of the wake stage. `startMs` is measured from the start of the pass, `ms` is the request's latency. */
export type FirstRequest = { request: number; app: string | number; startMs: number; ms: number };

/** The timeline file: a header and one tab-separated line per request, in the order they were made. */
export function timelineTsv(rows: FirstRequest[]): string {
  return ["request\tapp\tstartMs\tlatencyMs", ...rows.map((r) => `${r.request}\t${r.app}\t${r.startMs.toFixed(3)}\t${r.ms.toFixed(3)}`), ""].join("\n");
}

/** The k slowest requests, slowest first (the request index breaks a tie), for the row so a reader sees them without the file. */
export function slowest(rows: FirstRequest[], k: number): FirstRequest[] {
  return [...rows]
    .sort((a, b) => b.ms - a.ms || a.request - b.request)
    .slice(0, k)
    .map((r) => ({ request: r.request, app: r.app, startMs: +r.startMs.toFixed(3), ms: +r.ms.toFixed(3) }));
}

/** Where the timeline of one wake trial goes, next to its results file. */
export function timelinePath(outFile: string, count: number, trial: number): string {
  return `${outFile.replace(/\.jsonl$/, "")}.first-timeline-${count}-t${trial}.tsv`;
}
