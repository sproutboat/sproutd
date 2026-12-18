// scorecard.ts on synthetic fixtures. Every number below is fake and lives only in a temp directory.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SCORECARD_SCHEMA_VERSION,
  assembleScorecard,
  assertSameBoxForScorecard,
  cpuGeomeanFromMetrics,
  deltaPct,
  errorRateFromRows,
  normalizeScorecardRow,
  runtimeRowsFromDirs,
  validateScorecard,
  type ScorecardInputs,
} from "../scorecard.ts";

const meta = {
  date: "2026-12-20T00:00:00.000Z",
  hardware: "test box, 8 vCPUs, 31 GiB",
  trials: 5,
  old: { label: "old release", commit: "111111111111", generation: "alpha-26", abi: "aaaa" },
  new: { label: "new release", commit: "222222222222", generation: "alpha-28", abi: "bbbb" },
  reference: { workerd: "1.20261203.1", bun: "1.4.4" },
  methodologyUrl: "/docs/benchmarks#method",
  rawDataUrl: "https://example.invalid/raw.json",
};

const rows = {
  compiler: [
    { id: "binary", label: "Binary", unit: "MB", digits: 2, better: "lower" as const, old: 10, new: 8, withinNoise: false },
    { id: "throughput", label: "Throughput", unit: "req/s", digits: 0, better: "higher" as const, old: 1000, new: 990, withinNoise: true },
  ],
  platform: [{ id: "deploy", label: "Deploy", unit: "s", digits: 1, better: "lower" as const, old: 4, new: 3 }],
  compatibility: [{ id: "examples", label: "Workers examples", unit: "of 41", digits: 0, better: "higher" as const, old: 34, new: 35, scaleMax: 41 }],
};

const inputs = (): ScorecardInputs => ({
  meta,
  noise: { rps: 5 },
  sections: {
    compiler: { rows: rows.compiler },
    platform: { rows: rows.platform },
    compatibility: { rows: rows.compatibility },
  },
});

