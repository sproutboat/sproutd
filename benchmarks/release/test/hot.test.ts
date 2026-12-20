// hot.ts: the pure pieces of `idle --hot N`, `idle --cpu-split` and `wake --first-timeline`. No box, no loadgen, no /proc.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPage } from "../page.ts";
import { HOT_MARGIN_MS, HOT_WARM_SECS, cpuSplit, hotField, hotLoadgenArgs, hotPositions, msPerMin, parseHot, parseHotConns, procCpuUsec, slowest, timelinePath, timelineTsv } from "../hot.ts";

const lg = { ok: 9000, all: 9400, badStatus: 0, errors: 0, secs: 10, rps: 900, p50ms: 0.4, p95ms: 0.9, p99ms: 1.5, p999ms: 3, maxms: 9.5, c: 40, targets: 40 };

describe("--hot", () => {
  test("absent or 0 is today's behaviour and needs nothing else", () => {
    expect(parseHot("", 1000, "sproutd", undefined)).toBe(0);
    expect(parseHot("0", 1000, "sproutd", undefined)).toBe(0);
    expect(parseHot("0", 1000, "workerd", undefined)).toBe(0);
  });

  test("a hot count needs sproutd, reaping and no more apps than --count", () => {
    expect(parseHot("40", 4000, "sproutd", 1000)).toBe(40);
    expect(parseHot("4000", 4000, "sproutd", 1000)).toBe(4000);
    expect(() => parseHot("40", 4000, "workerd", 1000)).toThrow("sproutd");
    expect(() => parseHot("40", 4000, "sproutd", undefined)).toThrow("--reap-ms");
    expect(() => parseHot("40", 4000, "sproutd", 0)).toThrow("--reap-ms");
    expect(() => parseHot("4001", 4000, "sproutd", 1000)).toThrow("more than --count");
  });

  test("anything that is not a whole number of apps is refused", () => {
    for (const bad of ["-1", "1.5", "x", "1%", " "]) expect(() => parseHot(bad, 100, "sproutd", 1000)).toThrow("whole number");
  });

  test("loadgen workers default to one per hot app and must be a positive whole number", () => {
    expect(parseHotConns("", 40)).toBe(40);
    expect(parseHotConns("8", 40)).toBe(8);
    expect(() => parseHotConns("0", 40)).toThrow();
    expect(() => parseHotConns("2.5", 40)).toThrow();
  });

  test("hot apps are spread evenly over the list, distinct, and in range", () => {
    expect(hotPositions(4000, 40).slice(0, 4)).toEqual([0, 100, 200, 300]);
    expect(hotPositions(4000, 40).at(-1)).toBe(3900);
    expect(hotPositions(10, 0)).toEqual([]);
    expect(hotPositions(10, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (const [count, hot] of [[1000, 10], [1000, 100], [4000, 400], [7, 3], [1000, 999]] as const) {
      const p = hotPositions(count, hot);
      expect(new Set(p).size).toBe(hot);
      expect(Math.min(...p)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...p)).toBeLessThan(count);
    }
    expect(() => hotPositions(10, 11)).toThrow();
  });

  test("loadgen is given one target per hot app, all on the daemon's address with a Host header each", () => {
    const targets = ["127.0.0.1:8787|3.localhost", "127.0.0.1:8787|103.localhost"];
    const a = hotLoadgenArgs({ conns: 2, secs: 60, warmSecs: HOT_WARM_SECS, path: "/proof?x=11", targets });
    expect(a).toEqual(["-c", "2", "-d", "60s", "-warm", "3s", "-path", "/proof?x=11", "-target", targets[0]!, "-target", targets[1]!]);
  });

  test("the CPU window sits inside the load window", () => {
    expect(HOT_MARGIN_MS).toBeGreaterThan(0);
    expect(HOT_WARM_SECS * 1000).toBeGreaterThan(HOT_MARGIN_MS);
  });

  test("the hot object passes only with a clean load and no cold app running", () => {
    const base = { n: 40, apps: ["0", "100"], conns: 40, warmSecs: 3, windowSecs: 59.7, lg, workersStart: 40, workersEnd: 40 };
    const ok = hotField(base);
    expect(ok.status).toBe("passed");
    expect(ok.restAsleep).toBe(true);
    expect(ok.rpsPerApp).toBe(22.5);
    expect(ok.loadgen).toMatchObject({ ok: 9000, rps: 900, p50ms: 0.4, p99ms: 1.5, maxms: 9.5 });
    expect(hotField({ ...base, workersEnd: 39 }).status).toBe("passed"); // one hot app reaped in a pause is not a cold app running
    expect(hotField({ ...base, workersEnd: 41 }).status).toBe("not-asleep");
    expect(hotField({ ...base, workersStart: 55 }).restAsleep).toBe(false);
    expect(hotField({ ...base, lg: { ...lg, errors: 1 } }).status).toBe("bad-load");
    expect(hotField({ ...base, lg: { ...lg, badStatus: 3 } }).status).toBe("bad-load");
    expect(hotField({ ...base, lg: { ...lg, ok: 0 } }).status).toBe("bad-load");
    expect(hotField({ ...base, lg: { ...lg, targets: 39 } }).status).toBe("bad-load");
  });
});

describe("--cpu-split", () => {
  test("user and system time of a process come from /proc/PID/stat, whatever the command name holds", () => {
    const rest = "S 1 4242 4242 0 -1 4194560 1234 0 0 0 250 50 0 0 20 0 1 0 100 1000 200 18446744073709551615";
    expect(procCpuUsec(`4242 (native-host) ${rest}`)).toBe(300 * 10_000);
    expect(procCpuUsec(`4242 (a b) (c) ${rest}`)).toBe(300 * 10_000);
    expect(procCpuUsec("")).toBeNaN();
  });

  test("milliseconds per minute are scaled from the window", () => {
    expect(msPerMin(1_000_000, 60)).toBe(1000);
    expect(msPerMin(500_000, 30)).toBe(1000);
  });

  test("the rest of the scope is the scope's CPU minus the main process", () => {
    expect(cpuSplit({ scopeUsec: 2_000_000, mainUsec: 500_000, secs: 60 })).toEqual({ windowSecs: 60, mainMsPerMin: 500, otherMsPerMin: 1500 });
  });
});

describe("--first-timeline", () => {
  const rows = [
    { request: 0, app: 0, startMs: 0, ms: 2.5 },
    { request: 1, app: 1, startMs: 3.1234, ms: 1.1 },
    { request: 2, app: 2, startMs: 5, ms: 250.0004 },
    { request: 3, app: 3, startMs: 260, ms: 2.5 },
  ];

  test("the file has a header and one tab-separated line per request in order", () => {
    const lines = timelineTsv(rows).trimEnd().split("\n");
    expect(lines[0]).toBe("request\tapp\tstartMs\tlatencyMs");
    expect(lines).toHaveLength(5);
    expect(lines[2]).toBe("1\t1\t3.123\t1.100");
    expect(timelineTsv([])).toBe("request\tapp\tstartMs\tlatencyMs\n");
  });

  test("the slowest requests come first and a tie keeps the earlier request first", () => {
    expect(slowest(rows, 3).map((r) => r.request)).toEqual([2, 0, 3]);
    expect(slowest(rows, 1)[0]).toEqual({ request: 2, app: 2, startMs: 5, ms: 250 });
    expect(slowest([], 10)).toEqual([]);
  });

  test("the file sits next to the results file, one per count and trial", () => {
    expect(timelinePath("/r/wake.jsonl", 4000, 2)).toBe("/r/wake.first-timeline-4000-t2.tsv");
    expect(timelinePath("/r/out", 100, 0)).toBe("/r/out.first-timeline-100-t0.tsv");
  });
});

describe("the page and summary keep hot rows apart from idle rows", () => {
  const manifest = {
    fixture: true,
    note: "synthetic fixture, not a measurement",
    startedAt: "2026-12-09T00:00:00.000Z",
    profile: "full",
    appSet: "synthetic",
    pins: { bun: "1.4.4", workerd: "1.20261203.1", workerdCompatDate: "2026-11-01", go: "1.22.2", image: "ubuntu-24.04", serverType: "cx-test", location: "test-loc", serverCpus: "2", clientCpus: "4-7", versionsKeep: 10 },
    host: { model: "Test CPU", cpus: 8, memoryGiB: 32, kernel: "9.9.9-test", serverId: 999001 },
    toolchain: { bun: "1.4.4", workerd: "workerd 1.20261203.1", go: "go version go1.22.2 linux/amd64" },
    source: { commit: "abc123fixture", dirty: false },
    generation: { abi: "0123456789abcdef", matchesExpected: true, "native-host": "deadbeefcafebabe" },
  };
  const idleRow = (trial: number, cpuMsPerMin: number, hot?: number) => ({
    kind: "idle",
    engine: "sproutd",
    count: 1000,
    reapMs: 1000,
    secs: 60,
    trial,
    cpuMsPerMin,
    start: { pssMiB: 1, cgroupCurrentMiB: 1, processes: 3 },
    end: { pssMiB: 1, cgroupCurrentMiB: 1, processes: 3 },
    ...(hot ? { hot: { n: hot, status: "passed" } } : {}),
  });

  test("a row with a hot object is its own metric and does not move the idle median", () => {
    const dir = mkdtempSync(join(tmpdir(), "hot-page-"));
    writeFileSync(join(dir, "run.json"), JSON.stringify(manifest) + "\n");
    const rows = [idleRow(0, 140), idleRow(1, 150), idleRow(2, 145), idleRow(0, 900, 10), idleRow(1, 950, 10), idleRow(2, 925, 10)];
    writeFileSync(join(dir, "idle.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const page = buildPage([dir]);
    const idle = page.metrics.find((m) => m.id === "idle:1000:1000");
    const hot = page.metrics.find((m) => m.id === "idle:1000:1000:hot10");
    expect(idle?.name).toBe("idle CPU ms/min, 1000 apps, reaping after 1000 ms");
    expect(hot?.name).toBe("CPU under load ms/min, 1000 apps (10 hot), reaping after 1000 ms");
    expect(idle?.cells[0]?.stat.median).toBe(145);
    expect(hot?.cells[0]?.stat.median).toBe(925);
  });

  test("with no hot row the metric id and name are what they were", () => {
    const dir = mkdtempSync(join(tmpdir(), "hot-page-"));
    writeFileSync(join(dir, "run.json"), JSON.stringify(manifest) + "\n");
    writeFileSync(join(dir, "idle.jsonl"), [140, 150, 145].map((c, t) => JSON.stringify(idleRow(t, c))).join("\n") + "\n");
    const ids = buildPage([dir]).metrics.map((m) => m.id);
    expect(ids).toContain("idle:1000:1000");
    expect(ids.some((id) => id.includes("hot"))).toBe(false);
  });
});
