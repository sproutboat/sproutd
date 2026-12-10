#!/usr/bin/env bun
// Ask every conformance app on both runtimes and write the answers, for test/parity-gate.ts (plan 004). Linux, cgroup v2, systemd --user.
//   bun test/parity-answers.ts BUILD_DIR RUNTIME_DIR OUT_DIR [--only a,b]
// BUILD_DIR is test/parity-build.ts's output (modules/NAME.so, standalone/NAME, apps.json); RUNTIME_DIR holds the generation's native-host,
// module-a.so and libsprout-native.so. Writes OUT_DIR/NAME.sproutd.json, NAME.standalone.json ({case: tagged string}) and build.json (what the
// builds and starts said). Each runtime runs in its own capped systemd scope and is stopped by scope, never by name: the standalone as the
// CLI builds it (PORT, a fresh data directory), sproutd under `native-host serve` with the app's default memory limit (32 MiB: an app that
// outgrows it is OOM-killed on Cloud too, which is the behaviour compared). An app answers GET / with every case; when that fails (the worker
// or process ended, or the request timed out), each case is asked alone, restarting what died, and a case that never answers is recorded as
// "NO ANSWER: ...". queues is always asked case by case: its full run outlasts a request. Exit 0 when every start succeeded; the gate judges the rest.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NO_ANSWER, type Runtime } from "./parity-gate.ts";

const argv = process.argv.slice(2);
const [buildArg, runtimeArg, outArg] = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1] === "--only"));
const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1].split(",") : undefined;
if (!buildArg || !runtimeArg || !outArg) { console.error("usage: bun test/parity-answers.ts BUILD_DIR RUNTIME_DIR OUT_DIR [--only a,b]"); process.exit(2); }
const build = resolve(buildArg), runtime = resolve(runtimeArg), outDir = resolve(outArg);
const manifest: { apps: Record<string, { cases: string[]; sproutd: string; standalone: string }> } = JSON.parse(readFileSync(join(build, "apps.json"), "utf8"));
const names = Object.keys(manifest.apps).filter((n) => !only || only.includes(n)).sort();
const EACH = new Set(["queues"]);
// Settings an app's cases need on BOTH runtimes, so they answer alike (plan 018: an idle timeout the cases can wait out, a cap they can fill).
const APP_SETTINGS: Record<string, { limits: string; env: Record<string, string> }> = {
  "do-evict": { limits: "limits conf do-idle-ms 300 objects 4 do-wait-ms 700", env: { SB_DO_IDLE_MS: "300", SB_DO_MAX: "4", SB_DO_WAIT_MS: "700" } },
};            // asked case by case from the start
const TIMEOUT = Number(process.env.PARITY_TIMEOUT ?? 120) * 1000;
const EACH_TIMEOUT = 75_000;                 // queues cases: one that hangs must not stall the rest
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-parity-${process.pid}`);
mkdirSync(scratch, { recursive: true }); mkdirSync(outDir, { recursive: true }); mkdirSync(join(outDir, "logs"), { recursive: true });
const units: string[] = [];
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function ask(port: number, path: string, host: string, ms: number): Promise<Record<string, string> | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Host: host }, signal: AbortSignal.timeout(ms) });
    const text = await res.text();
    if (res.status !== 200) return null;
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
async function freePort(): Promise<number> { const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); const p = s.port; s.stop(true); return p; }
const stopUnit = (unit: string) => spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });

/** One running copy of an app: start() brings it up and returns its port (0 when it did not start), alive() says whether it is still there. */
interface Instance { host: string; start(): Promise<number>; alive(): boolean; stop(): void }
function standalone(app: string, dir: string): Instance {
  let child: ChildProcess | undefined, n = 0, unit = "";
  return {
    host: "x",
    async start() {
      const port = await freePort();
      unit = `sb-parity-sa-${process.pid}-${app}-${n++}`; units.push(unit);
      child = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "MemoryMax=1G", "-p", "MemorySwapMax=0", join(build, "standalone", app)],
        { cwd: dir, env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), SB_DATA_DIR: join(dir, "data"), ...APP_SETTINGS[app]?.env }, stdio: ["ignore", "ignore", "pipe"], detached: true });
      child.stderr!.on("data", (d) => writeFileSync(join(outDir, "logs", `${app}.standalone.log`), d, { flag: "a" }));
      // Up when the port answers (any reply: "__none__" is no case).
      for (let i = 0; i < 300; i++) {
        if (child.exitCode !== null) return 0;
        if (await fetch(`http://127.0.0.1:${port}/?case=__none__`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false)) return port;
        await sleep(100);
      }
      return 0;
    },
    alive: () => child !== undefined && child.exitCode === null,
    stop: () => { if (unit) stopUnit(unit); },
  };
}
function sproutd(app: string, dir: string): Instance {
  let child: ChildProcess | undefined, started = false, unit = "";
  return {
    host: "conf.localhost",
    async start() {
      if (!started) {
        for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, f), join(dir, f));
        writeFileSync(join(dir, "sproutd.conf"), `runtime ${dir}\nstate apps\nport 0\ncgroup on\nadmin admin.sock\napp conf ${join(build, "modules", `${app}.so`)}\nhost conf conf.localhost\n${APP_SETTINGS[app] ? APP_SETTINGS[app].limits + "\n" : ""}`);
        unit = `sb-parity-sd-${process.pid}-${app}`; units.push(unit); started = true;
        child = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(dir, "sproutd.conf")],
          { cwd: dir, stdio: ["ignore", "pipe", "pipe"], detached: true });
        child.stderr!.on("data", (d) => writeFileSync(join(outDir, "logs", `${app}.sproutd.log`), d, { flag: "a" }));
      }
      const c = child!;
      return new Promise<number>((done) => {
        let buf = "";
        const t = setTimeout(() => done(0), 20000);
        c.stdout!.on("data", (d) => { buf += d; const m = buf.match(/"port"\s*:\s*(\d+)/); if (m) { clearTimeout(t); done(Number(m[1])); } });
        c.once("exit", () => { clearTimeout(t); done(0); });
      });
    },
    // The host stays up when a worker dies (it restarts the worker with a backoff): only the host's own end counts.
    alive: () => child !== undefined && child.exitCode === null,
    stop: () => { if (unit) stopUnit(unit); },
  };
}

