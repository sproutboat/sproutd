// S7: the apps-per-box ladder over the survey app set, at more than one memory cap.
//
// The synthetic ladders start near a measured count and step by 50 (1,536M) or 100 (3,072M); a survey set has 66 apps, so its
// ladder starts at the whole set and steps down, per cap, with no count assumed: the engines' per-app footprint decides where it
// stops, and the row that fails is kept with its score. The caps are the two the synthetic ladders use plus a small one, so
// "apps per box" is a row for real apps at 768M, 1.5G and 3G rather than only for the synthetic corpus.
//
// The step is five by default; `--survey-step N` on run.ts overrides it, which a verification run (a few heavy apps, not 66)
// needs to have more than one step below the whole set. Pure and unit-tested in test/ladders.test.ts.

/** One ladder step: the cap, the step, and each engine's first count (the whole set). */
export type Ladder = { cap: string; step: number; start: Record<string, number> };

/** The caps a survey run measures: the small one the smoke profile already compiles with, then the synthetic pair. */
export const SURVEY_CAPS = ["768M", "1536M", "3072M"] as const;

const positiveInt = (n: number, what: string) => {
  if (!Number.isInteger(n) || n < 1) throw new Error(`${what} must be a positive integer, not ${JSON.stringify(n)}`);
  return n;
};

/** One ladder per cap, every engine starting at the whole set. Throws on a step that cannot move the ladder. */
export function surveyLadders(
  available: number,
  opts: { caps?: readonly string[]; step?: number; engines?: readonly string[] } = {},
): Ladder[] {
  const count = positiveInt(available, "apps available");
  const step = positiveInt(opts.step ?? 5, "the survey ladder step");
  const caps = opts.caps ?? SURVEY_CAPS;
  const engines = opts.engines ?? ["sproutd", "workerd"];
  if (!caps.length) throw new Error("no cap to measure");
  if (new Set(caps).size !== caps.length) throw new Error(`duplicate cap in ${caps.join(",")}`);
  return caps.map((cap) => ({
    cap,
    step,
    // A set smaller than the step still gets one step down (to 1), so a verification run is not a single count.
    start: Object.fromEntries(engines.map((e) => [e, count])),
  }));
}

/**
 * The memory stage's sizes for a set smaller than the synthetic counts (1, 100, 1,000): 1, a quarter, a half and the whole
 * set, deduplicated and in range. The whole set is the row that decides "all apps awake at 4G", which the ladder then takes
 * under a cap.
 */
export function surveyMemCounts(available: number): number[] {
  const count = positiveInt(available, "apps available");
  return [...new Set([1, Math.round(count / 4), Math.round(count / 2), count])]
    .filter((n) => n >= 1 && n <= count)
    .sort((a, b) => a - b);
}

/** The stage name of a ladder file: the cap is in the name, so each cap resumes on its own. */
export const ladderStage = (cap: string, versionsKeep0 = false) => `ladder-${cap}${versionsKeep0 ? "-vk0" : ""}`;
