import { expect, test } from "bun:test";
import { DEFAULT_TRIALS, SCHEMA_VERSION, parseTrials, sha256File, sha256Text, startClock, timed } from "../schema.ts";

test("schema version is 2 and profiles keep their default trial counts", () => {
  expect(SCHEMA_VERSION).toBe(2);
  expect(DEFAULT_TRIALS).toEqual({ full: 3, smoke: 1 });
  expect(parseTrials("full")).toBe(3);
  expect(parseTrials("smoke")).toBe(1);
  expect(parseTrials("full", "")).toBe(3);
});

test("--trials accepts more than three repeats and rejects bad values", () => {
  expect(parseTrials("full", "5")).toBe(5);
  expect(parseTrials("smoke", 7)).toBe(7);
  expect(parseTrials("full", "1")).toBe(1);
  for (const bad of ["0", "-1", "2.5", "abc", "100"]) expect(() => parseTrials("full", bad)).toThrow("--trials");
  expect(() => parseTrials("tiny")).toThrow("--profile");
});

test("sha256 helpers and clocks give stable values", () => {
  expect(sha256Text("hello")).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  const self = import.meta.path;
  expect(sha256File(self)).toMatch(/^[0-9a-f]{64}$/);
  const c = startClock();
  const t = timed(c.startedAt, c.startedAtMs);
  expect(t.startedAt).toBe(c.startedAt);
  expect(Number.isFinite(t.durationMs)).toBe(true);
  expect(t.durationMs).toBeGreaterThanOrEqual(0);
});