const dir = (rowsByFile: Record<string, Record<string, unknown>[]>) => {
  const out = mkdtempSync(join(tmpdir(), "scorecard-test-"));
  mkdirSync(out, { recursive: true });
  for (const [file, list] of Object.entries(rowsByFile)) writeFileSync(join(out, `${file}.jsonl`), list.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return out;
};

const loadRow = (over: Record<string, unknown> = {}) => ({
  schema: 2, kind: "load", engine: "sproutd", route: "hello", trial: 0, round: 0, conns: 32, secs: 10,
  serverCpus: "2", rps: 1000, p50: 1, p95: 2, p99: 3, ok: 100, bad: 0, errors: 0, attempts: 100, errorPct: 0, bodyAfter: true, ...over,
});

const workerdLoad = (over: Record<string, unknown> = {}) =>
  loadRow({ engine: "workerd", rps: 500, p50: 2, p95: 4, p99: 6, attempts: 200, ...over });

const fixtureFiles = (n: number) => ({
  load: [loadRow({ rps: 1000 + n, p50: 1, p95: 2, p99: 3, errors: n ? 0 : 0, attempts: 100 }), workerdLoad()],
  cpu: [
    { schema: 2, kind: "cpu", engine: "sproutd", case: "alpha", trial: 0, p50: 10, p95: 12, min: 9, max: 13 },
    { schema: 2, kind: "cpu", engine: "sproutd", case: "beta", trial: 0, p50: 40, p95: 44, min: 39, max: 45 },
    { schema: 2, kind: "cpu", engine: "workerd", case: "alpha", trial: 0, p50: 5, p95: 6, min: 4, max: 7 },
    { schema: 2, kind: "cpu", engine: "workerd", case: "beta", trial: 0, p50: 20, p95: 22, min: 19, max: 23 },
  ],
  mem: [
    { schema: 2, kind: "density", engine: "sproutd", count: 1000, memoryMax: "4G", trial: 0, versionsKeep: 10, status: "passed", idle: { pssMiB: 100 + n } },
    { schema: 2, kind: "density", engine: "workerd", count: 1000, memoryMax: "4G", trial: 0, versionsKeep: 10, status: "passed", idle: { pssMiB: 50 } },
  ],
  cold: [
    { schema: 2, kind: "cold", engine: "sproutd", trial: 0, samples: 10, p50: 12, p95: 15, p99: 18 },
    { schema: 2, kind: "cold", engine: "workerd", trial: 0, samples: 10, p50: 3, p95: 4, p99: 5 },
  ],
  wake: [
    { schema: 2, kind: "wake", engine: "sproutd", trial: 0, count: 1000, status: "passed", wakeMs: { p50: 5, p95: 7, p99: 8 }, firstMs: { p50: 6, p95: 8, p99: 9 } },
    { schema: 2, kind: "wake", engine: "workerd", trial: 0, count: 1000, status: "passed", wakeMs: { p50: 2, p95: 3, p99: 4 }, firstMs: { p50: 3, p95: 4, p99: 5 } },
  ],
  "ladder-1536M": [
    { schema: 2, kind: "density", engine: "sproutd", count: 1000, memoryMax: "1536M", trial: 0, versionsKeep: 10, status: "passed" },
    { schema: 2, kind: "density", engine: "workerd", count: 500, memoryMax: "1536M", trial: 0, versionsKeep: 10, status: "passed" },
  ],
});

describe("scorecard row and data validation", () => {
  test("deltaPct and normalizeScorecardRow compute the delta and keep withinNoise", () => {
    expect(deltaPct(100, 90)).toBe(-10);
    expect(deltaPct(10, 8)).toBe(-20);
    const row = normalizeScorecardRow({ id: "rps", label: "Throughput", unit: "req/s", digits: 0, better: "higher", old: 1000, new: 990, workerd: 500, withinNoise: true }, "test");
    expect(row.deltaPct).toBe(-1);
    expect(row.workerd).toBe(500);
    expect(row.withinNoise).toBe(true);
    expect(row.scaleMax).toBeUndefined();
    expect(normalizeScorecardRow({ id: "binary", label: "Binary", unit: "MB", digits: 2, better: "lower", old: 10, new: 8 }, "test").workerd).toBeNull();
    expect(() => normalizeScorecardRow({ id: "bad", label: "Bad", unit: "", digits: 0, better: "lower", old: Number.NaN, new: 1 }, "test")).toThrow(/finite number/);
    expect(() => normalizeScorecardRow({ id: "bad", label: "Bad", unit: "", digits: 0, better: "lower", old: 1, new: 1, workerd: Number.NaN }, "test")).toThrow(/workerd/);
  });

  test("assembleScorecard emits a complete published scorecard with the four sections in order", () => {
    const runtime = [{ id: "rps", label: "Throughput", unit: "req/s", digits: 0, better: "higher" as const, old: 1000, new: 990, workerd: 500, withinNoise: true }];
    const card = assembleScorecard(inputs(), runtime);
    expect(card.schemaVersion).toBe(SCORECARD_SCHEMA_VERSION);
    expect(card.status).toBe("published");
    expect(card.sections.map((s) => s.id)).toEqual(["compiler", "runtime", "platform", "compatibility"]);
    expect(card.sections[0].oldLabel).toBe("old release");
    expect(card.sections[0].title).toBe("Compiler and toolchain");
    const rps = card.sections[1].rows[0];
    expect(rps.deltaPct).toBe(-1);
    expect(rps.workerd).toBe(500);
    expect(rps.withinNoise).toBe(true);
    expect(card.sections[0].rows[0].workerd).toBeNull();
    expect(card.sections[3].rows[0].scaleMax).toBe(41);
    expect(validateScorecard(card)).toBe(card);
  });

  test("a runtime row without a finite workerd baseline fails closed", () => {
    const runtime = [{ id: "rps", label: "Throughput", unit: "req/s", digits: 0, better: "higher" as const, old: 1000, new: 990 }];
    expect(() => assembleScorecard(inputs(), runtime)).toThrow(/workerd baseline/);
    const badWorkerd = { ...runtime[0], workerd: null };
    expect(() => assembleScorecard(inputs(), [badWorkerd])).toThrow(/workerd baseline/);
  });

  test("missing or non-finite values fail instead of writing a pending or fake scorecard", () => {
    const bad = inputs();
    bad.sections.compiler = { rows: [{ ...rows.compiler[0], old: undefined as any }] };
    expect(() => assembleScorecard(bad, [])).toThrow(/finite number|rows is required/);
    const empty = inputs();
    empty.sections.platform = { rows: [] };
    expect(() => assembleScorecard(empty, [{ id: "rps", label: "Throughput", unit: "req/s", digits: 0, better: "higher", old: 1, new: 1 }])).toThrow(/rows is required/);
  });

  test("errorRateFromRows sums errors and bad answers over attempts per engine", () => {
    const rows = [
      loadRow({ errors: 2, bad: 1, attempts: 200 }),
      loadRow({ route: "heavy", errors: 1, bad: 0, attempts: 300 }),
      { ...loadRow(), engine: "workerd", errors: 99, attempts: 100 },
    ];
    expect(errorRateFromRows(rows)).toBeCloseTo(0.8, 5);
    expect(errorRateFromRows(rows, "workerd")).toBe(99);
  });

  test("cpuGeomeanFromMetrics takes the geometric mean of the sproutd p50 cells", () => {
    const metrics = [
      { id: "cpu:a:p50", name: "a", unit: "ms", lowerBetter: true, digits: 2, cells: [{ engine: "sproutd", stat: { median: 10 }, compared: 10, text: "" }] },
      { id: "cpu:b:p50", name: "b", unit: "ms", lowerBetter: true, digits: 2, cells: [{ engine: "sproutd", stat: { median: 40 }, compared: 40, text: "" }] },
      { id: "cpu:memory:pss", name: "mem", unit: "MiB", lowerBetter: true, digits: 1, cells: [{ engine: "sproutd", stat: { median: 999 }, compared: 999, text: "" }] },
    ] as any;
    expect(cpuGeomeanFromMetrics(metrics)).toEqual({ value: 20, workloads: 2 });
  });
});

describe("runtime rows from two result directories", () => {
  test("reads both dirs, marks a throughput delta inside the noise band and keeps the rest exact", () => {
    const oldDir = dir(fixtureFiles(0));
    const newDir = dir({ ...fixtureFiles(0), load: [loadRow({ rps: 970 }), workerdLoad()] });
    try {
      const runtime = runtimeRowsFromDirs(oldDir, newDir, { rps: 5 });
      expect(runtime.map((r) => r.id)).toEqual(["rps", "p50", "p95", "p99", "error-rate", "cpu", "memory", "cold-p50", "wake-p50", "wake-p95", "apps-per-box"]);
      const rps = runtime.find((r) => r.id === "rps")!;
      expect(rps.old).toBe(1000);
      expect(rps.new).toBe(970);
      expect(rps.workerd).toBe(500);
      expect(rps.withinNoise).toBe(true);
      const cpu = runtime.find((r) => r.id === "cpu")!;
      expect(cpu.old).toBe(20);
      expect(cpu.new).toBe(20);
      expect(cpu.workerd).toBe(10);
      expect(cpu.label).toBe("CPU geomean, 2 workloads");
      expect(runtime.find((r) => r.id === "memory")!.old).toBe(100);
      expect(runtime.find((r) => r.id === "memory")!.workerd).toBe(50);
      expect(runtime.find((r) => r.id === "cold-p50")!.workerd).toBe(3);
      expect(runtime.find((r) => r.id === "wake-p50")!.workerd).toBe(2);
      expect(runtime.find((r) => r.id === "wake-p95")!.workerd).toBe(3);
      expect(runtime.find((r) => r.id === "error-rate")!.workerd).toBe(0);
      expect(runtime.find((r) => r.id === "apps-per-box")!.old).toBe(1000);
      expect(runtime.find((r) => r.id === "apps-per-box")!.workerd).toBe(500);
      expect(runtime.every((r) => typeof r.workerd === "number" && Number.isFinite(r.workerd))).toBe(true);
    } finally {
      rmSync(oldDir, { recursive: true, force: true });
      rmSync(newDir, { recursive: true, force: true });
    }
  });

  test("same-box check rejects a different workerd version, box or run when manifests are present", () => {
    const manifest = (over: Record<string, any> = {}) => ({
      schemaVersion: 2,
      runId: "r1",
      pins: { workerd: "1.20261203.1" },
      toolchain: { workerd: "workerd 1.20261203.1" },
      host: { serverId: 42, hostname: "bench" },
      ...over,
    });
    const withRun = (run: Record<string, any>, extra: Record<string, unknown>[] = []) => {
      const d = dir({ load: [loadRow(), workerdLoad(), ...(extra as any[])] });
      writeFileSync(join(d, "run.json"), JSON.stringify(run));
      return d;
    };
    const base = withRun(manifest());
    const candidate = withRun(manifest());
    try {
      expect(() => assertSameBoxForScorecard(base, candidate)).not.toThrow();
      const wrongWorkerd = withRun(manifest({ toolchain: { workerd: "workerd 1.20261204.1" } }));
      expect(() => assertSameBoxForScorecard(base, wrongWorkerd)).toThrow(/workerd differ/);
      const wrongBox = withRun(manifest({ host: { serverId: 43, hostname: "other" } }));
      expect(() => assertSameBoxForScorecard(base, wrongBox)).toThrow(/different boxes/);
      const wrongRun = withRun(manifest({ runId: "r2" }));
      expect(() => assertSameBoxForScorecard(base, wrongRun)).toThrow(/different runs/);
    } finally {
      for (const d of [base, candidate]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("refuses a workerd baseline when the new-release results directory has no workerd cells", () => {
    const oldDir = dir(fixtureFiles(0));
    const newDir = dir({
      load: [loadRow({ rps: 970 })],
      cpu: [{ schema: 2, kind: "cpu", engine: "sproutd", case: "alpha", trial: 0, p50: 10, p95: 12, min: 9, max: 13 }],
      mem: [{ schema: 2, kind: "density", engine: "sproutd", count: 1000, memoryMax: "4G", trial: 0, versionsKeep: 10, status: "passed", idle: { pssMiB: 100 } }],
      cold: [{ schema: 2, kind: "cold", engine: "sproutd", trial: 0, samples: 10, p50: 12, p95: 15, p99: 18 }],
      wake: [{ schema: 2, kind: "wake", engine: "sproutd", trial: 0, count: 1000, status: "passed", wakeMs: { p50: 5, p95: 7, p99: 8 }, firstMs: { p50: 6, p95: 8, p99: 9 } }],
      "ladder-1536M": [{ schema: 2, kind: "density", engine: "sproutd", count: 1000, memoryMax: "1536M", trial: 0, versionsKeep: 10, status: "passed" }],
    });
    try {
      expect(() => runtimeRowsFromDirs(oldDir, newDir)).toThrow(/workerd/);
    } finally {
      rmSync(oldDir, { recursive: true, force: true });
      rmSync(newDir, { recursive: true, force: true });
    }
  });
});
