#!/usr/bin/env bun
// Runtime parity gate (plan 004): the standalone binary and sproutd answer every conformance case alike, or the difference is listed.
//   bun test/parity-gate.ts ANSWERS_DIR [--exceptions test/parity-exceptions.json] [--expect test/requal-expected.json]
// ANSWERS_DIR holds NAME.sproutd.json and NAME.standalone.json ({case: tagged string}, what GET / of each conformance app answers) and
// build.json ({"apps": {NAME: {"sproutd": "ok" | why not, "standalone": ...}}}), written by test/parity-build.ts and test/parity-answers.ts.
// Per app and case, the two strings are equal (after the clock normalisation below) or the case is listed in the exceptions file with a
// reason and an issue. Failures: an unlisted difference; a case one runtime answers and the other does not; a stale exception (listed,
// but the answers are now equal, or no runtime answers that case); an app that did not answer on a runtime without an "unsupported" marker;
// a stale marker; a case nobody answered (both sides "NO ANSWER"); totals that differ from --expect (the `parity` object of
// test/requal-expected.json). Exit 0 when nothing failed, 1 on a failure, 2 on an unreadable input.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const RUNTIMES = ["sproutd", "standalone"] as const;
export type Runtime = (typeof RUNTIMES)[number];
/** What the runner writes for a case a runtime did not answer (the worker died, timed out or was OOM-killed). Never a real answer: those start with a type tag. */
export const NO_ANSWER = "NO ANSWER";

export interface Entry { reason: string; issue: string }
export interface Exceptions {
  /** JSON keys whose number is a wall-clock value (epoch milliseconds): equal after replacing it. */
  clockKeys: string[];
  /** App -> runtime that cannot run it at all (does not build or is rejected there). The app is printed, not compared. */
  unsupported: Record<string, Partial<Record<Runtime, Entry>>>;
  /** App -> case -> a known difference. */
  cases: Record<string, Record<string, Entry>>;
}
export interface AppInput {
  name: string;
  sproutd?: Record<string, string>;
  standalone?: Record<string, string>;
  /** build.json's verdict per runtime: "ok", or why there is no module or binary. */
  build?: Partial<Record<Runtime, string>>;
}
export interface AppRow { app: string; cases: number; equal: number; clock: number; excepted: number; different: number; uncompared: number; note: string }
export interface Result {
  rows: AppRow[];
  failures: string[];
  totals: { apps: number; cases: number; equal: number; clock: number; excepted: number; different: number; uncompared: number; unsupported: number };
}

export class ParityInputError extends Error {}

const ISSUE = /^[A-Za-z0-9_.-]+#\d+$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function entry(raw: unknown, where: string): Entry {
  if (!isObject(raw)) throw new ParityInputError(`${where}: expected {"reason": "...", "issue": "repo#N"}`);
  const { reason, issue } = raw;
  if (typeof reason !== "string" || reason.trim() === "") throw new ParityInputError(`${where}: "reason" must say why the runtimes differ`);
  if (typeof issue !== "string" || !ISSUE.test(issue)) throw new ParityInputError(`${where}: "issue" must name the issue that tracks it, as repo#N (got ${JSON.stringify(issue)})`);
  for (const k of Object.keys(raw)) if (k !== "reason" && k !== "issue") throw new ParityInputError(`${where}: unknown field "${k}"`);
  return { reason, issue };
}

/** Validates the exceptions file; every problem names the entry. */
export function parseExceptions(raw: unknown): Exceptions {
  if (!isObject(raw)) throw new ParityInputError("exceptions: expected a JSON object");
  for (const k of Object.keys(raw)) if (!["about", "clockKeys", "unsupported", "cases"].includes(k)) throw new ParityInputError(`exceptions: unknown top-level field "${k}"`);
  const clockKeys = raw.clockKeys ?? [];
  if (!Array.isArray(clockKeys) || clockKeys.some((k) => typeof k !== "string" || !/^\w+$/.test(k))) throw new ParityInputError(`exceptions.clockKeys: expected an array of plain key names`);
  const out: Exceptions = { clockKeys: clockKeys as string[], unsupported: {}, cases: {} };
  const unsupported = raw.unsupported ?? {};
  if (!isObject(unsupported)) throw new ParityInputError("exceptions.unsupported: expected an object of app -> runtime -> entry");
  for (const [app, byRuntime] of Object.entries(unsupported)) {
    if (!isObject(byRuntime) || Object.keys(byRuntime).length === 0) throw new ParityInputError(`exceptions.unsupported.${app}: expected {"sproutd"|"standalone": {reason, issue}}`);
    out.unsupported[app] = {};
    for (const [runtime, e] of Object.entries(byRuntime)) {
      if (!(RUNTIMES as readonly string[]).includes(runtime)) throw new ParityInputError(`exceptions.unsupported.${app}: unknown runtime "${runtime}" (sproutd, standalone)`);
      out.unsupported[app][runtime as Runtime] = entry(e, `exceptions.unsupported.${app}.${runtime}`);
    }
  }
  const cases = raw.cases ?? {};
  if (!isObject(cases)) throw new ParityInputError("exceptions.cases: expected an object of app -> case -> entry");
  for (const [app, byCase] of Object.entries(cases)) {
    if (!isObject(byCase)) throw new ParityInputError(`exceptions.cases.${app}: expected an object of case -> entry`);
    out.cases[app] = {};
    for (const [name, e] of Object.entries(byCase)) out.cases[app][name] = entry(e, `exceptions.cases.${app}.${name}`);
  }
  return out;
}

