// page.ts on synthetic fixtures. Every number below is fake and the manifest says so. No box, no token, no /proc.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS, buildPage, writePage } from "../page.ts";
import { noisyRuleText } from "../stats.ts";

const pageScript = join(import.meta.dir, "..", "page.ts");

const manifest = (over: Record<string, unknown> = {}) => ({
  fixture: true,
  note: "synthetic fixture, not a measurement",
  startedAt: "2026-12-09T00:00:00.000Z",
  profile: "full",
  appSet: "synthetic",
  pins: {
    bun: "1.4.4",
    workerd: "1.20261203.1",
    workerdCompatDate: "2026-11-01",
    go: "1.22.2",
    image: "ubuntu-24.04",
    serverType: "cx-test",
    location: "test-loc",
    serverCpus: "2",
    clientCpus: "4-7",
    versionsKeep: 10,
    rivet: { engine: "rivetdev/engine:9.9.9", rivetkit: "0.0.1-fixture" },
  },
  host: { model: "Test CPU", cpus: 8, memoryGiB: 32, kernel: "9.9.9-test", serverId: 999001 },
  toolchain: { bun: "1.4.4", workerd: "workerd 1.20261203.1", go: "go version go1.22.2 linux/amd64" },
  source: { commit: "abc123fixture", dirty: false },
  generation: { abi: "0123456789abcdef", matchesExpected: true, "native-host": "deadbeefcafebabe" },
  ...over,
});

