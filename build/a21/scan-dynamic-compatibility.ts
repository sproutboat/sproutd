// Alpha 21 line admission: compile independent programs against the generation's frozen ABI (the TypeScript port of
// scan-dynamic-compatibility.py; the code is @sproutboat/toolchain's a21/compile, vendored).
//
//   bun build/a21/scan-dynamic-compatibility.ts GENERATION SPECS.json [--slim] [--jobs N] [--no-cache]
//       [--fail-fast [--allow-rejected ID,ID]] [--stop-file PATH] [--work DIR]
//
// A spec has either a handler `body` (inserted into the template app) or `generated`, the path (relative to the spec file) of a real
// project's standalone-build source. --jobs: programs compiled at once (default 4; each compile is itself multi-threaded). --slim: keep
// only what packing needs. Results are cached per generation, program source and compile flags in $SPROUTD_CACHE/admission/KEY/;
// every entry is manifest-checked, so corrupt, tampered or foreign-generation entries are misses, and the directory can be copied
// to seed other workers safely. --no-cache compiles everything again. --fail-fast: stop at the first program that is not admitted
// (unless its id is in --allow-rejected), skip the rest and exit 3. --stop-file: once PATH exists, skip the remaining programs and
// exit 3. --work: where the scan's tree goes (default out/). The compiler runs on the Bun that SPROUTD_BUN names, else the one on
// PATH. Prints one JSON line per program and a last line {output, summary}.
import { cpus, homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { ROOT } from "../deps";
import { pythonJson, scanPrograms, type ScanSpec } from "../../vendor/toolchain/a21/compile/index";

const args = process.argv.slice(2);
const option = (name: string, fallback?: string): string | undefined => {
  const at = args.indexOf(name);
  return at < 0 ? fallback : args[at + 1];
};
const [generationArg, specsArg] = args;
if (!generationArg || !specsArg || generationArg.startsWith("--") || specsArg.startsWith("--")) {
  console.error("usage: bun build/a21/scan-dynamic-compatibility.ts GENERATION SPECS.json [--slim] [--jobs N] [--no-cache] [--fail-fast [--allow-rejected ID,ID]] [--stop-file PATH] [--work DIR]");
  process.exit(2);
}
const specFile = resolve(specsArg);
const specs: ScanSpec[] = JSON.parse(readFileSync(specFile, "utf8"));
for (const spec of specs) if (spec.generated !== undefined) spec.generated = resolve(dirname(specFile), spec.generated);
const jobs = Number(option("--jobs", String(Math.min(4, cpus().length || 1))));
const timeoutEnv = Number(process.env.SPROUTD_COMPAT_TIMEOUT_S);
const ramEnv = process.env.SPROUTD_COMPILE_RAM_MB ?? "";
const work = resolve(option("--work", join(ROOT, "out"))!);
mkdirSync(work, { recursive: true });
const outDir = join(work, `compatibility-proof-${Date.now()}-${process.pid}`);
const { summary } = await scanPrograms({
  frozen: resolve(generationArg),
  specs,
  outDir,
  bun: process.env.SPROUTD_BUN || "bun",
  jobs,
  slim: args.includes("--slim"),
  useCache: !args.includes("--no-cache"),
  cacheRoot: process.env.SPROUTD_CACHE || join(homedir(), ".cache/sproutd"),
  failFast: args.includes("--fail-fast"),
  allowRejected: new Set((option("--allow-rejected", "") ?? "").split(",").filter(Boolean).map(Number)),
  stopFile: option("--stop-file"),
  timeoutSeconds: timeoutEnv > 0 ? timeoutEnv : 30 * Math.max(1, jobs),
  compileRamMb: /^\d+$/.test(ramEnv) ? Number(ramEnv) : undefined,
  environment: process.env,
  onRow: ({ command: _command, ...row }) => console.log(pythonJson({ ...row })),
});
console.log(pythonJson({ output: outDir, summary: { ...summary } }));
process.exit(summary.status === "failed_fast" ? 3 : 0);