/** Replaces the epoch-millisecond value of each clock key, so two runs of the same case at different times compare equal. Nothing else is touched. */
export function normaliseClocks(answer: string, clockKeys: string[]): string {
  if (clockKeys.length === 0) return answer;
  return answer.replace(new RegExp(`("(?:${clockKeys.join("|")})":)\\d{12,14}(?!\\d)`, "g"), '$1"<clock>"');
}

const noAnswer = (v: string | undefined) => v === undefined || v.startsWith(NO_ANSWER);
const short = (v: string | undefined) => (v === undefined ? "(missing)" : v.length > 140 ? `${v.slice(0, 140)}...` : v);

export function compareParity(apps: AppInput[], exceptions: Exceptions): Result {
  const failures: string[] = [];
  const rows: AppRow[] = [];
  const known = new Set(apps.map((a) => a.name));
  for (const app of Object.keys(exceptions.unsupported)) if (!known.has(app)) failures.push(`stale exception: unsupported.${app} names an app that was not run`);
  for (const app of Object.keys(exceptions.cases)) if (!known.has(app)) failures.push(`stale exception: cases.${app} names an app that was not run`);

  for (const a of apps.slice().sort((x, y) => x.name.localeCompare(y.name))) {
    const row: AppRow = { app: a.name, cases: 0, equal: 0, clock: 0, excepted: 0, different: 0, uncompared: 0, note: "" };
    rows.push(row);
    const fail = (m: string) => { failures.push(`${a.name}: ${m}`); };
    const marks = exceptions.unsupported[a.name] ?? {};
    const notes: string[] = [];
    const missing: Runtime[] = [];
    for (const r of RUNTIMES) {
      const got = a[r];
      const mark = marks[r];
      const whole = got && typeof got.__whole === "string";
      if (got && !whole) {
        if (mark) fail(`stale exception: ${r} is marked unsupported (${mark.issue}) but answered ${Object.keys(got).length} cases`);
      } else if (mark) {
        missing.push(r); notes.push(`${r} unsupported (${mark.issue})`);
      } else {
        missing.push(r);
        fail(`no answers from ${r}: ${whole ? got!.__whole : a.build?.[r] && a.build[r] !== "ok" ? a.build[r] : "no answer file"} (a runtime that cannot run an app needs an "unsupported" entry with an issue)`);
      }
    }
    if (missing.length === RUNTIMES.length) { if (!notes.length) notes.push("nothing to compare"); else fail("both runtimes are marked unsupported: nothing is compared"); row.note = notes.join("; "); continue; }
    if (missing.length) {
      const other = (a[RUNTIMES.find((r) => !missing.includes(r))!] ?? {}) as Record<string, string>;
      row.uncompared = Object.keys(other).length;
      row.note = notes.join("; ") || "not compared";
      continue;
    }
    const s = a.sproutd!, t = a.standalone!;
    const names = [...new Set([...Object.keys(s), ...Object.keys(t)])].sort();
    const excepts = exceptions.cases[a.name] ?? {};
    if (names.length === 0) fail("neither runtime answered a case");
    for (const n of Object.keys(excepts)) if (!names.includes(n)) fail(`stale exception: ${n} is not a case of this app`);
    for (const n of names) {
      row.cases++;
      const x = s[n], y = t[n];
      if (x === undefined || y === undefined) {
        row.different++;
        fail(`case ${n}: answered by ${x === undefined ? "standalone" : "sproutd"} only (sproutd: ${short(x)}; standalone: ${short(y)})`);
        continue;
      }
      const nx = normaliseClocks(x, exceptions.clockKeys), ny = normaliseClocks(y, exceptions.clockKeys);
      const same = nx === ny && !noAnswer(nx);
      const listed = excepts[n];
      if (same) {
        row.equal++;
        if (x !== y) row.clock++;
        if (listed) fail(`stale exception: case ${n} is listed (${listed.issue}) but both runtimes now answer alike; delete the entry`);
      } else if (listed) {
        row.excepted++;
      } else {
        row.different++;
        fail(`case ${n} differs${noAnswer(nx) && noAnswer(ny) ? " (neither runtime answered)" : ""}\n      sproutd:    ${short(x)}\n      standalone: ${short(y)}`);
      }
    }
    row.note = notes.join("; ");
  }
  const sum = (k: keyof Omit<AppRow, "app" | "note">) => rows.reduce((n, r) => n + r[k], 0);
  const totals = { apps: rows.length, cases: sum("cases"), equal: sum("equal"), clock: sum("clock"), excepted: sum("excepted"), different: sum("different"), uncompared: sum("uncompared"), unsupported: rows.filter((r) => r.note.includes("unsupported")).length };
  return { rows, failures, totals };
}

