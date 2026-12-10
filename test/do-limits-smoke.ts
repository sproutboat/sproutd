// Durable Object limits and the objects verb on the admin socket (plan 018 phase 3), against any module; the host side only.
//   bun test/do-limits-smoke.ts RUNTIME_DIR APP.so
// Linux, cgroup v2, systemd --user. Checks `limits ID do-idle-ms|objects|do-wait-ms N`: valid and invalid values, the reply, that a config line sets them, and `objects ID` before any worker has reported (the counters themselves are checked
// by do-evict-smoke.ts, which needs a generation whose prelude evicts). A host with an older worker module ignores what it does not know.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const [runtimeArg, moduleArg] = process.argv.slice(2);
if (!runtimeArg || !moduleArg) { console.error("usage: bun test/do-limits-smoke.ts RUNTIME_DIR APP.so"); process.exit(2); }
const runtime = resolve(runtimeArg), module = resolve(moduleArg);
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok, detail: detail.slice(0, 300) }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`); };

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-do-limits-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "cgroup on", "admin admin.sock",
  `app tuned ${module}`, "host tuned tuned.localhost", "limits tuned memory-mb 32 do-idle-ms 2000 objects 128",
  `app plain ${module}`, "host plain plain.localhost", ""].join("\n"));
const unit = `sb-do-limits-${process.pid}`;
const host = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0",
  join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
let stderr = "";
host.stderr!.on("data", (d) => { stderr += d; });
const admin = (line: string) => new Promise<string>((done) => {
  const s = net.connect(join(scratch, "admin.sock"));
  let data = "";
  s.on("data", (d) => { data += d; }).on("end", () => done(data.trim())).on("error", (e) => done(String(e)));
  s.end(line + "\n");
});
try {
  const first = await new Promise<string>((done) => { host.stdout!.once("data", (d) => done(String(d))); setTimeout(() => done(""), 20000); });
  if (!first.startsWith("{")) throw new Error(`the host did not start: ${stderr.slice(0, 300)}`);
  check("a config line sets the keys", (await admin("limits tuned")).includes("do-idle-ms=2000 objects=128"), await admin("limits tuned"));
  check("an app with none prints what it always did", !/do-idle-ms|objects=|do-wait-ms/.test(await admin("limits plain")), await admin("limits plain"));
  const set = await admin("limits plain do-idle-ms 0 objects 4 do-wait-ms 250");
  check("the admin socket sets all three", set.includes("do-idle-ms=0") && set.includes("objects=4") && set.includes("do-wait-ms=250"), set);
  for (const bad of ["do-idle-ms 50", "do-idle-ms 700000", "objects 0", "objects 100001", "do-wait-ms 5", "objects x"])
    check(`"${bad}" is refused`, (await admin(`limits plain ${bad}`)).startsWith("error usage"), await admin(`limits plain ${bad}`));
  check("the usage names the new keys", (await admin("limits plain objects 0")).includes("do-idle-ms 0|100-600000"));
  check("the values stayed", (await admin("limits plain")).includes("objects=4"), await admin("limits plain"));
  check("objects ID before any report", (await admin("objects plain")) === "ok plain -", await admin("objects plain"));
  check("objects of an unknown app", (await admin("objects nope")) === "error unknown app", await admin("objects nope"));
} catch (e) {
  check("the smoke ran", false, String(e));
} finally {
  spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });
  rmSync(scratch, { recursive: true, force: true });
  const passed = checks.filter((c) => c.ok).length;
  console.log(JSON.stringify({ checks, passed, total: checks.length }));
  process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
}