async function answers(inst: Instance, port: number, cases: string[], each: boolean, restarts: boolean): Promise<Record<string, string>> {
  let answer = each ? null : await ask(port, "/", inst.host, TIMEOUT);
  if (answer === null) {
    answer = {};
    for (const c of cases) {
      let got: Record<string, string> | null = null;
      for (let attempt = 0; attempt < 20 && got === null; attempt++) {
        if (restarts && !inst.alive()) { port = await inst.start(); if (!port) break; }
        got = await ask(port, `/?case=${c}`, inst.host, each ? EACH_TIMEOUT : TIMEOUT);
        if (got === null) await sleep(500);  // a worker restarts after a failure with a backoff
      }
      answer[c] = got?.[c] ?? `${NO_ANSWER}: no reply for this case alone (the ${restarts ? "process" : "worker"} ended, timed out or answered an error)`;
    }
  }
  for (const c of cases) if (!(c in answer)) answer[c] = `${NO_ANSWER}: the answer has no such case`;
  return answer;
}

const status: Record<string, Partial<Record<Runtime, string>>> = {};
let startFailures = 0;
try {
  for (const app of names) {
    const info = manifest.apps[app];
    status[app] = { sproutd: info.sproutd, standalone: info.standalone };
    for (const [runtimeName, make] of [["standalone", standalone], ["sproutd", sproutd]] as const) {
      if (info[runtimeName] !== "ok") continue;
      const t0 = Date.now();
      const dir = join(scratch, `${app}-${runtimeName}`); mkdirSync(dir, { recursive: true });
      const inst = make(app, dir);
      try {
        const port = await inst.start();
        if (!port) { status[app][runtimeName] = "did not start (see logs/)"; startFailures++; console.log(`${app} ${runtimeName}: did not start`); continue; }
        const got = await answers(inst, port, info.cases, EACH.has(app), runtimeName === "standalone");
        writeFileSync(join(outDir, `${app}.${runtimeName}.json`), JSON.stringify(got, null, 1));
        const lost = Object.values(got).filter((v) => v.startsWith(NO_ANSWER)).length;
        console.log(`${app} ${runtimeName}: ${Object.keys(got).length} cases${lost ? `, ${lost} without an answer` : ""} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      } finally { inst.stop(); }
    }
  }
} finally {
  for (const u of units) stopUnit(u);
  writeFileSync(join(outDir, "build.json"), JSON.stringify({ apps: status }, null, 1));
  if (!process.env.PARITY_KEEP && existsSync(scratch)) rmSync(scratch, { recursive: true, force: true });
}
process.exit(startFailures ? 1 : 0);
