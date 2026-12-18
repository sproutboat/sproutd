// Release-over-release scorecard data builder for the public benchmarks page and its section images.
//
//   bun benchmarks/release/scorecard.ts --base OLD_RESULTS --candidate NEW_RESULTS \
//     --inputs scorecard-inputs.json [--out sproutd-scorecard.json]
//
// Runtime rows are read from the two same-box result directories through page.ts's metric builders (sproutd cells only):
// throughput, p50/p95/p99, error rate, CPU geomean, idle PSS, cold start, wake and apps per box. The compiler/toolchain,
// platform and compatibility rows and the run metadata come from the JSON passed to --inputs; every value must be measured
// and complete, so this command never writes a pending or partial scorecard. The output is the schema consumed by
// sproutboat-site web/src/data/sproutd-scorecard.json and social/make-scorecard.ts.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { round, readJsonl } from "./lib.ts";
import { buildPage, resolveResultsDir, type Metric } from "./page.ts";

export const SCORECARD_SCHEMA_VERSION = 1;

export type ScorecardBetter = "lower" | "higher";
export type ScorecardSectionId = "compiler" | "runtime" | "platform" | "compatibility";

export type ScorecardRow = {
  id: string;
  label: string;
  unit: string;
  digits: number;
  better: ScorecardBetter;
  old: number | null;
  new: number | null;
  /** Pinned workerd baseline on the same box for comparable rows; null where no workerd comparison exists (compiler microbenchmark). */
  workerd: number | null;
  deltaPct: number | null;
  withinNoise: boolean;
  scaleMax?: number;
  note?: string;
};

export type ScorecardRowInput = {
  id: string;
  label: string;
  unit: string;
  digits: number;
  better: ScorecardBetter;
  old: number;
  new: number;
  workerd?: number | null;
  withinNoise?: boolean;
  scaleMax?: number;
  note?: string;
};

export type ScorecardSectionInput = {
  title?: string;
  summary?: string;
  oldLabel?: string;
  newLabel?: string;
  rows?: ScorecardRowInput[];
};

export type ScorecardMeta = {
  date: string;
  hardware: string;
  trials: number;
  old: { label: string; commit: string; generation: string; abi: string };
  new: { label: string; commit: string; generation: string; abi: string };
  reference: { workerd: string; bun: string };
  methodologyUrl: string;
  rawDataUrl: string;
};

export type ScorecardSection = {
  id: ScorecardSectionId;
  title: string;
  summary: string;
  oldLabel: string;
  newLabel: string;
  rows: ScorecardRow[];
};

export type Scorecard = {
  schemaVersion: number;
  status: "published";
  meta: ScorecardMeta;
  sections: ScorecardSection[];
};

export type ScorecardInputs = {
  meta: ScorecardMeta;
  /** Optional percentage noise band per runtime row id; a delta inside the band is marked withinNoise (shown as no change). */
  noise?: Record<string, number>;
  sections: {
    compiler: ScorecardSectionInput;
    runtime?: ScorecardSectionInput;
    platform: ScorecardSectionInput;
    compatibility: ScorecardSectionInput;
  };
};

type MetricLike = Pick<Metric, "id" | "name" | "unit" | "lowerBetter" | "digits" | "cells">;
type Row = Record<string, any>;

const SECTION_ORDER: ScorecardSectionId[] = ["compiler", "runtime", "platform", "compatibility"];

const SECTION_DEFAULTS: Record<ScorecardSectionId, { title: string; summary: string }> = {
  compiler: {
    title: "Compiler and toolchain",
    summary: "Porffor alpha 26 to alpha 28 on the same standalone single-handler microbenchmark.",
  },
  runtime: {
    title: "Runtime",
    summary: "Same box, previous release, new release and the pinned workerd reference.",
  },
  platform: {
    title: "Platform",
    summary: "Deploy, reload, build memory and image size, previous release against the new release.",
  },
  compatibility: {
    title: "Compatibility",
    summary: "Cloudflare Workers compatibility corpus, measured against workerd as the reference.",
  },
};

const requiredString = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`scorecard: ${what} must be a non-empty string`);
  return value.trim();
};

const finiteNumber = (value: unknown, what: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`scorecard: ${what} must be a finite number`);
  return value;
};

