// Paired per-app memory, a coarse sanity check, in bun (it replaces test/paired-mem.py):
// BASE_NATIVE CAND_NATIVE OUT.json [--apps 100] [--rounds 6] [--requests 5] [--threshold-kib 50]. Linux, cgroup v2, systemd --user.
//
// COARSE: it catches big leaks and false retention (tens of KiB per app and up), not ~10 KiB
// changes. Every boot shifts all its apps by a shared offset: in the 2026-10-22 A/A runs (the
// same payload on both sides) the per-round difference ranged about +/-60 KiB per app (-40
// to +116), and boot means of one payload ranged 1,106 to 1,232 KiB/app. It does not replace
// the 1,000-app density claim, which stays required for the porffor and prelude tiers.
// Two 6-round A/A runs gave +19.8 and +36.0 KiB (SE 23 and 19): an unchanged generation can
// occasionally fail +50, so rerun once before treating a failure as real.
//
// BASE_NATIVE and CAND_NATIVE are payload native/ directories (native-host, module-a.so,
// libsprout-native.so, app-I.so) holding the same programs slot by slot. Each run boots the
// first --apps apps in their own scope (MemoryMax=1536M, as density; one CPU, as the bench),
// sends each app --requests rounds of its bench request (/I/proof?x=11) and /I/runtime-app,
// waits 3 s and then 20 s idle (the idle collection, #287), and reads every app cgroup's
// memory.stat. Runs go base, cand, cand, base, ... (ABBA), so drift over time cancels.
//
// The statistic is anon KiB per app, candidate minus base. Per round: the mean over slots of
// the slot-paired difference; the gate uses the mean over rounds, with its standard error
// across rounds. The SE across slots is reported too but understates the noise: on box-a
// every app of one boot shares an offset (A/A 2026-10-22: boot means of the same payload
// 1,118 to 1,216 KiB/app, SD about 17-30 KiB), which pairing by slot cannot cancel. Anon, not
// memory.current: file pages are charged to whichever cgroup faults them first (page-cache
// state, not the generation; the archived Porffor upgrade notes); file per app is reported beside it.
// Fails (exit 1) when the mean difference exceeds --threshold-kib (default 50). Calibrate by
// running it with the same payload as both arguments (A/A); see the archived Porffor upgrade notes for the
// 2026-10-22 calibration, which is why the default --rounds is not 2.
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sleep } from "./bench-distinct.ts";

const args = process.argv.slice(2);
const opt = (k: string, d: string): string => { const i = args.indexOf(k); return i < 0 ? d : args[i + 1]!; };
const base = resolve(args[0] ?? ""), cand = resolve(args[1] ?? ""), out = resolve(args[2] ?? "");
const apps = Number(opt("--apps", "100")), rounds = Number(opt("--rounds", "6")), requests = Number(opt("--requests", "5"));
const threshold = Number(opt("--threshold-kib", "50.0"));
const uid = process.getuid!();
const SNAPSHOTS = (process.env.SB_PAM_SNAPSHOTS ?? "23,40,60,90").split(",").map(Number);

const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;
const stdev = (v: number[]): number => { const m = mean(v); return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1)); };
const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;

const get = (port: number, path: string): Promise<void> => new Promise((done) => {
  const req = request({ host: "127.0.0.1", port, path, timeout: 30000, agent: false }, (res) => { res.resume(); res.on("end", () => done()); });
  req.on("timeout", () => { req.destroy(); done(); });
  req.on("error", () => done());
  req.end();
});

type Stats = { anon: number; file: number; current: number };
type Run = { side: string; round: number; seconds: number; apps: Record<number, Stats> };

