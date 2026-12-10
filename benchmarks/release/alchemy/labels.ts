// Pure label and argument helpers for the benchmark's Hetzner resources. No Alchemy and no network here, so the parts that
// decide what gets deleted can be tested without a token (`cd benchmarks/release/alchemy && bun test`).
//
// Every resource this stack creates carries `app=sproutd-release-bench`, `purpose=bench`, a per-run `run=<run id>`, the
// profile and an `expires=<compact UTC>` stamp. `sweep.ts` (and the teardown in `up.ts`) list and delete by selector, so a
// lost process, a `kill -9` or a laptop that sleeps can always be cleaned up without the local Alchemy state.

export const APP = "sproutd-release-bench";
export const PURPOSE = "bench";

/** Hetzner label selectors are `key=value` pairs joined by commas; keys and values are limited to these characters. */
const LABEL_PAIR = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}=[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

/** Reject a selector before it is spliced into a URL: `key=value[,key=value...]`. */
export function assertLabelSelector(label: string): string {
  const parts = label.split(",");
  if (parts.length === 0 || parts.some((p) => !LABEL_PAIR.test(p))) {
    throw new Error(`invalid label selector ${JSON.stringify(label)}: want key=value[,key=value] (letters, digits, _ . -)`);
  }
  return label;
}

/** The selector for one run: never touches another run's box, key or primary IP. */
export const runSelector = (runId: string) => {
  assertLabelSelector(`run=${runId}`);
  return `app=${APP},purpose=${PURPOSE},run=${runId}`;
};

/** The selector for every benchmark resource in the project, oldest and current runs alike. */
export const appSelector = () => `app=${APP},purpose=${PURPOSE}`;

export const defaultSweepSelector = () => `app=${APP}`;

/**
 * When the resource is expected to be gone. It is only a label (Hetzner does not act on it): the sweep and the operator
 * use it to tell a live run from an orphan. A full run is allowed `timeoutMinutes`, plus an hour for setup, the build and
 * the copy back. The value is compact UTC (`20261208T034527Z`), because Hetzner label values allow only letters, digits,
 * `_`, `.` and `-` — an ISO timestamp with colons is rejected by the API.
 */
export const expiresAt = (nowMs: number, timeoutMinutes: number, graceMinutes = 60) =>
  new Date(nowMs + (timeoutMinutes + graceMinutes) * 60_000)
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");

export function labelsFor(input: { runId: string; profile: string; expires: string }): Record<string, string> {
  assertLabelSelector(`run=${input.runId}`);
  assertLabelSelector(`expires=${input.expires}`);
  return {
    app: APP,
    purpose: PURPOSE,
    run: input.runId,
    profile: input.profile,
    expires: input.expires,
  };
}

export interface SweepArgs {
  label: string;
  yes: boolean;
}

/** `--label purpose=bench` picks what is listed; only `--yes` deletes anything. */
export function parseSweepArgs(argv: readonly string[]): SweepArgs {
  let label = defaultSweepSelector();
  let yes = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--label") {
      const value = argv[++i];
      if (!value) throw new Error("--label needs a value, for example --label purpose=bench");
      label = value;
    } else if (a === "--yes" || a === "-y") {
      yes = true;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(a)}; usage: sweep.ts [--label key=value[,key=value]] [--yes]`);
    }
  }
  assertLabelSelector(label);
  return { label, yes };
}
