// Shared by the A3 and A12 smokes (egress-limits-smoke.ts, token-isolation-smoke.ts): start a native-host daemon on a stand-in runtime
// inside a delegated systemd --user scope (Linux, cgroup v2), ask it things over HTTP and its admin socket, stop it. Never prints a token.
import { spawn } from "bun";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";

export const checks: { check: string; ok: boolean; detail: string }[] = [];
export function check(name: string, ok: boolean, detail: unknown = "") {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : String(detail).slice(0, 300));
}
export function finish(): never {
  console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
  process.exit(checks.length && checks.every((c) => c.ok) ? 0 : 1);
}
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function scratchDir(tag: string, runtimeModule: string) {
  const dir = join(process.env.TMPDIR ?? "/tmp", `sb-${tag}-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  symlinkSync(resolve(runtimeModule), join(dir, "module-a.so"));
  writeFileSync(join(dir, "app.so"), "");
  return dir;
}

export type Daemon = { port: number; admin: (line: string) => Promise<string>; get: (host: string, path: string) => Promise<{ status: number; body: string }>; stop: () => Promise<void> };
export async function startDaemon(hostBin: string, dir: string, tag: string, conf: string[]): Promise<Daemon> {
  writeFileSync(join(dir, `${tag}.conf`), ["runtime .", `state state-${tag}`, "port 0", "cgroup on", `admin ${tag}.sock`, ...conf].join("\n") + "\n");
  const unit = `sb-${tag}-${process.pid}`;
  const proc = spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=256M", "-p", "MemorySwapMax=0", resolve(hostBin), "serve", join(dir, `${tag}.conf`)],
    { cwd: dir, stdout: "pipe", stderr: Bun.file(join(dir, `${tag}.stderr.log`)) });
  const reader = proc.stdout.getReader();
  let first = "";
  const deadline = Date.now() + 15000;
  while (!first.includes("\n") && Date.now() < deadline) { const { value, done } = await reader.read(); if (done) break; first += new TextDecoder().decode(value); }
  const port = JSON.parse(first.split("\n")[0]).port as number;
  return {
    port,
    admin: (line) => new Promise((res, rej) => {
      const s = connect(join(dir, `${tag}.sock`)); let data = "";
      s.on("connect", () => { s.write(line + "\n"); s.end(); }); s.on("data", (d) => (data += d)); s.on("end", () => res(data.trim())); s.on("error", rej);
    }),
    get: (host, path) => new Promise((res) => {
      const r = request({ host: "127.0.0.1", port, path, headers: { Host: host }, timeout: 70000 }, (m) => { let b = ""; m.on("data", (d) => (b += d)); m.on("end", () => res({ status: m.statusCode ?? 0, body: b })); });
      r.on("error", (e) => res({ status: 0, body: String(e) })); r.on("timeout", () => r.destroy()); r.end();
    }),
    stop: async () => { Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]); await proc.exited; },
  };
}
export const cleanup = (dir: string) => rmSync(dir, { recursive: true, force: true });
