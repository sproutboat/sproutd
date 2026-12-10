import { describe, expect, test } from "bun:test";
import { decideTeardown } from "../teardown.ts";

describe("decideTeardown", () => {
  test("a run that never reached the harness is deleted", () => {
    const decision = decideTeardown({ harnessStarted: false, resultsCopied: false });
    expect(decision.destroy).toBe(true);
    expect(decision.reason).toContain("never started");
  });

  test("a run whose results are on disk is deleted", () => {
    expect(decideTeardown({ harnessStarted: true, resultsCopied: true }).destroy).toBe(true);
  });

  test("a harness that started without a verified copy keeps the box and the state", () => {
    const decision = decideTeardown({ harnessStarted: true, resultsCopied: false });
    expect(decision.destroy).toBe(false);
    // The operator-facing line says why this expensive box is still up and where its state is.
    expect(decision.reason).toContain("keeping the box");
    expect(decision.reason).toContain("state");
  });

  test("markers that disagree in the other direction still destroy", () => {
    // `.results-copied` without `.harness-started` cannot happen, but if it did the results are safe either way.
    expect(decideTeardown({ harnessStarted: false, resultsCopied: true }).destroy).toBe(true);
  });
});
