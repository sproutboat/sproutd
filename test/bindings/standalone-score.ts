#!/usr/bin/env bun
/**
 * Score one conformance app as a standalone sprout (the embedded transport, no sproutd):
 *
 *   SB_CLI=/path/to/sproutboat-cli bun test/bindings/standalone-score.ts NAME [SCORE.json]
 *   SB_CLI=... bun test/bindings/standalone-score.ts NAME --dev [SCORE.json]   # broker transport
 *
 * Writes out/conf-NAME/{sproutboat.jsonc,src/index.js} from conformance/bindings/NAME.js and
 * the bindings below (the same ones reference.ts gives miniflare), builds it with the
 * checkout's CLI (`build --standalone --target host`), runs the binary on a free port with a
 * fresh data directory, asks GET / (and each case alone if that fails) and scores the answer
 * against NAME.reference.json with compare.ts. With --dev it serves the project through
 * `sproutboat dev` (host build plus the local broker: the platform's transport) instead.
 * Builds compile with Porffor: don't run this while a requalification holds the Mac.
 */
import { mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { bindingConfigs } from "./app-configs.ts";

const argv = process.argv.slice(2);
const dev = argv.includes("--dev");
const [name, scoreOut] = argv.filter((a) => a !== "--dev");
const cli = process.env.SB_CLI && resolve(process.env.SB_CLI);
if (!name || !cli) { console.error("usage: SB_CLI=CLI_CHECKOUT bun test/bindings/standalone-score.ts NAME [--dev] [SCORE.json]"); process.exit(2); }
const root = resolve(import.meta.dir, "../..");
const COMPAT = process.env.SB_COMPAT ?? "2026-10-26";
const bindings = bindingConfigs(!!process.env.SB_QUEUES_PLAIN);
const project = join(root, "out", `conf-${name}`);
rmSync(project, { recursive: true, force: true });
mkdirSync(join(project, "src"), { recursive: true });
copyFileSync(join(root, "conformance/bindings", `${name}.js`), join(project, "src/index.js"));
const slug = `conf-${name}`.replace(/[^a-z0-9-]/g, "-");
writeFileSync(join(project, "sproutboat.jsonc"), JSON.stringify({ name: slug, main: "src/index.js", compatibility_date: COMPAT, ...bindings[name] }, null, 2));
const bin = join(cli, "src/main.ts");
const reference = join(root, "conformance/bindings", `${name}.reference.json`);
const cases = Object.keys(JSON.parse(readFileSync(reference, "utf8")).cases);

const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
let port = freePort();
const data = join(project, "data");
let child: any, start: any;
if (dev) {
  // Ask the sprout on its own port: dev's front server drops requests after 10 s idle, and a
  // dropped GET / keeps running in the sprout, mixing with the per-case requests that follow.
  // Bindings still go through dev's local broker, which is the transport being scored.
  // The sprout's "listening" line reaches stdout from older CLIs and stderr from newer ones
  // (main after v0.26): watch both, or the run waits forever.
  child = spawn("bun", [bin, "dev", project, "--port", String(port), "--no-watch"], { cwd: project, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } });
  port = await new Promise<number>((done) => {
    let buf = "";
    const on = (d: Buffer) => {
      process.stderr.write(d); buf += d;
      const m = buf.match(/native fetch server listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) done(Number(m[1]));
    };
    child.stdout.on("data", on);
    child.stderr.on("data", on);
  });
} else {
  const t = Date.now();
  const built = spawnSync("bun", [bin, "build", "--standalone", "--target", "host"], { cwd: project, stdio: "inherit" });
  if (built.status !== 0) {
    const answer = Object.fromEntries(cases.map((c) => [c, "BUILD FAILED"]));
    writeFileSync(join(project, "answer.json"), JSON.stringify(answer));
  } else {
    console.error(`built in ${((Date.now() - t) / 1000).toFixed(0)} s`);
    start = () => spawn(join(project, "dist", slug), [], { cwd: project, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, PORT: String(port), SB_DATA_DIR: data } });
    child = start();
  }
}
const ask = async (path: string, ms = 600000) => {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(ms) });
    const text = await r.text();
    return r.status === 200 ? JSON.parse(text) : null;
  } catch { return null; }
};
const up = async () => { for (let i = 0; i < 600; i++) { if (await fetch(`http://127.0.0.1:${port}/?case=__none__`).then(() => true, () => false)) return; await Bun.sleep(500); } };
if (child) {
  try {
    await up();
    // Under dev, each case alone: on the broker one case can hang, and an abandoned GET / keeps
    // running in the sprout beside the requests that follow.
    let answer = dev ? null : await ask("/");
    if (answer === null) {
      // One case can take the process down; ask for each alone (the binary is restarted when it died).
      answer = {};
      for (const c of cases) {
        if (start && child.exitCode !== null) { child = start(); await up(); }
        const one = await ask(`/?case=${c}`, dev ? 75000 : 120000);
        answer[c] = one?.[c] ?? "CRASHED or TIMEOUT (no answer for this case alone)";
      }
    }
    writeFileSync(join(project, "answer.json"), JSON.stringify(answer));
  } finally {
    child.kill("SIGTERM");
  }
}
const args = [join(import.meta.dir, "compare.ts"), reference, join(project, "answer.json"), ...(scoreOut ? [resolve(scoreOut)] : [])];
const r = spawnSync(process.execPath, args, { stdio: "inherit" });
process.exit(r.status ?? 1);
