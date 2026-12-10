// The link of one app module (both generation lines' build-dynamic-apps.ts).
//
// Default: one `zig cc -shared` over the app's C units and app-module.c, exactly as before.
//
// SPROUTD_LINK_SPLIT_KB=N (default 0, off): an app unit (worker.js.*.c, node_modules*.c) larger than 1.5 x N KB is split
// at function boundaries into parts of about N KB (build/split-unit.ts), each part is compiled with `-c` and the same
// flags, and the objects are linked. Same code, same flags; a big app's LLVM module is no longer one 9 MB translation
// unit (one app's link peak 734 MB to 221 MB at the same CPU, and parts compile in
// parallel on a box with cores). Cross-part inlining is lost (text +0.3%), so module bytes differ from the unsplit
// build's; behaviour does not (test/compile-levers-gate.ts runs both). Any failure of the split path falls back to
// the single command, with a note in the build's stderr file. SPROUTD_LINK_SPLIT_STRICT=1 (the build-lever gate sets it)
// makes a failure of the split path fail the link instead, so a split that quietly stopped working cannot pass as one.
// SPROUTD_LINK_JOBS=N (default 1): parts compiled at once.
import { appendFileSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { splitUnit } from "./split-unit";

export type LinkPlan = {
  /** The unsplit command, complete (sources and `-o`). Run as is unless the split applies. */
  single: string[];
  zig: string;
  /** Flags that shape the generated code (target, -O3, -fPIC, -s, -ffp-contract, visibility, -I bearssl/inc...). */
  cflags: string[];
  /** Flags for the final link only (-shared, -s, -Wl,...). */
  linkflags: string[];
  /** Absolute paths of the app's C units, and of app-module.c. */
  units: string[];
  appModule: string;
  /** Directory of those files (porf.h and sprout-app-abi.h are found there). */
  cDir: string;
  /** Empty directory for the parts, removed afterwards. */
  scratch: string;
  binary: string;
  stdoutFile: string;
  stderrFile: string;
};

async function run(command: string[], stdoutFile: string, stderrFile: string): Promise<void> {
  const p = Bun.spawn(command, { stdout: Bun.file(stdoutFile), stderr: Bun.file(stderrFile) });
  if ((await p.exited) !== 0) throw new Error(readFileSync(stderrFile, "utf8"));
}

/** Link one module; returns the commands that ran. */
export async function linkApp(plan: LinkPlan): Promise<string[][]> {
  const kb = Number(process.env.SPROUTD_LINK_SPLIT_KB || 0);
  const big = kb > 0 ? plan.units.filter((u) => statSync(u).size > kb * 1024 * 1.5) : [];
  if (big.length === 0) {
    await run(plan.single, plan.stdoutFile, plan.stderrFile);
    return [plan.single];
  }
  const jobs = Math.max(1, Number(process.env.SPROUTD_LINK_JOBS || 1));
  const commands: string[][] = [];
  try {
    const sources: string[] = [];
    let n = 0;
    for (const u of plan.units) sources.push(...(big.includes(u) ? splitUnit(u, join(plan.scratch, `u${n++}`), kb * 1024) : [u]));
    sources.push(plan.appModule);
    const objs = sources.map((_, k) => join(plan.scratch, `o${k}.o`));
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(jobs, sources.length) }, async () => {
      while (next < sources.length) {
        const k = next++;
        const cmd = [plan.zig, "cc", ...plan.cflags, "-I", plan.cDir, "-c", sources[k], "-o", objs[k]];
        commands.push(cmd);
        await run(cmd, plan.stdoutFile, plan.stderrFile);
      }
    }));
    const link = [plan.zig, "cc", ...plan.linkflags, ...objs, "-lm", "-o", plan.binary];
    commands.push(link);
    await run(link, plan.stdoutFile, plan.stderrFile);
    return commands;
  } catch (error) {
    if (process.env.SPROUTD_LINK_SPLIT_STRICT === "1") throw new Error(`split link failed (SPROUTD_LINK_SPLIT_STRICT=1, no fallback): ${String(error).slice(0, 1500)}`);
    appendFileSync(plan.stderrFile, `\nsplit link failed, building the app as one unit: ${String(error).slice(0, 400)}\n`);
    rmSync(plan.binary, { force: true });
    await run(plan.single, plan.stdoutFile, plan.stderrFile);
    return [plan.single];
  } finally {
    rmSync(plan.scratch, { recursive: true, force: true });
  }
}
