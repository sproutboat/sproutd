// Finalize one release result directory before it is copied off the box: merge the remote step timings into its
// timings.jsonl (the three-arm path writes remote steps once and shares them across both release directories) and write
// SHA256SUMS over the manifest, raw rows and evidence files. Kept as a pure module so the merge and checksum rules are
// tested without a box.
//
//   bun benchmarks/release/finalize.ts --results RESULTS_DIR [--results MORE] [--timings REMOTE_TIMINGS.jsonl] [--all-files]
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJsonl } from "./lib.ts";
import { sha256File } from "./schema.ts";

type Row = Record<string, unknown>;

/** A timing row's identity: enough to drop an exact duplicate when a finalize step is repeated, never a different row. */
export function timingKey(row: Row): string {
  return [
    String(row.phase ?? ""),
    String(row.step ?? row.stage ?? ""),
    String(row.startedAt ?? ""),
    String(row.finishedAt ?? ""),
    String(row.durationMs ?? ""),
    String(row.exitCode ?? ""),
  ].join("|");
}

/** Merge the shared remote-step rows into a directory's stage rows without duplicating a row on a rerun. */
export function mergeTimings(stageRows: Row[], remoteRows: Row[]): Row[] {
  const seen = new Set<string>();
  const out: Row[] = [];
  for (const row of [...remoteRows, ...stageRows]) {
    const key = timingKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out.sort((a, b) => String(a.startedAt ?? "").localeCompare(String(b.startedAt ?? "")));
}

/** The files a checksum manifest covers: run.json, finished.json and every *.jsonl, plus (with --all-files) the evidence. */
export function checksumFileNames(dir: string, allFiles = false): string[] {
  const names = new Set<string>();
  for (const fixed of ["run.json", "finished.json"]) if (existsSync(join(dir, fixed))) names.add(fixed);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) names.add(f);
  if (allFiles) {
    for (const f of readdirSync(dir)) {
      if (f === "SHA256SUMS" || f === "BENCHMARKS.md") continue;
      if (statSync(join(dir, f)).isFile()) names.add(f);
    }
  }
  return [...names].sort();
}

export function writeChecksums(dir: string, allFiles = false): string {
  const lines = checksumFileNames(dir, allFiles).map((f) => `${sha256File(join(dir, f))}  ${f}`);
  writeFileSync(join(dir, "SHA256SUMS"), lines.join("\n") + (lines.length ? "\n" : ""));
  return join(dir, "SHA256SUMS");
}

export function finalizeDir(dir: string, opts: { remoteTimings?: string; allFiles?: boolean } = {}): void {
  const target = resolve(dir);
  if (!existsSync(target)) throw new Error(`finalize: no such directory: ${target}`);
  if (opts.remoteTimings && existsSync(opts.remoteTimings)) {
    const timingFile = join(target, "timings.jsonl");
    const stageRows = existsSync(timingFile) ? readJsonl(timingFile) : [];
    const remoteRows = readJsonl(opts.remoteTimings);
    const merged = mergeTimings(stageRows, remoteRows);
    writeFileSync(timingFile, merged.map((r) => JSON.stringify(r)).join("\n") + (merged.length ? "\n" : ""));
  }
  writeChecksums(target, opts.allFiles === true);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dirs: string[] = [];
  let remoteTimings = "";
  let allFiles = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--results") {
      const v = args[++i];
      if (!v) {
        console.error("finalize: --results needs a directory");
        process.exit(2);
      }
      dirs.push(v);
    } else if (a === "--timings") {
      remoteTimings = args[++i] ?? "";
      if (!remoteTimings) {
        console.error("finalize: --timings needs a file");
        process.exit(2);
      }
    } else if (a === "--all-files") {
      allFiles = true;
    } else {
      console.error(`finalize: unknown argument ${JSON.stringify(a)}`);
      process.exit(2);
    }
  }
  if (!dirs.length) {
    console.error("usage: bun benchmarks/release/finalize.ts --results RESULTS_DIR [--results MORE] [--timings REMOTE_TIMINGS.jsonl] [--all-files]");
    process.exit(2);
  }
  try {
    for (const dir of dirs) finalizeDir(dir, { remoteTimings: remoteTimings ? resolve(remoteTimings) : undefined, allFiles });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
