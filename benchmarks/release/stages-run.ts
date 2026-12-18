// How run.ts drives the ramp (S5) and soak (S6) stages: the profile's sizes, the per-unit resume rule, and the soak's fixed
// arrival rate. Kept out of run.ts so that file only gains one branch; every override is a command-line flag on run.ts.
//
//   --ramp-ladder 32,64,...   --ramp-step-secs N   --ramp-routes hello,heavy   --ramp-modes closed,open
//   --soak-secs N   --soak-rate N|auto|0   --soak-route hello|heavy   --soak-conns N
//
// A unit is one engine, route and mode (ramp) or one engine and trial (soak). A unit with a final row is skipped on a rerun;
// a unit with rows but no final row (the run was cut off) has its rows moved to <stage>.partial.jsonl, kept as evidence, and
// runs again. `--force` in run.ts clears everything first, as for every stage.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { readJsonl } from "./lib.ts";

type Row = Record<string, any>;
/** One measured arm in the three-arm same-box mode; in the single-box path the arms are just sproutd and workerd. */
export type RunArm = { id: string; engine: string; fileOf: (stage: string) => string };
export type RunCtx = {
  profile: "full" | "smoke";
  engines: readonly string[];
  /** Optional explicit arms (three-arm path): each writes its own files and rotates its order per trial. */
  arms?: readonly RunArm[];
  /** Trial count override from run.ts --trials; ramp uses it, soak keeps its explicit profile (1 hour per trial). */
  trials?: number;
  fileOf: (stage: string) => string;
  bench: (cmd: string, out: string, ...extra: (string | number)[]) => void;
  log: (...a: unknown[]) => void;
};

/** Rotate the arm order by trial, so every arm takes first/middle/last position across repeats (A B for two, A B C for three). */
export function rotatedArms<T>(arms: readonly T[], trial: number): T[] {
  if (!arms.length) return [];
  const k = ((trial % arms.length) + arms.length) % arms.length;
  return [...arms.slice(k), ...arms.slice(0, k)];
}

const armsOf = (c: RunCtx): RunArm[] =>
  c.arms?.length ? [...c.arms] : c.engines.map((engine) => ({ id: engine, engine, fileOf: c.fileOf }));

/** Half of the lowest arm's best closed-loop throughput on the soak route, from each arm's ramp rows. */
export function soakRateForArms(arms: readonly RunArm[], route: string): number {
  const best = arms.map((arm) => {
    const rows = readJsonl(arm.fileOf("ramp"));
    return Math.max(0, ...rows.filter((r) => r.kind === "ramp" && r.engine === arm.engine && r.route === route && r.mode === "closed" && !r.probe && r.errorPct <= 1).map((r) => r.rps as number));
  });
  return best.length && best.every((b) => b > 0) ? Math.floor(Math.min(...best) / 2) : 0;
}

export const rampProfile = (profile: "full" | "smoke", trials?: number) =>
  profile === "full"
    ? { ladder: "32,64,128,256,512,1024", stepSecs: 15, warm: 3, routes: ["hello", "heavy"], modes: ["closed", "open"], fracs: "0.25,0.5,0.75,0.9,1,1.1,1.25", trials: trials ?? 3 }
    : { ladder: "32,64,128", stepSecs: 3, warm: 1, routes: ["hello", "heavy"], modes: ["closed", "open"], fracs: "0.5,0.9,1.1", trials: trials ?? 1 };
export const soakProfile = (profile: "full" | "smoke") =>
  profile === "full"
    ? { secs: 3600, windowSecs: 60, sampleSecs: 10, conns: 32, route: "heavy", trials: 1 }
    : { secs: 120, windowSecs: 20, sampleSecs: 5, conns: 32, route: "heavy", trials: 1 };

