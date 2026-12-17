import { expect, test } from "bun:test";
import { compareMetrics } from "../compare.ts";
import type { Metric } from "../page.ts";
import { stat } from "../stats.ts";

const metric = (id: string, lowerBetter: boolean, values: number[]): Metric => ({
  id,
  name: id,
  unit: "ms",
  lowerBetter,
  digits: 2,
  comparable: ["workerd"],
  cells: [{ engine: "sproutd", stat: stat(values), compared: stat(values).median, text: "" }],
});

test("a worse lower-is-better median above the threshold is a regression", () => {
  const cells = compareMetrics([metric("lat:p99", true, [10, 10, 10])], [metric("lat:p99", true, [12, 12, 12])], 5);
  expect(cells).toHaveLength(1);
  expect(cells[0]!.deltaPct).toBe(20);
  expect(cells[0]!.regression).toBe(true);
});

test("a lower median is an improvement and an inside-threshold move is not a regression", () => {
  const better = compareMetrics([metric("lat:p99", true, [10, 10, 10])], [metric("lat:p99", true, [8, 8, 8])], 5);
  expect(better[0]!.deltaPct).toBe(-20);
  expect(better[0]!.regression).toBe(false);
  const small = compareMetrics([metric("lat:p99", true, [100, 100, 100])], [metric("lat:p99", true, [103, 103, 103])], 5);
  expect(small[0]!.deltaPct).toBe(3);
  expect(small[0]!.regression).toBe(false);
});

test("higher-is-better metrics regress downward and noisy cells stay visible", () => {
  const cells = compareMetrics([metric("rps", false, [1000, 1000, 1000])], [metric("rps", false, [900, 900, 900])], 5);
  expect(cells[0]!.deltaPct).toBe(-10);
  expect(cells[0]!.regression).toBe(true);
  const noisy = compareMetrics([metric("rps", false, [1000, 1000, 1000])], [metric("rps", false, [500, 1000, 1100])], 5);
  expect(noisy[0]!.candidateNoisy).toBe(true);
  expect(noisy[0]!.regression).toBe(false);
});
