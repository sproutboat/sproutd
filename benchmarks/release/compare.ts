// Regression check between two release-benchmark results directories.
//
//   bun benchmarks/release/compare.ts BASE_RESULTS CANDIDATE_RESULTS [--threshold 5] [--json]
//
// Reads each directory through page.ts's own metric builders, so a comparison uses the same cells, medians and noisy rule
// as the published benchmark page. A delta above the threshold is a regression when the metric is lower-is-better (latency,
// memory) and positive, or higher-is-better (throughput, apps kept) and negative. Noisy cells are flagged, not hidden.
// Run metadata (startedAt, commit, workerd version, profile, trials) is carried in the output so a release comparison names
// both runs. This is the per-release tracking hook; it never edits or publishes a page.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildPage, resolveResultsDir, type Metric } from "./page.ts";
import { SCHEMA_VERSION } from "./schema.ts";

export type ComparedCell = {
  metric: string;
  id: string;
  engine: string;
  unit: string;
  lowerBetter: boolean;
  base: number | null;
  candidate: number | null;
  deltaPct: number | null;
  baseN: number;
  candidateN: number;
  baseNoisy: boolean;
  candidateNoisy: boolean;
  regression: boolean;
};

export type Comparison = {
  schemaVersion: number;
  generatedAt: string;
  thresholdPct: number;
  runs: { dir: string; startedAt?: string; commit?: string; workerd?: string; profile?: string; trials?: number }[];
  cells: ComparedCell[];
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Compare two metric lists by id/engine. Pure so the regression rule is unit-tested without a results directory. */
export function compareMetrics(base: Metric[], candidate: Metric[], thresholdPct = 5): ComparedCell[] {
  const out: ComparedCell[] = [];
  for (const bm of base) {
    const cm = candidate.find((m) => m.id === bm.id);
    if (!cm) continue;
    for (const bc of bm.cells) {
      const cc = cm.cells.find((c) => c.engine === bc.engine);
      if (!cc) continue;
      const bv = Number.isFinite(bc.stat.median) ? bc.stat.median : null;
      const cv = Number.isFinite(cc.stat.median) ? cc.stat.median : null;
      let deltaPct: number | null = null;
      let regression = false;
      if (bv !== null && cv !== null && bv !== 0) {
        deltaPct = round2(((cv - bv) / Math.abs(bv)) * 100);
        regression = bm.lowerBetter ? deltaPct > thresholdPct : deltaPct < -thresholdPct;
      }
      out.push({
        metric: bm.name,
        id: bm.id,
        engine: bc.engine,
        unit: bm.unit,
        lowerBetter: bm.lowerBetter,
        base: bv,
        candidate: cv,
        deltaPct,
        baseN: bc.stat.n,
        candidateN: cc.stat.n,
        baseNoisy: bc.stat.noisy,
        candidateNoisy: cc.stat.noisy,
        regression,
      });
    }
  }
  return out;
}

function runMeta(dir: string) {
  const resolved = resolveResultsDir(dir);
  const file = join(resolved, "run.json");
  if (!existsSync(file)) return { dir: resolved };
  const run = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  return {
    dir: resolved,
    startedAt: run.startedAt,
    commit: run.source?.commit,
    workerd: String(run.toolchain?.workerd ?? run.pins?.workerd ?? "").replace(/^workerd\s+/, "") || undefined,
    profile: run.profile,
    trials: run.trials,
  };
}

export function compareDirs(baseDir: string, candidateDir: string, thresholdPct = 5): Comparison {
  const base = buildPage([baseDir]);
  const candidate = buildPage([candidateDir]);
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    thresholdPct,
    runs: [runMeta(baseDir), runMeta(candidateDir)],
    cells: compareMetrics(base.metrics, candidate.metrics, thresholdPct),
  };
}

export function comparisonMarkdown(c: Comparison): string {
  const f = (n: number | null) => (n === null ? "–" : String(round2(n)));
  const lines = [
    "# Release benchmark comparison",
    "",
    `Threshold: ${c.thresholdPct}% (a regression is a worse median beyond it; noisy cells are flagged).`,
    "",
    "| metric | engine | base | candidate | delta % | n | note |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const cell of c.cells.sort((a, b) => a.id.localeCompare(b.id) || a.engine.localeCompare(b.engine))) {
    const note = [cell.regression ? "regression" : "", cell.baseNoisy || cell.candidateNoisy ? "noisy" : ""].filter(Boolean).join(", ");
    lines.push(
      `| ${cell.metric.replace(/\|/g, "/")} | ${cell.engine} | ${f(cell.base)} | ${f(cell.candidate)} | ${cell.deltaPct === null ? "–" : (cell.deltaPct > 0 ? "+" : "") + cell.deltaPct} | ${cell.baseN}/${cell.candidateN} | ${note} |`,
    );
  }
  const regressions = c.cells.filter((x) => x.regression).length;
  lines.push("", `${c.cells.length} compared cells, ${regressions} regression(s) above ${c.thresholdPct}%.`, "");
  for (const r of c.runs) lines.push(`- ${r.dir}: ${r.startedAt ?? "time not recorded"}, commit ${r.commit ? r.commit.slice(0, 12) : "not recorded"}, workerd ${r.workerd ?? "not recorded"}, profile ${r.profile ?? "not recorded"}, trials ${r.trials ?? "not recorded"}`);
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const ti = args.indexOf("--threshold");
  const threshold = ti >= 0 ? Number(args[ti + 1]) : 5;
  const dirs = args.filter((a, i) => !a.startsWith("--") && (ti < 0 || i !== ti + 1));
  if (dirs.length !== 2 || !Number.isFinite(threshold) || threshold < 0) {
    console.error("usage: bun benchmarks/release/compare.ts BASE_RESULTS CANDIDATE_RESULTS [--threshold 5] [--json]");
    process.exit(2);
  }
  try {
    const c = compareDirs(dirs[0]!, dirs[1]!, threshold);
    process.stdout.write(json ? JSON.stringify(c, null, 2) + "\n" : comparisonMarkdown(c));
  } catch (e) {
    console.error(String(e));
    process.exit(2);
  }
}
