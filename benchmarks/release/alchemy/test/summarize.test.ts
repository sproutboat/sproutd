// summarize.ts on fixture rows: it is a script (it reads a results directory and writes summary.md / summary.json), so the test
// gives it one. No box, no /proc, no network: every number below comes from the fixture, which is what makes the summary's
// medians, trial brackets and failed-trial counting checkable.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const summarize = join(import.meta.dir, "..", "..", "summarize.ts");

const fixture = () => {
  const dir = mkdtempSync(join(tmpdir(), "ds-bench-summary-"));
  const jsonl = (name: string, rows: unknown[]) => writeFileSync(join(dir, `${name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const mem = (engine: string, trial: number, pssMiB: number, rps: number, status = "passed") => ({
    kind: "density",
    engine,
    count: 100,
    trial,
    status,
    memoryMax: "4G",
    idle: { pssMiB, pssAnonMiB: 100, cgroupCurrentMiB: 200, memoryStatMiB: { anon: 150, file: 50 } },
    afterIdle: { cgroupCurrentMiB: 210, cgroupPeakMiB: 230 },
    load: { reqPerSec: rps, p99ms: 2.5 },
  });
  writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({
      startedAt: "2026-12-08T00:00:00.000Z",
      profile: "smoke",
      host: { model: "AMD EPYC", cpus: 8, memoryGiB: 32, kernel: "6.8.0-51-generic", serverId: 123456 },
      toolchain: { bun: "1.4.4", workerd: "workerd 1.20261203.1" },
      source: { commit: "006d2dd000000000000000000000000000000000", dirty: false },
      generation: { abi: "0123456789", matchesExpected: true },
    }) + "\n",
  );
  jsonl("mem", [mem("sproutd", 0, 120, 1000), mem("sproutd", 1, 140, 900), mem("sproutd", 2, 0, 0, "server-killed"), mem("workerd", 0, 80, 700), mem("workerd", 1, 90, 700)]);
  jsonl("ladder-768M", [
    { engine: "sproutd", count: 40, status: "passed", memoryMax: "768M", idle: { cgroupCurrentMiB: 300, memoryStatMiB: { anon: 200, file: 100 } }, afterIdle: { cgroupPeakMiB: 320 }, load: { reqPerSec: 500, p99ms: 1.2 } },
    { engine: "sproutd", count: 40, status: "server-killed", memoryMax: "768M", idle: { cgroupCurrentMiB: 300, memoryStatMiB: { anon: 200, file: 100 } }, afterIdle: { cgroupPeakMiB: 320 }, load: { reqPerSec: 0, p99ms: 0 } },
    { engine: "sproutd", count: 50, status: "incorrect", memoryMax: "768M", idle: { cgroupCurrentMiB: 400, memoryStatMiB: { anon: 250, file: 100 } }, afterIdle: { cgroupPeakMiB: 400, memoryEvents: { oom: 1 } }, load: { reqPerSec: 0, p99ms: 0 } },
    { engine: "workerd", count: 20, status: "passed", memoryMax: "768M", idle: { cgroupCurrentMiB: 900, memoryStatMiB: { anon: 700, file: 100 } }, afterIdle: { cgroupPeakMiB: 950 }, load: { reqPerSec: 300, p99ms: 3 } },
  ]);
  jsonl("cold", [{ engine: "sproutd", samples: 10, p50: 2.34, p99: 4.56 }, { engine: "workerd", samples: 10, p50: 1.11, p99: 2.22 }]);
  const wide = (engine: string, neighbour: string, burners: number, ballastMib: number | null, idleP50: number, busyP50: number, ballastKilled = false) => ({
    kind: "noisy-wide",
    engine,
    neighbour,
    burners,
    ballastMib,
    status: "passed",
    idle: { p50: idleP50, p99: idleP50, max: idleP50 },
    busy: { p50: busyP50, p99: busyP50 * 2, max: busyP50 * 3 },
    neighbourPerSec: 100,
    neighbourBad: 0,
    ballastKilled,
    mem: { peak: 400 },
  });
  jsonl("noisy-wide", [
    wide("sproutd", "cpu-4", 4, null, 0.1, 1.5),
    wide("sproutd", "mem-1", 0, 96, 0.1, 0.2, true),
    wide("workerd", "cpu-4", 4, null, 0.2, 3),
    wide("workerd", "mem-1", 0, 96, 0.2, 0.3),
  ]);
  jsonl("cpu", [
    { kind: "cpu", engine: "sproutd", case: "fib27", p50: 2 },
    { kind: "cpu", engine: "workerd", case: "fib27", p50: 1 },
    { kind: "cpu", engine: "sproutd", case: "sieve", p50: 1.5 },
    { kind: "cpu", engine: "workerd", case: "sieve", p50: 1 },
  ]);
  jsonl("sizes", [
    {
      sproutd: { nativeHost: 12_000_000, moduleA: 1_000_000, libsproutNative: 2_000_000, helloModule: 20_000, appModule: { median: 30_000, p90: 40_000, max: 50_000 } },
      workerd: { binary: 120_000_000, workerJs: { median: 3_000 } },
    },
  ]);
  return dir;
};

const run = (dir: string) => {
  const proc = Bun.spawnSync([process.execPath, summarize, dir], { stdout: "pipe", stderr: "pipe" });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
};

const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");

describe("summarize.ts", () => {
  test("writes summary.md and summary.json, and prints the same markdown", () => {
    const dir = fixture();
    const { code, out } = run(dir);
    expect(code).toBe(0);
    expect(out).toContain("# Release benchmark results");
    expect(read(dir, "summary.md")).toContain("# Release benchmark results");
    const json = JSON.parse(read(dir, "summary.json"));
    expect(json.run.profile).toBe("smoke");
    expect(json.run.host.serverId).toBe(123456);
  });

  test("the memory table takes the median over passing trials and counts the failed one", () => {
    const dir = fixture();
    run(dir);
    const md = read(dir, "summary.md");
    // 120 and 140 are the two passing PSS values; the killed trial is in "2/3" but not in the median.
    expect(md).toContain("| 100 | sproutd | 2/3 | 130 (120–140) |");
    expect(md).toContain("| 100 | workerd | 2/2 | 85 (80–90) |");
    // req/s is rounded to a whole number: median(1000, 900) = 950, bracket 900–1000.
    expect(md).toContain("| 950 (900–1000) |");
    const mem = JSON.parse(read(dir, "summary.json")).sections.mem;
    expect(mem).toHaveLength(2);
    expect(mem[0]).toMatchObject({ apps: 100, engine: "sproutd", passed: 2, trials: 3, idlePssMiB: 130 });
  });

  test("the ladder labels a killed trial and an incorrect one", () => {
    const dir = fixture();
    run(dir);
    const md = read(dir, "summary.md");
    expect(md).toContain("## Apps awake in 768M");
    expect(md).toContain("| sproutd | 40 | 1/2 (server OOM-killed) |");
    expect(md).toContain("| sproutd | 50 | 0/1 (incorrect) |");
    expect(md).toContain("| workerd | 20 | 1/1 |");
  });

  test("the CPU section is the geometric mean of the per-workload ratios", () => {
    const dir = fixture();
    run(dir);
    const md = read(dir, "summary.md");
    expect(md).toContain("| fib27 | 2 (1 trial) | 1 (1 trial) | 2x |");
    expect(md).toContain("Geometric mean over 2 workloads: **1.73x workerd**.");
    expect(JSON.parse(read(dir, "summary.json")).sections.cpu.geomean).toBe(1.73);
  });

  test("cold start and artifact sizes are tabulated from their rows", () => {
    const dir = fixture();
    run(dir);
    const md = read(dir, "summary.md");
    expect(md).toContain("## Cold start");
    expect(md).toContain("| workerd | 10 | 1.11 (1 trial) | 2.22 (1 trial) |");
    expect(md).toContain("## Artifact sizes");
    expect(md).toContain("| sproutd native-host | 12 MB |");
    expect(md).toContain("| workerd binary | 120 MB |");
  });

  test("the widened noisy neighbour is a row per neighbour and engine, with the ballast's own kill labelled", () => {
    const dir = fixture();
    run(dir);
    const md = read(dir, "summary.md");
    expect(md).toContain("## Noisy neighbours, widened");
    expect(md).toContain("| sproutd | cpu-4 | 1/1 |");
    expect(md).toContain("| sproutd | mem-1 | 1/1 |");
    expect(md).toContain("| workerd | mem-1 | 1/1 |");
    const wide = JSON.parse(read(dir, "summary.json")).sections["noisy-wide"];
    expect(wide).toHaveLength(4);
    const at = (engine: string, neighbour: string) => wide.find((x: any) => x.engine === engine && x.neighbour === neighbour);
    expect(at("sproutd", "mem-1")).toMatchObject({ ballastKilled: true, busyP50: 0.2 });
    expect(at("sproutd", "cpu-4")).toMatchObject({ ballastKilled: false, busyP50: 1.5 });
  });

  test("an empty results directory is not an error", () => {
    const dir = mkdtempSync(join(tmpdir(), "ds-bench-summary-empty-"));
    mkdirSync(join(dir, "results"), { recursive: true });
    const { code, out } = run(join(dir, "results"));
    expect(code).toBe(0);
    expect(out.trim()).toBe("");
    const json = JSON.parse(read(join(dir, "results"), "summary.json"));
    expect(json.sections).toEqual({});
    expect(json.run).toBeUndefined();
  });
});
