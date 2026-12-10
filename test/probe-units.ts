#!/usr/bin/env bun
/**
 * What the shared-prefix probes of test/corpus/analysis-probes.json are rejected for (the qualification run runs this on the scan's
 * results.json after the probe counts match):
 *
 *   bun test/probe-units.ts RESULTS.json
 *
 * A program that links builtins the shared template does not must never be loaded against the template: admission has to say
 * `abi_rejected` and name the unit that moved. Since Porffor alpha 26 a unit's string literals reuse the builtins unit's copy, so a
 * builtin only one app links shifts the globals and builtins units' bytes (toolchain P14). The template's anchor references every
 * public builtin, so the probes reach the shift through node:* modules, the one way an app can link more than the template does.
 *   20009: node:fs moves the globals unit (node_internal_globals)
 *   20010: node:module moves the builtins unit (porf_builtins.c)
 *   20011: node:ffi is refused outright by the compiler (SB_INPUT_REFUSED, series patch 0025); a generation without that patch only rejects it by ABI.
 * Exit 0 when every expectation holds, 1 with the failures listed.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

type Row = { id: number; status: string; changedUnits?: string[]; reason?: string; command?: string[] };
const resultsPath = process.argv[2] ?? "";
const results = JSON.parse(readFileSync(resultsPath, "utf8")).results as Row[];
const failures: string[] = [];
const row = (id: number) => results.find((r) => r.id === id);

for (const [id, unit] of [
  [20009, "node_internal_globals"],
  [20010, "porf_builtins.c"],
] as const) {
  const r = row(id);
  if (!r) failures.push(`${id}: no result`);
  else if (r.status !== "abi_rejected") failures.push(`${id}: ${r.status}, expected abi_rejected (an app whose builtins shift the shared prefix must not be admitted)`);
  else if (!r.changedUnits?.includes(unit)) failures.push(`${id}: abi_rejected but changedUnits lacks ${unit}: ${r.changedUnits?.slice(0, 6).join(",")}`);
}
const ffi = row(20011);
if (!ffi) failures.push("20011: no result");
else if (ffi.status === "admitted") failures.push("20011: node:ffi was admitted");
else if (ffi.status !== "compile_failed") failures.push(`20011: ${ffi.status}, expected compile_failed with SB_INPUT_REFUSED (the compiler refuses node:ffi in app code)`);
else {
  // A cached scan row keeps no compile.log: run the row's own compile command again and read what it says.
  const log = join(dirname(resultsPath), `app-${ffi.id}`, "compile.log");
  let said = existsSync(log) && readFileSync(log, "utf8").includes("SB_INPUT_REFUSED");
  if (!said && ffi.command) {
    const run = Bun.spawnSync(ffi.command, { stdout: "pipe", stderr: "pipe" });
    said = run.exitCode !== 0 && (run.stdout.toString() + run.stderr.toString()).includes("SB_INPUT_REFUSED");
  }
  if (!said) failures.push("20011: compile_failed, but not with SB_INPUT_REFUSED");
}

for (const f of failures) console.error("FAIL " + f);
console.log(failures.length === 0 ? "shared-prefix probes: 3/3" : `shared-prefix probes: ${3 - failures.length}/3`);
process.exit(failures.length === 0 ? 0 : 1);
