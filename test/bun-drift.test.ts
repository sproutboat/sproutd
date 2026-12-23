import { describe, expect, test } from "bun:test";
import { compareText, escapeMap, polyfillAllowance } from "./bun-drift-compare";

const escape = (s: string) => s.replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// A polyfill with a non-ASCII character before the second function: the offsets after it move by 5 when it is escaped.
const plain = "var a = function(){};\nvar s = '甲';\nvar b = function(){};\n";
const escaped = escape(plain);
const at = (text: string, needle: string) => text.indexOf(needle);
const output = (first: number, second: number) =>
  `jsval p_intl__anonymous_${first}(void);\njsval p_intl__anonymous_${second}(void);\njsval tfunc_cache_${second} = 0;\nint x = 42;\n`;

describe("escapeMap", () => {
  test("maps plain offsets through the escapes", () => {
    const map = escapeMap(plain, escaped)!;
    expect(map).toHaveLength(plain.length + 1);
    expect(map[at(plain, "var b")]).toBe(at(escaped, "var b"));
    expect(map[at(plain, "var b")]! - at(plain, "var b")).toBe(5);
  });
  test("refuses any other change", () => {
    expect(escapeMap(plain, escaped.replace("var b", "var c"))).toBeUndefined();
    expect(escapeMap(plain, escaped.replace("\\u7532", "\\u7533"))).toBeUndefined();
    expect(escapeMap(plain, `${escaped} `)).toBeUndefined();
  });
});

describe("polyfillAllowance", () => {
  test("identical texts allow nothing", () => {
    expect(polyfillAllowance({ "intl.js": plain }, { "intl.js": plain })).toEqual({ allowance: { kind: "identical" } });
  });
  test("an escaped pinned text is the known difference", () => {
    const r = polyfillAllowance({ "intl.js": escaped, "tz.js": "x" }, { "intl.js": plain, "tz.js": "x" });
    expect("allowance" in r && r.allowance.kind === "escaped" && r.allowance.escapedSide).toBe("pinned");
  });
  test("an escaped newest text is the same difference the other way", () => {
    const r = polyfillAllowance({ "intl.js": plain }, { "intl.js": escaped });
    expect("allowance" in r && r.allowance.kind === "escaped" && r.allowance.escapedSide).toBe("newest");
  });
  test("refuses another difference in intl.js, a difference in another polyfill, or another file set", () => {
    expect(polyfillAllowance({ "intl.js": plain }, { "intl.js": `${plain};` })).toHaveProperty("error");
    expect(polyfillAllowance({ "intl.js": plain, "tz.js": "a" }, { "intl.js": plain, "tz.js": "b" })).toHaveProperty("error");
    expect(polyfillAllowance({ "intl.js": plain, "tz.js": "a" }, { "intl.js": plain })).toHaveProperty("error");
  });
});

describe("compareText", () => {
  const r = polyfillAllowance({ "intl.js": escaped }, { "intl.js": plain });
  if (!("allowance" in r)) throw new Error("no allowance");
  const { allowance } = r;
  const pinned = output(at(escaped, "function"), at(escaped, "var b") + 8);
  const newest = output(at(plain, "function"), at(plain, "var b") + 8);

  test("offset names that are the same polyfill offset pass", () => {
    expect(pinned).not.toBe(newest);
    expect(compareText(pinned, newest, allowance)).toEqual({ ok: true, allowed: 2 });
  });
  test("an offset name one off its mapped offset is refused", () => {
    const off = output(at(plain, "function"), at(plain, "var b") + 9);
    expect(compareText(pinned, off, allowance).ok).toBe(false);
  });
  test("a differing number under another name is refused", () => {
    expect(compareText(pinned, newest.replace("x = 42", "x = 43"), allowance).ok).toBe(false);
  });
  test("a changed byte is refused", () => {
    expect(compareText(pinned, newest.replace("int x", "int y"), allowance).ok).toBe(false);
  });
  test("with identical polyfills, any difference is refused", () => {
    expect(compareText(pinned, newest, { kind: "identical" }).ok).toBe(false);
    expect(compareText(pinned, pinned, { kind: "identical" })).toEqual({ ok: true, allowed: 0 });
  });
});
