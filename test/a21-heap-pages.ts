#!/usr/bin/env bun
/**
 * What holds a forked alpha 21 worker's private arena pages: read the collector's page table and
 * allocation bitmap out of a live worker and its fork server (template) through /proc/PID/mem, and
 * classify every 8 KiB collector page the worker made private (copy-on-write or fresh).
 *   bun test/a21-heap-pages.ts LIBSPROUT.so WORKER_PID TEMPLATE_PID [METADATA.json]
 * Needs the collector globals in the library's dynamic symbol table (porf_mem, porf_heap_base,
 * porf_heap_top, porf_gc_meta, porf_gc_pages, porf_gc_page_kind, porf_gc_partial, porf_gc_live_bytes).
 */
import { openSync, readFileSync, readSync } from "node:fs";
import { basename } from "node:path";

const [lib, workerArg, templateArg, metaArg] = process.argv.slice(2);
if (!lib || !workerArg || !templateArg) {
  console.error("usage: bun test/a21-heap-pages.ts LIBSPROUT.so WORKER_PID TEMPLATE_PID [METADATA.json]");
  process.exit(2);
}
const worker = Number(workerArg), template = Number(templateArg);
const SPAGE = 8192, NCLASSES = 56;
const B_ALLOC = 0, B_YOUNG = 2;
const PK: Record<number, string> = { 0: "free", 1: "small", 2: "span", 3: "tail" };

const syms: Record<string, number> = {};
const nm = Bun.spawnSync(["nm", "-D", "--defined-only", lib], { stdout: "pipe", stderr: "pipe" });
if (nm.exitCode !== 0) {
  console.error(nm.stderr.toString());
  process.exit(nm.exitCode || 1);
}
for (const line of nm.stdout.toString().split("\n")) {
  const parts = line.trim().split(/\s+/);
  if (parts.length === 3 && parts[0]) syms[parts[2]] = parseInt(parts[0], 16);
}
const need = ["porf_gc_kinds", "porf_mem", "porf_heap_base", "porf_heap_top", "porf_gc_meta", "porf_gc_pages", "porf_gc_page_kind", "porf_gc_partial", "porf_gc_live_bytes"];
const missing = need.filter((s) => !(s in syms));
if (missing.length) {
  console.error(`symbols not exported by ${lib}: [${missing.map((s) => `'${s}'`).join(", ")}]`);
  process.exit(1);
}

const popcnt32 = (x: number): number => {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};
const readAt = (fd: number, addr: number, n: number): Buffer => {
  const buf = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const r = readSync(fd, buf, got, n - got, addr + got);
    if (r <= 0) throw new Error(`short read at ${addr + got} (${got}/${n})`);
    got += r;
  }
  return buf;
};

type PageRow = { kind: string; cls: number; flags: number; aux: number; alloc: number; young: number; state: string };
type Snapshot = {
  mem: number; base: number; top: number; live: number;
  rows: Map<number, PageRow>; partial: number[]; pg_lo: number; pg_hi: number;
};

class Proc {
  pid: number;
  mem: number;
  base: number;
  pagemap: number;
  constructor(pid: number) {
    this.pid = pid;
    this.mem = openSync(`/proc/${pid}/mem`, "r");
    let base: number | null = null;
    for (const line of readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) {
      const f = line.trim().split(/\s+/);
      if (f.length >= 6 && f[5].endsWith(basename(lib)) && f[2] === "00000000") {
        base = parseInt(f[0].split("-")[0], 16);
        break;
      }
    }
    if (base === null) {
      console.error(`${lib} not mapped in ${pid}`);
      process.exit(1);
    }
    this.base = base;
    this.pagemap = openSync(`/proc/${pid}/pagemap`, "r");
  }
  read(addr: number, n: number): Buffer { return readAt(this.mem, addr, n); }
  u32(name: string): number { return this.read(this.base + syms[name], 4).readUInt32LE(0); }
  u64(name: string): number { return Number(this.read(this.base + syms[name], 8).readBigUInt64LE(0)); }
  page_state(addr: number): string {
    const v = readAt(this.pagemap, Math.floor(addr / 4096) * 8, 8).readBigUInt64LE(0);
    const present = (v >> 63n) & 1n;
    return present && ((v >> 56n) & 1n) ? "p" : present ? "s" : ".";
  }
  snapshot(): Snapshot {
    const mem = this.u64("porf_mem"), lo = this.u32("porf_heap_base"), top = this.u32("porf_heap_top");
    const meta = this.u64("porf_gc_meta"), pages = this.u64("porf_gc_pages"), kinds = this.u64("porf_gc_page_kind");
    const pg_lo = Math.floor(lo / 8192), pg_hi = Math.floor((top + SPAGE - 1) / 8192);
    const n = pg_hi - pg_lo;
    const kind = this.read(kinds + pg_lo, n);
    const table = this.read(pages + pg_lo * 12, n * 12);
    const bits = this.read(meta + pg_lo * 32 * 8, n * 32 * 8);
    const rows = new Map<number, PageRow>();
    for (let i = 0; i < n; i++) {
      const pg = pg_lo + i;
      const cls = table.readUInt16LE(i * 12), flags = table.readUInt8(i * 12 + 2);
      const aux = table.readUInt32LE(i * 12 + 8);
      let alloc = 0, young = 0;
      for (let w = 0; w < 8; w++) {
        const wa = i * 256 + (w * 4 + B_ALLOC) * 8;
        alloc += popcnt32(bits.readUInt32LE(wa)) + popcnt32(bits.readUInt32LE(wa + 4));
        const wy = i * 256 + (w * 4 + B_YOUNG) * 8;
        young += popcnt32(bits.readUInt32LE(wy)) + popcnt32(bits.readUInt32LE(wy + 4));
      }
      const addr = mem + pg * 8192;
      rows.set(pg, {
        kind: PK[kind[i]] ?? String(kind[i]), cls, flags, aux, alloc, young,
        state: this.page_state(addr) + this.page_state(addr + 4096),
      });
    }
    const pb = this.read(this.base + syms["porf_gc_partial"], 4 * NCLASSES);
    const partial: number[] = [];
    for (let i = 0; i < NCLASSES; i++) partial.push(pb.readUInt32LE(i * 4));
    return { mem, base: lo, top, live: this.u64("porf_gc_live_bytes"), rows, partial, pg_lo, pg_hi };
  }
}

