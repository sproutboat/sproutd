import { expect, test } from "bun:test";
import { BALLAST_APP, BURN_PREFIX, ballastPath, burnerCounts, neighbourApps, neighbourConfigs, stats } from "../noisy-wide.ts";

const programs = { hello: { index: 0 }, fib27: { index: 1 }, ballast: { index: 2 } };

test("configurations are the CPU ladder, then one memory-pressure app", () => {
  expect(neighbourConfigs([1, 4, 8], 96).map((x) => x.label)).toEqual(["cpu-1", "cpu-4", "cpu-8", "mem-1"]);
  expect(neighbourConfigs([1], 96)[1]).toEqual({ kind: "memory", ballastMib: 96, label: "mem-1" });
  expect(() => neighbourConfigs([], 96)).toThrow();
  expect(() => neighbourConfigs([1], 0)).toThrow();
  expect(() => neighbourConfigs([1], 2.5)).toThrow();
});

test("--burners follows the ladder rules", () => {
  expect(burnerCounts("1,4,8")).toEqual([1, 4, 8]);
  expect(() => burnerCounts("")).toThrow();
  expect(() => burnerCounts("4,1")).toThrow();
  expect(() => burnerCounts("1,1")).toThrow();
  expect(() => burnerCounts("1,x")).toThrow();
});

test("N CPU neighbours are N apps running the same burner, each with its own name", () => {
  const c = neighbourApps({ kind: "cpu", burners: 4, label: "cpu-4" }, programs);
  expect(c.hot).toEqual([`${BURN_PREFIX}1`, `${BURN_PREFIX}2`, `${BURN_PREFIX}3`, `${BURN_PREFIX}4`]);
  expect(c.apps.map(([n]) => n)).toEqual(["hello", `${BURN_PREFIX}1`, `${BURN_PREFIX}2`, `${BURN_PREFIX}3`, `${BURN_PREFIX}4`]);
  expect(c.apps.every(([, p]) => p === programs.fib27 || p === programs.hello)).toBe(true);
  expect(c.ballast).toBeNull();
});

test("the memory configuration starts hello and the ballast, and asks the ballast for its MiB", () => {
  const c = neighbourApps({ kind: "memory", ballastMib: 96, label: "mem-1" }, programs);
  expect(c.apps).toEqual([
    ["hello", programs.hello],
    [BALLAST_APP, programs.ballast],
  ]);
  expect(c.hot).toEqual([]);
  expect(c.ballast).toBe(BALLAST_APP);
  expect(ballastPath(96)).toBe("/proof?x=96");
});

test("the row's latency stats are n, p50, p95, p99 and max", () => {
  expect(stats([1, 2, 3, 4])).toEqual({ n: 4, p50: 2, p95: 4, p99: 4, max: 4 });
  expect(stats([5])).toEqual({ n: 1, p50: 5, p95: 5, p99: 5, max: 5 });
  const empty = stats([]);
  expect(empty.n).toBe(0);
  expect(Number.isNaN(empty.p50)).toBe(true);
});
