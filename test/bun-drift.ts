#!/usr/bin/env bun
// One app compiled by the compile kit on two Buns, the pinned one and the newest: the generated output must be the same.
//
//   bun test/bun-drift.ts KIT WRANGLER PINNED_BUN NEWEST_BUN
//
// KIT is an unpacked compile kit (build/kit.ts), WRANGLER an app's wrangler file. Each Bun runs the kit's own steps, as the kit
// runs them on that Bun (the driver and the Porffor child are the same Bun):
//   1. the generated source (the CLI's bundler, the runtime wrapper and the prelude): byte for byte the same;
//   2. the Porffor scan against the kit's generation, with no admission cache: the same file set, and every file the same
//      through test/bun-drift-compare.ts, which allows only the recorded String.raw escaping difference and computes it from
//      the Intl polyfill text each Bun produced. compile.log (timings, paths), results.json and summary.json (the scan's own
//      record of its paths and verdict) are not compared;
//   3. the pinned Bun's scan is admitted by the kit's generation.
//   4. a self-test: deliberate differences put into those real outputs (a polyfill offset name one off, another number, one
//      byte, the generated source) must each be refused, so a pass is never an empty one.
// After step 2, the pack step (the module source the link reads) runs on each Bun from the pinned Bun's scan: byte for byte the same.
// The pinned Bun must be the version scripts/install.sh pins. The link itself (Zig and a C toolchain, not Bun) is not run.
// Exit 0 when the output is the same, 1 on any other difference, 2 on bad arguments.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { compareText, polyfillAllowance } from "./bun-drift-compare";

const ROOT = resolve(import.meta.dir, "..");
const [mode, ...rest] = process.argv.slice(2);

// The steps each Bun runs as a child of the driver.
if (mode === "--generate") {
  const [kit, wrangler, out] = rest as [string, string, string];
  const k = await import(join(kit, "compile"));
  const { dirname } = await import("node:path");
  k.checkKit(kit);
  const project = k.applyCompatFloor(k.readProject(wrangler), await k.loadCompatFloor(kit), () => {}, wrangler);
  const projectDir = dirname(resolve(wrangler));
  const { code } = await k.bundleApp(project, await k.loadBundler(kit), projectDir);
  const baked = k.planAssets(project, projectDir, Buffer.byteLength(code, "utf8") + Buffer.byteLength(JSON.stringify(project.baked), "utf8"));
  const assets = baked === undefined ? undefined : { manifest: baked.manifest, files: baked.files };
  await Bun.write(out, k.generatedSource(project, code, k.loadPrelude(kit), assets, await k.loadWrapper(kit)));
  process.exit(0);
}
if (mode === "--polyfills") {
  const [kit, out] = rest as [string, string];
  const dir = join(kit, "generation/compiler/compiler/intl");
  const texts: Record<string, string> = {};
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".js")).sort()) {
    const value = (await import(join(dir, name))).default;
    if (typeof value === "string") texts[name] = value;
  }
  await Bun.write(out, JSON.stringify(texts));
  process.exit(0);
}
if (mode === "--pack") {
  const [kit, scanDir, outDir] = rest as [string, string, string];
  const { packAdmitted } = await import(join(kit, "vendor/toolchain/a21/compile/index"));
  packAdmitted({ frozen: join(kit, "generation"), scanDir, outDir, full: false, resume: false });
  process.exit(0);
}
if (mode === "--scan") {
  const [kit, generated, outDir] = rest as [string, string, string];
  const { scanPrograms } = await import(join(kit, "vendor/toolchain/a21/compile/index"));
  const { rows } = await scanPrograms({
    frozen: join(kit, "generation"),
    specs: [{ id: 0, family: "bun-drift", generated }],
    outDir,
    bun: process.execPath,
    cwd: kit,
    jobs: 1,
    slim: false,
    useCache: false,
    cacheRoot: `${outDir}-cache`,
    failFast: false,
    allowRejected: new Set(),
    timeoutSeconds: 900,
    environment: process.env,
  });
  console.log(JSON.stringify({ status: rows[0]?.status, changed: rows[0]?.changed, units: rows[0]?.changedUnits }));
  process.exit(0);
}

