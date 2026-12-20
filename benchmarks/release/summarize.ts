// Tables from the raw rows, one source for the markdown and the JSON: bun summarize.ts RESULTS_DIR
// Writes RESULTS_DIR/summary.md and RESULTS_DIR/summary.json. Every cell is the median of the trials, with the lowest and
// highest trial in brackets: "12.6 (12.5–12.8)".
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { median, readJsonl, round } from "./lib.ts";
import { SCHEMA_VERSION } from "./schema.ts";
import { CPU_WORKLOADS } from "./versions.ts";

const dir = resolve(process.argv[2] ?? "results");
const rows = (stage: string) => (existsSync(join(dir, `${stage}.jsonl`)) ? readJsonl(join(dir, `${stage}.jsonl`)) : []);
const cell = (v: number[], d = 1) => {
  const f = v.filter((x) => Number.isFinite(x));
  if (!f.length) return "–";
  const m = round(median(f), d), lo = round(Math.min(...f), d), hi = round(Math.max(...f), d);
  return f.length === 1 ? `${m} (1 trial)` : lo === hi ? `${m}` : `${m} (${lo}–${hi})`;
};
const table = (head: string[], body: (string | number)[][]) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...body.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const E = ["sproutd", "workerd", "rivet"];
const run = existsSync(join(dir, "run.json")) ? JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) : undefined;
const out: string[] = [];
const summary: Record<string, unknown> = { schemaVersion: SCHEMA_VERSION, run, generatedAt: new Date().toISOString(), sections: {} };
const section = (name: string, data: unknown) => ((summary.sections as Record<string, unknown>)[name] = data);
if (run) {
  out.push(`# Release benchmark results`, "", `Run ${run.startedAt} · profile \`${run.profile}\` · commit \`${String(run.source?.commit ?? "").slice(0, 12)}\`${run.source?.dirty ? " (dirty tree)" : ""}`, "");
  out.push(`Host: ${run.host?.model ?? "?"}, ${run.host?.cpus} vCPUs, ${run.host?.memoryGiB} GiB, ${run.host?.kernel}; Bun ${run.toolchain?.bun}, workerd ${String(run.toolchain?.workerd ?? "").replace(/^workerd\s+/, "")}.`, "");
  if (run.generation) out.push(`Generation: \`${String(run.generation.abi ?? "").slice(0, 8)}\`, matchesExpected: ${run.generation.matchesExpected}.`, "");
}

// Memory at 1, 100 and 1,000 apps under a cap with no pressure.
for (const [memStage, memTitle] of [["mem", ""], ["mem-vk0", ", sproutd with versions-keep 0 (no stored module copies)"]] as const) {
  const mem = rows(memStage);
  if (!mem.length) continue;
  out.push(`## Memory, all apps awake, 4 GiB cap${memTitle}`, "");
  const body: (string | number)[][] = [];
  const data: unknown[] = [];
  for (const n of [...new Set(mem.map((x) => x.count as number))].sort((a, b) => a - b))
    for (const e of E) {
      const r = mem.filter((x) => x.engine === e && x.count === n);
      if (!r.length) continue;
      const ok = r.filter((x) => x.status === "passed");
      body.push([n, e, `${ok.length}/${r.length}`, cell(ok.map((x) => x.idle.pssMiB)), cell(ok.map((x) => x.idle.pssAnonMiB)), cell(ok.map((x) => x.idle.cgroupCurrentMiB)), cell(ok.map((x) => (x.idle.cgroupCurrentMiB * 1024) / n), 0), cell(ok.map((x) => x.idle.memoryStatMiB.anon)), cell(ok.map((x) => x.idle.memoryStatMiB.file)), cell(ok.map((x) => x.afterIdle.cgroupCurrentMiB)), cell(ok.map((x) => x.afterIdle.cgroupPeakMiB)), cell(ok.map((x) => x.load.reqPerSec), 0), cell(ok.map((x) => x.load.p99ms), 1)]);
      data.push({ apps: n, engine: e, passed: ok.length, trials: r.length, idlePssMiB: median(ok.map((x) => x.idle.pssMiB)), idleAnonMiB: median(ok.map((x) => x.idle.pssAnonMiB)), chargedMiB: median(ok.map((x) => x.idle.cgroupCurrentMiB)), chargedPerAppKiB: median(ok.map((x) => (x.idle.cgroupCurrentMiB * 1024) / n)), chargedAfterTrafficMiB: median(ok.map((x) => x.afterIdle.cgroupCurrentMiB)), peakMiB: median(ok.map((x) => x.afterIdle.cgroupPeakMiB)), reqPerSec: median(ok.map((x) => x.load.reqPerSec)), p99ms: median(ok.map((x) => x.load.p99ms)) });
    }
  out.push("PSS counts mapped program files too (workerd's binary, sproutd's runtime libraries); the scope charge is what the memory cap counts.", "");
  out.push(table(["apps", "engine", "passed", "idle PSS MiB", "of it anonymous MiB", "scope charged MiB", "charged per app KiB", "scope anon MiB", "scope file MiB", "charged after traffic MiB", "peak MiB", "req/s (c32)", "p99 ms"], body), "");
  section(memStage, data);
}