const W = new Proc(worker).snapshot(), T = new Proc(template).snapshot();
console.log(`template: heap ${T.base}..${T.top} (${Math.floor((T.top - T.base) / 1024)} KiB, ${T.pg_hi - T.pg_lo} pages), live ${Math.floor(T.live / 1024)} KiB`);
console.log(`worker:   heap ${W.base}..${W.top} (${Math.floor((W.top - W.base) / 1024)} KiB, ${W.pg_hi - W.pg_lo} pages), live ${Math.floor(W.live / 1024)} KiB`);

type Detail = [number, string, number, number, number, string, number];
const groups = new Map<string, { why: string; kind: string; cls: number; kib: number }>();
const detail = new Map<string, Detail[]>();
let private_kib = 0;
let private_pages = 0;
const sortedKeys = [...W.rows.keys()].sort((a, b) => a - b);
for (const pg of sortedKeys) {
  const w = W.rows.get(pg)!;
  const priv = (w.state.match(/p/g) ?? []).length;
  if (!priv) continue;
  private_kib += priv * 4;
  private_pages++;
  const t = T.rows.get(pg);
  let why: string;
  if (!t || t.kind === "free") why = "fresh page (free or beyond the template top)";
  else if (w.kind !== t.kind || w.cls !== t.cls) why = `template ${t.kind} page reclaimed and reused as ${w.kind}`;
  else if (w.alloc > t.alloc) why = "allocated into a template page with free slots";
  else if (w.alloc === t.alloc && t.alloc > 0) why = "template objects written (mutation), no new allocation";
  else if (w.alloc < t.alloc) why = "template objects freed by the worker (page written by sweep/alloc?)";
  else why = "other";
  const clsKey = w.kind === "small" ? w.cls : 0;
  const key = `${why}\u0000${w.kind}\u0000${clsKey}`;
  const g = groups.get(key);
  if (g) g.kib += priv * 4;
  else groups.set(key, { why, kind: w.kind, cls: clsKey, kib: priv * 4 });
  const entry: Detail = [pg, w.kind, w.cls, t ? t.alloc : -1, w.alloc, w.state, w.flags];
  const list = detail.get(why);
  if (list) list.push(entry);
  else detail.set(why, [entry]);
}
console.log(`worker private arena pages: ${private_kib} KiB in ${private_pages} collector pages`);
const byWhy = new Map<string, number>();
for (const g of groups.values()) byWhy.set(g.why, (byWhy.get(g.why) ?? 0) + g.kib);
for (const [why, kib] of [...byWhy.entries()].sort((a, b) => b[1] - a[1])) {
  const rows = detail.get(why)!;
  console.log(`\n${String(kib).padStart(6)} KiB  ${why}  (${rows.length} pages)`);
  const clsCounts = new Map<string, { kind: string; cls: number; n: number }>();
  for (const [, kind, cls] of rows) {
    const k = `${kind}\u0000${cls}`;
    const c = clsCounts.get(k);
    if (c) c.n++;
    else clsCounts.set(k, { kind, cls, n: 1 });
  }
  const clsOrder = [...clsCounts.values()].sort((a, b) => b.n - a.n).slice(0, 24);
  console.log("        classes: " + clsOrder.map((c) => `${c.kind}${c.cls}x${c.n}`).join(", "));
  for (const [pg, kind, cls, ta, wa, state, flags] of rows.slice(0, 12)) {
    console.log(`        page ${String(pg).padStart(5)} ${kind.padEnd(5)} cls ${String(cls).padStart(5)} template alloc ${String(ta).padStart(4)} worker alloc ${String(wa).padStart(4)} halves ${state} flags ${flags}`);
  }
}

