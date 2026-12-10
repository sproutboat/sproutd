#!/usr/bin/env bun
// Build every conformance app twice, as a sproutd module and as a standalone executable, for the parity gate (plan 004).
//   bun test/parity-build.ts OUT --generation GENERATION --cli CLI/src/main.ts [--jobs 3] [--only a,b] [--cache DIR --key KEY]
// The 21 apps: conformance/*.js (15 API apps) and conformance/bindings/*.js (kv, d1, r2, do, do-rpc, queues, with the bindings of
// test/bindings/app-configs.ts). Writes OUT/modules/NAME.so (build/compile-app.ts against GENERATION), OUT/standalone/NAME (linux-x86_64,
// from the CLI's `build --standalone`) and OUT/apps.json: each app's case names and what each runtime's build said ("ok", or why not).
// A build that fails is recorded, not fatal here: the gate fails on it unless parity-exceptions.json marks the app unsupported.
// --cache DIR --key KEY keeps standalone executables by KEY (the packages and CLI they were built from) and the app's source, so a run
// that moves only the generation finds them built (a standalone build is minutes; the module needs only the emitted unit).
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { bindingConfigs } from "./bindings/app-configs.ts";

const argv = process.argv.slice(2);
const opt = (k: string) => { const i = argv.indexOf(k); return i < 0 ? undefined : argv[i + 1]; };
const out = argv[0] && !argv[0].startsWith("--") ? resolve(argv[0]) : "";
const generation = opt("--generation") && resolve(opt("--generation")!), cli = opt("--cli") && resolve(opt("--cli")!);
if (!out || !generation || !cli) { console.error("usage: bun test/parity-build.ts OUT --generation GENERATION --cli CLI/src/main.ts [--jobs N] [--only a,b] [--cache DIR --key KEY]"); process.exit(2); }
const CLI: string = cli, GENERATION: string = generation;
const root = resolve(import.meta.dir, "..");
const jobs = Number(opt("--jobs") ?? 3), only = opt("--only")?.split(","), cacheDir = opt("--cache") && resolve(opt("--cache")!), cacheKey = opt("--key") ?? "";
// Compatibility dates: the API apps as test/a5-build.ts builds them; the binding apps at the date their last scored run used (SB_COMPAT as standalone-score.ts).
const COMPAT_API = process.env.PARITY_COMPAT_API ?? "2026-10-01", COMPAT_BINDINGS = process.env.PARITY_COMPAT_BINDINGS ?? process.env.SB_COMPAT ?? "2026-11-12";
// An app whose cases need a later date than the rest (plan 018: the eviction cases need the object lifecycle date).
const COMPAT_APP: Record<string, string> = { "do-evict": "2026-11-21" };
const emitOnly = /--emit-only/.test(readFileSync(CLI, "utf8"));

interface Spec { name: string; source: string; config: object; compat: string; cases: string[] }
const specs: Spec[] = [];
for (const f of readdirSync(join(root, "conformance")).filter((f) => f.endsWith(".js")).sort()) {
  const source = join(root, "conformance", f), text = readFileSync(source, "utf8");
  const block = text.slice(text.indexOf("const CASES = {"), text.indexOf("\n};\n"));
  specs.push({ name: basename(f, ".js"), source, config: {}, compat: COMPAT_API, cases: [...block.matchAll(/^  (\w+): (?:async )?\(/gm)].map((m) => m[1]) });
}
const configs = bindingConfigs(!!process.env.SB_QUEUES_PLAIN);
for (const f of readdirSync(join(root, "conformance/bindings")).filter((f) => f.endsWith(".js")).sort()) {
  const name = basename(f, ".js");
  if (!configs[name]) throw new Error(`conformance/bindings/${f} has no entry in test/bindings/app-configs.ts`);
  specs.push({ name, source: join(root, "conformance/bindings", f), config: configs[name], compat: COMPAT_BINDINGS, cases: Object.keys(JSON.parse(readFileSync(join(root, "conformance/bindings", `${name}.reference.json`), "utf8")).cases) });
  specs[specs.length - 1].compat = COMPAT_APP[name] ?? specs[specs.length - 1].compat;
}
const clash = specs.map((s) => s.name).filter((n, i, all) => all.indexOf(n) !== i);
if (clash.length) throw new Error(`app names must be unique across conformance/ and conformance/bindings/: ${clash.join(", ")}`);
const chosen = only ? specs.filter((s) => only.includes(s.name)) : specs;

function run(cmd: string[], cwd: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const p = spawn(cmd[0], cmd.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d)); p.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => p.kill("SIGTERM"), timeoutMs);
    p.on("close", (code) => { clearTimeout(timer); done({ code: code ?? 1, stdout, stderr }); });
  });
}
const tail = (s: string, n = 4) => s.split("\n").filter((l) => l.trim()).slice(-n).join(" | ").slice(0, 300);

