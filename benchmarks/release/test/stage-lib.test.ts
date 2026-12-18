import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errorPct, growth, parseLadder, slopePerHour, stopReason } from "../stage-lib.ts";
import { rotatedArms, settle, soakRate } from "../stages-run.ts";

test("arm order rotates across trials so three arms take each position", () => {
  const arms = ["base", "candidate", "workerd"];
  expect(rotatedArms(arms, 0)).toEqual(["base", "candidate", "workerd"]);
  expect(rotatedArms(arms, 1)).toEqual(["candidate", "workerd", "base"]);
  expect(rotatedArms(arms, 2)).toEqual(["workerd", "base", "candidate"]);
  expect(rotatedArms(arms, 3)).toEqual(arms);
  expect(rotatedArms(["sproutd", "workerd"], 1)).toEqual(["workerd", "sproutd"]);
});

test("ladders are ascending positive integers", () => {
  expect(parseLadder("32, 64,128")).toEqual([32, 64, 128]);
  expect(() => parseLadder("")).toThrow();
  expect(() => parseLadder("32,32")).toThrow();
  expect(() => parseLadder("64,32")).toThrow();
  expect(() => parseLadder("32,x")).toThrow();
  expect(() => parseLadder("0,4")).toThrow();
});

test("the stop rule counts bad statuses, transport errors and dropped arrivals", () => {
  const ok = { ok: 1000, bad: 0, errors: 0, dropped: 0, p99: 5 };
  expect(stopReason(ok, 1, 1000)).toBeUndefined();
  expect(errorPct({ ok: 990, bad: 5, errors: 3, dropped: 2 })).toBe(1);
  expect(stopReason({ ...ok, ok: 980, errors: 20 }, 1, 1000)).toContain("errors 2%");
  expect(stopReason({ ...ok, ok: 900, dropped: 100 }, 5, 1000)).toContain("errors 10%");
  expect(stopReason({ ...ok, p99: 1500 }, 1, 1000)).toContain("p99 1500");
  expect(stopReason({ ...ok, p99: 1500 }, 1, 0)).toBeUndefined(); // 0 turns the latency limit off
  expect(stopReason({ ok: 0, bad: 0, errors: 0, dropped: 0, p99: 0 }, 1, 1000)).toContain("no successful request");
});

test("slope is per hour, by least squares", () => {
  const line = Array.from({ length: 20 }, (_, i) => ({ t: i * 10, y: 100 + i * 10 * (1 / 60) })); // +1 per minute
  expect(slopePerHour(line)).toBeCloseTo(60, 3);
  expect(slopePerHour(line.map((p) => ({ t: p.t, y: 7 })))).toBe(0);
  expect(slopePerHour(line.slice(0, 2))).toBeUndefined();
  expect(slopePerHour([{ t: 5, y: 1 }, { t: 5, y: 2 }, { t: 5, y: 3 }])).toBeUndefined();
  const noisy = line.map((p, i) => ({ t: p.t, y: p.y + (i % 2 ? 0.2 : -0.2) }));
  expect(slopePerHour(noisy)!).toBeGreaterThan(55);
  expect(slopePerHour(noisy)!).toBeLessThan(65);
});

test("growth skips the warm-up and reports start, end, delta and maximum", () => {
  const pts = Array.from({ length: 60 }, (_, i) => ({ t: i * 10, y: i < 6 ? 500 : 100 + (i - 6) })); // a warm-up spike, then +1 per sample
  const g = growth(pts, 60);
  expect(g.n).toBe(54);
  expect(g.start).toBeCloseTo(102.5, 1);
  expect(g.end).toBeCloseTo(150.5, 1);
  expect(g.max).toBe(153);
  expect(g.perHour).toBeCloseTo(360, 0);
  expect(growth(pts, 99999)).toEqual({ n: 0 });
});

test("a cut-off unit moves aside and a finished one stays", () => {
  const d = mkdtempSync(join(tmpdir(), "stages-"));
  const f = join(d, "ramp.jsonl");
  const rows = [
    { kind: "ramp", engine: "sproutd", route: "hello", mode: "closed", trial: 0, step: 0 },
    { kind: "ramp-end", engine: "sproutd", route: "hello", mode: "closed", trial: 0, status: "done" },
    { kind: "ramp", engine: "workerd", route: "hello", mode: "closed", trial: 0, step: 0 }, // no end row: cut off
  ];
  writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const key = (r: any) => `${r.engine}|${r.route}|${r.mode}|${r.trial}`;
  expect([...settle(f, key, "ramp-end")]).toEqual(["sproutd|hello|closed|0"]);
  expect(readFileSync(f, "utf8").trim().split("\n").length).toBe(2);
  expect(readFileSync(join(d, "ramp.partial.jsonl"), "utf8")).toContain("workerd");
  appendFileSync(f, JSON.stringify({ kind: "ramp-end", engine: "workerd", route: "hello", mode: "closed", trial: 0, status: "error" }) + "\n");
  expect(settle(f, key, "ramp-end").has("workerd|hello|closed|0")).toBe(false); // an errored unit runs again
  expect(existsSync(join(d, "ramp.partial.jsonl"))).toBe(true);
});