const flag = (n: string) => {
  const i = process.argv.indexOf(n);
  return i < 0 ? undefined : process.argv[i + 1];
};
/** Rows of units that never wrote their final row move aside; returns the keys of finished units. */
export function settle(file: string, keyOf: (r: Row) => string, finalKind: string): Set<string> {
  const rows = readJsonl(file);
  const finished = new Set(rows.filter((r) => r.kind === finalKind && r.status !== "error").map(keyOf));
  const keep = rows.filter((r) => finished.has(keyOf(r)));
  const aside = rows.filter((r) => !finished.has(keyOf(r)));
  if (aside.length) {
    appendFileSync(file.replace(/\.jsonl$/, ".partial.jsonl"), aside.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(file, keep.map((r) => JSON.stringify(r)).join("\n") + (keep.length ? "\n" : ""));
  }
  return finished;
}

/** Half the lower engine's best closed-loop throughput on the soak's route, from the ramp rows; 0 (closed loop) when there are none. */
export function soakRate(rampRows: Row[], route: string, engines: readonly string[]): number {
  const best = engines.map((e) => Math.max(0, ...rampRows.filter((r) => r.kind === "ramp" && r.engine === e && r.route === route && r.mode === "closed" && !r.probe && r.errorPct <= 1).map((r) => r.rps as number)));
  return best.every((b) => b > 0) ? Math.floor(Math.min(...best) / 2) : 0;
}

export function runRampSoak(stage: "ramp" | "soak", c: RunCtx) {
  const arms = armsOf(c);
  const armFiles = [...new Set(arms.map((a) => a.fileOf(stage)))];
  const alternate = (t: number) => rotatedArms(arms, t);
  if (stage === "ramp") {
    const P = rampProfile(c.profile, c.trials);
    const routes = (flag("--ramp-routes") ?? P.routes.join(",")).split(","), modes = (flag("--ramp-modes") ?? P.modes.join(",")).split(",");
    const stepSecs = flag("--ramp-step-secs") ?? String(P.stepSecs);
    const key = (r: Row) => `${r.engine}|${r.route}|${r.mode}|${r.trial}`;
    const finished = new Set<string>();
    for (const file of armFiles)
      if (existsSync(file)) for (const k of settle(file, key, "ramp-end")) finished.add(`${file}|${k}`);
    for (const route of routes)
      for (const mode of modes)
        for (let t = 0; t < P.trials; t++)
          for (const arm of alternate(t)) {
            const file = arm.fileOf(stage);
            if (finished.has(`${file}|${arm.engine}|${route}|${mode}|${t}`)) continue;
            const extra = mode === "closed" ? ["--ladder", flag("--ramp-ladder") ?? P.ladder] : ["--rates", "auto", "--fracs", P.fracs];
            c.bench("ramp", file, "--engine", arm.engine, "--route", route, "--mode", mode, "--trial", t, "--step-secs", stepSecs, "--warm-secs", P.warm, ...extra);
          }
  } else {
    const P = soakProfile(c.profile);
    const route = flag("--soak-route") ?? P.route;
    const secs = flag("--soak-secs") ?? String(P.secs);
    const rateArg = flag("--soak-rate") ?? "auto";
    const rate = rateArg === "auto" ? soakRateForArms(arms, route) : Number(rateArg);
    c.log("soak", route, `${secs}s`, rate ? `open loop at ${rate} req/s (half the lower arm's best closed-loop rate)` : "closed loop");
    const key = (r: Row) => `${r.engine}|${r.trial}`;
    const finished = new Set<string>();
    for (const file of armFiles)
      if (existsSync(file)) for (const k of settle(file, key, "soak")) finished.add(`${file}|${k}`);
    for (let t = 0; t < P.trials; t++)
      for (const arm of alternate(t)) {
        const file = arm.fileOf(stage);
        if (finished.has(`${file}|${arm.engine}|${t}`)) continue;
        c.bench("soak", file, "--engine", arm.engine, "--route", route, "--trial", t, "--secs", secs, "--rate", rate, "--conns", flag("--soak-conns") ?? P.conns, "--window-secs", P.windowSecs, "--sample-secs", P.sampleSecs);
      }
  }
}
