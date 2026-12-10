// build/admission-hints.ts: what an abi_rejected result is said to be caused by.
import { expect, test } from "bun:test";
import { abiHints } from "../build/admission-hints";

// The shape the scan reports for `globalThis.__n = 1` in an app: 46 shared units differ, one of them node_internal_encoding.
const GLOBAL_WRITE = {
  changed: ["commonGlobals", "commonBases", "commonUnits", "initializer", "staticRanges"],
  changedUnits: ["node_assert", "node_buffer", "node_internal_encoding", "shared-prelude"],
  changedGlobals: ["__n"],
};

test("a new property on globalThis is named, and the unit it drags along is not blamed on encodeInto", () => {
  const hints = abiHints(GLOBAL_WRITE);
  expect(hints).toHaveLength(1);
  expect(hints[0]).toContain("globalThis.__n");
  expect(hints[0]).toContain("module-level variable");
  expect(hints.join(" ")).not.toContain("encodeInto");
});

test("every written name is listed", () => {
  expect(abiHints({ ...GLOBAL_WRITE, changedGlobals: ["counter", "flag"] })[0]).toContain("globalThis.counter, globalThis.flag");
});

test("a scan that reports commonGlobals but no names (an older scanner, or a global the scan cannot name) still does not guess a unit", () => {
  const hints = abiHints({ changed: ["commonGlobals", "commonUnits"], changedUnits: ["node_internal_encoding"] });
  expect(hints).toHaveLength(1);
  expect(hints[0]).toContain("globalThis");
  expect(hints[0]).not.toContain("encodeInto");
});

test("without a global change the unit speaks for itself", () => {
  const hints = abiHints({ changed: ["commonBases", "commonUnits", "staticRanges"], changedUnits: ["node_internal_encoding"] });
  expect(hints).toHaveLength(1);
  expect(hints[0]).toContain("node_internal_encoding:");
  expect(hints[0]).toContain("TextEncoder.encodeInto()");
  expect(abiHints({ changed: ["commonUnits"], changedUnits: ["node_assert"] })).toEqual([]);
  expect(abiHints({})).toEqual([]);
});
