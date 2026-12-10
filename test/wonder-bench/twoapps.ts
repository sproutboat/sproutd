// Two different apps on one sproutd host: each tenant must answer with its own handler, in any order (the cached handler is per worker).
// bun twoapps.ts GEN_DIR SO_A SO_B
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const [gen, soA, soB] = process.argv.slice(2).map((p) => resolve(p)) as [string, string, string];
const dir = resolve("run/two-" + process.pid); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(gen, f), join(dir, f));
writeFileSync(join(dir, "sproutd.conf"), ["runtime .", "state apps", "port 0", "boot lazy", `app ta ${soA}`, "host ta ta.localhost", `app tb ${soB}`, "host tb tb.localhost", `app tc ${soA}`, "host tc tc.localhost", ""].join("\n"));
const child = spawn(join(gen, "native-host"), ["serve", join(dir, "sproutd.conf")], { cwd: dir, stdio: ["ignore", "pipe", "inherit"], detached: true });
let bad = 0;
try {
  const port = await new Promise<number>((r) => child.stdout!.once("data", (d) => r(JSON.parse(String(d)).port)));
  for (let i = 0; i < 60; i++) for (const [h, want] of [["ta", "ok"], ["tb", '{"path":"/x","name":"1"}'], ["tc", "ok"]] as const) {
    const r = await fetch(`http://127.0.0.1:${port}/x?name=1`, { headers: { host: h + ".localhost" } });
    const t = await r.text();
    if (t !== want || r.status !== 200 || (h === "tb" && !(r.headers.get("content-type") ?? "").startsWith("application/json"))) { bad++; console.log("MISMATCH", h, r.status, t); }
  }
} finally {
  // the host is detached in its own process group: kill the group even when a request rejects
  if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL");
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify({ twoApps: gen, mismatches: bad }));
process.exit(bad ? 1 : 0);
