// A5 step 1: outside apps -> sproutd modules. EXAMPLES_DIR GENERATION OUT_DIR [--cli MAIN_TS] [--jobs N] [--emit-only]
//   bun test/a5-build.ts EXAMPLES_DIR GENERATION OUT_DIR [--cli MAIN_TS] [--jobs 4] [--emit-only]
//
// EXAMPLES_DIR holds one handler per app (NAME.js or NAME.ts, verbatim from its source).
// For each: make a sproutboat project whose npm imports come from the pinned manifest in
// test/a5-deps (package.json plus bun.lock, one `bun install --frozen-lockfile`; unpinned
// `bun add` broke A5 on 2026-12-08 when hono 5.0.0 dropped ./cloudflare-workers), build it
// with `sproutboat build --standalone`, compile it with build/compile-app.ts, and bundle the
// same source for workerd (bun build, ESM) as the reference. Writes OUT_DIR/build.json with
// the stage each app reached: install_failed, build_failed, compile_failed, abi_rejected or
// admitted.
//
// --emit-only (sproutboat-cli 0.22+, `build --standalone --emit-only`): the CLI writes
// sprout.generated.js and stops, instead of compiling a native binary nothing here uses
// (about 80 s per app); then one admission scan (scan-dynamic-compatibility.ts --slim,
// cached per generation and program) judges every built app. Same stages, but no modules
// are linked, so modules/ stays empty: requalify counts stages; a5-diff.ts needs modules.
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join, relative, resolve } from "node:path";

const HERE = resolve(import.meta.dir);
// build/compile-app.ts runs the alpha 21 line's compiler (build/a21/compile-app.ts) for a supported
// generation by itself (manifest.json channel); SPROUTD_BUILD=build/a21 still forces it. The
// admission scan is the alpha 21 line's TypeScript script (build/a21/), whatever BUILD says.
const BUILD = join(HERE, "..", process.env.SPROUTD_BUILD ?? "build");
const GENERATED = ".sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js";
const argv = process.argv.slice(2);
const flag = (k: string, d: string) => { const i = argv.indexOf(k); return i < 0 ? d : argv[i + 1]!; };
const has = (k: string) => argv.includes(k);
const positional: string[] = [];
for (let i = 0; i < argv.length; i++) { if (argv[i]!.startsWith("--")) { if (argv[i] === "--cli" || argv[i] === "--jobs") i++; continue; } positional.push(argv[i]!); }
if (positional.length < 3) {
  console.error("usage: bun test/a5-build.ts EXAMPLES_DIR GENERATION OUT_DIR [--cli MAIN_TS] [--jobs N] [--emit-only]");
  process.exit(2);
}
const examples = resolve(positional[0]!), generation = resolve(positional[1]!), out = resolve(positional[2]!);
const cli = flag("--cli", "sproutboat"), jobs = Number(flag("--jobs", "4")), emitOnly = has("--emit-only");
mkdirSync(out, { recursive: true });
const sproutboat = cli.endsWith(".ts") ? ["bun", cli] : [cli];

const tail = (text: string, n = 6) => {
  const lines = text.split("\n").filter((l) => l.trim());
  const errors = lines.filter((l) => /error/i.test(l) && !l.trim().startsWith("at "));
  return (errors.length ? errors : lines).slice(-n);
};
const run = (cmd: string[], cwd: string, timeout: number) => {
  const p = spawnSync(cmd[0]!, cmd.slice(1), { cwd, timeout, encoding: "utf8", maxBuffer: 64 << 20 });
  return { code: p.status ?? (p.error ? 1 : 0), stdout: p.stdout ?? "", stderr: p.stderr ?? (p.error ? String(p.error) : "") };
};

// Every npm package the examples import, at an exact version: test/a5-deps holds the manifest
// and its lockfile, installed once here and shared by every project (a relative node_modules
// link), so a fresh requal installs exactly what the last passing one ran. A dependency with
// no pin is a hard error: see "Bump" in test/a5-deps/package.json.
const PINS = JSON.parse(readFileSync(join(HERE, "a5-deps", "package.json"), "utf8")).dependencies as Record<string, string>;
const SHARED = join(out, "..", "a5-deps");
mkdirSync(SHARED, { recursive: true });
for (const f of ["package.json", "bun.lock"]) copyFileSync(join(HERE, "a5-deps", f), join(SHARED, f));
const installed = run(["bun", "install", "--frozen-lockfile"], SHARED, 300000);
if (installed.code) {
  console.error(`bun install --frozen-lockfile in ${SHARED}: ${tail(installed.stderr + installed.stdout).join("\n")}`);
  process.exit(1);
}
const SHARED_MODULES = join(SHARED, "node_modules");
type Row = { name: string; kind: string; deps?: string[]; workerdBundle?: boolean; buildMs?: number; stage: string; generated?: string; error?: string[] | string; bytes?: number; admissionScan?: string };