/** One boot of `apps` apps; returns {slot: {anon, file, current}} in KiB, after 20 s idle. */
const run = async (native: string, label: string): Promise<Record<number, Stats>> => {
  const t = mkdtempSync(join(tmpdir(), "sb-pam-"));
  mkdirSync(join(t, "state"));
  for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(native, f), join(t, f));
  for (let i = 0; i < apps; i++) {
    symlinkSync(join(native, `app-${i}.so`), join(t, `slot-${i}.so`));
    writeFileSync(join(t, `secrets-${i}.env`), ""); // the fork server (#126) refuses a named secrets file that is not a regular file
  }
  const unit = `sb-pam-${label}-${process.pid}`;
  const cg = `/sys/fs/cgroup/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}.scope`;
  const errFd = openSync(join(t, "err"), "w");
  const p = Bun.spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=1536M",
    "-p", "MemorySwapMax=0", "-p", "CPUQuota=100%", "-p", "TasksMax=4096", "taskset", "-c", "1",
    join(native, "native-host"), String(apps), "0", t, "--dynamic-template", "--cgroup"],
  { cwd: join(t, "state"), stdin: "ignore", stdout: "pipe", stderr: errFd, detached: true });
  try {
    const port = JSON.parse(await new Promise<string>((done, fail) => {
      const reader = p.stdout!.getReader();
      let buf = "";
      (async () => {
        for (;;) {
          const { value, done: atEnd } = await reader.read();
          if (atEnd) { fail(new Error(`${label}: host exited (see ${t}/err)`)); return; }
          buf += new TextDecoder().decode(value);
          const i = buf.indexOf("\n");
          if (i >= 0) { done(buf.slice(0, i)); return; }
        }
      })().catch(fail);
    })).port as number;
    for (let n = 0; n < requests; n++) {
      for (let i = 0; i < apps; i++) for (const path of [`/${i}/proof?x=11`, `/${i}/runtime-app`]) await get(port, path);
    }
    const snaps: [number, Record<number, Stats>][] = [];
    for (const wait of SNAPSHOTS) {
      await sleep(wait * 1000 - (snaps.length ? snaps.at(-1)![0] * 1000 : 0));
      const rows: Record<number, Stats> = {};
      for (const d of existsSync(cg) ? readdirSync(cg).filter((n) => n.startsWith("app-")) : []) {
        const slot = Number(d.split("-")[1]);
        const stat = Object.fromEntries(readFileSync(join(cg, d, "memory.stat"), "utf8").split("\n").filter((l) => l.includes(" ")).map((l) => l.split(" ")));
        rows[slot] = { anon: Number(stat.anon) / 1024, file: Number(stat.file) / 1024, current: Number(readFileSync(join(cg, d, "memory.current"), "utf8")) / 1024 };
      }
      if (Object.keys(rows).length !== apps) throw new Error(`${label}: ${Object.keys(rows).length} of ${apps} app cgroups (see ${t}/err)`);
      snaps.push([wait, rows]);
    }
    console.log(label, snaps.map(([w, rows]) => `${w}s:${mean(Object.values(rows).map((v) => v.anon)).toFixed(1)}`).join(" "));
    return snaps.at(-1)![1];
  } finally {
    Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
    closeSync(errFd);
    rmSync(t, { recursive: true, force: true });
  }
};

const runs: Run[] = [];
for (let round = 0; round < rounds; round++) {
  for (const side of round % 2 === 0 ? ["base", "cand"] : ["cand", "base"]) {
    const t0 = Date.now();
    const rows = await run(side === "base" ? base : cand, `${side}${round}`);
    runs.push({ side, round, seconds: r1((Date.now() - t0) / 1000), apps: rows });
    console.log(side, round, `anon ${mean(Object.values(rows).map((v) => v.anon)).toFixed(1)} KiB/app`, `${runs.at(-1)!.seconds} s`);
  }
}

const perSlot = (side: string, key: keyof Stats): number[] =>
  Array.from({ length: apps }, (_, s) => mean(runs.filter((x) => x.side === side).map((x) => x.apps[s]![key])));
const b = perSlot("base", "anon"), c = perSlot("cand", "anon");
const diffs = c.map((v, s) => v - b[s]!);
const slotSe = stdev(diffs) / Math.sqrt(diffs.length);
const runMean = (side: string, round: number) => mean(runs.filter((x) => x.side === side && x.round === round).flatMap((x) => Object.values(x.apps).map((v) => v.anon)));
const perRound = Array.from({ length: rounds }, (_, round) => runMean("cand", round) - runMean("base", round));
const meanDiff = mean(perRound);
const se = rounds > 1 ? stdev(perRound) / Math.sqrt(rounds) : NaN;
const result = {
  base, cand, apps, rounds, requests, thresholdKiB: threshold,
  anonKiBPerApp: { base: r1(mean(b)), cand: r1(mean(c)) },
  fileKiBPerApp: { base: r1(mean(perSlot("base", "file"))), cand: r1(mean(perSlot("cand", "file"))) },
  diffKiBPerApp: r2(meanDiff), seKiB: r2(se), perRoundDiffKiB: perRound.map(r1), slotPairedSeKiB: r2(slotSe),
  bootMeansKiB: runs.map((x) => ({ side: x.side, round: x.round, anon: r1(mean(Object.values(x.apps).map((v) => v.anon))) })),
  passed: meanDiff <= threshold,
  largestSlotDiffs: diffs.map((d, slot) => ({ slot, kib: r1(d) })).sort((x, y) => Math.abs(y.kib) - Math.abs(x.kib)).slice(0, 5),
  runs: runs.map(({ apps: _apps, ...rest }) => rest),
};
writeFileSync(out, JSON.stringify({ ...result,
  perSlot: { base: Object.fromEntries(b.map((v, i) => [i, v])), cand: Object.fromEntries(c.map((v, i) => [i, v])) } }, null, 1));
console.log(JSON.stringify(result));
process.exit(result.passed ? 0 : 1);
