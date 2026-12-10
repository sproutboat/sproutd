// Would the Cloud's builder admit this app? The same check, on this machine, in seconds, with the reason:
//   bun build/admission-check.ts GENERATION PROJECT_DIR|GENERATED.js... [--json] [--no-cache]
//
// GENERATION is a built generation (`bun build/build.ts OUT` writes OUT/generation). Each input is what
// `sproutboat build --standalone --emit-only` writes (.sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js),
// or a project directory that has it. Only the first stage of compile-app runs: the app is compiled against the
// generation's frozen runtime and its common code is compared with the ABI. Nothing is linked (no Zig), so an app that
// the Cloud takes five minutes to build is judged in about ten seconds.
//
// Exit 0: every app admitted. 1: some app rejected (abi_rejected: which parts changed and which shared units
// compiled differently) or did not compile. 2: usage.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ROOT } from "./deps";
import { abiHints } from "./admission-hints";

const args = process.argv.slice(2);
const json = args.includes("--json"), noCache = args.includes("--no-cache");
const [generationArg, ...inputs] = args.filter((a) => !a.startsWith("--"));
if (!generationArg || inputs.length === 0) {
  console.error("usage: bun build/admission-check.ts GENERATION PROJECT_DIR|GENERATED.js... [--json] [--no-cache]");
  process.exit(2);
}
const generation = resolve(generationArg);
for (const f of ["manifest.json", "app-0/metadata.json"])
  if (!existsSync(join(generation, f))) { console.error(`${generation} is not a built generation (missing ${f})`); process.exit(2); }
const abi = (JSON.parse(readFileSync(join(generation, "manifest.json"), "utf8")).abi as string).slice(0, 8);

const GENERATED = ".sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js";
const files = inputs.map((input) => {
  let path = resolve(input);
  if (existsSync(path) && statSync(path).isDirectory()) path = join(path, GENERATED);
  if (!existsSync(path)) { console.error(`no generated source at ${path}: run \`sproutboat build --standalone --emit-only\` in the project first`); process.exit(2); }
  return path;
});

let code = 1;
mkdirSync(join(ROOT, "out"), { recursive: true });
const work = mkdtempSync(join(tmpdir(), "sb-admission-"));
try {
  const specs = join(work, "specs.json");
  writeFileSync(specs, JSON.stringify(files.map((generated, id) => ({ id, family: inputs[id]!, generated }))));
  const scanArgs = [process.execPath, join(ROOT, "build/a21/scan-dynamic-compatibility.ts"), generation, specs, ...(noCache ? ["--no-cache"] : [])];
  const run = Bun.spawnSync(scanArgs, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) { console.error(`the scan failed:\n${run.stderr.toString().slice(-2000)}`); process.exit(1); }
  const out = JSON.parse(run.stdout.toString().trim().split("\n").pop()!).output as string;
  try {
    const results = JSON.parse(readFileSync(join(out, "results.json"), "utf8")).results as Array<{ id: number; status: string; changed?: string[]; changedUnits?: string[]; changedGlobals?: string[]; reason?: string }>;
    const rows = results.sort((a, b) => a.id - b.id).map((row) => ({
      file: files[row.id]!, status: row.status, changed: row.changed ?? [], units: row.changedUnits ?? [], reason: row.reason,
      globals: row.changedGlobals ?? [], hints: abiHints(row),
      log: row.status === "compile_failed" ? join(out, `app-${row.id}/compile.log`) : undefined,
    }));
    if (json) console.log(JSON.stringify({ generation: abi, results: rows }, null, 2));
    else for (const r of rows) {
      console.log(`${r.file}\n  ${r.status === "admitted" ? `admitted by generation ${abi}` : `${r.status} by generation ${abi}`}`);
      if (r.status === "abi_rejected") {
        console.log(`  the app compiles shared runtime code differently in: ${r.changed.join(", ")}`);
        console.log(`  shared units that differ: ${r.units.length ? r.units.join(", ") : "none by name (the common functions or globals differ)"}`);
        for (const h of r.hints) console.log(`  -> ${h}`);
        console.log("  (bases and static ranges follow from the first differing unit; fix that one first)");
      } else if (r.status !== "admitted") console.log(`  ${r.reason ?? "see " + r.log}`);
    }
    code = rows.every((r) => r.status === "admitted") ? 0 : 1;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(code);