type Region = [number, string];
const sortRegions = (list: Region[]): Region[] =>
  list.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
type Meta = {
  dbase: Record<string, number>; zbase: Record<string, number>;
  fnrecBase: number; staticEnd: number; imageEnd: number;
};
const meta: Meta | null = metaArg ? JSON.parse(readFileSync(metaArg, "utf8")) as Meta : null;
const imageRegions = (end: Region): Region[] => meta
  ? sortRegions([
    ...Object.entries(meta.dbase).map(([u, v]): Region => [v, `data:${u}`]),
    ...Object.entries(meta.zbase).map(([u, v]): Region => [v, `zero:${u}`]),
    [meta.fnrecBase, "function records"], [2097152, "names"], [meta.staticEnd, "static end"], end,
  ])
  : [[0, "image"], end];
const labelAt = (regions: Region[], off: number, fallback: string): string => {
  for (let i = regions.length - 1; i >= 0; i--) if (regions[i][0] <= off) return regions[i][1];
  return fallback;
};

if (metaArg) {
  const regions = imageRegions([meta!.imageEnd, "image end"]);
  const wp = new Proc(worker);
  const hits = new Map<string, number>();
  let pages_below = 0;
  for (let off = 0; off < W.base; off += 4096) {
    if (wp.page_state(W.mem + off) !== "p") continue;
    pages_below++;
    const label = labelAt(regions, off, "image head");
    hits.set(label, (hits.get(label) ?? 0) + 4);
  }
  console.log(`\nworker private pages below the collector heap (data image): ${pages_below * 4} KiB`);
  for (const [label, kib] of [...hits.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)) {
    console.log(`        ${String(kib).padStart(5)} KiB  ${label}`);
  }
}

const wp2 = new Proc(worker);
const seen = new Set<number>();
for (const pg of sortedKeys) {
  const w = W.rows.get(pg)!;
  if (!w.state.includes("p") || (w.kind !== "span" && w.kind !== "tail")) continue;
  let head = pg;
  while (head > W.pg_lo && W.rows.get(head)!.kind !== "span") head--;
  if (seen.has(head)) continue;
  seen.add(head);
  const h = W.rows.get(head)!;
  const t = T.rows.get(head);
  const raw = wp2.read(W.mem + head * 8192, 48);
  const kinds_ptr = wp2.u64("porf_gc_kinds");
  const kind_byte = wp2.read(kinds_ptr + Math.floor(head * 8192 / 16), 1)[0];
  const span_pages: number[] = [];
  for (let q = head; q < Math.min(head + Math.max(h.aux, 1), W.pg_hi); q++) span_pages.push(q);
  const priv = span_pages.reduce((sum, q) => sum + ((W.rows.get(q)?.state.match(/p/g) ?? []).length), 0);
  const ascii = [...raw.subarray(0, 48)].map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
  console.log(`span at page ${head} (${h.aux} pages, in template: ${t && t.kind === "span" ? "yes" : "no"}, gc kind ${kind_byte}): worker private ${priv * 4} KiB; head bytes ${raw.subarray(0, 32).toString("hex")} ascii ${ascii}`);
}

const tp = new Proc(template);
const arena = tp.read(T.mem, T.top);
const refRegions = imageRegions([T.base, "heap"]);
const pyNone = (v: unknown): string => (v === undefined || v === null ? "None" : String(v));
function where(off: number): string {
  if (off >= T.base) {
    const pg = Math.floor(off / 8192);
    const r = T.rows.get(pg);
    return `heap page ${pg} (${pyNone(r?.kind)} cls ${pyNone(r?.cls)})`;
  }
  return labelAt(refRegions, off, "image head");
}
for (const head of [...seen].sort((a, b) => a - b)) {
  const hits: number[] = [];
  const dbl = Buffer.alloc(8);
  dbl.writeDoubleLE(head * 8192);
  const u32 = Buffer.alloc(4);
  u32.writeUInt32LE(head * 8192);
  for (const [needle, align] of [[dbl, 8], [u32, 4]] as [Buffer, number][]) {
    let at = arena.indexOf(needle);
    while (at >= 0 && hits.length < 12) {
      if (at % align === 0) hits.push(at);
      at = arena.indexOf(needle, at + 1);
    }
  }
  console.log(`  references to span at page ${head}: ` + (hits.length ? hits.map((h) => `${where(h)} @${h}`).join(", ") : "none found"));
}
const below = W.partial.filter((pg) => pg && pg - 1 < T.pg_hi).length;
console.log(`\nworker partial-list heads: ${W.partial.filter((p) => p).length} classes, ${below} pointing below the template top`);