// Density ladders: the highest count with every trial passing, and the step above with its score.
const ladderStages = readdirSync(dir).filter((f) => /^ladder-.*\.jsonl$/.test(f));
for (const file of ladderStages) {
  const stage = file.replace(/\.jsonl$/, "");
  const lad = rows(stage);
  if (!lad.length) continue;
  out.push(`## Apps awake in ${lad[0].memoryMax} (${stage.includes("vk0") ? "sproutd with versions-keep 0" : "default settings"})`, "");
  const body: (string | number)[][] = [];
  const data: unknown[] = [];
  for (const e of E) {
    const counts = [...new Set(lad.filter((x) => x.engine === e).map((x) => x.count as number))].sort((a, b) => a - b);
    for (const n of counts) {
      const r = lad.filter((x) => x.engine === e && x.count === n);
      const ok = r.filter((x) => x.status === "passed");
      const label = (x: any) => (x.status === "server-killed" || (x.status === "incorrect" && !Object.keys(x.afterIdle?.memoryEvents ?? {}).length) ? "server OOM-killed" : x.status);
      const why = r.filter((x) => x.status !== "passed").map(label).join(", ");
      body.push([e, n, `${ok.length}/${r.length}${why ? ` (${why})` : ""}`, cell(r.map((x) => x.idle?.cgroupCurrentMiB)), cell(r.map((x) => x.idle?.memoryStatMiB?.anon)), cell(r.map((x) => x.idle?.memoryStatMiB?.file)), cell(r.map((x) => x.afterIdle?.cgroupPeakMiB ?? x.atError?.cgroupPeakMiB)), cell(ok.map((x) => x.load.reqPerSec), 0), cell(ok.map((x) => x.load.p99ms))]);
      data.push({ engine: e, apps: n, passed: ok.length, trials: r.length, status: ok.length === r.length ? "passed" : why, idleChargeMiB: median(r.map((x) => x.idle?.cgroupCurrentMiB)), peakMiB: median(r.map((x) => x.afterIdle?.cgroupPeakMiB ?? x.atError?.cgroupPeakMiB)), reqPerSec: median(ok.map((x) => x.load.reqPerSec)), p99ms: median(ok.map((x) => x.load.p99ms)) });
    }
  }
  out.push(table(["engine", "apps", "passed", "idle charged MiB", "scope anon MiB", "scope file MiB", "peak MiB", "req/s", "p99 ms"], body), "");
  section(stage, data);
}

