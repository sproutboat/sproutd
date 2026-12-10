#!/usr/bin/env bun
/**
 * The native bytes ABI gate holds in sproutd's build (sproutboat-packages #162, toolchain
 * 0.15.0): tenant source that names a `__Porffor_sproutboat_*_v1` builtin does not compile.
 *
 *   bun test/native-bytes-gate.ts GENERATION [CLI_MAIN] [RESULT.json]
 *
 * GENERATION is a built generation (out/requal/generation). CLI_MAIN is the sproutboat-cli
 * `src/main.ts` that builds tenant projects (default: requalify's out/requal-cli). Every app
 * goes through `build/compile-app.ts`, the path a tenant app takes, so it is compiled over
 * the generation's own shared prelude and the transport sproutd vendors in it. Checks:
 * - that prelude embeds the actual `sb_ltx_crc` provider, so the toolchain's provider check
 *   would pass: only the missing `--sb-native-bytes-v1` (which sproutd never passes) stops
 *   the apps below;
 * - a control app without a reference is admitted;
 * - a crc64 call, an aliased crc64 reference, a file_io call and a file_ctl call are each
 *   `compile_failed` with "native bytes v1 is disabled", and no module is written.
 * Runs on macOS or Linux; about 20 s.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
if (!args[0]) { console.error("usage: bun test/native-bytes-gate.ts GENERATION [CLI_MAIN] [RESULT.json]"); process.exit(2); }
const generation = resolve(args[0]);
const cli = resolve(args[1] ?? join(ROOT, "out/requal-cli/src/main.ts"));
const resultPath = args[2] ? resolve(args[2]) : undefined;
const work = join(ROOT, "out", `native-bytes-gate-${process.pid}`);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail.slice(0, 200)}`);
};

// The toolchain's own provider test (native-bytes.ts): a definition, not a declaration.
const PROVIDER = /\bstatic\s+uint64_t\s+sb_ltx_crc\s*\(\s*uint64_t\s+\w+\s*,\s*const\s+void\s*\*\s*\w+\s*,\s*size_t\s+\w+\s*\)\s*\{/;
const prelude = readFileSync(join(generation, "app-0/shared-prelude.js"), "utf8");
check("the generation's prelude embeds the sb_ltx_crc provider (sproutd's vendored transport)", PROVIDER.test(prelude));

const CASES: Record<string, string> = {
  control: `export default { fetch() { return new Response("tenant"); } };`,
  crc64: `export default { fetch() { const s = new Uint8Array(8).fill(255); __Porffor_sproutboat_crc64_v1(s, new Uint8Array(4), 0, 4); return new Response(String(s[0])); } };`,
  "crc64-alias": `const crc = __Porffor_sproutboat_crc64_v1;\nexport default { fetch() { const s = new Uint8Array(8); crc(s, new Uint8Array(0), 0, 0); return new Response("tenant"); } };`,
  "file-io": `export default { fetch() { return new Response(String(__Porffor_sproutboat_file_io_v1(0, 0, new Uint8Array(8), 0, 8, 0))); } };`,
  "file-ctl": `export default { fetch() { return new Response(String(__Porffor_sproutboat_file_ctl_v1(0, "/etc/passwd", 0, 0))); } };`,
};

function build(name: string, source: string) {
  const project = join(work, name);
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src/index.js"), source);
  writeFileSync(join(project, "sproutboat.jsonc"), JSON.stringify({ name: `gate-${name}`, main: "src/index.js", compatibility_date: "2026-10-27" }));
  const emit = Bun.spawnSync([process.execPath, cli, "build", project, "--standalone", "--emit-only"], { cwd: project, stdout: "pipe", stderr: "pipe" });
  if (emit.exitCode !== 0) return { emitted: false, detail: (emit.stdout.toString() + emit.stderr.toString()).trim() };
  const out = join(work, `${name}.so`);
  const p = Bun.spawnSync([process.execPath, join(ROOT, "build/compile-app.ts"), generation, project, out, "--name", `gate-${name}`], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = p.stdout.toString();
  let row: { status?: string; log?: string; compiler?: string[] } = {};
  try { row = JSON.parse(text.slice(text.indexOf("{"))); } catch {}
  const log = row.log && existsSync(row.log) ? readFileSync(row.log, "utf8") : "";
  if (row.log) rmSync(resolve(row.log, "../.."), { recursive: true, force: true });  // compile-app keeps a failed scan
  return { emitted: true, code: p.exitCode, status: row.status, log, module: existsSync(out), detail: (row.compiler ?? []).join(" | ") || p.stderr.toString().trim() };
}

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
try {
  for (const [name, source] of Object.entries(CASES)) {
    const r = build(name, source);
    if (!r.emitted) { check(`${name}: the CLI emits the project`, false, r.detail); continue; }
    if (name === "control") { check("control: an app without a reference is admitted", r.code === 0 && r.status === "admitted" && r.module, `${r.status} ${r.detail}`); continue; }
    check(`${name}: tenant reference is compile_failed, "native bytes v1 is disabled", no module`,
      r.code === 1 && r.status === "compile_failed" && r.log.includes("native bytes v1 is disabled") && !r.module,
      `${r.status} ${r.detail}`);
  }
} finally { rmSync(work, { recursive: true, force: true }); }

const passed = checks.filter((c) => c.ok).length;
const summary = { generation: JSON.parse(readFileSync(join(generation, "manifest.json"), "utf8")).abi, checks, passed, total: checks.length };
if (resultPath) writeFileSync(resultPath, JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(passed === checks.length ? 0 : 1);
