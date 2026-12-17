import { expect, test } from "bun:test";
import { NOISY_SPREAD, formatStat, noisyRuleText, stat } from "../stats.ts";

test("sample standard deviation and coefficient of variation beside the median", () => {
  const s = stat([1, 2, 3, 4, 100]);
  expect(s.mean).toBe(22);
  // sample variance of [1,2,3,4,100]: sum of squared deviations / 4
  expect(s.sd).toBeCloseTo(Math.sqrt((21 ** 2 + 20 ** 2 + 19 ** 2 + 18 ** 2 + 78 ** 2) / 4), 6);
  expect(s.cv).toBeCloseTo(s.sd / 3, 6);
  expect(stat([4]).mean).toBe(4);
  expect(stat([4]).sd).toBeNaN();
  expect(stat([4]).cv).toBeNaN();
  expect(stat([]).mean).toBeNaN();
});

test("median, range and interquartile range across repeats", () => {
  const s = stat([1, 2, 3, 4, 100]);
  expect(s.n).toBe(5);
  expect(s.median).toBe(3);
  expect(s.min).toBe(1);
  expect(s.max).toBe(100);
  // nearest-rank: q1 is the 2nd of 5, q3 the 4th
  expect(s.q1).toBe(2);
  expect(s.q3).toBe(4);
  expect(s.iqr).toBe(2);
  expect(s.spread).toBeCloseTo(99 / 3, 6);
  expect(s.noisy).toBe(true);
});

test("a spread of exactly the threshold is not noisy; just over it is", () => {
  // median 10, range 2.5 → 25%. The mark is strictly above the threshold.
  const on = stat([10, 10, 12.5]);
  expect(on.median).toBe(10);
  expect(on.spread).toBeCloseTo(NOISY_SPREAD, 6);
  expect(on.noisy).toBe(false);
  const over = stat([10, 10, 12.6]);
  expect(over.spread).toBeGreaterThan(NOISY_SPREAD);
  expect(over.noisy).toBe(true);
  // a few percent, what a shared VM does, is not noisy
  expect(stat([100, 102, 104]).noisy).toBe(false);
});

test("one repeat and an empty list are not noisy", () => {
  const one = stat([4]);
  expect(one.n).toBe(1);
  expect(one.noisy).toBe(false);
  expect(one.spread).toBeNaN();
  expect(formatStat(one, 1)).toBe("4 (1 trial)");
  const none = stat([]);
  expect(none.n).toBe(0);
  expect(none.noisy).toBe(false);
  expect(formatStat(none)).toBe("–");
});

test("a median of 0 is noisy only when the repeats disagree", () => {
  expect(stat([0, 0, 0]).noisy).toBe(false);
  expect(stat([0, 0, 1]).noisy).toBe(true);
  // median of [0, 0, 1] is 0, so the relative range is undefined
  expect(stat([0, 0, 1]).spread).toBeNaN();
});

test("the cell prints min–max, n, and the noisy mark; iqr only when it is narrower", () => {
  expect(formatStat(stat([10, 11, 12]), 0)).toBe("11 (10–12, n=3)");
  expect(formatStat(stat([5, 5, 5]), 0)).toBe("5 (n=3)");
  expect(formatStat(stat([1, 1, 3]), 0)).toBe("1 (1–3, n=3, noisy)");
  const wide = formatStat(stat([1, 2, 3, 4, 100]), 0);
  expect(wide).toContain("iqr 2");
  expect(wide).toContain("noisy");
  expect(wide).not.toContain("iqr 99");
});

test("the rule text is the threshold, not a second number", () => {
  expect(noisyRuleText()).toContain(`${NOISY_SPREAD * 100}%`);
  expect(noisyRuleText()).toContain("never noisy");
});
