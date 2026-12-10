// App-code identity: PREVIOUS_KEY LABEL=SCAN_OUT [LABEL=SCAN_OUT ...]. Does the new generation
// compile every program of these scans to the same app unit (worker.js.*.c) as the previous
// generation did? (The TypeScript port of app-identity.py, same arguments and output.)
//
// Each SCAN_OUT is a scan (scan-dynamic-compatibility.ts) output against the new generation
// (requalify passes b10, b10-real and the 100-program corpus sample; LABEL names it in the
// report); PREVIOUS_KEY the previous generation's admission cache key (test/requal-expected.json
// admissionKey; the cache is ~/.cache/sproutd/admission, or SPROUTD_CACHE). A change that
// leaves every app unit byte-identical (a runtime-only patch: the GC, the host bridge) can
// only change what the shared runtime does, which the smokes and the A/B measure; it cannot
// change what a program compiles to, so the full corpus would admit exactly as before.
// Any difference, or a program the previous generation never compiled, exits 1: requalify
// then escalates to the prelude tier (A5 and the full corpus).
//
// A unit that differs only in the numbering of Porffor's internal globals (`_23func_cache_3022`
// becoming `_23func_cache_3023` because the prelude gained a function) is reported
// under `renumbered`, apart from `different`, so a
// reader can tell a shifted counter from changed code. It still exits 1: the prelude moved.
// porf.h is reported, not judged: it carries runtime prototypes (a runtime patch adds one),
// and admission checks it as part of the ABI anyway.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pythonJson } from "../vendor/toolchain/a21/compile/python-json";

const args = process.argv.slice(2);
const scans: [string, string][] = [];
let usageError: string | undefined;
if (args.length < 2) usageError = "usage: app-identity.ts PREVIOUS_KEY LABEL=SCAN_OUT [LABEL=SCAN_OUT ...]";
for (const arg of args.slice(1)) {
  const at = arg.indexOf("=");
  if (at < 0) { usageError = "usage: app-identity.ts PREVIOUS_KEY LABEL=SCAN_OUT [LABEL=SCAN_OUT ...]"; break; }
  scans.push([arg.slice(0, at), arg.slice(at + 1)]);
}
if (usageError) { console.error(usageError); process.exit(1); }
const key = args[0]!;
const cache = join(process.env.SPROUTD_CACHE ?? join(homedir(), ".cache/sproutd"), "admission", key);

const unit = (app: string): string | undefined => {
  let names: string[];
  try { names = readdirSync(join(app, "c")); } catch { return undefined; }  // a directory the previous generation never wrote
  const found = names.filter((name) => name.startsWith("worker.js.") && name.endsWith(".c")).sort();
  return found.length ? join(app, "c", found[0]!) : undefined;
};

// Porffor's numbered internal globals: `_23` is its escape for `#`, so `_23func_cache_3022`
// is `#func_cache_3022`. Each is renamed to its order of first appearance, per prefix: a
// consistent renumbering normalises to the same text, a changed use of any name does not.
// The file is read as latin1 so each byte stays one code unit, as Python reads bytes.
const NUMBERED = /\b(_23[A-Za-z0-9]*(?:_[A-Za-z]+)*_)(\d+)\b/g;
function normalised(text: string): string {
  const seen = new Map<string, number>();
  const counts = new Map<string, number>();
  return text.replace(NUMBERED, (_match, prefix: string, number: string) => {
    const k = `${prefix}\u0000${number}`;
    let index = seen.get(k);
    if (index === undefined) {
      index = counts.get(prefix) ?? 0;
      counts.set(prefix, index + 1);
      seen.set(k, index);
    }
    return `${prefix}n${index}`;
  });
}

type ScanRow = { id: number | string; status: string; sourceSha256: string };
const perScan: Record<string, { compared: number; identical: number }> = {};
let same = 0;
const renumbered: string[] = [], different: string[] = [], missing: string[] = [];
const header = new Set<boolean>();
for (const [label, out] of scans) {
  const scan = resolve(out);
  const rows = (JSON.parse(readFileSync(join(scan, "results.json"), "utf8")) as { results: ScanRow[] }).results.filter((r) => r.status === "admitted");
  const counts = perScan[label] = { compared: 0, identical: 0 };
  for (const r of rows) {
    const name = `${label}:${r.id}`;
    const current = unit(join(scan, `app-${r.id}`)), previous = unit(join(cache, r.sourceSha256, "app"));
    if (current === undefined || previous === undefined) { missing.push(name); continue; }
    counts.compared += 1;
    const a = readFileSync(current), b = readFileSync(previous);
    if (a.equals(b)) { counts.identical += 1; same += 1; }
    else if (normalised(a.toString("latin1")) === normalised(b.toString("latin1"))) renumbered.push(name);
    else different.push(name);
    const newHeader = join(dirname(current), "porf.h"), oldHeader = join(dirname(previous), "porf.h");
    if (existsSync(newHeader) && existsSync(oldHeader)) header.add(readFileSync(newHeader).equals(readFileSync(oldHeader)));
  }
  if (rows.length === 0) missing.push(`${label}:(no admitted programs)`);
}
const compared = same + renumbered.length + different.length;
const result = {
  previousKey: key,
  compared,
  identical: same,
  scans: perScan,
  renumbered,
  different,
  missing,
  porfHeaderIdentical: header.size === 0 ? null : header.size === 1 && header.has(true),
  verdict: compared > 0 && same === compared && missing.length === 0 ? "identical" : "changed",
} as const;
console.log(pythonJson(result));
process.exit(result.verdict === "identical" ? 0 : 1);