/** Compute the delta percentage and keep full precision until formatting; old 0 cannot produce a percentage. */
export function deltaPct(oldValue: number, newValue: number): number {
  if (oldValue === 0) {
    if (newValue === 0) return 0;
    throw new Error(`scorecard: old value is 0 and new value is ${newValue}; a percentage delta is undefined`);
  }
  return round(((newValue - oldValue) / Math.abs(oldValue)) * 100, 2);
}

export function normalizeScorecardRow(input: ScorecardRowInput, where: string): ScorecardRow {
  const id = requiredString(input.id, `${where}.id`);
  const label = requiredString(input.label, `${where}.label`);
  if (typeof input.unit !== "string") throw new Error(`scorecard: ${where}.unit must be a string`);
  if (!Number.isInteger(input.digits) || input.digits < 0 || input.digits > 6) throw new Error(`scorecard: ${where}.digits must be an integer from 0 to 6`);
  if (input.better !== "lower" && input.better !== "higher") throw new Error(`scorecard: ${where}.better must be lower or higher`);
  const oldValue = finiteNumber(input.old, `${where}.old`);
  const newValue = finiteNumber(input.new, `${where}.new`);
  const workerdValue =
    input.workerd === undefined || input.workerd === null ? null : finiteNumber(input.workerd, `${where}.workerd`);
  if (input.scaleMax !== undefined && (!Number.isFinite(input.scaleMax) || input.scaleMax <= 0)) throw new Error(`scorecard: ${where}.scaleMax must be a positive number`);
  const row: ScorecardRow = {
    id,
    label,
    unit: input.unit,
    digits: input.digits,
    better: input.better,
    old: oldValue,
    new: newValue,
    workerd: workerdValue,
    deltaPct: deltaPct(oldValue, newValue),
    withinNoise: input.withinNoise === true,
  };
  if (input.scaleMax !== undefined) row.scaleMax = input.scaleMax;
  if (input.note !== undefined) row.note = input.note;
  return row;
}

export function validateScorecardMeta(meta: ScorecardMeta): ScorecardMeta {
  if (!meta || typeof meta !== "object") throw new Error("scorecard: meta is required");
  const date = requiredString(meta.date, "meta.date");
  const parsed = Date.parse(date);
  if (Number.isNaN(parsed)) throw new Error(`scorecard: meta.date is not a valid ISO date: ${JSON.stringify(date)}`);
  const hardware = requiredString(meta.hardware, "meta.hardware");
  if (!Number.isInteger(meta.trials) || meta.trials < 1) throw new Error("scorecard: meta.trials must be a positive integer");
  const arm = (key: "old" | "new") => {
    const arm = meta[key];
    if (!arm || typeof arm !== "object") throw new Error(`scorecard: meta.${key} is required`);
    return {
      label: requiredString(arm.label, `meta.${key}.label`),
      commit: requiredString(arm.commit, `meta.${key}.commit`),
      generation: requiredString(arm.generation, `meta.${key}.generation`),
      abi: requiredString(arm.abi, `meta.${key}.abi`),
    };
  };
  if (!meta.reference || typeof meta.reference !== "object") throw new Error("scorecard: meta.reference is required");
  return {
    date,
    hardware,
    trials: meta.trials,
    old: arm("old"),
    new: arm("new"),
    reference: {
      workerd: requiredString(meta.reference.workerd, "meta.reference.workerd"),
      bun: requiredString(meta.reference.bun, "meta.reference.bun"),
    },
    methodologyUrl: requiredString(meta.methodologyUrl, "meta.methodologyUrl"),
    rawDataUrl: requiredString(meta.rawDataUrl, "meta.rawDataUrl"),
  };
}

