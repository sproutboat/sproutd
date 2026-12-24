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

// The shapes the 2026.12.23 kit's scan reports (one sample each): a real write comes as g_NAME plus its g__gsync_NAME twin; a runtime
// variable that the app's use of a name switched on (an Effect Worker reading globalThis.scheduler) comes as g_NAME_ID with no twin.
const CHANGED = ["commonFunctions", "commonFunctionCount", "commonGlobals", "commonBases", "commonUnits", "initializer", "staticRanges"];

test("a real write is named once, as the property the app wrote, not as the compiler's globals", () => {
  const hints = abiHints({ changed: ["commonGlobals"], changedGlobals: ["g__gsync_sbProbe", "g_sbProbe"] });
  expect(hints).toHaveLength(1);
  expect(hints[0]).toContain("the app writes globalThis.sbProbe:");
  expect(hints[0]).toContain("let sbProbe = ...");
  expect(hints[0]).not.toContain("g_sbProbe");
  expect(hints[0]).not.toContain("gsync");
});

test("a runtime variable the app's use of a name switched on is not called a globalThis write", () => {
  const hints = abiHints({ changed: CHANGED, changedUnits: ["node_internal_encoding", "node_timers_promises"], changedGlobals: ["g_scheduler_mkevsjn"] });
  expect(hints).toHaveLength(1);
  expect(hints[0]).toContain("the app uses the name scheduler");
  expect(hints[0]).toContain("g_scheduler_mkevsjn");
  expect(hints[0]).toContain("does not write to globalThis");
  expect(hints[0]).toContain("sproutd bug");
  expect(hints.join(" ")).not.toContain("the app writes");
  expect(hints.join(" ")).not.toContain("module-level variable");
  expect(hints.join(" ")).not.toContain("encodeInto");
});

test("a write and a switched-on name together are each named", () => {
  const hints = abiHints({ changed: CHANGED, changedGlobals: ["g_scheduler_mkevsjn", "g__gsync_sbProbe", "g_sbProbe"] });
  expect(hints).toHaveLength(2);
  expect(hints[0]).toContain("the app writes globalThis.sbProbe:");
  expect(hints[1]).toContain("the app uses the name scheduler");
});

test("a switched-on global of another shape is printed as the scan reported it", () => {
  const hints = abiHints({ changed: ["commonGlobals"], changedGlobals: ["g_X"] });
  expect(hints[0]).toContain("the app uses a name, which");
  expect(hints[0]).toContain("g_X");
});

test("without a global change the unit speaks for itself", () => {
  const hints = abiHints({ changed: ["commonBases", "commonUnits", "staticRanges"], changedUnits: ["node_internal_encoding"] });
  expect(hints).toHaveLength(1);
  expect(hints[0]).toContain("node_internal_encoding:");
  expect(hints[0]).toContain("TextEncoder.encodeInto()");
  expect(abiHints({ changed: ["commonUnits"], changedUnits: ["node_assert"] })).toEqual([]);
  expect(abiHints({})).toEqual([]);
});
