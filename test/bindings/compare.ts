#!/usr/bin/env bun
/**
 * Score a binding conformance answer against its reference (gate 3).
 *
 *   bun test/bindings/compare.ts REFERENCE.json ANSWER.json [RESULT.json]
 *
 * ANSWER is what GET / returned ({case: tagged string}). A case passes when the strings are
 * equal; a throw that matches by error name and D1/KV/R2 code (the text before the first
 * colon of the message) but not by the rest of the message counts as `code`. Prints one line
 * per difference and a final JSON summary, also written to RESULT.json when given.
 */
import { readFileSync, writeFileSync } from "node:fs";

const [referencePath, answerPath, resultPath] = process.argv.slice(2);
if (!referencePath || !answerPath) {
  console.error("usage: bun test/bindings/compare.ts REFERENCE.json ANSWER.json [RESULT.json]");
  process.exit(2);
}
const ref = JSON.parse(readFileSync(referencePath, "utf8")) as { reference: string; cases: Record<string, string> };
const cases = ref.cases;
const got = JSON.parse(readFileSync(answerPath, "utf8")) as Record<string, string>;
const code = (v: string | null | undefined): [string, string] | null => {
  const m = /^THROWS (\w+): ([A-Z0-9_]+)/.exec(v ?? "");
  return m ? [m[1], m[2]] : null;
};
const same = (a: [string, string] | null, b: [string, string] | null) => !!a && !!b && a[0] === b[0] && a[1] === b[1];
const rows: { case: string; status: string; reference: string; sproutd: string | undefined }[] = [];
for (const [k, want] of Object.entries(cases)) {
  const have = got[k];
  const status = have === want ? "pass" : code(want) && same(code(want), code(have)) ? "code" : "fail";
  rows.push({ case: k, status, reference: want, sproutd: have });
  if (status !== "pass") console.log(`${status.toUpperCase()} ${k}\n     ref: ${want.slice(0, 220)}\n     got: ${(have ?? "(missing)").slice(0, 220)}`);
}
const summary = {
  reference: ref.reference,
  cases: rows.length,
  pass: rows.filter((r) => r.status === "pass").length,
  codeOnly: rows.filter((r) => r.status === "code").length,
  fail: rows.filter((r) => r.status === "fail").length,
};
console.log(JSON.stringify(summary));
if (resultPath) writeFileSync(resultPath, JSON.stringify({ ...summary, rows }, null, 2));
