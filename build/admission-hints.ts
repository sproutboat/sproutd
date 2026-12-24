// What an abi_rejected result most likely means, in words, from what the scan reported (build/a21/scan-dynamic-compatibility.py).
// build/admission-check.ts prints it; the control plane's builder words the same causes itself (sproutboat-cloud src/builder-driver.ts).

/** What a differing shared unit usually means. The unit names are the runtime library's files without the compiler's hash. */
export const UNIT_HINTS: Record<string, string> = {
  node_internal_encoding:
    "the app reads a field of TextEncoder.encodeInto()'s result (`written` or `read`) that the shared template does not, or declares its own encoder; the compiler keeps only the fields some program reads. effect's protobuf writer does this: use TextEncoder.encode() there",
};

export type AbiRow = { changed?: string[]; changedUnits?: string[]; changedGlobals?: string[] };

const GSYNC = "g__gsync_";

/**
 * The scan names a real `globalThis.X = ...` twice, `g_X` and its `g__gsync_X` twin. A `g_` name with no twin is the runtime's own
 * module variable (`g_scheduler_mkevsjn` is the runtime's `scheduler`) that the app's use of the name switched on: not a write.
 * A bare name (no `g_` prefix) comes from an older scanner and is taken as written.
 */
export function splitGlobals(globals: string[]): { written: string[]; woken: string[] } {
  const all = new Set(globals);
  const written: string[] = [];
  const woken: string[] = [];
  for (const g of globals) {
    if (g.startsWith(GSYNC)) {
      if (!all.has(`g_${g.slice(GSYNC.length)}`)) written.push(g.slice(GSYNC.length));
    } else if (all.has(`${GSYNC}${g.slice(2)}`)) written.push(g.slice(2));
    else if (g.startsWith("g_")) woken.push(g);
    else written.push(g);
  }
  return { written, woken };
}

/** `g_scheduler_mkevsjn` names the runtime's variable `scheduler`; the name is printed as the scan reported it when it has another shape. */
function wokenHint(global: string): string {
  const name = /^g_(.+)_[a-z0-9]+$/.exec(global)?.[1];
  const used = name ? `the name ${name} (a property read, a string literal or a destructuring key)` : "a name";
  return `the app uses ${used}, which switches on part of the shared runtime that this generation left out (the scan reports it as ${global}). The app does not write to globalThis: this is a sproutd bug in the generation's demand list (build/a21/gen-names.ts), not in the app; report it with the name`;
}

/**
 * The likely cause of a rejection. When the app added globals to the shared table (`commonGlobals` changed), that is the cause, and
 * the differing units are only its consequence: every unit that refers to a later global slot is compiled differently, so a unit
 * whose usual cause is something else (encodeInto) would be named for an app that never touches it. Only without a global change
 * do the units speak for themselves.
 */
export function abiHints(row: AbiRow): string[] {
  const globals = row.changedGlobals ?? [];
  if (globals.length > 0) {
    const { written, woken } = splitGlobals(globals);
    const hints: string[] = [];
    if (written.length > 0) {
      const names = written.map((g) => `globalThis.${g}`).join(", ");
      hints.push(
        `the app writes ${names}: a property the shared runtime does not define. The compiler gives each such name its own program-wide slot, and a new slot moves the global indices every shared unit was compiled with, so all of them differ (the units listed follow from this one). Keep the value in a module-level variable (let ${written[0]} = ...) instead, or in a binding such as KV or a Durable Object when it has to outlive the isolate`,
      );
    }
    for (const g of woken) hints.push(wokenHint(g));
    return hints;
  }
  if ((row.changed ?? []).includes("commonGlobals"))
    return [
      "the app adds a global the shared runtime does not have, usually by assigning a new property on globalThis (globalThis.NAME = ...); the units listed follow from it. Keep the value in a module-level variable instead",
    ];
  return (row.changedUnits ?? []).filter((u) => UNIT_HINTS[u]).map((u) => `${u}: ${UNIT_HINTS[u]}`);
}