const jsonl = (dir: string, name: string, rows: unknown[]) => writeFileSync(join(dir, `${name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

/** A small fake run: sproutd loses on CPU and on apps kept, a noisy hello, Rivet on the hot-app route only. */
function fixture(opts: { workerd?: boolean; rivet?: boolean } = {}) {
  const workerd = opts.workerd !== false;
  const rivet = opts.rivet !== false;
  const dir = mkdtempSync(join(tmpdir(), "ds-bench-page-"));
  writeFileSync(join(dir, "run.json"), JSON.stringify(manifest()) + "\n");
  const fib = [10, 11, 12].map((p50, trial) => ({ kind: "cpu", engine: "sproutd", trial, case: "fib27", p50, warmup: 5, requests: 40 }));
  const sieve = [1, 1, 1].map((p50, trial) => ({ kind: "cpu", engine: "sproutd", trial, case: "sieve", p50, warmup: 5, requests: 40 }));
  const rows = [...fib, ...sieve];
  if (workerd) {
    rows.push(...[2, 2, 2].map((p50, trial) => ({ kind: "cpu", engine: "workerd", trial, case: "fib27", p50, warmup: 5, requests: 40 })));
    rows.push(...[5, 5, 5].map((p50, trial) => ({ kind: "cpu", engine: "workerd", trial, case: "sieve", p50, warmup: 5, requests: 40 })));
  }
  jsonl(dir, "cpu", rows);
  const ladder = [
    ...[0, 1, 2].map((trial) => ({ kind: "density", engine: "sproutd", trial, count: 100, status: "passed", memoryMax: "1536M", versionsKeep: 10 })),
    ...[0, 1, 2].map((trial) => ({ kind: "density", engine: "sproutd", trial, count: 150, status: "server-killed", memoryMax: "1536M", versionsKeep: 10 })),
  ];
  if (workerd) ladder.push(...[0, 1, 2].map((trial) => ({ kind: "density", engine: "workerd", trial, count: 200, status: "passed", memoryMax: "1536M", versionsKeep: 10 })));
  jsonl(dir, "ladder-1536M", ladder);
  const noisy = [
    ...[1, 1, 3].map((p50, trial) => ({ kind: "noisy", engine: "sproutd", trial, secs: 10, busy: { p50, p99: p50 * 2 }, idle: { p50: 0.1 } })),
  ];
  if (workerd) noisy.push(...[0.4, 0.4, 0.5].map((p50, trial) => ({ kind: "noisy", engine: "workerd", trial, secs: 10, busy: { p50, p99: p50 }, idle: { p50: 0.1 } })));
  jsonl(dir, "noisy", noisy);
  const load = (engine: string, rps: number, p99: number, extra = {}) =>
    [0, 1, 2].map((trial) => ({ kind: "load", engine, route: "hello", trial, round: 0, conns: 32, secs: 10, serverCpus: "2", rps, p50: 0.2, p99, bad: 0, errors: 0, bodyAfter: true, ...extra }));
  const loadRows = [...load("sproutd", 1000, 2)];
  if (workerd) loadRows.push(...load("workerd", 700, 1));
  if (rivet) loadRows.push(...load("rivet", 500, 0.5, { workload: "hello", unit: "actor instance" }));
  jsonl(dir, "load", loadRows);
  jsonl(dir, "cold", [
    ...[4.5, 4.6, 4.7].map((p50, trial) => ({ kind: "cold", engine: "sproutd", trial, samples: 100, p50, p99: p50 + 1 })),
    ...(workerd ? [1.1, 1.2, 1.1].map((p50, trial) => ({ kind: "cold", engine: "workerd", trial, samples: 100, p50, p99: p50 + 1 })) : []),
    // Faster than sproutd, and not the same measurement: must not become a loss.
    ...(rivet ? [{ kind: "cold", engine: "rivet", trial: 0, samples: 100, p50: 0.1, p99: 0.2, unit: "actor instance", label: "an actor start" }] : []),
  ]);
  jsonl(dir, "wake", [
    ...[20, 22, 21].map((p99, trial) => ({ kind: "wake", engine: "sproutd", trial, count: 1000, status: "passed", wakeMs: { p50: 8, p99 }, firstMs: { p50: 9, p99: 30 } })),
    ...(workerd ? [5, 5, 6].map((p99, trial) => ({ kind: "wake", engine: "workerd", trial, count: 1000, status: "passed", wakeMs: { p50: 1, p99 }, firstMs: { p50: 1, p99: 4 } })) : []),
  ]);
  if (workerd) jsonl(dir, "load-bare", [{ kind: "load", engine: "workerd", route: "bare", trial: 0, round: 0, conns: 32, secs: 10, rps: 5000, p99: 0.2, bad: 0, errors: 0, bodyAfter: true }]);
  jsonl(dir, "soak", [
    { kind: "soak", engine: "sproutd", route: "heavy", trial: 0, status: "passed", secs: 120, shortRun: true, rate: 100, metrics: { pssMiB: { perHour: 80 } }, latency: { lastP99: 9, worstP99: 12 } },
    ...(workerd ? [{ kind: "soak", engine: "workerd", route: "heavy", trial: 0, status: "passed", secs: 120, shortRun: true, rate: 100, metrics: { pssMiB: { perHour: 1 } }, latency: { lastP99: 1, worstP99: 1 } }] : []),
  ]);
  return dir;
}

const BANNED = ["blazing", "seamless", "robust", "powerful", "impressive", "unlock", "leverage", "elevate", "cutting-edge", "outperform", "superior", "amazing"];

describe("page.ts", () => {
  test("the command writes BENCHMARKS.md and does not write it on import", () => {
    const dir = fixture();
    const built = buildPage([dir]);
    expect(existsSync(join(dir, "BENCHMARKS.md"))).toBe(false);
    expect(built.outPath).toBe(join(dir, "BENCHMARKS.md"));
    const proc = Bun.spawnSync([process.execPath, pageScript, dir], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe(join(dir, "BENCHMARKS.md"));
    const md = readFileSync(join(dir, "BENCHMARKS.md"), "utf8");
    expect(md).toBe(built.markdown);
    expect(md.startsWith("# Benchmarks\n")).toBe(true);
  });

  test("a missing argument exits 2 and writes nothing", () => {
    const proc = Bun.spawnSync([process.execPath, pageScript], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(2);
    expect(proc.stderr.toString()).toContain("usage:");
  });

  test("the method is the manifest's, and the fixture is marked synthetic", () => {
    const md = buildPage([fixture()]).markdown;
    expect(md).toContain("**Fixture.**");
    expect(md).toContain("synthetic");
    expect(md).toContain("not measured");
    expect(md).toContain("cx-test");
    expect(md).toContain("test-loc");
    expect(md).toContain("Test CPU");
    expect(md).toContain("server id 999001");
    expect(md).toContain("abc123fixture");
    expect(md).toContain("matchesExpected: true");
    expect(md).toContain("native-host deadbeefcafe");
    expect(md).not.toContain("ccx33");
    expect(md).toContain("HCLOUD_TOKEN=... bun benchmarks/release/up.ts --profile full --type cx-test --location test-loc");
    expect(md).toContain("--engine rivet");
    expect(md).toContain("rivetdev/engine:9.9.9");
    expect(md).toContain(noisyRuleText());
  });

  test("a loss row where sproutd is worse, and not where it is not", () => {
    const page = buildPage([fixture()]);
    const loss = page.losses.find((l) => l.id === "cpu:fib27:p50" && l.against === "workerd");
    expect(loss).toBeDefined();
    expect(loss!.sproutd).toContain("11");
    expect(loss!.other).toContain("2");
    expect(page.losses.find((l) => l.id === "cpu:sieve:p50")).toBeUndefined();
    expect(page.markdown).toContain("## Where sproutd loses");
    expect(page.markdown).toContain("| CPU fib27 p50 ms |");
    // apps kept: sproutd 100, workerd 200
    const apps = page.losses.find((l) => l.id.startsWith("apps:") && l.against === "workerd");
    expect(apps).toBeDefined();
    expect(apps!.sproutd).toContain("100 kept (3/3)");
    expect(apps!.sproutd).toContain("next 150 is 0/3");
    expect(apps!.other).toContain("200 kept (3/3)");
    // a short soak is a harness check, even when the slope is worse
    expect(page.losses.find((l) => l.id.startsWith("soak:"))).toBeUndefined();
    expect(page.markdown).toContain("It is a harness check and gives no result");
  });

  test("a wide spread is marked noisy, in the table and on the loss row", () => {
    const page = buildPage([fixture()]);
    const noisy = page.metrics.find((m) => m.id === "noisy:p50");
    const cell = noisy?.cells.find((c) => c.engine === "sproutd");
    expect(cell?.stat.noisy).toBe(true);
    expect(cell?.stat.n).toBe(3);
    expect(cell?.text).toContain("noisy");
    expect(page.markdown).toContain(cell!.text);
    const loss = page.losses.find((l) => l.id === "noisy:p50");
    expect(loss?.noisy).toBe(true);
    expect(loss?.sproutd).toContain("noisy");
    // workerd's 0.4–0.5 on a 0.4 median is the threshold, not over it
    expect(noisy?.cells.find((c) => c.engine === "workerd")?.stat.noisy).toBe(false);
  });

  test("a missing engine is not a column and not a loss", () => {
    const page = buildPage([fixture({ workerd: false, rivet: false })]);
    expect(page.engines).toEqual(["sproutd"]);
    expect(page.losses).toEqual([]);
    expect(page.markdown).toContain("workerd: no rows in this directory.");
    expect(page.markdown).toContain("rivet: no rows in this directory.");
    const cpu = page.markdown.split("## CPU-heavy code")[1]!.split("## ")[0]!;
    expect(cpu).toContain("| metric | sproutd |");
    expect(cpu).not.toContain("workerd");
    expect(cpu).not.toContain("rivet");
    expect(page.markdown).toContain("None. No compared metric");
  });

  test("Rivet is a column where it ran, and an actor start is not a loss", () => {
    const page = buildPage([fixture()]);
    expect(page.engines).toContain("rivet");
    const load = page.markdown.split("## One hot app")[1]!.split("## ")[0]!;
    expect(load).toContain("| metric | sproutd | workerd | rivet |");
    expect(page.losses.find((l) => l.id === "load:hello:p99" && l.against === "rivet")).toBeDefined();
    expect(page.losses.find((l) => l.against === "rivet" && l.id.startsWith("cold:"))).toBeUndefined();
    expect(page.markdown).toContain(LABELS.rivetCold);
    expect(page.markdown).toContain(LABELS.rivetUnit);
    const cold = page.markdown.split("## Cold start")[1]!.split("## ")[0]!;
    expect(cold).toContain("rivet");
    expect(cold).toContain("not in the loss list");
  });

  test("an open-loop ramp's stop note is each engine's own, not both engines' rows", () => {
    const dir = fixture({ rivet: false });
    const step = (engine: string, frac: number, extra = {}) =>
      ({ kind: "ramp", engine, route: "heavy", mode: "open", trial: 0, stepSecs: 15, conns: 64, frac, rate: frac * 1000, rps: frac * 1000, p99: 2, ...extra });
    jsonl(dir, "ramp", [
      step("sproutd", 0.5),
      step("sproutd", 1.1, { stop: "p99 over 100 ms" }),
      step("workerd", 0.5),
      step("workerd", 1.1, { stop: "errors over 1%" }),
    ]);
    const page = buildPage([dir]);
    const at = (frac: string, what: string) => page.metrics.find((m) => m.id === `ramp:heavy:open:f${frac}:${what}`)!;
    for (const what of ["rps", "p99"]) {
      const m = at("1.1", what);
      const sproutd = m.cells.find((c) => c.engine === "sproutd")!.text;
      const workerd = m.cells.find((c) => c.engine === "workerd")!.text;
      expect(sproutd).toContain("stopped: p99 over 100 ms");
      expect(sproutd).not.toContain("errors over 1%");
      expect(workerd).toContain("stopped: errors over 1%");
      expect(workerd).not.toContain("p99 over 100 ms");
      // A step where neither engine stopped has no note in either cell.
      for (const c of at("0.5", what).cells) expect(c.text).not.toContain("stopped");
    }
    expect(at("1.1", "p99").caveat).toBe("sproutd: stopped: p99 over 100 ms; workerd: stopped: errors over 1%");
  });

  test("fairness labels, and no measured-over-allocated ratio", () => {
    const md = buildPage([fixture()]).markdown;
    expect(md).toContain(LABELS.wake);
    expect(md).toContain(LABELS.bare);
    expect(md).toContain(LABELS.notMeasured);
    expect(md).toContain(LABELS.rule);
    expect(md).toContain(LABELS.noRatio);
    expect(md).toContain("versions-keep 10");
    expect(md.indexOf("## Where sproutd loses")).toBeLessThan(md.indexOf("## Apps awake per box"));
    expect(md.indexOf("## Apps awake per box")).toBeLessThan(md.indexOf("## CPU-heavy code"));
    expect(md).not.toContain("charged per app");
    expect(md).not.toContain("per app KiB");
    for (const w of BANNED) expect(md.toLowerCase()).not.toContain(w);
  });

  test("a second results directory adds Rivet without being the page's home", () => {
    const sprout = fixture({ rivet: false });
    const rivet = mkdtempSync(join(tmpdir(), "ds-bench-page-rivet-"));
    writeFileSync(join(rivet, "run.json"), JSON.stringify(manifest({ profile: "smoke" })) + "\n");
    jsonl(rivet, "load", [0, 1, 2].map((trial) => ({ kind: "load", engine: "rivet", route: "hello", trial, round: 0, conns: 32, secs: 10, serverCpus: "2", rps: 400, p50: 1, p99: 4, bad: 0, errors: 0, bodyAfter: true, unit: "actor instance" })));
    const page = buildPage([sprout, rivet]);
    expect(page.outPath).toBe(join(sprout, "BENCHMARKS.md"));
    expect(page.engines).toContain("rivet");
    expect(page.markdown).toContain(rivet);
    const written = writePage([sprout, rivet]);
    expect(written).toBe(join(sprout, "BENCHMARKS.md"));
    expect(existsSync(join(rivet, "BENCHMARKS.md"))).toBe(false);
  });

  test("a parent directory with results/ inside is the results directory", () => {
    const parent = mkdtempSync(join(tmpdir(), "ds-bench-page-parent-"));
    const results = join(parent, "results");
    mkdirSync(results);
    writeFileSync(join(results, "run.json"), JSON.stringify(manifest({ pins: { ...manifest().pins, serverType: "from-nested" } })) + "\n");
    jsonl(results, "cpu", [{ kind: "cpu", engine: "sproutd", trial: 0, case: "fib27", p50: 3, warmup: 1, requests: 2 }]);
    const page = buildPage([parent]);
    expect(page.outPath).toBe(join(results, "BENCHMARKS.md"));
    expect(page.markdown).toContain("from-nested");
  });
});
