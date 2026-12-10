// RSS and startup time of the Rust adapter.
//
//   bun deploy/api-rs/bench/measure.ts <path/to/sproutd-api> [runs]
//
// Each run starts the adapter against a fake admin socket (deploy/adapter/fake-admin.ts), measures
//   startup  spawn to the "listening" line, and spawn to the first answered GET /v1/health
//   idle     RSS two seconds after start
//   warm     RSS after 300 health/status calls and 20 deploys of a 0.4 MiB module (a real module's size)
//   big      peak RSS (VmHWM on Linux, sampled on macOS) and settled RSS after one 48 MiB deploy
// and prints one JSON object with the median of each across runs. On a shared box run it under
// `flock` and a `systemd-run --scope -p MemoryMax=...`, as the PR description does.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeAdmin } from "../../adapter/fake-admin";

const bin = process.argv[2];
const runs = Number(process.argv[3] ?? 7);
if (!bin) throw new Error("usage: measure.ts <sproutd-api binary> [runs]");
const TOKEN = "t".repeat(40);

function rssKiB(pid: number): { rss: number; hwm: number } {
  if (process.platform === "linux") {
    const s = readFileSync(`/proc/${pid}/status`, "utf8");
    const get = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(s)?.[1] ?? 0);
    return { rss: get("VmRSS"), hwm: get("VmHWM") };
  }
  const out = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]).stdout.toString().trim();
  return { rss: Number(out), hwm: 0 };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const elf = (n: number, tag: string) => {
  const b = new Uint8Array(n);
  b.set([0x7f, 0x45, 0x4c, 0x46]);
  b.set(new TextEncoder().encode(tag), 8);
  for (let i = 64; i < n; i += 4096) b[i] = (i / 4096 + tag.length) & 255; // not all zero pages
  return b;
};

async function once(command: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "sbd-bench-"));
  const state = join(dir, "state");
  mkdirSync(state);
  const fake = new FakeAdmin(state);
  await fake.start(join(dir, "admin.sock"));
  writeFileSync(join(dir, "token"), TOKEN);
  const socket = join(dir, "a.sock");
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`http://adapter${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, "x-sb-owner": "bench" }, unix: socket } as RequestInit);
  const t0 = performance.now();
  const child = Bun.spawn(command, {
    env: { PATH: process.env.PATH ?? "", SPROUTD_ADMIN_SOCKET: join(dir, "admin.sock"), SPROUTD_ADAPTER_SOCKET: socket, SPROUTD_ADAPTER_TOKEN_FILE: join(dir, "token"), SPROUTD_ADAPTER_STATE: join(dir, "adapter"), SPROUTD_STATE: state },
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  await reader.read();
  const listening = performance.now() - t0;
  let health = 0;
  for (;;) {
    try {
      if ((await call("/v1/health")).ok) break;
    } catch {}
    await Bun.sleep(1);
  }
  health = performance.now() - t0;
  await Bun.sleep(2000);
  const idle = rssKiB(child.pid).rss;
  let peak = idle;
  const sampler = setInterval(() => (peak = Math.max(peak, rssKiB(child.pid).rss)), 15);
  for (let i = 0; i < 300; i++) await call(i % 2 ? "/v1/health" : "/v1/projects/bench");
  const mod = (n: number, tag: string) => {
    const form = new FormData();
    form.set("module", new File([elf(n, tag)], "app.so"));
    return form;
  };
  for (let i = 0; i < 20; i++) {
    const r = await call("/v1/projects/bench/deploy", { method: "POST", body: mod(400 * 1024, `w${i}`) });
    if (!r.ok) throw new Error(`deploy failed: ${r.status} ${await r.text()}`);
  }
  await Bun.sleep(500);
  const warm = rssKiB(child.pid).rss;
  const r = await call("/v1/projects/bench/deploy", { method: "POST", body: mod(48 * 1024 * 1024, "big") });
  if (!r.ok) throw new Error(`big deploy failed: ${r.status} ${await r.text()}`);
  await Bun.sleep(3000);
  clearInterval(sampler);
  const after = rssKiB(child.pid);
  const bigPeak = Math.max(peak, after.hwm);
  child.kill(); // this child's own PID only
  await child.exited;
  fake.stop();
  rmSync(dir, { recursive: true, force: true });
  return { listening, health, idle, warm, bigPeak, bigSettled: after.rss };
}

const result: Record<string, Record<string, number>> = {};
for (const [name, command] of [["rust", [bin]]] as const) {
  const samples = [];
  for (let i = 0; i < runs; i++) samples.push(await once(command));
  result[name] = Object.fromEntries(Object.keys(samples[0]).map((k) => [k, Math.round(median(samples.map((s) => (s as Record<string, number>)[k])) * 10) / 10]));
}
console.log(JSON.stringify({ platform: `${process.platform}-${process.arch}`, runs, units: "ms for listening/health, KiB for the rest", ...result }, null, 2));
