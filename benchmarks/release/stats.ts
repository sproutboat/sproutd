// Repeat statistics for the release benchmark page.
//
// A published run repeats each stage (3 trials in the full profile). The page reports the median and the spread, and marks
// a result noisy when the trials disagree by more than a fixed fraction of the median. The threshold is a property of this
// file, not of a run: a shared cloud VM moves a few percent between trials (README, "Limits of this page"). A quarter of
// the median is wide enough that the median should not be read as a tight number, and tight enough that ordinary VM jitter
// is not flagged.
//
// The spread is the minimum and the maximum, and the interquartile range (nearest-rank, the same percentile as lib.pct).
// With the full profile's 3 trials those quartiles are the min and the max, so the range is the spread a reader can check
// against the cell. The noisy mark uses the relative range (max − min) / |median|, not the interquartile range: at n = 3
// they are the same, and the range is what the cell prints. A single outlier among 3 trials should show.
//
// A single trial has no spread to judge, so it is never marked noisy. A median of 0 makes a relative range undefined; any
// disagreement is then the whole result, and the mark is on.
import { median, pct, round } from "./lib.ts";

/** Relative range above which a repeated measurement is marked noisy. Strictly greater: 25% on the line is not noisy. */
export const NOISY_SPREAD = 0.25;

export type Stat = {
  n: number;
  median: number;
  mean: number;
  /** Sample standard deviation (n − 1 denominator). NaN with fewer than two repeats. */
  sd: number;
  /** sd / |median|; the same denominator as `spread`, so a noisy cell has a matching CV. NaN when undefined. */
  cv: number;
  min: number;
  max: number;
  q1: number;
  q3: number;
  iqr: number;
  /** (max − min) / |median|. NaN when the median is 0 or there are fewer than two repeats. */
  spread: number;
  noisy: boolean;
};

export const finite = (values: readonly number[]) => values.filter((v) => typeof v === "number" && Number.isFinite(v));

export function stat(values: readonly number[], noisySpread = NOISY_SPREAD): Stat {
  const s = finite(values);
  const n = s.length;
  if (!n)
    return {
      n: 0,
      median: NaN,
      mean: NaN,
      sd: NaN,
      cv: NaN,
      min: NaN,
      max: NaN,
      q1: NaN,
      q3: NaN,
      iqr: NaN,
      spread: NaN,
      noisy: false,
    };
  const med = median(s);
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const min = Math.min(...s);
  const max = Math.max(...s);
  const q1 = pct(s, 0.25);
  const q3 = pct(s, 0.75);
  const range = max - min;
  const variance = n > 1 ? s.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1) : NaN;
  const sd = Math.sqrt(variance);
  const spread = n < 2 || med === 0 ? NaN : range / Math.abs(med);
  const cv = n < 2 || med === 0 ? NaN : sd / Math.abs(med);
  const noisy = n >= 2 && (med === 0 ? range !== 0 : spread > noisySpread);
  return { n, median: med, mean, sd, cv, min, max, q1, q3, iqr: q3 - q1, spread, noisy };
}

/**
 * The cell the page prints. "12.6 (12.5–18.0, n=3, noisy)". One trial says so. An empty list is an em dash.
 * The interquartile range is printed only when it is narrower than the range (n > 3 and an outlier); at 3 trials it
 * would repeat the same numbers.
 */
export function formatStat(s: Stat, digits = 1): string {
  if (!s.n || !Number.isFinite(s.median)) return "–";
  const m = round(s.median, digits);
  if (s.n === 1) return `${m} (1 trial)`;
  const lo = round(s.min, digits);
  const hi = round(s.max, digits);
  const parts: string[] = [];
  if (lo !== hi) parts.push(`${lo}–${hi}`);
  const range = round(s.max - s.min, digits);
  const iqr = round(s.iqr, digits);
  if (s.n > 3 && Number.isFinite(s.iqr) && iqr !== 0 && iqr !== range) parts.push(`iqr ${iqr}`);
  parts.push(`n=${s.n}`);
  if (s.noisy) parts.push("noisy");
  return `${m} (${parts.join(", ")})`;
}

/** The rule, in the words the page prints, so the threshold cannot drift from NOISY_SPREAD. */
export function noisyRuleText(): string {
  const pctLabel = `${NOISY_SPREAD * 100}%`;
  return `A repeated result is noisy when (max − min) / |median| is above ${pctLabel}. A shared cloud VM moves a few percent between trials; a spread above ${pctLabel} of the median is wide enough that the median should not be read as a tight number. One repeat is never noisy. A median of 0 is noisy when the repeats are not all equal. The cell prints the minimum and the maximum. The interquartile range is computed with the same nearest-rank percentile as the harness and printed when it is narrower than that range. The structured stat also records the mean, the sample standard deviation and the coefficient of variation (sd / |median|).`;
}
