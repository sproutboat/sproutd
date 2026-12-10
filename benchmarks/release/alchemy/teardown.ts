// The one teardown rule that must not be wrong: a box whose harness ran is never deleted before its results are on this
// disk. `up.ts` reads the two markers the stack's Action writes and asks this; the module is pure so the rule is tested
// without a token, a box or a clock.

export interface TeardownMarkers {
  /** Written by the Action right before it launches the harness. */
  readonly harnessStarted: boolean;
  /** Written only after the results tar was unpacked locally. */
  readonly resultsCopied: boolean;
}

export interface TeardownDecision {
  readonly destroy: boolean;
  readonly reason: string;
}

export const decideTeardown = ({ harnessStarted, resultsCopied }: TeardownMarkers): TeardownDecision => {
  if (!harnessStarted)
    return { destroy: true, reason: "the harness never started, so there are no results to lose: deleting the box" };
  if (resultsCopied) return { destroy: true, reason: "the results are on disk: deleting the box" };
  return {
    destroy: false,
    reason: "the harness started but its results were not copied: keeping the box and the Alchemy state",
  };
};
