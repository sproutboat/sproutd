#!/usr/bin/env bun
/**
 * Score one conformance app on sproutd: RUNTIME_DIR APP.so REFERENCE.json [SCORE.json].
 * Linux, systemd --user. Serves APP.so alone under `native-host serve`, asks GET / (every case,
 * as conformance/bindings/*.js answer it; when the worker ends, each case alone) and compares the answer with REFERENCE.json through
 * compare.ts beside this file. Exit status is compare.ts's. SCORE_MEMORY_MB raises the app's memory limit (default 32 MiB);
 * SCORE_TIMEOUT sets the per-request timeout in seconds (default 120); SCORE_EACH=1 asks each case alone from the start
 * (queues.js: its full run outlasts the timeout, and an abandoned run keeps going in the worker).
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, resolve } from "node:path";

const [runtimeArg, appArg, referenceArg, scoreArg] = process.argv.slice(2);
if (!runtimeArg || !appArg || !referenceArg) {
  console.error("usage: bun test/bindings/serve-score.ts RUNTIME_DIR APP.so REFERENCE.json [SCORE.json]");
  process.exit(2);
}
const runtime = resolve(runtimeArg), app = resolve(appArg), reference = resolve(referenceArg);
const score = scoreArg ? resolve(scoreArg) : undefined;
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-score-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
const memory = process.env.SCORE_MEMORY_MB;
writeFileSync(
  join(scratch, "sproutd.conf"),
  `runtime ${scratch}\nstate apps\nport 0\ncgroup on\nadmin admin.sock\napp conf ${app}\nhost conf conf.localhost\n` +
    (memory ? `limits conf memory-mb ${memory}\n` : ""),
);
const unit = `sb-score-${process.pid}`;
const timeoutMs = Number(process.env.SCORE_TIMEOUT ?? "120") * 1000;
const host = Bun.spawn(
  ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) },
);
function readLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const pump = async (): Promise<string> => {
    while (!buffered.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) return buffered;
      buffered += decoder.decode(value, { stream: true });
    }
    return buffered.slice(0, buffered.indexOf("\n"));
  };
  return pump();
}
function ask(port: number, path: string): Promise<Record<string, unknown> | null> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { Host: `conf.localhost:${port}` }, timeout: timeoutMs, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        if (res.statusCode !== 200) return done(null);
        try {
          done(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        } catch {
          done(null);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => done(null));
    req.end();
  });
}
try {
  const { port } = JSON.parse(await readLine(host.stdout)) as { port: number };
  let answer: Record<string, unknown> | null = null;
  if (!process.env.SCORE_EACH) answer = await ask(port, "/");
  if (answer === null) {
    // One case can take the worker down (or past its memory limit); ask for each alone.
    // The worker restarts after a failure (C1), with a backoff, hence the pause.
    answer = {};
    for (const c of Object.keys((JSON.parse(await Bun.file(reference).text()) as { cases: Record<string, string> }).cases)) {
      let found = false;
      for (let attempt = 0; attempt < 20; attempt++) {
        const one = await ask(port, `/?case=${c}`);
        if (one !== null) { Object.assign(answer, one); found = true; break; }
        await Bun.sleep(500);
      }
      if (!found) answer[c] = "CRASHED (the worker ended; see the app log)";
    }
  }
  writeFileSync(join(scratch, "answer.json"), JSON.stringify(answer));
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`], { stdout: "ignore", stderr: "ignore" });
}
const args = [join(import.meta.dir, "compare.ts"), reference, join(scratch, "answer.json"), ...(score ? [score] : [])];
const scored = Bun.spawnSync([process.execPath, ...args], { stdio: ["inherit", "inherit", "inherit"] });
process.exit(scored.exitCode);