/** The `parity` object of requal-expected.json against this run's totals; every field that moved is named. */
export function checkExpected(expected: unknown, totals: Result["totals"]): string[] {
  if (!isObject(expected)) return ["expected totals: no `parity` object"];
  const out: string[] = [];
  for (const k of ["apps", "cases", "equal", "clock", "excepted", "different", "uncompared", "unsupported"] as const) {
    if (expected[k] !== totals[k]) out.push(`totals: ${k} is ${totals[k]}, expected ${String(expected[k])}`);
  }
  for (const k of Object.keys(expected)) if (!(k in totals)) out.push(`totals: unknown expected field "${k}"`);
  return out;
}

export function table(rows: AppRow[], totals: Result["totals"]): string {
  const head = ["app", "cases", "equal", "(clock)", "excepted", "different", "not compared", "note"];
  const body = rows.map((r) => [r.app, r.cases, r.equal, r.clock, r.excepted, r.different, r.uncompared, r.note].map(String));
  body.push(["TOTAL", totals.cases, totals.equal, totals.clock, totals.excepted, totals.different, totals.uncompared, `${totals.apps} apps, ${totals.unsupported} unsupported`].map(String));
  const w = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)));
  const line = (r: string[]) => "  " + r.map((c, i) => (i === 0 || i === r.length - 1 ? c.padEnd(w[i]) : c.padStart(w[i]))).join("  ").trimEnd();
  return [line(head), line(w.map((n) => "-".repeat(n))), ...body.map(line)].join("\n");
}

function readJson(path: string, what: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (e) { throw new ParityInputError(`${what} (${path}): ${(e as Error).message}`); }
}

export function loadApps(dir: string): AppInput[] {
  const names = new Set<string>();
  for (const f of readdirSync(dir)) { const m = f.match(/^(.+)\.(sproutd|standalone)\.json$/); if (m) names.add(m[1]); }
  const buildPath = join(dir, "build.json");
  const build: Record<string, Partial<Record<Runtime, string>>> = existsSync(buildPath) ? ((readJson(buildPath, "build.json") as { apps?: Record<string, Partial<Record<Runtime, string>>> }).apps ?? {}) : {};
  for (const n of Object.keys(build)) names.add(n);
  return [...names].map((name) => {
    const app: AppInput = { name, build: build[name] };
    for (const r of RUNTIMES) {
      const p = join(dir, `${name}.${r}.json`);
      if (existsSync(p)) {
        const v = readJson(p, `${name}.${r}.json`);
        if (!isObject(v) || Object.values(v).some((x) => typeof x !== "string")) throw new ParityInputError(`${p}: expected {case: string}`);
        app[r] = v as Record<string, string>;
      }
    }
    return app;
  });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (k: string) => { const i = argv.indexOf(k); return i < 0 ? undefined : argv[i + 1]; };
  const dir = argv.find((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
  if (!dir) { console.error("usage: bun test/parity-gate.ts ANSWERS_DIR [--exceptions FILE] [--expect requal-expected.json]"); process.exit(2); }
  const here = import.meta.dir;
  try {
    const exceptions = parseExceptions(readJson(resolve(opt("--exceptions") ?? join(here, "parity-exceptions.json")), "exceptions"));
    const result = compareParity(loadApps(resolve(dir)), exceptions);
    const expectPath = opt("--expect");
    if (expectPath) result.failures.push(...checkExpected((readJson(resolve(expectPath), "expected file") as { parity?: unknown }).parity, result.totals));
    console.log(table(result.rows, result.totals));
    const entries = Object.values(exceptions.cases).reduce((n, c) => n + Object.keys(c).length, 0) + Object.values(exceptions.unsupported).reduce((n, c) => n + Object.keys(c).length, 0);
    if (entries) {
      console.log("\nknown differences (test/parity-exceptions.json):");
      for (const [app, c] of Object.entries(exceptions.cases)) for (const [n, e] of Object.entries(c)) console.log(`  ${app}/${n}: ${e.issue}, ${e.reason}`);
      for (const [app, c] of Object.entries(exceptions.unsupported)) for (const [r, e] of Object.entries(c)) console.log(`  ${app} (${r} unsupported): ${e.issue}, ${e.reason}`);
    }
    if (result.failures.length) {
      console.log(`\nPARITY FAILED: ${result.failures.length} problem${result.failures.length === 1 ? "" : "s"}`);
      for (const f of result.failures) console.log(`  ${f}`);
      process.exit(1);
    }
    console.log(`\nparity: ${result.totals.apps} apps, ${result.totals.equal}/${result.totals.cases} cases equal, ${result.totals.excepted} excepted, 0 different`);
  } catch (e) {
    if (e instanceof ParityInputError) { console.error(`parity gate: ${e.message}`); process.exit(2); }
    throw e;
  }
}