const cold = rows("cold");
if (cold.length) {
  out.push("## Cold start: spawn to the first correct answer, one app", "");
  out.push(table(["engine", "samples", "p50 ms", "p99 ms"], E.map((e) => { const r = cold.filter((x) => x.engine === e); return [e, r.reduce((a, x) => a + x.samples, 0), cell(r.map((x) => x.p50), 2), cell(r.map((x) => x.p99), 2)]; })), "");
  section("cold", E.map((e) => { const r = cold.filter((x) => x.engine === e); return { engine: e, samples: r.reduce((a, x) => a + x.samples, 0), p50: median(r.map((x) => x.p50)), p99: median(r.map((x) => x.p99)) }; }));
}
const wake = rows("wake");
if (wake.length) {
  out.push("## Waking a sleeping app (sproutd: reaped process; workerd: a Dynamic Worker loaded per request, `--experimental`)", "");
  out.push(table(["engine", "apps", "first request p50 / p99 ms", "wake p50 ms", "wake p99 ms", "warm p50 ms", "memory with all asleep (PSS / scope MiB)", "PSS after all woken MiB"], E.map((e) => {
    const r = wake.filter((x) => x.engine === e && x.status === "passed");
    if (!r.length) return [e, "–", "–", "–", "–", "–", "–", "–"];
    return [e, r[0]?.count ?? "–", `${cell(r.map((x) => x.firstMs.p50), 2)} / ${cell(r.map((x) => x.firstMs.p99), 2)}`, cell(r.map((x) => x.wakeMs.p50), 2), cell(r.map((x) => x.wakeMs.p99), 2), cell(r.map((x) => x.warmMs.p50), 3), e === "sproutd" ? `${cell(r.map((x) => x.reaped?.pssMiB))} / ${cell(r.map((x) => x.reaped?.cgroupCurrentMiB))}` : "n/a", cell(r.map((x) => x.afterWake.pssMiB))];
  })), "");
  section("wake", E.map((e) => { const r = wake.filter((x) => x.engine === e && x.status === "passed"); return { engine: e, apps: r[0]?.count, firstP50: median(r.map((x) => x.firstMs.p50)), firstP99: median(r.map((x) => x.firstMs.p99)), wakeP50: median(r.map((x) => x.wakeMs.p50)), wakeP99: median(r.map((x) => x.wakeMs.p99)), warmP50: median(r.map((x) => x.warmMs.p50)), pssAfterWakeMiB: median(r.map((x) => x.afterWake.pssMiB)) }; }));
}
for (const [stage, title] of [["load", "server on one core"], ["load2", "server on two physical cores (CPUs 2 and 6), client on 4-5"], ["load-bare", "workerd with a one-line Worker (no app template), server on one core"]] as const) {
  const load = rows(stage);
  if (!load.length) continue;
  out.push(`## One hot app, 32 keep-alive connections, ${title}`, "");
  const body: (string | number)[][] = [];
  for (const route of ["hello", "heavy", "bare"])
    for (const e of E) {
      const r = load.filter((x) => x.engine === e && x.route === route);
      if (!r.length) continue;
      const trials = [...new Set(r.map((x) => x.trial))];
      const per = (k: string) => trials.map((t) => median(r.filter((x) => x.trial === t).map((x) => x[k])));
      body.push([route, e, cell(per("rps"), 0), cell(per("p50"), 3), cell(per("p99"), 3), cell(per("cpuUsPerReq"), 1), cell(per("serverBusyPct"), 0), cell(per("clientBusyPct"), 0), r.every((x) => x.bad === 0 && x.errors === 0 && x.bodyAfter) ? "yes" : "NO"]);
    }
  out.push(table(["route", "engine", "req/s", "p50 ms", "p99 ms", "CPU µs per request", "server core busy %", "client cores busy %", "all answers good"], body), "");
  section(stage, load.filter((x) => x.bad === 0 && x.errors === 0 && x.bodyAfter).map((x) => ({ engine: x.engine, route: x.route, rps: x.rps, p50: x.p50, p99: x.p99, cpuUsPerReq: x.cpuUsPerReq })));
}
const noisy = rows("noisy");
if (noisy.length) {
  out.push("## Noisy neighbour: hello timed while 4 clients run fib(30) on another app, same core", "");
  out.push(table(["engine", "hello p50 idle ms", "hello p50 busy ms", "hello p99 busy ms", "hello max busy ms", "fib(30) done"], E.map((e) => { const r = noisy.filter((x) => x.engine === e); return [e, cell(r.map((x) => x.idle.p50), 3), cell(r.map((x) => x.busy.p50), 3), cell(r.map((x) => x.busy.p99), 2), cell(r.map((x) => x.busy.max), 1), cell(r.map((x) => x.fibDone), 0)]; })), "");
  section("noisy", E.map((e) => { const r = noisy.filter((x) => x.engine === e); return { engine: e, idleP50: median(r.map((x) => x.idle.p50)), busyP50: median(r.map((x) => x.busy.p50)), busyP99: median(r.map((x) => x.busy.p99)), busyMax: median(r.map((x) => x.busy.max)), fibDone: median(r.map((x) => x.fibDone)) }; }));
}
const wide = rows("noisy-wide");
if (wide.length) {
  out.push("## Noisy neighbours, widened: hello on the same core as N fib(30) apps, or one app at its memory limit", "");
  const order = [...new Set(wide.map((x) => x.neighbour as string))];
  const body: (string | number)[][] = [];
  const data: unknown[] = [];
  for (const neighbour of order)
    for (const e of E) {
      const r = wide.filter((x) => x.neighbour === neighbour && x.engine === e);
      if (!r.length) continue;
      const ok = r.filter((x) => x.status === "passed");
      body.push([e, neighbour, `${ok.length}/${r.length}`, cell(ok.map((x) => x.idle.p50), 3), cell(ok.map((x) => x.busy.p50), 3), cell(ok.map((x) => x.busy.p99), 2), cell(ok.map((x) => x.busy.max), 1), cell(ok.map((x) => x.neighbourPerSec), 1), cell(r.map((x) => x.neighbourBad), 0), r.filter((x) => x.ballastKilled).length ? "yes" : "no", cell(ok.map((x) => x.mem?.peak), 1)]);
      data.push({ engine: e, neighbour, passed: ok.length, trials: r.length, idleP50: median(ok.map((x) => x.idle.p50)), busyP50: median(ok.map((x) => x.busy.p50)), busyP99: median(ok.map((x) => x.busy.p99)), busyMax: median(ok.map((x) => x.busy.max)), neighbourPerSec: median(ok.map((x) => x.neighbourPerSec)), neighbourBad: median(r.map((x) => x.neighbourBad)), ballastKilled: r.some((x) => x.ballastKilled), scopePeakMiB: median(ok.map((x) => x.mem?.peak)) });
    }
  out.push(table(["engine", "neighbour", "passed", "hello p50 idle ms", "hello p50 busy ms", "hello p99 busy ms", "hello max busy ms", "neighbour req/s", "neighbour errors", "ballast killed by its cap", "scope peak MiB"], body), "");
  section("noisy-wide", data);
}
const cpu = rows("cpu").filter((x) => x.kind === "cpu");
if (cpu.length) {
  out.push("## CPU-heavy code: one request at a time, p50 ms", "");
  const cases = [...new Set(cpu.map((x) => x.case))];
  // One column per engine that has rows: a Rivet-only results dir must not print empty sproutd/workerd columns or a ratio
  // of two medians that do not exist.
  const engines = E.filter((e) => cpu.some((x) => x.engine === e));
  const withRatio = engines.includes("sproutd") && engines.includes("workerd");
  const data: { case: string; [engine: string]: number | string }[] = [];
  const body = cases.map((c) => {
    const v = (e: string) => cpu.filter((x) => x.engine === e && x.case === c).map((x) => x.p50 as number);
    const row: { case: string; [engine: string]: number | string } = { case: c };
    for (const e of engines) row[e] = median(v(e));
    if (withRatio) row.ratio = round(median(v("sproutd")) / median(v("workerd")), 2);
    data.push(row);
    const cells = engines.map((e) => cell(v(e), 2));
    return withRatio ? [c, ...cells, `${row.ratio}x`] : [c, ...cells];
  });
  out.push(table(withRatio ? ["case", ...engines, "sproutd / workerd"] : ["case", ...engines], body), "");
  if (withRatio) {
    const ratios = CPU_WORKLOADS.filter((c) => data.some((d) => d.case === c)).map((c) => data.find((d) => d.case === c)!.ratio as number);
    const geomean = round(Math.exp(ratios.reduce((a, r) => a + Math.log(r), 0) / ratios.length), 2);
    out.push(`Geometric mean over ${ratios.length} workloads: **${geomean}x workerd**.`, "");
    section("cpu", { geomean, workloads: data });
  } else section("cpu", { workloads: data });
}
const cpuMem = rows("cpu-memory");
if (cpuMem.length) {
  out.push("## Memory after the CPU workloads (PSS of the whole scope)", "");
  out.push(table(["engine", "PSS MiB", "scope charged MiB", "processes"], E.map((e) => { const r = cpuMem.filter((x) => x.engine === e); return [e, cell(r.map((x) => x.pssMiB)), cell(r.map((x) => x.cgroupCurrentMiB)), cell(r.map((x) => x.processes), 0)]; })), "");
  section("cpuMemory", E.map((e) => { const r = cpuMem.filter((x) => x.engine === e); return { engine: e, pssMiB: median(r.map((x) => x.pssMiB)), chargedMiB: median(r.map((x) => x.cgroupCurrentMiB)), processes: median(r.map((x) => x.processes)) }; }));
}
const idle = rows("idle");
if (idle.length) {
  out.push("## Idle cost: apps used once, then a window with no requests", "");
  // Rows from `idle --hot N` (a `hot` object) are their own group: their CPU and memory include the hot apps' load.
  const key = (x: any) => `${x.engine}|${x.count}|${x.reapMs ?? ""}|${x.hot?.n ?? 0}`;
  const groups = [...new Set(idle.map(key))];
  out.push(table(["engine", "apps", "reaping", "CPU ms per minute", "PSS MiB", "scope MiB", "processes"], groups.map((g) => {
    const [e, n, reap, hot] = g.split("|");
    const r = idle.filter((x) => key(x) === g);
    return [e!, hot !== "0" ? `${n} (${hot} hot)` : n!, reap ? `after ${reap} ms` : "off", cell(r.map((x) => x.cpuMsPerMin), 1), cell(r.map((x) => x.end.pssMiB)), cell(r.map((x) => x.end.cgroupCurrentMiB)), cell(r.map((x) => x.end.processes), 0)];
  })), "");
  section("idle", groups.map((g) => { const r = idle.filter((x) => key(x) === g); return { engine: r[0].engine, apps: r[0].count, reapMs: r[0].reapMs, ...(r[0].hot ? { hot: r[0].hot.n } : {}), cpuMsPerMin: median(r.map((x) => x.cpuMsPerMin)), pssMiB: median(r.map((x) => x.end.pssMiB)), chargedMiB: median(r.map((x) => x.end.cgroupCurrentMiB)) }; }));
}
const sz = rows("sizes")[0];
if (sz) {
  const mb = (b: number) => `${round(b / 1e6, 2)} MB`;
  out.push("## Artifact sizes", "");
  out.push(table(["what", "size"], [
    ["sproutd native-host", mb(sz.sproutd.nativeHost)], ["sproutd runtime (module-a.so + libsprout-native.so)", mb(sz.sproutd.moduleA + sz.sproutd.libsproutNative)],
    ["sproutd app module, hello", `${round(sz.sproutd.helloModule / 1024, 1)} KiB`], ["sproutd app module, benchmark corpus (median / p90 / max)", `${round(sz.sproutd.appModule.median / 1024, 1)} / ${round(sz.sproutd.appModule.p90 / 1024, 1)} / ${round(sz.sproutd.appModule.max / 1024, 1)} KiB`],
    ["workerd binary", mb(sz.workerd.binary)], ["workerd app source (median)", `${round(sz.workerd.workerJs.median / 1024, 1)} KiB`],
  ]), "");
  section("sizes", sz);
}

