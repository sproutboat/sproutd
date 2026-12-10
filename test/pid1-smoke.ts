// The daemon as PID 1 (design 041 section 9). The fork server and each worker used to read `getppid()==1` as "my parent died": when the daemon is the
// entrypoint of a container its live children have exactly that parent, so the fork server exited 125 before it spawned anything and no app ever
// served. They now compare with the pid their parent had before the fork (src/parent-guard.h).
//   bun test/pid1-smoke.ts NATIVE_HOST_DIR   (Linux; the generation's native-host/ with proof/init-timer-module.so)
// 1. In a new pid namespace (unshare --pid --fork --mount-proc, through a user namespace, or sudo when those are refused) the host is PID 1 and its
//    app answers. Skipped, with a SKIP line, where no way to make a pid namespace works.
// 2. Outside any namespace, killing the daemon still ends its fork server and worker (PR_SET_PDEATHSIG, which the new check must not have lost).
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/init-timer-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/pid1-smoke.ts NATIVE_HOST_DIR (with native-host and proof/init-timer-module.so)");
  process.exit(2);
}
const base = join(process.env.TMPDIR ?? "/tmp", `sb-pid1-${process.pid}`);
const scratches: string[] = [];
/** A directory with the stand-in runtime and a config for app t. Each run gets its own: a daemon started through sudo leaves root-owned files in its. */
function makeScratch(name: string): string {
  const d = join(base, name);
  mkdirSync(d, { recursive: true });
  symlinkSync(fixture, join(d, "module-a.so"));
  writeFileSync(join(d, "app.so"), "");
  writeFileSync(join(d, "sproutd.conf"), ["runtime .", "state apps", "port 0", "path-routing on", "app t app.so", ""].join("\n"));
  scratches.push(d);
  return d;
}
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};
const decoder = new TextDecoder();

/** The ways to get a pid namespace, tried in order: a user namespace (no privilege), then sudo. The first that runs `true` inside one. */
function pidNamespacePrefix(): string[] | null {
  const tries = [
    ["unshare", "--user", "--map-root-user", "--pid", "--fork", "--kill-child", "--mount-proc"],
    ["sudo", "-n", "unshare", "--pid", "--fork", "--kill-child", "--mount-proc"],
  ];
  for (const prefix of tries) {
    try {
      const r = Bun.spawnSync([...prefix, "sh", "-c", "test $$ -eq 1"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      if (r.exitCode === 0) return prefix;
    } catch {}
  }
  return null;
}

async function startLine(host: ReturnType<typeof Bun.spawn>, ms = 15000): Promise<string> {
  const reader = (host.stdout as ReadableStream<Uint8Array>).getReader();
  const first = await Promise.race([reader.read().then((r) => decoder.decode(r.value ?? new Uint8Array())), Bun.sleep(ms).then(() => "")]);
  return first.split("\n")[0];
}
const children = (pid: number): number[] => {
  try { return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; }
};
const descendants = (pid: number): number[] => [pid, ...children(pid).flatMap(descendants)];
const alive = (pid: number) => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test((() => { try { return readFileSync(`/proc/${pid}/status`, "utf8"); } catch { return ""; } })());

try {
  const prefix = pidNamespacePrefix();
  if (!prefix) console.log("SKIP the pid namespace check: neither `unshare --user --map-root-user --pid` nor `sudo -n unshare --pid` works here");
  else {
    const scratch = makeScratch("ns");
    const host = Bun.spawn([...prefix, join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    try {
      const line = await startLine(host);
      check("the host starts as PID 1 of a pid namespace", line.startsWith("{"), line);
      if (line.startsWith("{")) {
        const { port } = JSON.parse(line);
        await Bun.sleep(300);
        const response = await fetch(`http://127.0.0.1:${port}/t/`).catch((e) => new Response(String(e), { status: 599 }));
        const body = await response.text();
        check("its app answers: the fork server did not take its live parent (pid 1) for a dead one", response.status === 200 && body === "fired=1", `${response.status} ${body}`);
      }
    } finally {
      // The test's own tree, by the pids read from /proc: through sudo the daemon is root's and PID 1 of its namespace, which a SIGTERM to sudo does not end.
      const tree = descendants(host.pid);
      for (const pid of [...tree].reverse()) {
        if (prefix[0] === "sudo") Bun.spawnSync(["sudo", "-n", "kill", "-KILL", String(pid)], { stdout: "ignore", stderr: "ignore" });
        else try { process.kill(pid, "SIGKILL"); } catch {}
      }
      await host.exited;
    }
    const stderr = await new Response(host.stderr).text();
    check("no worker failed to start in the namespace run", !/initialization failed|OS boundary unavailable/.test(stderr), stderr);
  }

  // Outside a namespace: the parent's death still takes the fork server and the worker with it.
  const plain = makeScratch("plain");
  const host = Bun.spawn([join(dir, "native-host"), "serve", join(plain, "sproutd.conf")], { cwd: plain, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const line = await startLine(host);
  check("the host starts as an ordinary process", line.startsWith("{"), line);
  if (line.startsWith("{")) {
    const { port } = JSON.parse(line);
    await Bun.sleep(300);
    await fetch(`http://127.0.0.1:${port}/t/`).then((r) => r.text()).catch(() => "");
    const forkServers = children(host.pid);
    const workers = forkServers.flatMap(children);
    check("the host has a fork server with a worker under it", forkServers.length >= 1 && workers.length >= 1, `fork servers ${forkServers} workers ${workers}`);
    process.kill(host.pid, "SIGKILL"); // the recorded pid of the host this test started
    await host.exited;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && [...forkServers, ...workers].some(alive)) await Bun.sleep(100);
    check("killing the daemon ends its fork server and its worker (PR_SET_PDEATHSIG)", [...forkServers, ...workers].every((p) => !alive(p)), `still alive: ${[...forkServers, ...workers].filter(alive)}`);
  } else {
    host.kill();
    await host.exited;
  }
} finally {
  for (const d of scratches) {
    try { rmSync(d, { recursive: true, force: true }); } catch { Bun.spawnSync(["sudo", "-n", "rm", "-rf", d], { stdout: "ignore", stderr: "ignore" }); }
  }
  try { rmSync(base, { recursive: true, force: true }); } catch {}
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(passed === checks.length ? 0 : 1);
