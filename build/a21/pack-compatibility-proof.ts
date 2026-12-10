// Alpha 21 line packing: turn each admitted app of a scan into its module source (app-N/c/app-module.c) against the frozen runtime,
// and lay the pack out as build/a21/build-dynamic-apps.ts reads it (the TypeScript port of pack-compatibility-proof.py; the code is
// @sproutboat/toolchain's a21/compile, vendored).
//
//   bun build/a21/pack-compatibility-proof.ts GENERATION SCAN_DIR [--resume] [--work DIR]
//
// --resume keeps the modules an interrupted run finished. --work: where the pack goes (default out/). Prints the pack directory.
// Apps pack one after the other: the old script's SB_PACK_JOBS and SB_PACK_CHECKS are gone (the function finder is exact, nothing to cross-check).
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT } from "../deps";
import { packAdmitted } from "../../vendor/toolchain/a21/compile/index";

const args = process.argv.slice(2);
const [generationArg, scanArg] = args;
if (!generationArg || !scanArg || generationArg.startsWith("--") || scanArg.startsWith("--")) {
  console.error("usage: bun build/a21/pack-compatibility-proof.ts GENERATION SCAN_DIR [--resume] [--work DIR]");
  process.exit(2);
}
const workAt = args.indexOf("--work");
const work = resolve(workAt < 0 ? join(ROOT, "out") : args[workAt + 1]!);
mkdirSync(work, { recursive: true });
console.log(
  packAdmitted({
    frozen: resolve(generationArg),
    scanDir: resolve(scanArg),
    outDir: join(work, `compatibility-native-${Date.now()}-${process.pid}`),
    full: true,
    resume: args.includes("--resume"),
  }),
);
