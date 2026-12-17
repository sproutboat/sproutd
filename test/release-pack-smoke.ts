#!/usr/bin/env bun
// The files a release would publish, installed and run on this machine, before any tag exists.
//
//   bun test/release-pack-smoke.ts DIST VERSION
//
// DIST holds what scripts/stage-release.sh and build/kit.ts wrote for this machine's architecture (sproutd-VERSION-linux-x64.tar.gz
// and sproutd-kit-VERSION.tar.gz, or the -linux-arm64 pair); VERSION is the version they were packed with. This is the `visits` step of
// test/release-gate.sh with a local web server standing in for the GitHub release:
//   1. DIST is copied to a mirror directory beside a checksums file (scripts/release-checksums.sh) and served over http on loopback.
//   2. scripts/install.sh installs from it, as a user does (SPROUTD_DOWNLOAD_BASE, and the http test hatch): the daemon, the kit, and
//      the Bun the kit runs on (downloaded from Bun's GitHub release, checked against the installer's pinned SHA-256).
//   3. `sproutd --version` prints `sproutd VERSION`.
//   4. A Worker with a KV binding is compiled by the installed kit (the first compile downloads Zig) and served by the installed
//      daemon: two requests answer "Visit 1." and "Visit 2.".
//   5. The compiled module is an ELF for this machine (x86-64 or aarch64).
// Linux, no root, nothing outside a scratch directory (a fresh HOME inside it). Exit 0 when every check passes.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const [distArg, version] = process.argv.slice(2);
if (!distArg || !version || !existsSync(distArg)) {
  console.error("usage: bun test/release-pack-smoke.ts DIST VERSION");
  process.exit(2);
}
if (process.platform !== "linux") {
  console.error("release pack smoke: Linux only");
  process.exit(2);
}
const arch = process.arch === "arm64" ? "arm64" : "x64";
const machine = arch === "arm64" ? 183 : 62; // ELF e_machine: aarch64, x86-64
const dist = resolve(distArg);
const work = mkdtempSync(join(tmpdir(), "sproutd-pack-smoke-"));
const home = join(work, "home");
mkdirSync(home, { recursive: true });

