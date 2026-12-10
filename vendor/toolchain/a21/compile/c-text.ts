import { createHash } from "node:crypto";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The element at `index`, which must exist. */
export function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`no element ${index}`);
  return item;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const LINE_BREAKS = new RegExp(`\r\n|[\n\r\v\f\x1c-\x1e\x85${String.fromCharCode(0x2028, 0x2029)}]`);

/** Python's `str.splitlines()`: the line breaks it knows, and no empty last line. */
export function splitLines(text: string): string[] {
  const lines = text.split(LINE_BREAKS);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export interface FunctionSpan {
  start: number;
  end: number;
  text: string;
}

const HEAD_PATTERN = /^(?:static )?(?:inline )?[\w* ]+\b(\w+)\([^;\n]*\) \{/gm;

interface TextIndex {
  heads: Map<string, number>;
  jsvalFunctions: Set<string>;
}
let lastText = "";
let lastIndex: TextIndex | undefined;

function indexOf(text: string): TextIndex {
  if (lastIndex && lastText === text) return lastIndex;
  const heads = new Map<string, number>();
  for (const match of text.matchAll(HEAD_PATTERN)) {
    const name = match[1];
    if (name !== undefined && !heads.has(name)) heads.set(name, match.index);
  }
  const jsvalFunctions = new Set<string>();
  for (const match of text.matchAll(/^(?:PORF_CC )?jsval (\w+)\(/gm)) {
    if (match[1] !== undefined) jsvalFunctions.add(match[1]);
  }
  lastText = text;
  lastIndex = { heads, jsvalFunctions };
  return lastIndex;
}

/** Whether the C text defines `jsval NAME(` at the start of a line (with the optional calling-convention prefix). */
export function definesJsvalFunction(text: string, name: string): boolean {
  return indexOf(text).jsvalFunctions.has(name);
}

/** The end of a string, character or comment literal that starts at `at`, or -1 when none starts there. */
function literalEnd(text: string, at: number): number {
  const first = text.charCodeAt(at);
  if (first === 0x22 || first === 0x27) {
    for (let i = at + 1; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 0x5c) {
        if (i + 1 >= text.length) return -1;
        i++;
      } else if (code === first) return i + 1;
    }
    return -1;
  }
  if (first === 0x2f) {
    const second = text.charCodeAt(at + 1);
    if (second === 0x2a) {
      const close = text.indexOf("*/", at + 2);
      return close < 0 ? -1 : close + 2;
    }
    if (second === 0x2f) {
      const newline = text.indexOf("\n", at + 2);
      return newline < 0 ? text.length : newline;
    }
  }
  return -1;
}

function closingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x22 || code === 0x27 || code === 0x2f) {
      const end = literalEnd(text, i);
      if (end >= 0) {
        i = end - 1;
        continue;
      }
    }
    if (code === 0x7b) depth++;
    else if (code === 0x7d) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * The first C function called `name` in generated code: its head is `[static ][inline ]TYPE name(...) {` at the start of a line,
 * and its body ends at the brace that closes the first one, braces inside strings, characters and comments not counted.
 */
export function findFunction(text: string, name: string): FunctionSpan {
  const known = indexOf(text).heads.get(name);
  let start = known;
  if (start === undefined) {
    const head = new RegExp(`^(?:static )?(?:inline )?[\\w* ]+\\b${escapeRegExp(name)}\\([^;\\n]*\\) \\{`, "m").exec(
      text,
    );
    if (!head) throw new Error(`no function ${name}`);
    start = head.index;
  }
  const open = text.indexOf("{", start);
  const end = closingBrace(text, open);
  if (end < 0) throw new Error(`function ${name} does not close`);
  return { start, end, text: text.slice(start, end) };
}

/** Top-level `jsval|i32|u32|... NAME[ = {...}| = number];` declarations. */
export function declarations(text: string): string[] {
  return text.match(/^(?:jsval|i32|u32|u64|i64|f64|u8|u16) \w+(?: = \{[^\n]+\}| = [-0-9.e]+)?;/gm) ?? [];
}

export function firstLine(text: string, pattern: RegExp): string {
  const found = pattern.exec(text);
  if (!found) throw new Error(`no line matches ${pattern}`);
  return found[0];
}

const SIMPLE_NAME = /^\w+$/;

/** Whether `line` contains any of `names` as a whole word. Names are plain identifiers, so words are compared by set lookup. */
export function mentionsAny(line: string, names: ReadonlySet<string>): boolean {
  for (const word of line.matchAll(/\w+/g)) if (names.has(word[0])) return true;
  return false;
}

export function allSimpleNames(names: Iterable<string>): boolean {
  for (const name of names) if (!SIMPLE_NAME.test(name)) return false;
  return true;
}

export function mentionsAnyByRegex(line: string, names: Iterable<string>): boolean {
  for (const name of names) if (new RegExp(`\\b${escapeRegExp(name)}\\b`).test(line)) return true;
  return false;
}
