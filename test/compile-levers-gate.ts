#!/usr/bin/env bun
/**
 * The build-speed levers change how an app module is built, never what it does.
 * This gate proves it on a generation, with a fixture app big enough that its C unit is split:
 *
 *   bun test/compile-levers-gate.ts GENERATION [RESULT.json] [--keep]
 *
 * GENERATION is a built generation (out/ci/generation). Compiles the same app four ways through build/compile-app.ts,
 * the path a tenant app takes:
 *   base     no lever
 *   pack0    SB_PACK_CHECKS=0           (the packer's 300 full-text self-checks off)
 *   ram      + SPROUTD_COMPILE_RAM_MB=128 (JavaScriptCore GC hint for the Porffor child)
 *   split    + SPROUTD_LINK_SPLIT_KB=64   (the app unit linked as parts; SPROUTD_LINK_SPLIT_STRICT=1, so a split that falls back to the single command fails the compile)
 * and checks
 *   - pack0 and ram modules are byte-identical to base (these levers must not change the output);
 *   - the split module differs from base (the split ran, it did not fall back) and has the same defined and undefined
 *     dynamic symbols (nm -D, when nm exists);
 *   - on Linux: every module is served by the generation's native host and answers the same requests with the same
 *     status, content type and body, including /all, which calls all of the fixture's functions.
 * Exits 0 when every check passes. Runs on Linux (full) or macOS (compile checks only); about 2 minutes.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const keep = process.argv.includes("--keep");
if (!args[0]) { console.error("usage: bun test/compile-levers-gate.ts GENERATION [RESULT.json] [--keep]"); process.exit(2); }
const generation = resolve(args[0]);
const resultPath = args[1] ? resolve(args[1]) : undefined;
const work = join(ROOT, "out", `levers-gate-${process.pid}`);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail.slice(0, 200)}`);
};
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

// ---- the fixture: the CLI's generated shape (hello's app part), with 300 distinct functions in the handler.
const N = 300;
function fixture(): string {
  const fns: string[] = [];
  for (let i = 0; i < N; i++) {
    const body = [
      `function f${i}(x) {`,
      `  let a = (x * ${i + 3}) | 0;`,
      `  for (let k = 0; k < ${(i % 7) + 2}; k++) { a = (a ^ (k * ${i + 11})) + ${i % 13}; if (a % 3 === 0) a += k; }`,
      `  const parts = ["s${i}", String(a), String(x)];`,
      `  const s = parts.join(":");`,
      i % 5 === 0 ? `  const o = { id: ${i}, v: a, t: s.length }; return JSON.stringify(o).length * 100 + (a & 255);` : i % 5 === 1 ? `  return /^s\\d+:-?\\d+:\\d+$/.test(s) ? s.length * 1000 + (a & 255) : -1;` : i % 5 === 2 ? `  const arr = []; for (let j = 0; j < ${(i % 4) + 3}; j++) arr.push(a + j * ${i}); arr.sort((p, q) => q - p); return arr[0] % 1009 + arr.length;` : `  return s.length * 1000 + (a & 255) + (s.charCodeAt(s.length - 1) % 7);`,
      `}`,
    ];
    fns.push(body.join("\n"));
  }
  const table = Array.from({ length: N }, (_, i) => `f${i}`).join(", ");
  return `globalThis.__sbCompat = "2026-09-07";
__sbSetCompat("2026-09-07");
globalThis.__sbAppName = "levers";
const env = {"GREETING":"Hello"};
globalThis.env = env;
__sbSetEnv(env);
__sbInstallFetch();
const __sbUserHandlers = (() => {
// src/index.js
${fns.join("\n")}
const table = [${table}];
var src_default = {
  fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/f") { const i = Number(url.searchParams.get("i") || 0); const x = Number(url.searchParams.get("x") || 1); return new Response(String(table[i % table.length](x)) + "\\n"); }
    if (path === "/all") { let sum = 0; for (let i = 0; i < table.length; i++) sum = (sum + table[i](i + 7)) % 1000003; return new Response("all:" + sum + "\\n"); }
    if (path === "/json") return new Response(JSON.stringify({ n: table.length, first: table[0](3), last: table[table.length - 1](3) }), { headers: { "content-type": "application/json" } });
    const name = url.searchParams.get("name") || "world";
    return new Response(\`\${env.GREETING}, \${name}!\\n\`);
  }
};
const __sbHandlers = src_default;

return __sbHandlers;
})();
export default {
  port: 8080,
  fetch(request) { return __sbEntry(__sbUserHandlers, request); }
};
`;
}

const REQUESTS = ["/", "/?name=gate", "/json", "/all", ...Array.from({ length: 40 }, (_, k) => `/f?i=${(k * 7) % N}&x=${k + 2}`), `/f?i=${N - 1}&x=9`, "/f?i=0&x=0"];

// The split's own message (link-app, SPROUTD_LINK_SPLIT_STRICT) comes before the stack that follows it.
const failureDetail = (t: string) => { const m = /split link failed \(SPROUTD_LINK_SPLIT_STRICT=1, no fallback\): [^$]/.exec(t); return m ? t.slice(m.index, m.index + 400) : t.slice(-300); };

function compile(label: string, env: Record<string, string>) {
  const out = join(work, `${label}.so`);
  const t = performance.now();
  const p = Bun.spawnSync([process.execPath, join(ROOT, "build/compile-app.ts"), generation, join(work, "levers.js"), out, "--name", "levers"], {
    cwd: ROOT, stdout: "pipe", stderr: "pipe", env: { ...process.env, SB_PACK_CHECKS: "", SPROUTD_COMPILE_RAM_MB: "", SPROUTD_LINK_SPLIT_KB: "", SPROUTD_LINK_JOBS: "", SPROUTD_LINK_SPLIT_STRICT: "", ...env },
  });
  const text = p.stdout.toString();
  const ok = p.exitCode === 0 && existsSync(out) && text.includes('"admitted"');
  check(`${label}: compile-app admits the fixture`, ok, ok ? `${((performance.now() - t) / 1000).toFixed(1)} s, ${statSync(out).size} bytes` : failureDetail(text + p.stderr.toString()));
  return ok ? out : null;
}

function dynSyms(so: string, flag: string): string | null {
  const nm = Bun.which("nm");
  if (!nm) return null;
  const p = Bun.spawnSync([nm, "-D", flag, so], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) return null;
  return p.stdout.toString().split("\n").map((l) => l.trim().split(/\s+/).pop()).filter(Boolean).sort().join("\n");
}

async function serve(label: string, so: string, port: number) {
  const native = join(generation, "native-host");
  const dir = join(work, `run-${label}`);
  mkdirSync(join(dir, "state"), { recursive: true });
  for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(native, name), join(dir, name));
  writeFileSync(join(dir, "sproutd.conf"), [`runtime ${dir}`, "state apps", `port ${port}`, `app t ${so}`, "host t t.localhost"].join("\n") + "\n");
  const proc = Bun.spawn([join(native, "native-host"), "serve", join(dir, "sproutd.conf")], { cwd: dir, stdout: "pipe", stderr: Bun.file(join(dir, "stderr.log")), stdin: "ignore" });
  const answers: string[] = [];
  try {
    // wait for the port
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      try { const r = await fetch(`http://127.0.0.1:${port}/`, { headers: { host: "t.localhost" } }); await r.text(); up = true; } catch { await Bun.sleep(100); }
    }
    if (!up) return { error: "the host did not answer", answers };
    for (const path of REQUESTS) {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { host: "t.localhost" } });
      answers.push(`${path} ${r.status} ${r.headers.get("content-type") ?? ""} ${(await r.text()).trim()}`);
    }
    return { error: null, answers };
  } finally {
    proc.kill();
    await proc.exited;
  }
}

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
let exit = 1;
try {
  for (const f of ["manifest.json", "app-0/metadata.json", "native-host/module-a.so"]) if (!existsSync(join(generation, f))) { console.error(`${generation} is not a built generation (missing ${f})`); process.exit(2); }
  writeFileSync(join(work, "levers.js"), fixture());
  const base = compile("base", {});
  const pack0 = compile("pack0", { SB_PACK_CHECKS: "0" });
  const ram = compile("ram", { SB_PACK_CHECKS: "0", SPROUTD_COMPILE_RAM_MB: "128" });
  const split = compile("split", { SB_PACK_CHECKS: "0", SPROUTD_LINK_SPLIT_KB: "64", SPROUTD_LINK_JOBS: "2", SPROUTD_LINK_SPLIT_STRICT: "1" });
  if (base && pack0) check("SB_PACK_CHECKS=0: module byte-identical to the checked build", sha(base) === sha(pack0), `${sha(base).slice(0, 16)} ${sha(pack0).slice(0, 16)}`);
  if (base && ram) check("SPROUTD_COMPILE_RAM_MB=128: module byte-identical", sha(base) === sha(ram), `${sha(base).slice(0, 16)} ${sha(ram).slice(0, 16)}`);
  if (base && split) {
    check("SPROUTD_LINK_SPLIT_KB=64: the split ran (module bytes differ from the single-unit build)", sha(base) !== sha(split), `${statSync(base).size} vs ${statSync(split).size} bytes`);
    for (const [flag, what] of [["--defined-only", "defined"], ["--undefined-only", "undefined"]] as const) {
      const a = dynSyms(base, flag), b = dynSyms(split, flag);
      if (a === null || b === null) { console.log(`SKIP ${what} dynamic symbols (no nm)`); continue; }
      check(`split module has the same ${what} dynamic symbols`, a === b, `${a.split("\n").length} vs ${b.split("\n").length}`);
    }
  }
  if (process.platform === "linux" && base && split && existsSync(join(generation, "native-host/native-host"))) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const a = await serve("base", base, port);
    const b = await serve("split", split, port + 1);
    check("the host serves the single-unit module", !a.error && a.answers.every((l) => !/ 5\d\d /.test(l)), a.error ?? a.answers.slice(0, 2).join(" | "));
    check("the host serves the split module", !b.error && b.answers.every((l) => !/ 5\d\d /.test(l)), b.error ?? b.answers.slice(0, 2).join(" | "));
    if (!a.error && !b.error) {
      const diff = a.answers.filter((l, i) => l !== b.answers[i]);
      check(`split module answers ${REQUESTS.length} requests exactly as the single-unit module does`, diff.length === 0 && a.answers.length === b.answers.length, diff.slice(0, 2).join(" | "));
      check("the answers are real (the fixture's functions ran)", a.answers.some((l) => l.startsWith("/all 200 ") && /all:\d+/.test(l)) && a.answers.some((l) => l.startsWith("/json 200 application/json")), a.answers.find((l) => l.startsWith("/all")) ?? "");
    }
  } else console.log("SKIP serving (needs Linux and generation/native-host/native-host)");
  const passed = checks.filter((c) => c.ok).length;
  const summary = { generation: JSON.parse(readFileSync(join(generation, "manifest.json"), "utf8")).abi, checks, passed, total: checks.length };
  if (resultPath) writeFileSync(resultPath, JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify({ passed, total: checks.length }));
  exit = passed === checks.length && checks.length > 0 ? 0 : 1;
} finally { if (!keep) rmSync(work, { recursive: true, force: true }); }
process.exit(exit);