test("the soak rate is half the lower engine's best clean closed-loop rate", () => {
  const r = (engine: string, rps: number, extra = {}) => ({ kind: "ramp", engine, route: "heavy", mode: "closed", rps, errorPct: 0, ...extra });
  const rows = [r("sproutd", 20000), r("sproutd", 26000), r("workerd", 18000), r("workerd", 19001), r("workerd", 40000, { errorPct: 30 }), r("sproutd", 99999, { mode: "open" })];
  expect(soakRate(rows, "heavy", ["sproutd", "workerd"])).toBe(9500);
  expect(soakRate(rows, "hello", ["sproutd", "workerd"])).toBe(0); // no rows for that route: closed loop
});

test("summarize prints the ramp and soak sections from rows", () => {
  const d = mkdtempSync(join(tmpdir(), "sum-"));
  const base = { route: "hello", trial: 0, stepSecs: 3 };
  const step = (engine: string, mode: string, step: number, conns: number, rps: number, extra = {}) => ({ kind: "ramp", engine, mode, step, conns, rate: null, rps, p50: 1, p99: 2, p999: 3, errorPct: 0, serverBusyPct: 99, clientBusyPct: 20, ...base, ...extra });
  const rows = [
    step("sproutd", "closed", 0, 32, 30000), step("sproutd", "closed", 1, 64, 31000, { stop: "errors 5% > 1%", errorPct: 5 }),
    step("workerd", "closed", 0, 32, 28000, { clientSaturated: true }),
    { kind: "ramp-end", engine: "sproutd", mode: "closed", status: "done", stop: "errors 5% > 1%", ...base },
    { kind: "ramp-end", engine: "workerd", mode: "closed", status: "done", stop: null, ...base },
    step("sproutd", "open", 0, 32, 30000, { probe: true }), step("sproutd", "open", 1, 256, 15000, { rate: 15000, frac: 0.5, offeredRps: 15000 }),
  ];
  writeFileSync(join(d, "ramp.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const sk = (engine: string) => {
    const m = { start: 100, end: 110, delta: 10, max: 111, perHour: 12.5, n: 30 };
    return { kind: "soak", engine, route: "heavy", trial: 0, status: "passed", secs: 120, conns: 32, rate: 9000, windowSecs: 20, sampleSecs: 5, skipSecs: 20, shortRun: true, samples: 24, requests: 1080000, errors: 0, latency: { windows: 6, firstP99: 1, lastP99: 1.1, worstP99: 2, p99SlopePerHour: 0.1, rpsSlopePerHour: -3 }, metrics: { pssMiB: m, pssAnonMiB: m, pssFileMiB: m, cgroupCurrentMiB: m, fds: m, threads: m } };
  };
  writeFileSync(join(d, "soak.jsonl"), [sk("sproutd"), sk("workerd"), { kind: "soak-window", engine: "sproutd", trial: 0, t: 20, rps: 9000, p50: 0.5, p99: 1, errors: 0 }].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../summarize.ts"), d]);
  expect(r.exitCode).toBe(0);
  const md = readFileSync(join(d, "summary.md"), "utf8");
  expect(md).toContain("## Ramp, closed loop, route hello");
  expect(md).toContain("stopped: errors 5% > 1%");
  expect(md).toContain("client near saturation");
  expect(md).toContain("sproutd: stopped (errors 5% > 1%). workerd: completed the ladder.");
  expect(md).toContain("## Ramp, open loop, route hello");
  expect(md).toContain("15000 (50%)");
  expect(md).toContain("## Soak: steady load, route heavy, open loop at 9000 req/s, 2 min");
  expect(md).toContain("shorter than 30 minutes");
  const j = JSON.parse(readFileSync(join(d, "summary.json"), "utf8"));
  expect(j.sections.ramp.length).toBe(5);
  expect(j.sections.soak[0].windowRows.length).toBe(1);
});
