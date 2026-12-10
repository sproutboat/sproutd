import { describe, expect, test } from "bun:test";
import {
  assertLabelSelector,
  appSelector,
  defaultSweepSelector,
  expiresAt,
  labelsFor,
  parseSweepArgs,
  runSelector,
} from "../labels.ts";

describe("label selectors", () => {
  test("accepts key=value pairs", () => {
    expect(assertLabelSelector("purpose=bench")).toBe("purpose=bench");
    expect(assertLabelSelector("app=sproutd-release-bench,run=20261207-120000")).toBe(
      "app=sproutd-release-bench,run=20261207-120000",
    );
  });

  test("rejects anything that would change the URL or match too much", () => {
    for (const bad of ["", "purpose", "=bench", "purpose=", "a=b c", "a=b,c", "a=b&all=true", "a=b/c", "a=b\nc"])
      expect(() => assertLabelSelector(bad)).toThrow();
  });

  test("one run's selector never matches another run", () => {
    expect(runSelector("20261207-120000")).toBe("app=sproutd-release-bench,purpose=bench,run=20261207-120000");
    expect(runSelector("a")).not.toContain("run=b");
    expect(() => runSelector("has space")).toThrow();
    expect(() => runSelector("a,b")).toThrow();
  });

  test("the app selector is every benchmark resource and the default sweep covers the app", () => {
    expect(appSelector()).toBe("app=sproutd-release-bench,purpose=bench");
    expect(defaultSweepSelector()).toBe("app=sproutd-release-bench");
  });
});

describe("labelsFor", () => {
  test("carries run, profile and the expiry stamp", () => {
    expect(labelsFor({ runId: "20261207-120000", profile: "smoke", expires: "20261207T140000Z" })).toEqual({
      app: "sproutd-release-bench",
      purpose: "bench",
      run: "20261207-120000",
      profile: "smoke",
      expires: "20261207T140000Z",
    });
  });

  test("refuses a run id or an expiry that is not a label value", () => {
    expect(() => labelsFor({ runId: "a/b", profile: "full", expires: "20261207T140000Z" })).toThrow();
    expect(() => labelsFor({ runId: "20261207-120000", profile: "full", expires: "2026-12-07T14:00:00.000Z" })).toThrow();
  });
});

describe("expiresAt", () => {
  test("timeout plus the setup/copy grace", () => {
    const now = Date.parse("2026-12-07T12:00:00.000Z");
    expect(expiresAt(now, 240)).toBe("20261207T170000Z");
    expect(expiresAt(now, 30)).toBe("20261207T133000Z");
    expect(expiresAt(now, 240, 0)).toBe("20261207T160000Z");
    expect(() => assertLabelSelector(`expires=${expiresAt(now, 240)}`)).not.toThrow();
  });
});

describe("parseSweepArgs", () => {
  test("defaults to listing the app and deleting nothing", () => {
    expect(parseSweepArgs([])).toEqual({ label: "app=sproutd-release-bench", yes: false });
  });

  test("takes a label and --yes/-y", () => {
    expect(parseSweepArgs(["--label", "run=20261207-120000", "--yes"])).toEqual({
      label: "run=20261207-120000",
      yes: true,
    });
    expect(parseSweepArgs(["-y"])).toEqual({ label: "app=sproutd-release-bench", yes: true });
  });

  test("refuses unknown arguments, a missing label value and an invalid selector", () => {
    expect(() => parseSweepArgs(["--all"])).toThrow(/unknown argument/);
    expect(() => parseSweepArgs(["--label"])).toThrow(/needs a value/);
    expect(() => parseSweepArgs(["--label", "purpose"])).toThrow(/invalid label selector/);
  });
});