const [kitArg, wranglerArg, pinnedArg, newestArg] = process.argv.slice(2);
if (!kitArg || !wranglerArg || !pinnedArg || !newestArg) {
  console.error("usage: bun test/bun-drift.ts KIT WRANGLER PINNED_BUN NEWEST_BUN");
  process.exit(2);
}
const kit = resolve(kitArg);
const wrangler = resolve(wranglerArg);
const buns = { pinned: resolve(pinnedArg), newest: resolve(newestArg) };
const failures: string[] = [];
const fail = (why: string) => {
  failures.push(why);
  console.log(`FAIL ${why}`);
};
const run = (bun: string, args: string[]) => {
  const r = Bun.spawnSync([bun, import.meta.path, ...args], { cwd: kit, stdout: "pipe", stderr: "pipe", env: { ...process.env, SPROUTD_BUN: bun } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const versionOf = (bun: string) => Bun.spawnSync([bun, "--version"]).stdout.toString().trim();

const versions = { pinned: versionOf(buns.pinned), newest: versionOf(buns.newest) };
const pin = /^BUN_VERSION=(\S+)$/m.exec(readFileSync(join(ROOT, "scripts/install.sh"), "utf8"))?.[1];
console.log(`pinned Bun ${versions.pinned} (${buns.pinned}), newest Bun ${versions.newest} (${buns.newest}), installer pin ${pin}`);
if (!versions.pinned || !versions.newest) {
  console.error("bun drift: a Bun did not print its version");
  process.exit(1);
}
if (versions.pinned !== pin) {
  console.error(`bun drift: the pinned Bun is ${versions.pinned}, and scripts/install.sh pins ${pin}`);
  process.exit(1);
}
if (versions.newest === versions.pinned) console.log("note: the newest Bun is the pinned one; the comparison still runs");

const work = mkdtempSync(join(tmpdir(), "sproutd-bun-drift-"));
try {
  // 1. The generated source.
  const generated: Record<string, string> = {};
  for (const side of ["pinned", "newest"] as const) {
    generated[side] = join(work, `generated-${side}.js`);
    const r = run(buns[side], ["--generate", kit, wrangler, generated[side]]);
    if (r.code !== 0) throw new Error(`the ${side} Bun did not generate the source:\n${r.err.slice(-1500)}`);
  }
  const source = { pinned: readFileSync(generated.pinned!, "utf8"), newest: readFileSync(generated.newest!, "utf8") };
  const sourceVerdict = compareText(source.pinned, source.newest, { kind: "identical" });
  if (sourceVerdict.ok) console.log(`ok: the generated source is the same (${source.pinned.length} bytes)`);
  else fail(`the generated source differs: ${sourceVerdict.why}`);

  // 2. The allowance, from the polyfill text each Bun produced.
  const texts: Record<string, Record<string, string>> = {};
  for (const side of ["pinned", "newest"] as const) {
    const out = join(work, `polyfills-${side}.json`);
    const r = run(buns[side], ["--polyfills", kit, out]);
    if (r.code !== 0) throw new Error(`the ${side} Bun did not load the polyfills:\n${r.err.slice(-1500)}`);
    texts[side] = JSON.parse(readFileSync(out, "utf8"));
  }
  const checked = polyfillAllowance(texts.pinned!, texts.newest!);
  if ("error" in checked) throw new Error(checked.error);
  const { allowance } = checked;
  console.log(
    allowance.kind === "identical"
      ? "ok: the Intl polyfill text is the same on both Buns: the output must be byte for byte the same"
      : `known difference: the ${allowance.escapedSide} Bun writes the ${allowance.nonAscii} non-ASCII characters of the Intl polyfill as \\uXXXX; polyfill offset names may differ by exactly that`,
  );

  // 3. The scan on each Bun, both of the same source (the pinned one: step 1 compared them).
  const scans: Record<string, string> = {};
  const status: Record<string, string> = {};
  for (const side of ["pinned", "newest"] as const) {
    scans[side] = join(work, `scan-${side}`);
    const r = run(buns[side], ["--scan", kit, generated.pinned!, scans[side]]);
    const verdict = r.out.trim().split("\n").pop() ?? "";
    console.log(`${side} scan: ${verdict}`);
    if (r.code !== 0) throw new Error(`the ${side} scan failed:\n${r.err.slice(-1500)}`);
    status[side] = JSON.parse(verdict).status;
  }
  if (status.pinned !== "admitted") fail(`the pinned Bun's compile is not admitted by the kit's generation: ${status.pinned}`);

  const SKIP = new Set(["results.json", "summary.json", "app-0/compile.log"]);
  const files = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walk(p);
        else out.push(relative(dir, p));
      }
    };
    walk(dir);
    return out.filter((f) => !SKIP.has(f));
  };
  const list = { pinned: files(scans.pinned!), newest: files(scans.newest!) };
  const onlyIn = (a: string[], b: string[]) => a.filter((f) => !b.includes(f));
  for (const f of onlyIn(list.pinned, list.newest)) fail(`only the pinned Bun wrote ${f}`);
  for (const f of onlyIn(list.newest, list.pinned)) fail(`only the newest Bun wrote ${f}`);
  if (list.pinned.length === 0) fail("the scan wrote no files");
  let allowed = 0;
  let explained = 0;
  for (const f of list.pinned.filter((x) => list.newest.includes(x))) {
    const a = readFileSync(join(scans.pinned!, f));
    const b = readFileSync(join(scans.newest!, f));
    if (a.equals(b)) continue;
    const verdict = compareText(a.toString("latin1"), b.toString("latin1"), allowance);
    if (!verdict.ok) fail(`${f} differs: ${verdict.why}`);
    else {
      allowed += verdict.allowed;
      explained++;
      console.log(`known difference: ${f}: ${verdict.allowed} polyfill offset names`);
    }
  }
  console.log(`compared ${list.pinned.length} files; ${explained} differ only by the known difference (${allowed} names)`);

  // The pack step (the module source the link reads), on each Bun from the pinned Bun's admitted scan: byte for byte the same.
  if (status.pinned === "admitted") {
    const packs: Record<string, string> = {};
    for (const side of ["pinned", "newest"] as const) {
      packs[side] = join(work, `pack-${side}`);
      const r = run(buns[side], ["--pack", kit, scans.pinned!, packs[side]]);
      if (r.code !== 0) throw new Error(`the ${side} pack failed:\n${r.err.slice(-1500)}`);
    }
    const packed = { pinned: files(packs.pinned!), newest: files(packs.newest!) };
    for (const f of onlyIn(packed.pinned, packed.newest)) fail(`pack: only the pinned Bun wrote ${f}`);
    for (const f of onlyIn(packed.newest, packed.pinned)) fail(`pack: only the newest Bun wrote ${f}`);
    let same = 0;
    for (const f of packed.pinned.filter((x) => packed.newest.includes(x))) {
      if (readFileSync(join(packs.pinned!, f)).equals(readFileSync(join(packs.newest!, f)))) same++;
      else fail(`pack: ${f} differs`);
    }
    if (packed.pinned.length === 0) fail("the pack wrote no files");
    else console.log(`ok: the pack step wrote the same ${same} of ${packed.pinned.length} files on both Buns`);
  }

  // 4. The comparison refuses deliberate differences put into these real outputs, so a pass above is not an empty one.
  const main = "app-0/c/porf_main.c";
  if (list.pinned.includes(main) && list.newest.includes(main)) {
    const a = readFileSync(join(scans.pinned!, main), "latin1");
    const b = readFileSync(join(scans.newest!, main), "latin1");
    const bump = (text: string, re: RegExp) => {
      const m = re.exec(text);
      if (!m) return undefined;
      const at = m.index + m[0].length - m[1]!.length;
      return text.slice(0, at) + String(Number(m[1]) + 1) + text.slice(at + m[1]!.length);
    };
    const cases: [string, string | undefined, string, string][] = [
      ["a polyfill offset name one off its mapped offset", bump(b, /p_intl__anonymous_(\d+)/), a, b],
      ["a number elsewhere one higher", bump(b, /[^\w](\d+)/), a, b],
      ["one changed byte", b.replace(";", ":"), a, b],
      ["a changed generated source", `${source.newest} `, source.pinned, source.newest],
    ];
    for (const [what, mutated, base, original] of cases) {
      if (mutated === undefined || mutated === original) fail(`self-test: could not make ${what}`);
      else if (compareText(base, mutated, base === source.pinned ? { kind: "identical" } : allowance).ok) fail(`self-test: the comparison accepted ${what}`);
      else console.log(`ok: self-test: ${what} is refused`);
    }
  } else fail(`self-test: no ${main} in the scan`);
  if (status.newest !== status.pinned)
    console.log(`note: the newest Bun's compile is ${status.newest} by this kit (the pinned one's: ${status.pinned}); a kit admits only compiles on its own Bun`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (failures.length > 0) {
  console.log(`bun drift: ${failures.length} difference(s) between Bun ${versions.pinned} and Bun ${versions.newest}`);
  process.exit(1);
}
console.log(`bun drift: Bun ${versions.pinned} and Bun ${versions.newest} generate the same output for this app`);
