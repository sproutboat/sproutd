// An app's log is the host's file with a hard cap, and a tenant that floods it cannot hurt the host or its neighbours.
//   bun test/log-cap-smoke.ts NATIVE_HOST_DIR   (Linux; the build's native-host and proof/quota-module.so, from
//   `bun build/host-smoke-build.ts DIR quota-module`; no root, no uids, no cgroup; skips when the fixture is not in this tree)
// The stand-in runtime (test/fixtures/quota-module.c) writes console output as fast as the descriptor takes it. The smoke checks that its stdout
// is a pipe (no descriptor on the log file), that the file never passes `log-max` by more than one 64 KiB chunk however much is written, that
// the rotated part is the old file renamed, that the output is paced to `log-rate`, that a neighbour's latency does not move, and that purge leaves
// no log behind even when the retired worker's last lines are still in the pipe.
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { missingClosed } from "./closed-files";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/quota-module.so");
// quota-module.c is a host-only fixture that is not in this repository: without it there is no flood to measure, so the smoke skips
// (and fails instead with SPROUTD_REQUIRE_CLOSED=1, so a run that is meant to have the fixture goes red when it is missing).
if (existsSync(join(dir, "native-host")) && !existsSync(fixture)) {
  missingClosed("proof/quota-module.so", "the log cap smoke");
  process.exit(0);
}
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/log-cap-smoke.ts NATIVE_HOST_DIR (with native-host and proof/quota-module.so)");
  process.exit(2);
}
const LOG_MAX = 1 << 20, LOG_RATE = 16 << 20, CHUNK = 64 << 10, FLOOD_MB = 64;
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-logcap-${process.pid}`);
mkdirSync(scratch, { recursive: true });
symlinkSync(fixture, join(scratch, "module-a.so"));
for (const f of ["a.so", "b.so"]) writeFileSync(join(scratch, f), "");
writeFileSync(join(scratch, "sproutd.conf"), [
  "runtime .", "state state", "port 0", "admin admin.sock", "reap-ms 500", `log-max ${LOG_MAX}`, ...(process.env.SB_LOGCAP_CONTROL ? [] : [`log-rate ${LOG_RATE}`]),  // SB_LOGCAP_CONTROL=1: the same run against a host from before S7, which does not know log-rate
  "app a a.so", "host a a.localhost", "limits a wall-ms 120000 cpu-ms 120000",
  "app b b.so", "host b b.localhost", "",
].join("\n"));
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail}`.trimEnd());
};
const host = Bun.spawn([join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
const admin = (line: string) => new Promise<string>((done, fail) => {
  const s = connect(join(scratch, "admin.sock")); let buf = "";
  s.on("connect", () => s.write(line + "\n"));
  s.on("data", (d) => { buf += d; if (buf.includes("\n")) { s.end(); done(buf.trim()); } });
  s.on("error", fail);
});
const size = (p: string) => { try { return statSync(p).size; } catch { return -1; } };
const ino = (p: string) => { try { return statSync(p).ino; } catch { return -1; } };
try {
  const first = await Promise.race([host.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())), Bun.sleep(10000).then(() => "")]);
  if (!first.startsWith("{")) throw new Error("the host did not start: " + (await new Response(host.stderr).text().catch(() => "")));
  const { port } = JSON.parse(first.split("\n")[0]);
  const get = async (id: string, path: string) => {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { host: `${id}.localhost:${port}` } }).catch(() => new Response("", { status: 599 }));
    return { status: r.status, text: await r.text() };
  };
  const state = join(scratch, "state"), logA = join(state, "a.log"), logB = join(state, "b.log");

  const who = await get("a", "/who");
  check("the worker's stdout and stderr are a pipe, not the log file", /fd1=pipe:/.test(who.text) && /fd2=pipe:/.test(who.text), who.text);
  await get("a", "/line?text=marker-one");
  await Bun.sleep(300);
  check("console output reaches the host's log file", existsSync(logA) && readFileSync(logA, "utf8").includes("marker-one"), existsSync(logA) ? readFileSync(logA, "utf8").slice(0, 200) : "no log");

  // A worker that is reaped and woken again gets a new pipe each time: the lines of every incarnation arrive, and no descriptor is left behind.
  const fdCount = () => readdirSync(`/proc/${host.pid}/fd`).length;
  const fdsBefore = fdCount();
  for (let i = 0; i < 6; i++) { await get("a", `/line?text=respawn-${i}`); await Bun.sleep(1300); }
  const text = readFileSync(logA, "utf8");
  check("every incarnation of a reaped and re-woken worker logs through its own pipe", [0, 1, 2, 3, 4, 5].every((i) => text.includes(`respawn-${i}`)), text.slice(-200));
  check(`the frontend leaks no descriptor across six respawns (${fdsBefore} before, ${fdCount()} after)`, fdCount() <= fdsBefore + 1, `${fdsBefore} -> ${fdCount()}`);

  // The flood: sample the file size and the inode of the live log while it runs, and a neighbour's latency.
  let maxLog = 0, maxRotated = 0;
  const inodes = new Set<number>();
  let flooding = true;
  const watcher = (async () => {
    while (flooding) {
      maxLog = Math.max(maxLog, size(logA)); maxRotated = Math.max(maxRotated, size(logA + ".1"));
      const i = ino(logA); if (i > 0) inodes.add(i);
      await Bun.sleep(5);
    }
  })();
  const latencies: number[] = [];
  const neighbour = (async () => {
    while (flooding) { const t = performance.now(); const r = await get("b", "/ok"); latencies.push(performance.now() - t); if (r.status !== 200) latencies.push(1e6); await Bun.sleep(20); }
  })();
  const baseline: number[] = [];
  for (let i = 0; i < 30; i++) { const t = performance.now(); await get("b", "/ok"); baseline.push(performance.now() - t); }
  const t0 = performance.now();
  const flood = await get("a", `/log?mb=${FLOOD_MB}`);
  const seconds = (performance.now() - t0) / 1000;
  flooding = false; await Promise.all([watcher, neighbour]);
  check("the flooding request completes", flood.status === 200 && flood.text.includes(`wrote=${FLOOD_MB << 20}`), flood.text);
  // 64 MiB at 16 MiB/s with a 4 MiB burst: about 3.75 s at the least. Without pacing the pipe would take well under a second.
  check(`the output is paced to log-rate (${seconds.toFixed(1)} s for ${FLOOD_MB} MiB at ${LOG_RATE >> 20} MiB/s)`, seconds >= 2.5 && seconds < 60, String(seconds));
  check(`the log never passed log-max by more than one chunk (peak ${maxLog} of ${LOG_MAX + CHUNK})`, maxLog > 0 && maxLog <= LOG_MAX + CHUNK, String(maxLog));
  check(`the rotated part is capped the same way (peak ${maxRotated})`, maxRotated > 0 && maxRotated <= LOG_MAX + CHUNK, String(maxRotated));
  check("rotation is a rename: the rotated part is a file the live log once was", inodes.has(ino(logA + ".1")), `${ino(logA + ".1")} not in ${[...inodes]}`);
  const worst = Math.max(...latencies), calm = Math.max(...baseline);
  console.log(`INFO neighbour latency: ${calm.toFixed(0)} ms worst before the flood, ${worst.toFixed(0)} ms worst during it (${latencies.length} samples); flood ${seconds.toFixed(1)} s, log peak ${maxLog}, rotated peak ${maxRotated}`);
  check(`a neighbour kept its latency during the flood (${latencies.length} samples)`, latencies.length > 20 && worst < 500, `max ${worst.toFixed(0)} ms, baseline ${calm.toFixed(0)} ms`);
  const after = await get("a", "/line?text=marker-after-flood");
  await Bun.sleep(300);
  check("the app still logs after the flood", after.status === 200 && readFileSync(logA, "utf8").includes("marker-after-flood"));
  check("the neighbour's log has only its own lines", !existsSync(logB) || !readFileSync(logB, "utf8").includes("marker-"));

  // purge: the retired worker's last lines are still arriving
  const slow = get("a", `/log?mb=8`);
  await Bun.sleep(150);
  check("remove answers ok", (await admin("remove a")).startsWith("ok"));
  await slow;
  const purged = await admin("purge a");
  await Bun.sleep(1500);
  check("purge answers ok", purged.startsWith("ok"), purged);
  check("no log or state is left after purge, even from the retired worker's last lines", !existsSync(join(state, "a")) && !existsSync(logA) && !existsSync(logA + ".1"), readdirSync(state).join(","));
  check("the neighbour still answers", (await get("b", "/ok")).status === 200);

  // purge of an app with no state directory (it never started, or an earlier purge died after removing the directory): its logs, spool and stored versions go too
  const ghost = join(state, "ghost");
  writeFileSync(ghost + ".log", "x"); writeFileSync(ghost + ".log.1", "x");
  mkdirSync(ghost + ".versions", { recursive: true }); writeFileSync(join(ghost + ".versions", "v1.so"), "x");
  mkdirSync(ghost + ".ltx", { recursive: true }); writeFileSync(join(ghost + ".ltx", "f"), "x");
  const ghostPurge = await admin("purge ghost");
  check("purge of an id with no state directory answers ok", ghostPurge === "ok purged ghost", ghostPurge);
  check("and still removes its log, rotated log, stored versions and spool", !["", ".log", ".log.1", ".versions", ".ltx"].some((x) => existsSync(ghost + x)), readdirSync(state).join(","));
} catch (e) {
  failed++;
  console.log("FAIL smoke error: " + (e as Error).message);
} finally {
  host.kill();
  await host.exited;
  if (failed === 0) rmSync(scratch, { recursive: true, force: true }); else console.log("kept " + scratch);
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