export function validateScorecard(scorecard: Scorecard): Scorecard {
  if (scorecard.schemaVersion !== SCORECARD_SCHEMA_VERSION) throw new Error(`scorecard: schemaVersion ${scorecard.schemaVersion}, expected ${SCORECARD_SCHEMA_VERSION}`);
  if (scorecard.status !== "published") throw new Error("scorecard: status must be published");
  validateScorecardMeta(scorecard.meta);
  const seen = new Set<string>();
  if (scorecard.sections.map((s) => s.id).join(",") !== SECTION_ORDER.join(",")) throw new Error(`scorecard: sections must be ${SECTION_ORDER.join(", ")} in that order`);
  for (const section of scorecard.sections) {
    requiredString(section.title, `sections.${section.id}.title`);
    requiredString(section.summary, `sections.${section.id}.summary`);
    requiredString(section.oldLabel, `sections.${section.id}.oldLabel`);
    requiredString(section.newLabel, `sections.${section.id}.newLabel`);
    if (!section.rows.length) throw new Error(`scorecard: sections.${section.id}.rows is empty`);
    for (const row of section.rows) {
      const key = `${section.id}/${row.id}`;
      if (seen.has(key)) throw new Error(`scorecard: duplicate row ${key}`);
      seen.add(key);
      if (typeof row.old !== "number" || !Number.isFinite(row.old) || typeof row.new !== "number" || !Number.isFinite(row.new) || typeof row.deltaPct !== "number" || !Number.isFinite(row.deltaPct))
        throw new Error(`scorecard: row ${key} needs finite old, new and deltaPct`);
      if (row.workerd !== null && (typeof row.workerd !== "number" || !Number.isFinite(row.workerd)))
        throw new Error(`scorecard: row ${key} workerd must be a finite number or null`);
      if (section.id === "runtime" && (typeof row.workerd !== "number" || !Number.isFinite(row.workerd)))
        throw new Error(`scorecard: row ${key} needs a finite workerd baseline on the same box`);
    }
  }
  return scorecard;
}

export function assembleScorecard(inputs: ScorecardInputs, runtimeRows?: ScorecardRowInput[]): Scorecard {
  const meta = validateScorecardMeta(inputs.meta);
  if (!inputs.sections || typeof inputs.sections !== "object") throw new Error("scorecard: inputs.sections is required");
  const sections: ScorecardSection[] = SECTION_ORDER.map((id) => {
    const raw = inputs.sections[id];
    const defaults = SECTION_DEFAULTS[id];
    const providedRows = raw?.rows ?? (id === "runtime" ? runtimeRows : undefined);
    if (!providedRows || !providedRows.length) throw new Error(`scorecard: sections.${id}.rows is required and must not be empty`);
    const oldLabel = requiredString(raw?.oldLabel ?? meta.old.label, `sections.${id}.oldLabel`);
    const newLabel = requiredString(raw?.newLabel ?? meta.new.label, `sections.${id}.newLabel`);
    const rows = providedRows.map((row, i) => normalizeScorecardRow(row, `sections.${id}.rows[${i}]`));
    return {
      id,
      title: requiredString(raw?.title ?? defaults.title, `sections.${id}.title`),
      summary: requiredString(raw?.summary ?? defaults.summary, `sections.${id}.summary`),
      oldLabel,
      newLabel,
      rows,
    };
  });
  return validateScorecard({ schemaVersion: SCORECARD_SCHEMA_VERSION, status: "published", meta, sections });
}

// ---------- runtime rows from two results directories ----------

type ScorecardEngine = "sproutd" | "workerd";

function cellFor(
  metrics: MetricLike[],
  id: string,
  engine: ScorecardEngine = "sproutd",
  field: "median" | "compared" = "median",
): { value: number; noisy: boolean; n: number } {
  const metric = metrics.find((m) => m.id === id);
  if (!metric) throw new Error(`scorecard: metric ${JSON.stringify(id)} was not found in the results directory`);
  const cell = metric.cells.find((c) => c.engine === engine);
  if (!cell) throw new Error(`scorecard: metric ${JSON.stringify(id)} has no ${engine} cell`);
  const value = field === "compared" ? cell.compared : cell.stat.median;
  if (!Number.isFinite(value)) throw new Error(`scorecard: metric ${JSON.stringify(id)} has no finite ${engine} ${field}`);
  return { value, noisy: cell.stat.noisy, n: cell.stat.n };
}

function rawRows(dir: string): Row[] {
  const resolved = resolveResultsDir(dir);
  if (!existsSync(resolved)) return [];
  const rows: Row[] = [];
  for (const file of readdirSync(resolved).filter((f) => f.endsWith(".jsonl")).sort()) {
    for (const row of readJsonl(join(resolved, file))) rows.push({ ...row, _file: file.replace(/\.jsonl$/, "") });
  }
  return rows;
}