mkdirSync(join(out, "modules"), { recursive: true }); mkdirSync(join(out, "standalone"), { recursive: true });
if (cacheDir) mkdirSync(cacheDir, { recursive: true });
const apps: Record<string, { cases: string[]; sproutd: string; standalone: string; compat: string }> = {};

async function build(s: Spec) {
  const t0 = Date.now();
  // A project name is a 3 to 32 character slug ("kv" and "d1" are too short): conf-NAME, as standalone-score.ts names them.
  const slug = `conf-${s.name}`;
  const project = join(out, "projects", s.name);
  rmSync(project, { recursive: true, force: true }); mkdirSync(join(project, "src"), { recursive: true });
  copyFileSync(s.source, join(project, "src/index.js"));
  const jsonc = JSON.stringify({ name: slug, main: "src/index.js", compatibility_date: s.compat, ...s.config }, null, 2);
  writeFileSync(join(project, "sproutboat.jsonc"), jsonc);
  const row = { cases: s.cases, sproutd: "not built", standalone: "not built", compat: s.compat };
  apps[s.name] = row;
  // The cache entry: what the executable is made from (the packages and CLI by KEY, the app by its source and config).
  const hash = createHash("sha256").update(cacheKey).update(readFileSync(s.source)).update(jsonc).digest("hex").slice(0, 16);
  const cached = cacheDir && cacheKey ? join(cacheDir, `parity-${s.name}-${hash}`) : "";
  const target = join(out, "standalone", s.name);
  let full = true;
  if (cached && existsSync(cached)) { copyFileSync(cached, target); row.standalone = "ok"; full = false; }
  // A full build writes the executable and the emitted unit; with the executable cached only the unit is needed.
  const b = await run(["bun", CLI, "build", project, "--standalone", ...(!full && emitOnly ? ["--emit-only"] : [])], project, 1_800_000);
  if (b.code !== 0) {
    const why = `build_failed: ${tail(b.stderr + b.stdout)}`;
    row.sproutd = why; if (full) row.standalone = why;
    console.log(`${s.name}: ${why}`); return;
  }
  if (full) {
    const exe = join(project, "dist", slug);
    if (existsSync(exe)) { copyFileSync(exe, target); row.standalone = "ok"; if (cached) { for (const f of readdirSync(cacheDir!)) if (f.startsWith(`parity-${s.name}-`) && join(cacheDir!, f) !== cached) rmSync(join(cacheDir!, f), { force: true }); copyFileSync(exe, cached); } }
    else row.standalone = `build_failed: no executable at dist/${slug} (${tail(b.stdout)})`;
  }
  const c = await run(["bun", join(root, "build/compile-app.ts"), GENERATION, project, join(out, "modules", `${s.name}.so`), "--name", slug], root, 900_000);
  let verdict: { status?: string; reason?: string; changed?: unknown; compiler?: unknown } = {};
  try { verdict = JSON.parse(c.stdout); } catch { /* not JSON: the tail says why */ }
  row.sproutd = verdict.status === "admitted" ? "ok" : `${verdict.status ?? "compile_failed"}: ${verdict.status ? String(verdict.reason ?? JSON.stringify(verdict.changed ?? verdict.compiler ?? "")).slice(0, 240) : tail(c.stderr + c.stdout)}`;
  // Built dirs are large (the unit, the executable's objects); the products are copied out.
  rmSync(project, { recursive: true, force: true });
  console.log(`${s.name}: sproutd ${row.sproutd.slice(0, 80)}, standalone ${row.standalone.slice(0, 80)} (${((Date.now() - t0) / 1000).toFixed(0)} s${full ? "" : ", executable cached"})`);
}

const queue = [...chosen];
await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async () => { for (let s = queue.shift(); s; s = queue.shift()) await build(s); }));
rmSync(join(out, "projects"), { recursive: true, force: true });
writeFileSync(join(out, "apps.json"), JSON.stringify({ generation, apps }, null, 1));
const bad = Object.entries(apps).filter(([, a]) => a.sproutd !== "ok" || a.standalone !== "ok");
console.log(`parity build: ${chosen.length} apps, ${Object.values(apps).filter((a) => a.sproutd === "ok").length} modules, ${Object.values(apps).filter((a) => a.standalone === "ok").length} executables${bad.length ? `; not built: ${bad.map(([n]) => n).join(", ")}` : ""}`);