// S5 ramp and S6 soak: sections in stages-summary.ts
(await import("./stages-summary.ts")).addRampSoak({ rows, cell, table, out, section, engines: E });

// Rivet is a different kind of unit from sproutd's compiled app and workerd's Dynamic Worker; say so once, next to its own
// tables, so a "1000 actors" cell is never read as "1000 apps" (RIVET.md, "What the numbers label").
if (readdirSync(dir).some((f) => f.endsWith(".jsonl") && rows(f.replace(/\.jsonl$/, "")).some((r) => r.engine === "rivet"))) {
  out.push("## How the Rivet numbers were measured", "");
  out.push(
    [
      "- Unit: **actor instances of one actor type** (`bench`), not compiled apps. Every instance is a logical unit multiplexed onto one RivetKit node; sproutd's density rows are N separate compiled apps, each in its own process.",
      "- Cold start: **an actor start** (RivetKit activates the instance inside the running node). It is not sproutd's fork of a pre-loaded runtime into a new process, nor workerd's load of a Dynamic Worker.",
      "- Noisy neighbour: **a shared event loop**. An actor's handlers run on the node's one JavaScript event loop, so a CPU-heavy actor delays every other actor on that node — there is no per-app process boundary to confine it.",
      "- Deployment: **one box**, not Rivet's Alchemy guide. One Server runs the engine container (`rivetdev/engine:3.0.3`, host network; its HTTP API on `:6420` is the gateway), the RivetKit node (systemd, `CPUAffinity=2`) and the client (`taskset -c 4-7`). There is no edge/Caddy, no Load Balancer, no Volume and no private Network; the guide's control plane, edge and node pool as separate Servers are what phase 1 drops.",
      "- Client: the same Go `test/wonder-bench/loadgen` as sproutd and workerd, sending `GET /gateway/<actorId>@<token>/request/proof?w=...` through the engine's own gateway.",
      "- Cost: the engine (`engine` cgroup) runs on the same box and is measured in the host totals; it is not charged to the node's pinned core, but it competes for the remaining cores and its memory is part of the run.",
    ].join("\n"),
    "",
  );
  section("rivetMethod", {
    unit: "actor instance",
    coldStart: "actor start within the running node",
    noisyNeighbour: "shared event loop",
    topology: "single box: engine (host network) + node (CPUAffinity=2) + client (4-7)",
    gateway: "engine :6420, /gateway/<actorId>@<token>/request/...",
    differsFromGuide: ["no edge/Caddy", "no Load Balancer", "no Volume", "no private Network", "gateway is the engine API, not sslip.io"],
  });
}

const md = out.join("\n");
writeFileSync(join(dir, "summary.md"), md + "\n");
writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(md);
