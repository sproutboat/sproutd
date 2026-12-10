// Throughput of the Durable Object path, interleaved arms (plan 018 E10): one daemon per arm, closed loop at CONCURRENCY on GET /ctor/ORG
// (a call into one object, or into 10 of them), several rounds, medians.
//   bun test/do-ab.ts NAME=RUNTIME_DIR:APP.so [NAME=...]... [--seconds 10] [--rounds 3] [--concurrency 8]
// Linux, cgroup v2, systemd --user. Every daemon runs in a capped scope that is stopped by its unit name.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const opt = (k: string, d: number) => { const i = argv.indexOf(k); return i < 0 ? d : Number(argv[i + 1]); };
const seconds = opt("--seconds", 10), rounds = opt("--rounds", 3), concurrency = opt("--concurrency", 8);
const arms = argv.filter((a) => /^[\w-]+=/.test(a)).map((a) => { const [name, rest] = [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]; const [dir, app] = rest.split(":"); return { name, dir: resolve(dir), app: resolve(app) }; });
if (arms.length < 2) { console.error("usage: bun test/do-ab.ts NAME=RUNTIME_DIR:APP.so NAME=RUNTIME_DIR:APP.so ... [--seconds N] [--rounds N] [--concurrency N]"); process.exit(2); }
async function run(arm: (typeof arms)[number], objects: number, tag: string) {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-ab-${process.pid}-${tag}`);
  mkdirSync(scratch, { recursive: true });
  for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(arm.dir, f), join(scratch, f));
  writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", `app ab ${arm.app}`, "host ab ab.localhost", ""].join("\n"));
  const unit = `sb-ab-${process.pid}-${tag}`;
  const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(arm.dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "ignore"], detached: true });
  try {
    const first = await new Promise<string>((done) => { proc.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
    const port = JSON.parse(first.split("\n")[0]).port as number;
    const get = (i: number) => fetch(`http://127.0.0.1:${port}/ctor/o${i % objects}`, { headers: { Host: "ab.localhost" } }).then((r) => r.text());
    for (let i = 0; i < objects * 3; i++) await get(i);  // warm: build the objects
    let n = 0, stop = false, bad = 0;
    const t0 = performance.now();
    setTimeout(() => { stop = true; }, seconds * 1000);
    await Promise.all(Array.from({ length: concurrency }, async (_, w) => { let i = w; while (!stop) { const t = await get(i++); if (!t.includes("boots")) bad++; n++; } }));
    return { rate: n / ((performance.now() - t0) / 1000), bad };
  } finally { spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" }); try { proc.kill(); } catch {} rmSync(scratch, { recursive: true, force: true }); }
}
const med = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
const out: Record<string, Record<string, number[]>> = {};
for (const objects of [1, 10]) {
  for (let r = 0; r < rounds; r++) for (const arm of [...arms.slice(r % arms.length), ...arms.slice(0, r % arms.length)]) {
    const x = await run(arm, objects, `${arm.name}${objects}r${r}`);
    ((out[`${objects} object${objects > 1 ? "s" : ""}`] ??= {})[arm.name] ??= []).push(Math.round(x.rate));
    if (x.bad) console.log(`${arm.name}: ${x.bad} bad answers`);
  }
}
for (const [profile, byArm] of Object.entries(out)) {
  const base = med(byArm[arms[0].name]);
  console.log(profile, JSON.stringify(Object.fromEntries(Object.entries(byArm).map(([a, v]) => [a, { reqPerSec: v, median: med(v), vsFirstPct: +(((med(v) - base) / base) * 100).toFixed(1) }]))));
}
