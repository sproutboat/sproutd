// Shared schema constants and small provenance helpers for the release benchmark.
//
// Schema 2 adds: schemaVersion on every manifest, raw row and summary; `--trials N`; per-row start/finish timing and
// `durationMs`; p95 alongside p50/p99; explicit error rates; sha256 hashes of the pinned binaries and built artifacts;
// stage timings from remote.sh and run.ts; and SHA256SUMS written beside the results. Schema 1 rows remain readable:
// every new field is optional for the page and summary generators.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const SCHEMA_VERSION = 2;

/** Full runs default to 3 trials so the page's 3-of-3 density rule and min–max cells stay comparable with schema 1. */
export const DEFAULT_TRIALS: Record<"full" | "smoke", number> = { full: 3, smoke: 1 };

/** Parse `--trials N` (or env TRIALS): a positive integer, capped to keep a paid box run bounded. */
export function parseTrials(profile: string, raw?: string | number): number {
  const fallback = DEFAULT_TRIALS[profile as keyof typeof DEFAULT_TRIALS];
  if (fallback === undefined) throw new Error(`--profile full|smoke, not ${JSON.stringify(profile)}`);
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 99) throw new Error(`--trials must be an integer from 1 to 99, not ${JSON.stringify(raw)}`);
  return n;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** `at`/`durationMs` pair for a raw row, so every trial carries its own clock next to its measurements. */
export type Timed = { startedAt: string; finishedAt: string; durationMs: number };
export function timed(startedAt: string, startedAtMs: number): Timed {
  const end = performance.now();
  return { startedAt, finishedAt: new Date().toISOString(), durationMs: Math.max(0, Math.round(end - startedAtMs)) };
}
export const startClock = () => {
  const startedAt = new Date().toISOString();
  return { startedAt, startedAtMs: performance.now() };
};
