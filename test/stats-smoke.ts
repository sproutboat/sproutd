// Plan 019: the per-app counters match a driven load exactly (docs/operations.md, "Counters").
//   bun test/stats-smoke.ts NATIVE_HOST_DIR [--cgroup]   (Linux; the generation's native-host/ with proof/stats-module.so from
//   build-native-host.ts or a hand-compiled test/fixtures/stats-module.c). --cgroup needs a delegated scope (systemd-run --user --scope -p Delegate=yes).
// The stand-in runtime answers 200, 404, 418, the runtime's uncaught-exception 500, a CPU overrun and a wall overrun; the smoke also
// trips the rate limit and suspension, then compares `stats` with what the client saw, class by class and outcome by outcome.
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const cgroup = process.argv.includes("--cgroup");
const fixture = join(dir, "proof/stats-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/stats-smoke.ts NATIVE_HOST_DIR [--cgroup] (with native-host and proof/stats-module.so)");
  process.exit(2);
}
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-stats-${process.pid}`);
mkdirSync(scratch, { recursive: true });
symlinkSync(fixture, join(scratch, "module-a.so"));
writeFileSync(join(scratch, "app.so"), "");
writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "admin admin.sock", "reap-ms 1000", ...(cgroup ? ["cgroup on"] : []), "app s app.so", "host s s.localhost", ""].join("\n"));
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail}`.trimEnd());
};
// With cgroups the host must own a delegated scope of its own (it moves itself into ROOT/host), so it starts under systemd-run, as test/gc-limit-ab.ts does.
const unit = `sb-stats-${process.pid}`;
const argv = [join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")];
const host = Bun.spawn(cgroup ? ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", ...argv] : argv, { cwd: scratch, stdout: "pipe", stderr: "pipe" });
const admin = (line: string) => new Promise<string>((done, fail) => {
  const s = connect(join(scratch, "admin.sock")); let buf = "";
  s.on("connect", () => s.write(line + "\n"));
  s.on("data", (d) => { buf += d; if (buf.includes("\n")) { s.end(); done(buf.trim()); } });
  s.on("error", fail);
});
const stats = async (args = "*") => {
  const r = await admin(`stats ${args}`);
  if (!r.startsWith("ok ")) throw new Error(r);
  return JSON.parse(r.slice(3));
};
try {
  const first = await Promise.race([host.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())), Bun.sleep(10000).then(() => "")]);
  if (!first.startsWith("{")) throw new Error("the host did not start: " + (await new Response(host.stderr).text().catch(() => "")));
  const { port } = JSON.parse(first.split("\n")[0]);
  const get = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { host: `s.localhost:${port}` } }).catch(() => new Response("", { status: 599 })));
  const seen = { status: [0, 0, 0, 0, 0, 0], requests: 0 };
  const hit = async (path: string, times = 1) => {
    const out: number[] = [];
    for (let i = 0; i < times; i++) { const r = await get(path); await r.text(); out.push(r.status); seen.requests++; seen.status[Math.floor(r.status / 100)]++; }
    return out;
  };

  const before = (await stats("*")).apps.find((x: { id: string }) => x.id === "s");
  check("before any request every counter is zero", !before || (before.c.req === 0 && before.c.st.every((n: number) => n === 0)), JSON.stringify(before));
  const ok = await hit("/ok", 20), missing = await hit("/missing", 7), boom = await hit("/boom", 3), teapot = await hit("/teapot", 2);
  check("the load answers as the fixture says", ok.every((s) => s === 200) && missing.every((s) => s === 404) && boom.every((s) => s === 500) && teapot.every((s) => s === 418), JSON.stringify({ ok, missing, boom, teapot }));
  await admin("limits s cpu-ms 200 wall-ms 5000");  // the CPU budget must trip before the wall limit
  check("a CPU overrun is refused with 503", (await hit("/spin"))[0] === 503);
  await Bun.sleep(400);  // the restart backoff
  await admin("limits s cpu-ms 2000 wall-ms 300");
  check("a wall overrun is refused with 503", (await hit("/hang"))[0] === 503);
  await Bun.sleep(400);
  await admin("limits s cpu-ms 2000 wall-ms 30000");
  await admin("rate s 1 1");
  const limited = (await Promise.all(Array.from({ length: 6 }, () => hit("/ok")))).flat();
  await admin("rate s 0");
  const rateLimited = limited.filter((s) => s === 429).length;
  check("the rate limit refused some", rateLimited >= 1, JSON.stringify(limited));
  await admin("suspend s");
  const suspended = await hit("/ok", 3);
  await admin("resume s");
  check("a suspended app answers 503", suspended.every((s) => s === 503));
  await hit(`/due?at=${Date.now()}`);
  await Bun.sleep(1500);  // the due trigger is delivered on the 100 ms tick

  const a = await stats("*");
  const s = a.apps.find((x: { id: string }) => x.id === "s");
  check("stats * returns the app with an epoch and a revision", !!s && typeof a.epoch === "string" && a.rev > 0, JSON.stringify(a).slice(0, 300));
  const c = s.c;
  const sum = (v: number[]) => v.reduce((x, y) => x + y, 0);
  check("requests match exactly", c.req === seen.requests, `${c.req} vs ${seen.requests}`);
  check("status classes match the client's tally exactly", JSON.stringify(c.st) === JSON.stringify(seen.status), `${JSON.stringify(c.st)} vs ${JSON.stringify(seen.status)}`);
  const want = { ok: 20 + 7 + 2 + 1 + (limited.length - rateLimited - 0), exception: 3, cpu: 1, wall: 1, rate: rateLimited, suspended: 3 };
  check("outcomes match: exception, exceededCpu, exceededWallTime, rateLimited, suspended",
    c.out[1] === want.exception && c.out[2] === want.cpu && c.out[3] === want.wall && c.out[5] === want.rate && c.out[6] === want.suspended, JSON.stringify(c.out));
  check("every request is in exactly one outcome and one duration bucket", sum(c.out) === c.req && sum(c.dur) === c.req && sum(c.st) === c.req, JSON.stringify(c));
  check("the duration sum is positive and under the walls", c.dur_us > 0 && c.dur_us < seen.requests * 2_000_000, String(c.dur_us));
  // A worker that reports "local" is asked for due work whenever it starts, so triggers are more than the one the smoke asked for; the one a CPU overrun killed fails.
  check("triggers are counted apart from requests (other kinds, some ok, one killed)", c.trig[0] === 0 && c.trig[1] === 0 && c.trig[2] >= 1 && c.trig[3] === 1 && sum(c.trig) === s.ev.trig.length, JSON.stringify(c.trig));
  check("two worker crashes (CPU, wall) and the workers that woke after them", c.crashes === 2 && c.wakes >= 2, `crashes ${c.crashes} wakes ${c.wakes}`);
  check("the idle worker went to sleep after reap-ms", c.sleeps >= 1, String(c.sleeps));
  const ev = s.ev;
  check("the ring has the 3 uncaught exceptions and the 2 worker stops, numbered", ev.exc.length === 5 && ev.exc.map((e: { seq: number }) => e.seq).join() === "1,2,3,4,5"
    && ev.exc.filter((e: { outcome: string }) => e.outcome === "exception").length === 3 && ev.exc.filter((e: { outcome: string }) => e.outcome === "workerStopped").length === 2, JSON.stringify(ev.exc));
  check("the ring keeps no URL and the trigger run is there", !JSON.stringify(ev).includes("/boom") && ev.trig.length >= 2 && ev.trig.every((t: { msg: string }) => t.msg === "due"), JSON.stringify(ev.trig));
  if (cgroup) {
    // The worker is asleep by now: the counters kept what it used.
    check("with cgroup on, CPU was counted", c.cpu_us > 0, String(c.cpu_us));
    await get("/ok");
    await Bun.sleep(1500);
    const m = (await stats("s")).apps[0];
    check("with cgroup on, an awake worker's memory is read", m.mem > 0 && m.pk >= m.mem && m.lim === 33554432, JSON.stringify([m.mem, m.pk, m.lim]));
  }
  const again = await stats("*");
  check("a second read is identical, and a read since its revision is empty (idle costs nothing)", again.epoch === a.epoch && again.rev >= a.rev && (await stats(`* ${again.rev}`)).apps.length === 0);
  const one = await stats("s");
  check("stats ID reads the same app", one.apps[0].id === "s" && one.apps[0].c.req >= c.req);
  check("an unknown app and bad arguments are refused", (await admin("stats nope")).startsWith("error") && (await admin("stats * x")).startsWith("error"));
} catch (e) {
  failed++;
  console.log("FAIL", String(e));
} finally {
  if (cgroup) Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  host.kill();
  await host.exited;
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
