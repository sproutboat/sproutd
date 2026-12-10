import { expect, test } from "bun:test";
import { SURVEY_CAPS, ladderStage, surveyLadders, surveyMemCounts } from "../ladders.ts";

test("a survey ladder is one ladder per cap, starting at the whole set", () => {
  const l = surveyLadders(66);
  expect(l).toHaveLength(SURVEY_CAPS.length);
  expect(l.map((x) => x.cap)).toEqual(["768M", "1536M", "3072M"]);
  for (const x of l) {
    expect(x.step).toBe(5);
    expect(x.start).toEqual({ sproutd: 66, workerd: 66 });
  }
});

test("caps, step and engines can be overridden (a verification run is a few apps, not 66)", () => {
  const l = surveyLadders(8, { caps: ["512M", "1G"], step: 3, engines: ["sproutd"] });
  expect(l).toEqual([
    { cap: "512M", step: 3, start: { sproutd: 8 } },
    { cap: "1G", step: 3, start: { sproutd: 8 } },
  ]);
});

test("a ladder starts at a count it can actually walk down from", () => {
  expect(surveyLadders(1)[0]!.start.sproutd).toBe(1);
  expect(() => surveyLadders(0)).toThrow();
  expect(() => surveyLadders(3.5)).toThrow();
  expect(() => surveyLadders(66, { step: 0 })).toThrow();
  expect(() => surveyLadders(66, { step: 2.5 })).toThrow();
  expect(() => surveyLadders(66, { caps: [] })).toThrow();
  expect(() => surveyLadders(66, { caps: ["1G", "1G"] })).toThrow();
});

test("the memory stage takes sizes the set has, whole set last", () => {
  expect(surveyMemCounts(66)).toEqual([1, 17, 33, 66]);
  expect(surveyMemCounts(8)).toEqual([1, 2, 4, 8]);
  expect(surveyMemCounts(1)).toEqual([1]);
  expect(() => surveyMemCounts(0)).toThrow();
});

test("a ladder file is named per cap, and per versions-keep mode", () => {
  expect(ladderStage("768M")).toBe("ladder-768M");
  expect(ladderStage("3072M", true)).toBe("ladder-3072M-vk0");
});
