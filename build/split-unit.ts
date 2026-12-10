// Split a generated Porffor app unit (worker.js.*.c) at function boundaries into translation units of about
// `targetBytes` each, every one carrying the unit's full header (includes, externs, prototypes). The functions are
// non-static and declared in the header, so the parts link back into the same module; only cross-function inlining
// across a part boundary is lost. Why: one `zig cc` of a 9 MB unit holds the whole LLVM module (about 620-780 MB
// peak, 35 s on one core for a 9 MB app); eight 1 MB parts peak near 200 MB for the same total CPU, and compile in
// parallel when the box has cores.
//
// Alpha 25 also emits `static inline __attribute__((always_inline))` helpers between the prototypes and the first
// function (`p_builtins___ecma262_ToString_g`, a call of the out-of-line builtin). A static inline function exists in
// the translation unit that defines it, so the parts that call it need their own copy: such definitions are copied
// into every part's header, not split off as a segment (that left parts 1.. with an implicit declaration and a failed
// build). Anything else the splitter cannot reproduce part by part (a static function that is not inline, which could
// hold static state; a top-level line that is not a declaration, such as a data definition) throws, and the caller falls back.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A function definition starts at column 0 and ends with `) {`; it ends at the next column-0 `}`.
const isDef = (l: string) => /^[A-Za-z_][^;]*\)\s*\{$/.test(l) && !/^(typedef|struct|_Static)/.test(l);
const isComment = (l: string) => l.trim() === "" || /^\s*(\/\/|\/\*|\*)/.test(l);
// A declaration that may sit between functions and goes into every part's header, once: a prototype, an extern, a one-line
// typedef (alpha 25's coroutine frames, `typedef struct { jsval x; } porf_frame_p_..._f;`, which the function after it uses)
// and the _Static_assert that checks its size. None of them defines an object or a function.
const isDeclaration = (l: string) =>
  (/^[A-Za-z_][^=]*\);\s*$/.test(l) && !/^(static|typedef)\b/.test(l)) || /^extern\b[^=]*;\s*$/.test(l) || /^typedef\b.*;\s*$/.test(l) || /^_Static_assert\(.*\);\s*$/.test(l);

export function splitUnit(path: string, outDir: string, targetBytes: number): string[] {
  const lines = readFileSync(path, "utf8").split("\n");
  let i = 0;
  const header: string[] = [];
  while (i < lines.length && !isDef(lines[i])) header.push(lines[i++]);
  const segs: string[][] = [];
  let pending: string[] = [];
  while (i < lines.length) {
    if (isDef(lines[i])) {
      const first = lines[i];
      const body = [...pending, lines[i++]];
      pending = [];
      while (i < lines.length && lines[i] !== "}") body.push(lines[i++]);
      body.push(lines[i++] ?? "}");
      if (/^static\b/.test(first)) {
        // Copied into every part, in order, with the header (it may call anything the header declares).
        if (!/\binline\b/.test(first)) throw new Error(`split-unit: static function that is not inline in ${path}: ${first.slice(0, 120)}`);
        header.push(...body);
      } else segs.push(body);
    } else {
      const l = lines[i++];
      if (!isComment(l) && !isDeclaration(l)) throw new Error(`split-unit: top-level line between functions that cannot be repeated per part in ${path}: ${l.slice(0, 120)}`);
      // A declaration between functions is for the functions after it, which may be in any part.
      if (isDeclaration(l)) header.push(l);
      else pending.push(l);
    }
  }
  // Anything after the last function would be dropped by the split: refuse rather than miscompile.
  if (pending.some((l) => l.trim() !== "")) throw new Error(`split-unit: ${pending.length} trailing top-level lines after the last function in ${path}`);
  mkdirSync(outDir, { recursive: true });
  const parts: string[] = [];
  let cur: string[][] = [];
  let size = 0;
  const flush = () => {
    if (!cur.length) return;
    const file = join(outDir, `part${parts.length}.c`);
    writeFileSync(file, header.join("\n") + "\n" + cur.map((s) => s.join("\n")).join("\n") + "\n");
    parts.push(file);
    cur = [];
    size = 0;
  };
  for (const s of segs) {
    cur.push(s);
    size += s.reduce((n, l) => n + l.length + 1, 0);
    if (size >= targetBytes) flush();
  }
  flush();
  return parts;
}
