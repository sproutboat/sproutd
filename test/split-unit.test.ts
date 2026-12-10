// build/split-unit.ts on the shapes Porffor emits: a header, a static inline helper (alpha 25), functions, a PORF_ONCE initialiser.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitUnit } from "../build/split-unit";

const unit = (extra = "") => [
  `#include "porf.h"`,
  `extern jsval env;`,
  `PORF_CC jsval p_a_f0(jsval);`,
  `PORF_CC jsval p_a_f1(jsval);`,
  `static inline __attribute__((always_inline)) PORF_CC jsval p_builtins___ToString_g(jsval argument) {`,
  `  return p_builtins___ToString(argument);`,
  `}`,
  ``,
  ...[0, 1, 2, 3].flatMap((i) => [`PORF_CC jsval p_a_f${i}(jsval x) {`, `  return p_builtins___ToString_g(x);`, `}`, ``]),
  extra,
].join("\n");

function split(source: string, target = 40): string[] {
  const dir = mkdtempSync(join(tmpdir(), "split-unit-"));
  try {
    const file = join(dir, "worker.js.x.c");
    writeFileSync(file, source);
    return splitUnit(file, join(dir, "parts"), target).map((p) => readFileSync(p, "utf8"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a static inline helper is in every part, and each function in exactly one", () => {
  const parts = split(unit());
  expect(parts.length).toBeGreaterThan(1);
  for (const p of parts) expect(p.match(/p_builtins___ToString_g\(jsval argument\) \{/g)?.length).toBe(1);
  for (let i = 0; i < 4; i++) expect(parts.filter((p) => p.includes(`PORF_CC jsval p_a_f${i}(jsval x) {`)).length).toBe(1);
});

test("a prototype, a frame typedef and its _Static_assert between functions reach every part, once", () => {
  const mid = ["PORF_CC jsval p_a_late(jsval);", "typedef struct { jsval x; } porf_frame_p_a_f2;", "_Static_assert(sizeof(porf_frame_p_a_f2) <= 64u, \"frame\");"];
  const src = unit().replace("PORF_CC jsval p_a_f2(jsval x) {", mid.join("\n") + "\nPORF_CC jsval p_a_f2(jsval x) {");
  const parts = split(src);
  expect(parts.length).toBeGreaterThan(1);
  for (const p of parts) for (const l of mid) expect(p.split("\n").filter((x) => x === l).length).toBe(1);
});

test("what it cannot reproduce part by part throws, so the link falls back", () => {
  expect(() => split(unit().replace("static inline __attribute__((always_inline)) ", "static "))).toThrow(/not inline/);
  expect(() => split(unit().replace("PORF_CC jsval p_a_f2(jsval x) {", "static jsval counter = 0;\nPORF_CC jsval p_a_f2(jsval x) {"))).toThrow(/cannot be repeated/);
  expect(() => split(unit("int trailing_after_last_function = 1;"))).toThrow(/cannot be repeated|trailing/);
});