/** Total errors plus bad-status answers over attempts, as a percentage, for one engine's load rounds. */
export function errorRateFromRows(rows: Row[], engine: ScorecardEngine = "sproutd"): number {
  const load = rows.filter((r) => r.kind === "load" && r.engine === engine && r.route !== "bare");
  if (!load.length) throw new Error(`scorecard: no ${engine} load rows for the error rate`);
  let errors = 0;
  let total = 0;
  for (const r of load) {
    const attempts = Number(r.attempts ?? 0);
    if (!Number.isFinite(attempts) || attempts <= 0) continue;
    errors += Number(r.errors ?? 0) + Number(r.bad ?? 0);
    total += attempts;
  }
  if (!total) throw new Error("scorecard: load rows have no attempts for the error rate");
  return round((100 * errors) / total, 4);
}

/** Geometric mean of one engine's p50 medians across the CPU workloads present in the metrics. */
export function cpuGeomeanFromMetrics(
  metrics: MetricLike[],
  engine: ScorecardEngine = "sproutd",
): { value: number; workloads: number } {
  const vals: number[] = [];
  for (const metric of metrics) {
    if (!/^cpu:.+:p50$/.test(metric.id)) continue;
    const cell = metric.cells.find((c) => c.engine === engine);
    if (!cell || !Number.isFinite(cell.stat.median) || cell.stat.median <= 0) continue;
    vals.push(cell.stat.median);
  }
  if (!vals.length) throw new Error(`scorecard: no ${engine} cpu:*:p50 metrics for the CPU geomean`);
  return { value: round(Math.exp(vals.reduce((a, v) => a + Math.log(v), 0) / vals.length), 2), workloads: vals.length };
}

/** When both directories carry a run.json, fail closed unless they are the same box, run and pinned workerd. */
export function assertSameBoxForScorecard(baseDir: string, candidateDir: string): void {
  const readManifest = (dir: string): Row | undefined => {
    const resolved = resolveResultsDir(dir);
    const file = join(resolved, "run.json");
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, "utf8")) as Row;
  };
  const base = readManifest(baseDir);
  const candidate = readManifest(candidateDir);
  if (!base || !candidate) return;
  const workerd = (r: Row) => String(r.toolchain?.workerd ?? r.pins?.workerd ?? "").trim();
  const baseWorkerd = workerd(base);
  const candidateWorkerd = workerd(candidate);
  if (!baseWorkerd || !candidateWorkerd || baseWorkerd !== candidateWorkerd)
    throw new Error(`scorecard: base and candidate workerd differ (${JSON.stringify(baseWorkerd)} vs ${JSON.stringify(candidateWorkerd)}); the workerd baseline must be one pinned reference on the same box`);
  if (base.pins?.workerd && candidate.pins?.workerd && base.pins.workerd !== candidate.pins.workerd)
    throw new Error(`scorecard: base and candidate pin different workerd versions (${base.pins.workerd} vs ${candidate.pins.workerd})`);
  const box = (r: Row) =>
    r.host?.serverId !== undefined && r.host?.serverId !== null
      ? `serverId=${r.host.serverId}`
      : r.host?.hostname
        ? `hostname=${r.host.hostname}`
        : "";
  const baseBox = box(base);
  const candidateBox = box(candidate);
  if (baseBox && candidateBox && baseBox !== candidateBox)
    throw new Error(`scorecard: base and candidate are from different boxes (${baseBox} vs ${candidateBox})`);
  if (base.runId && candidate.runId && base.runId !== candidate.runId)
    throw new Error(`scorecard: base and candidate are from different runs (${base.runId} vs ${candidate.runId})`);
}

/**
 * Build the runtime rows from the two same-box result directories.
 * The workerd baseline column is read from the candidate (new-release) directory, which must carry the same pinned
 * workerd reference as the previous-release directory. `noise` maps a row id (for example `rps`) to a percentage band;
 * the row is marked withinNoise when |deltaPct| fits.
 */