const fail = (why: string): never => {
  console.error(`release pack smoke (${arch}): ${why}`);
  throw new Error(why);
};
const ok = (what: string) => console.log(`ok: ${what}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: ReturnType<typeof spawn> | undefined;
let mirrorServer: ReturnType<typeof Bun.serve> | undefined;
const logs: string[] = [];
try {
  // 1. The mirror: the release's files and its checksums file, as GitHub serves them.
  const mirror = join(work, "mirror");
  cpSync(dist, mirror, { recursive: true });
  const sums = spawnSync("sh", [join(ROOT, "scripts/release-checksums.sh"), mirror, version, `v${version}`, "sproutboat/sproutd", "0".repeat(40)], { encoding: "utf8" });
  if (sums.status !== 0) fail(`release-checksums.sh: ${sums.stderr}`);
  writeFileSync(join(mirror, `sproutd-${version}-checksums.json`), sums.stdout);
  mirrorServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const file = Bun.file(join(mirror, new URL(req.url).pathname.replace(/^\/+/, "")));
      return new Response(file, { status: 200 });
    },
  });
  const base = `http://127.0.0.1:${mirrorServer.port}`;

  // 2. The installer, as a user runs it.
  const prefix = join(work, "prefix");
  // Not spawnSync: the mirror above is served by this process, so its event loop must keep running while the installer downloads.
  const install = Bun.spawn(["sh", join(ROOT, "scripts/install.sh"), "--prefix", prefix], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: work, SPROUTD_VERSION: version, SPROUTD_DOWNLOAD_BASE: base, SPROUTD_ALLOW_HTTP: "1" },
  });
  const [installOut, installErr, installCode] = await Promise.all([new Response(install.stdout).text(), new Response(install.stderr).text(), install.exited]);
  console.log(installOut);
  if (installCode !== 0) fail(`install.sh exited ${installCode}: ${installErr}`);
  ok(`install.sh installed sproutd ${version} from the mirror`);
  const sproutd = join(prefix, "bin/sproutd");

  // 3. The version.
  const versionOut = spawnSync(sproutd, ["--version"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: home } });
  if (versionOut.stdout.trim() !== `sproutd ${version}`) fail(`sproutd --version printed '${versionOut.stdout.trim()}'`);
  ok(`sproutd --version = sproutd ${version}`);

  // 4. Compile with the installed kit, serve with the installed daemon.
  const app = join(work, "visits");
  mkdirSync(join(app, "src"), { recursive: true });
  writeFileSync(
    join(app, "wrangler.jsonc"),
    JSON.stringify({ name: "visits", main: "src/index.js", compatibility_date: "2026-11-18", kv_namespaces: [{ binding: "KV", id: "kv_visits" }] }),
  );
  writeFileSync(
    join(app, "src/index.js"),
    `export default {
  async fetch(request, env) {
    const visits = Number((await env.KV.get("visits")) ?? "0") + 1;
    await env.KV.put("visits", String(visits));
    return new Response("Visit " + visits + ".");
  },
};
`,
  );
  const port = 20000 + Math.floor(Math.random() * 20000);
  const logFile = join(work, "serve.log");
  const logFd = Bun.file(logFile).writer();
  // The workflow may seed the verified Zig archive (SPROUTD_ZIG_ARCHIVE) so a slow ziglang.org download
  // cannot fail this smoke; build/deps.ts still checks the archive against its pinned SHA-256.
  const zigSeed = process.env.SPROUTD_ZIG_ARCHIVE ? { SPROUTD_ZIG_ARCHIVE: process.env.SPROUTD_ZIG_ARCHIVE } : {};
  server = spawn(sproutd, ["serve", "--state", join(work, "state"), "--listen", `127.0.0.1:${port}`, app], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "", HOME: home, ...zigSeed },
  });
  let log = "";
  const onData = (d: Buffer) => {
    log += d;
    logFd.write(d);
  };
  server.stdout!.on("data", onData);
  server.stderr!.on("data", onData);
  logs.push(logFile);
  let exited = false;
  server.on("exit", () => (exited = true));
  const started = Date.now();
  while (!/serving [0-9]+ app\(s\) on http/.test(log)) {
    if (exited) fail(`sproutd serve exited before it served:\n${log.slice(-1500)}`);
    if (Date.now() - started > 25 * 60_000) fail("sproutd serve did not start in 25 minutes");
    await sleep(500);
  }
  ok(`serve is up after ${Math.round((Date.now() - started) / 1000)} s (compile included)`);
  const visit = async () => (await fetch(`http://127.0.0.1:${port}/`, { headers: { Host: `visits.localhost:${port}` } })).text();
  const first = await visit();
  const second = await visit();
  if (first !== "Visit 1." || second !== "Visit 2.") fail(`two requests answered '${first}' and '${second}'`);
  ok("visits: Visit 1. then Visit 2.");

  // 5. The module is for this machine.
  const module = join(app, ".sproutboat/build/sproutd/module.so");
  const header = readFileSync(module).subarray(0, 20);
  if (header.readUInt32BE(0) !== 0x7f454c46) fail("module.so is not an ELF file");
  if (header.readUInt16LE(18) !== machine) fail(`module.so is for ELF machine ${header.readUInt16LE(18)}, not ${machine} (${arch})`);
  ok(`module.so is an ELF for ${arch}`);

  server.kill("SIGTERM");
  const stopped = Date.now();
  while (!exited && Date.now() - stopped < 30_000) await sleep(100);
  if (!exited) fail("sproutd did not stop on SIGTERM in 30 s");
  ok("sproutd stopped on SIGTERM");
  console.log(`release pack smoke (${arch}): PASSED for ${version}`);
} catch (error) {
  if (server && server.exitCode === null) server.kill("SIGKILL");
  for (const file of logs) if (existsSync(file)) console.error(`---- tail of ${file} ----\n${readFileSync(file, "utf8").slice(-2500)}`);
  console.error(String(error));
  process.exitCode = 1;
} finally {
  mirrorServer?.stop(true);
  rmSync(work, { recursive: true, force: true });
}
