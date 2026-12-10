// What an abi_rejected result most likely means, in words, from what the scan reported (build/a21/scan-dynamic-compatibility.py).
// build/admission-check.ts prints it; the control plane's builder words the same two causes itself.

/** What a differing shared unit usually means. The unit names are the runtime library's files without the compiler's hash. */
export const UNIT_HINTS: Record<string, string> = {
  node_internal_encoding:
    "the app reads a field of TextEncoder.encodeInto()'s result (`written` or `read`) that the shared template does not, or declares its own encoder; the compiler keeps only the fields some program reads. effect's protobuf writer does this: use TextEncoder.encode() there",
};

export type AbiRow = { changed?: string[]; changedUnits?: string[]; changedGlobals?: string[] };

/**
 * The likely cause of a rejection. When the app added globals to the shared table (`commonGlobals` changed), that is the cause, and
 * the differing units are only its consequence: every unit that refers to a later global slot is compiled differently, so a unit
 * whose usual cause is something else (encodeInto) would be named for an app that never touches it. Only without a global change
 * do the units speak for themselves.
 */
export function abiHints(row: AbiRow): string[] {
  const globals = row.changedGlobals ?? [];
  if (globals.length > 0) {
    const names = globals.map((g) => `globalThis.${g}`).join(", ");
    return [
      `the app writes ${names}: a property the shared runtime does not define. The compiler gives each such name its own program-wide slot, and a new slot moves the global indices every shared unit was compiled with, so all of them differ (the units listed follow from this one). Keep the value in a module-level variable (let ${globals[0]} = ...) instead, or in a binding such as KV or a Durable Object when it has to outlive the isolate`,
    ];
  }
  if ((row.changed ?? []).includes("commonGlobals"))
    return [
      "the app adds a global the shared runtime does not have, usually by assigning a new property on globalThis (globalThis.NAME = ...); the units listed follow from it. Keep the value in a module-level variable instead",
    ];
  return (row.changedUnits ?? []).filter((u) => UNIT_HINTS[u]).map((u) => `${u}: ${UNIT_HINTS[u]}`);
}