export function runtimeRowsFromDirs(baseDir: string, candidateDir: string, noise: Record<string, number> = {}): ScorecardRowInput[] {
  assertSameBoxForScorecard(baseDir, candidateDir);
  const base = buildPage([baseDir]).metrics;
  const candidate = buildPage([candidateDir]).metrics;
  const baseRows = rawRows(baseDir);
  const candidateRows = rawRows(candidateDir);
  const row = (
    id: string,
    label: string,
    unit: string,
    digits: number,
    better: ScorecardBetter,
    oldValue: number,
    newValue: number,
    workerdValue: number,
  ): ScorecardRowInput => {
    const band = noise[id];
    const withinNoise = typeof band === "number" && Number.isFinite(band) && band >= 0 && Math.abs(deltaPct(oldValue, newValue)) <= band;
    const out: ScorecardRowInput = { id, label, unit, digits, better, old: oldValue, new: newValue, workerd: workerdValue };
    if (withinNoise) out.withinNoise = true;
    return out;
  };
  const cpu = {
    old: cpuGeomeanFromMetrics(base),
    new: cpuGeomeanFromMetrics(candidate),
    workerd: cpuGeomeanFromMetrics(candidate, "workerd"),
  };
  const wd = (id: string, field: "median" | "compared" = "median") => cellFor(candidate, id, "workerd", field).value;
  const rows: ScorecardRowInput[] = [
    row("rps", "Throughput, hello", "req/s", 0, "higher", cellFor(base, "load:hello:rps").value, cellFor(candidate, "load:hello:rps").value, wd("load:hello:rps")),
    row("p50", "Latency p50, hello", "ms", 3, "lower", cellFor(base, "load:hello:p50").value, cellFor(candidate, "load:hello:p50").value, wd("load:hello:p50")),
    row("p95", "Latency p95, hello", "ms", 3, "lower", cellFor(base, "load:hello:p95").value, cellFor(candidate, "load:hello:p95").value, wd("load:hello:p95")),
    row("p99", "Latency p99, hello", "ms", 3, "lower", cellFor(base, "load:hello:p99").value, cellFor(candidate, "load:hello:p99").value, wd("load:hello:p99")),
    row("error-rate", "Error rate, load", "%", 2, "lower", errorRateFromRows(baseRows), errorRateFromRows(candidateRows), errorRateFromRows(candidateRows, "workerd")),
    row("cpu", `CPU geomean, ${cpu.new.workloads} workloads`, "ms", 2, "lower", cpu.old.value, cpu.new.value, cpu.workerd.value),
    row("memory", "Idle PSS, 1,000 apps", "MiB", 1, "lower", cellFor(base, "mem:1000:vk10:pss").value, cellFor(candidate, "mem:1000:vk10:pss").value, wd("mem:1000:vk10:pss")),
    row("cold-p50", "Cold start, p50", "ms", 2, "lower", cellFor(base, "cold:p50").value, cellFor(candidate, "cold:p50").value, wd("cold:p50")),
    row("wake-p50", "Wake, p50", "ms", 2, "lower", cellFor(base, "wake:p50").value, cellFor(candidate, "wake:p50").value, wd("wake:p50")),
    row("wake-p95", "Wake, p95", "ms", 2, "lower", cellFor(base, "wake:p95").value, cellFor(candidate, "wake:p95").value, wd("wake:p95")),
    row("apps-per-box", "Apps per box, 1.5 GiB cap", "apps", 0, "higher", cellFor(base, "apps:1536M:vk10", "sproutd", "compared").value, cellFor(candidate, "apps:1536M:vk10", "sproutd", "compared").value, wd("apps:1536M:vk10", "compared")),
  ];
  return rows;
}

export function scorecardFromDirs(baseDir: string, candidateDir: string, inputs: ScorecardInputs): Scorecard {
  const runtimeRows = inputs.sections.runtime?.rows?.length ? inputs.sections.runtime.rows : runtimeRowsFromDirs(baseDir, candidateDir, inputs.noise ?? {});
  return assembleScorecard(inputs, runtimeRows);
}

if (import.meta.main) {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const baseDir = arg("--base");
  const candidateDir = arg("--candidate");
  const inputsFile = arg("--inputs");
  const outFile = arg("--out");
  if (!baseDir || !candidateDir || !inputsFile) {
    console.error("usage: bun benchmarks/release/scorecard.ts --base OLD_RESULTS --candidate NEW_RESULTS --inputs scorecard-inputs.json [--out sproutd-scorecard.json]");
    process.exit(2);
  }
  try {
    const inputs = JSON.parse(readFileSync(resolve(inputsFile), "utf8")) as ScorecardInputs;
    const scorecard = scorecardFromDirs(baseDir, candidateDir, inputs);
    const text = JSON.stringify(scorecard, null, 2) + "\n";
    if (outFile) {
      writeFileSync(resolve(outFile), text);
      const rows = scorecard.sections.reduce((n, s) => n + s.rows.length, 0);
      console.error(`scorecard: ${scorecard.sections.length} sections, ${rows} rows -> ${resolve(outFile)}`);
    } else {
      process.stdout.write(text);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
}