const one = async (src: string): Promise<Row> => {
  const name = basename(src).replace(/\.[^.]+$/, "");
  const kind = src.slice(src.lastIndexOf(".") + 1);
  const project = join(out, "projects", name);
  rmSync(project, { recursive: true, force: true });
  mkdirSync(join(project, "src"), { recursive: true });
  const entry = join(project, "src", `index.${kind}`);
  copyFileSync(src, entry);
  // From 2026-09-28 sproutboat calls fetch(request, env, ctx) as Workers does; before it,
  // fetch(request, ctx). Cloudflare's examples are written for the Workers signature.
  writeFileSync(join(project, "sproutboat.jsonc"), JSON.stringify({ name, main: `src/index.${kind}`, compatibility_date: "2026-10-01" }, null, 2));
  const row: Row = { name, kind, stage: "" };
  const text = readFileSync(src, "utf8");
  const found = new Set<string>();
  for (const m of text.matchAll(/^import .* from ["']([^"'.][^"']*)["']/gm)) {
    const d = m[1]!; if (d.startsWith("node:")) continue; found.add(d);
  }
  const deps = [...new Set([...found].map((d) => (d.startsWith("@") ? d.split("/").slice(0, 2).join("/") : d.split("/")[0]!)))].sort();
  if (deps.length) {
    row.deps = deps;
    const unpinned = deps.filter((d) => !(d in PINS));
    if (unpinned.length) return { ...row, stage: "install_failed", error: [`no pin for ${unpinned.join(", ")}: add it to test/a5-deps/package.json and bun.lock`] };
    writeFileSync(join(project, "package.json"), JSON.stringify({ name, private: true, type: "module", dependencies: Object.fromEntries(deps.map((d) => [d, PINS[d]!])) }, null, 2));
    symlinkSync(relative(project, SHARED_MODULES), join(project, "node_modules"), "dir");
  }
  // Reference build for workerd: the same source bundled to one ESM file.
  mkdirSync(join(out, "workerd"), { recursive: true });
  const ref = run(["bun", "build", entry, "--target", "browser", "--format", "esm", "--outfile", join(out, "workerd", `${name}.js`),
    "--external", "node:*", "--external", "cloudflare:*"], project, 300000);
  row.workerdBundle = ref.code === 0;
  const t0 = performance.now();
  const p = run([...sproutboat, "build", project, "--standalone", ...(emitOnly ? ["--emit-only"] : [])], process.cwd(), 900000);
  row.buildMs = Math.round(performance.now() - t0);
  if (p.code) return { ...row, stage: "build_failed", error: tail(p.stderr + p.stdout) };
  if (emitOnly) return { ...row, stage: "built", generated: join(project, GENERATED) };
  mkdirSync(join(out, "modules"), { recursive: true });
  const c = run(["bun", join(BUILD, "compile-app.ts"), generation, project, join(out, "modules", `${name}.so`), "--name", name], process.cwd(), 600000);
  let verdict: { status: string; changed?: unknown; compiler?: unknown; bytes?: number };
  try { verdict = JSON.parse(c.stdout); } catch { return { ...row, stage: "compile_failed", error: tail(c.stderr + c.stdout) }; }
  if (verdict.status !== "admitted") return { ...row, stage: verdict.status, error: (verdict.changed ?? verdict.compiler) as string[] };
  return { ...row, stage: "admitted", bytes: verdict.bytes };
};

// One worker per job, results kept in input order, as ThreadPoolExecutor.map did.
const sources: string[] = [];
for (const f of readdirSync(examples).sort()) if (f.endsWith(".js") || f.endsWith(".ts")) sources.push(join(examples, f));
mkdirSync(join(out, "workerd"), { recursive: true }); mkdirSync(join(out, "modules"), { recursive: true });
const rows: (Row | null)[] = new Array(sources.length).fill(null);
let next = 0;
const worker = async () => {
  for (;;) {
    const i = next++; if (i >= sources.length) return;
    rows[i] = await one(sources[i]!);
    const row = rows[i]!;
    if (row.stage !== "built") console.log(row.name, row.stage, row.error ? String(row.error).slice(0, 160) : "");
  }
};
await Promise.all(Array.from({ length: Math.max(1, jobs) }, worker));
const done = rows as Row[];
if (emitOnly) {
  const built = done.filter((r) => r.stage === "built");
  const specs = join(out, "admission-specs.json");
  writeFileSync(specs, JSON.stringify(built.map((r, i) => ({ id: i, family: r.name, generated: r.generated })), null, 1));
  const p = run(["bun", join(HERE, "..", "build", "a21", "scan-dynamic-compatibility.ts"), generation, specs, "--slim"], process.cwd(), 0);
  let scan: string;
  try {
    const last = p.stdout.trim().split("\n").pop()!;
    scan = JSON.parse(last).output as string;
  } catch {
    console.error(`admission scan failed: ${(p.stderr || p.stdout).slice(-2000)}`);
    process.exit(1);
  }
  const results = JSON.parse(readFileSync(join(scan, "results.json"), "utf8")).results as { id: number; status: string; changed?: unknown; error?: unknown }[];
  for (const result of results) {
    const r = built[result.id]!;
    r.stage = result.status; r.admissionScan = scan;
    if (result.status !== "admitted") r.error = (result.changed ?? result.error) as string[];
    console.log(r.name, r.stage, r.error ? String(r.error).slice(0, 160) : "");
  }
}
const stages: Record<string, number> = {};
for (const r of done) stages[r.stage] = (stages[r.stage] ?? 0) + 1;
writeFileSync(join(out, "build.json"), JSON.stringify({ generation, stages, apps: done }, null, 1));
console.log(JSON.stringify(stages));
// As the Python script: no exit status of its own (a failed app is a stage, not a crash).
process.exit(0);
