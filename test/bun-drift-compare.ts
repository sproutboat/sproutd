// The comparison behind test/bun-drift.ts: what the compile kit generates for one app on two Buns must be the same.
//
// One known difference is allowed, and only in its exact form. Bun 1.4.5 rewrites each non-ASCII character inside a
// String.raw template as \uXXXX; later Buns keep the character. Porffor's Intl polyfill (compiler/intl/intl.js) is such a
// template, and Porffor names its anonymous functions by their offset in that text, so the C output differs in those
// names. The allowance is computed from the two polyfill strings each Bun actually produced (never assumed):
//   - the strings must be equal, or one must be the other with every non-ASCII character written as \uXXXX;
//   - a differing number in the output passes only right after `p_intl__anonymous_` or `tfunc_cache_`, and only when it is
//     the same polyfill offset on both sides (the plain offset mapped through the escapes);
//   - everything else must be byte for byte the same.

/** The output names whose number is an offset in the Intl polyfill text. */
export const OFFSET_PREFIXES = ["p_intl__anonymous_", "tfunc_cache_"] as const;

/** The polyfill whose String.raw text Bun 1.4.5 escapes. Any other polyfill that differs is a new difference. */
export const ESCAPED_POLYFILL = "intl.js";

/**
 * Offsets in `plain` mapped to offsets in `escaped`, when `escaped` is `plain` with every non-ASCII UTF-16 unit written as
 * \uXXXX (and nothing else changed); undefined otherwise. The array has plain.length + 1 entries.
 */
export function escapeMap(plain: string, escaped: string): number[] | undefined {
  const map: number[] = [];
  let j = 0;
  for (let i = 0; i < plain.length; i++) {
    map.push(j);
    const unit = plain.charCodeAt(i);
    if (unit < 0x80) {
      if (escaped.charCodeAt(j) !== unit) return undefined;
      j += 1;
      continue;
    }
    const seq = escaped.slice(j, j + 6);
    if (!/^\\u[0-9a-fA-F]{4}$/.test(seq) || Number.parseInt(seq.slice(2), 16) !== unit) return undefined;
    j += 6;
  }
  if (j !== escaped.length) return undefined;
  map.push(j);
  return map;
}

/** How the two Intl polyfill strings relate: the same, or one is the other escaped (which side, and the offset map). */
export type Allowance =
  | { kind: "identical" }
  | { kind: "escaped"; escapedSide: "pinned" | "newest"; map: number[]; nonAscii: number };

/** The polyfill texts each Bun produced (file name to the module's default export), checked into an allowance or an error. */
export function polyfillAllowance(
  pinned: Record<string, string>,
  newest: Record<string, string>,
): { allowance: Allowance } | { error: string } {
  const names = Object.keys(pinned).sort();
  if (names.join("\n") !== Object.keys(newest).sort().join("\n"))
    return { error: `the polyfill files differ: ${names.join(", ")} vs ${Object.keys(newest).sort().join(", ")}` };
  if (!names.includes(ESCAPED_POLYFILL)) return { error: `no ${ESCAPED_POLYFILL} among the polyfills` };
  for (const name of names)
    if (name !== ESCAPED_POLYFILL && pinned[name] !== newest[name]) return { error: `polyfill ${name} differs between the two Buns` };
  const a = pinned[ESCAPED_POLYFILL]!;
  const b = newest[ESCAPED_POLYFILL]!;
  if (a === b) return { allowance: { kind: "identical" } };
  const nonAscii = (s: string) => [...s].filter((c) => c.charCodeAt(0) >= 0x80).length;
  const pinnedEscaped = escapeMap(b, a);
  if (pinnedEscaped) return { allowance: { kind: "escaped", escapedSide: "pinned", map: pinnedEscaped, nonAscii: nonAscii(b) } };
  const newestEscaped = escapeMap(a, b);
  if (newestEscaped) return { allowance: { kind: "escaped", escapedSide: "newest", map: newestEscaped, nonAscii: nonAscii(a) } };
  return { error: `polyfill ${ESCAPED_POLYFILL} differs in more than the \\uXXXX escaping of its non-ASCII characters` };
}

/** One output file compared: equal, equal through the allowance (and how many offset names it took), or the first difference. */
export type FileVerdict = { ok: true; allowed: number } | { ok: false; why: string };

/** The same file from the two compiles, through the allowance. */
export function compareText(pinned: string, newest: string, allowance: Allowance): FileVerdict {
  if (pinned === newest) return { ok: true, allowed: 0 };
  if (allowance.kind === "identical") return { ok: false, why: firstDifference(pinned, newest) };
  const a = pinned.split(/(\d+)/);
  const b = newest.split(/(\d+)/);
  if (a.length !== b.length) return { ok: false, why: firstDifference(pinned, newest) };
  let allowed = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    if (i % 2 === 0) return { ok: false, why: `text differs: ${JSON.stringify(a[i]!.slice(-60))} vs ${JSON.stringify(b[i]!.slice(-60))}` };
    const before = a[i - 1]!;
    const prefix = OFFSET_PREFIXES.find((p) => before.endsWith(p));
    if (!prefix) return { ok: false, why: `number ${a[i]} vs ${b[i]} after ${JSON.stringify(before.slice(-40))}, not a polyfill offset name` };
    const plain = Number(allowance.escapedSide === "pinned" ? b[i] : a[i]);
    const escaped = Number(allowance.escapedSide === "pinned" ? a[i] : b[i]);
    if (allowance.map[plain] !== escaped)
      return { ok: false, why: `${prefix}${a[i]} vs ${prefix}${b[i]}: not the same polyfill offset (${plain} maps to ${allowance.map[plain]})` };
    allowed++;
  }
  return { ok: true, allowed };
}

function firstDifference(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return `first difference at byte ${i}: ${JSON.stringify(a.slice(Math.max(0, i - 30), i + 30))} vs ${JSON.stringify(b.slice(Math.max(0, i - 30), i + 30))}`;
}
