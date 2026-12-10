// A timer started during module init (a compiled app's top-level setInterval: the
// prelude's cron, queue and alarm triggers) must not kill the worker. The host reported
// it on the request socket before attaching that socket, so the `cron` real app aborted
// at boot with "IPC write failed" (since B22, f9c980f).
//   bun test/init-timer-smoke.ts NATIVE_HOST_DIR   (Linux; the generation's native-host/,
//   with proof/init-timer-module.so from build-native-host.ts)
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/init-timer-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/init-timer-smoke.ts NATIVE_HOST_DIR (with native-host and proof/init-timer-module.so)");
  process.exit(2);
}
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-init-timer-${process.pid}`);
mkdirSync(scratch, { recursive: true });
symlinkSync(fixture, join(scratch, "module-a.so"));
writeFileSync(join(scratch, "app.so"), "");  // the stand-in runtime never loads its app
writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "path-routing on", "app t app.so", ""].join("\n"));
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};
const host = Bun.spawn([join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
const log = () => (existsSync(join(scratch, "apps/t.log")) ? readFileSync(join(scratch, "apps/t.log"), "utf8") : "");
try {
  const first = await Promise.race([
    host.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())),
    Bun.sleep(10000).then(() => ""),
  ]);
  const started = first.startsWith("{");
  check("the host starts with a timer set during init", started, started ? "" : (await new Response(host.stderr).text().catch(() => "")) + log());
  if (started) {
    const { port } = JSON.parse(first.split("\n")[0]);
    await Bun.sleep(200);
    const response = await fetch(`http://127.0.0.1:${port}/t/`).catch((e) => new Response(String(e), { status: 599 }));
    const body = await response.text();
    check("the worker answers", response.status === 200, `${response.status} ${body}`);
    check("the init timer fired", body === "fired=1", body);
    check("the worker log has no IPC failure", !/IPC write failed|terminate/.test(log()), log());
  }
} finally {
  host.kill();
  await host.exited;
  rmSync(scratch, { recursive: true, force: true });
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ checks, passed, total: checks.length }));
process.exit(passed === checks.length && checks.length === 4 ? 0 : 1);
