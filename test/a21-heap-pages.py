#!/usr/bin/env python3
"""What holds a forked alpha 21 worker's private arena pages: read the collector's page table and
allocation bitmap out of a live worker and its fork server (template) through /proc/PID/mem, and
classify every 8 KiB collector page the worker made private (copy-on-write or fresh).
  test/a21-heap-pages.py LIBSPROUT.so WORKER_PID TEMPLATE_PID
Needs the collector globals in the library's dynamic symbol table (porf_mem, porf_heap_base,
porf_heap_top, porf_gc_meta, porf_gc_pages, porf_gc_page_kind, porf_gc_partial, porf_gc_live_bytes)."""
import collections, struct, subprocess, sys
lib, worker, template = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
SPAGE, NCLASSES = 8192, 56
B_ALLOC, B_MARK, B_YOUNG = 0, 1, 2
PK = {0: 'free', 1: 'small', 2: 'span', 3: 'tail'}
syms = {}
for line in subprocess.run(['nm', '-D', '--defined-only', lib], capture_output=True, text=True, check=True).stdout.splitlines():
    parts = line.split()
    if len(parts) == 3: syms[parts[2]] = int(parts[0], 16)
need = ['porf_gc_kinds', 'porf_mem', 'porf_heap_base', 'porf_heap_top', 'porf_gc_meta', 'porf_gc_pages', 'porf_gc_page_kind', 'porf_gc_partial', 'porf_gc_live_bytes']
missing = [s for s in need if s not in syms]
if missing: sys.exit(f'symbols not exported by {lib}: {missing}')
class Proc:
    def __init__(self, pid):
        self.pid = pid; self.mem = open(f'/proc/{pid}/mem', 'rb', 0)
        base = None
        for line in open(f'/proc/{pid}/maps'):
            f = line.split()
            if len(f) >= 6 and f[5].endswith(lib.split('/')[-1]) and f[2] == '00000000': base = int(f[0].split('-')[0], 16); break
        if base is None: sys.exit(f'{lib} not mapped in {pid}')
        self.base = base
        self.pagemap = open(f'/proc/{pid}/pagemap', 'rb', 0)
    def read(self, addr, n): self.mem.seek(addr); return self.mem.read(n)
    def u32(self, name): return struct.unpack('<I', self.read(self.base + syms[name], 4))[0]
    def u64(self, name): return struct.unpack('<Q', self.read(self.base + syms[name], 8))[0]
    def page_state(self, addr):
        """'p' private, 's' shared, '.' absent for the 4 KiB page at addr."""
        self.pagemap.seek(addr // 4096 * 8); v = struct.unpack('<Q', self.pagemap.read(8))[0]
        return 'p' if v >> 63 & 1 and v >> 56 & 1 else 's' if v >> 63 & 1 else '.'
    def snapshot(self):
        mem, lo, top = self.u64('porf_mem'), self.u32('porf_heap_base'), self.u32('porf_heap_top')
        meta, pages, kinds = self.u64('porf_gc_meta'), self.u64('porf_gc_pages'), self.u64('porf_gc_page_kind')
        pg_lo, pg_hi = lo >> 13, (top + SPAGE - 1) >> 13
        n = pg_hi - pg_lo
        kind = self.read(kinds + pg_lo, n)
        table = self.read(pages + pg_lo * 12, n * 12)
        bits = self.read(meta + (pg_lo << 5) * 8, n * 32 * 8)
        rows = {}
        for i in range(n):
            pg = pg_lo + i
            cls, flags, cidx, cursor, pad, aux = struct.unpack_from('<HBBHHI', table, i * 12)
            words = struct.unpack_from('<32Q', bits, i * 256)
            alloc = sum(bin(words[w * 4 + B_ALLOC]).count('1') for w in range(8))
            young = sum(bin(words[w * 4 + B_YOUNG]).count('1') for w in range(8))
            addr = mem + (pg << 13)
            rows[pg] = {'kind': PK.get(kind[i], str(kind[i])), 'cls': cls, 'flags': flags, 'aux': aux, 'alloc': alloc, 'young': young,
                        'state': self.page_state(addr) + self.page_state(addr + 4096)}
        partial = struct.unpack('<%dI' % NCLASSES, self.read(self.base + syms['porf_gc_partial'], 4 * NCLASSES))
        return {'mem': mem, 'base': lo, 'top': top, 'live': self.u64('porf_gc_live_bytes'), 'rows': rows, 'partial': partial, 'pg_lo': pg_lo, 'pg_hi': pg_hi}
W, T = Proc(worker).snapshot(), Proc(template).snapshot()
print(f"template: heap {T['base']}..{T['top']} ({(T['top'] - T['base']) // 1024} KiB, {T['pg_hi'] - T['pg_lo']} pages), live {T['live'] // 1024} KiB")
print(f"worker:   heap {W['base']}..{W['top']} ({(W['top'] - W['base']) // 1024} KiB, {W['pg_hi'] - W['pg_lo']} pages), live {W['live'] // 1024} KiB")
groups = collections.Counter(); detail = collections.defaultdict(list); private_kib = 0
for pg, w in sorted(W['rows'].items()):
    priv = w['state'].count('p')
    if not priv: continue
    private_kib += priv * 4
    t = T['rows'].get(pg)
    if t is None or t['kind'] == 'free':
        why = 'fresh page (free or beyond the template top)'
    elif w['kind'] != t['kind'] or w['cls'] != t['cls']:
        why = f"template {t['kind']} page reclaimed and reused as {w['kind']}"
    elif w['alloc'] > t['alloc']:
        why = 'allocated into a template page with free slots'
    elif w['alloc'] == t['alloc'] and t['alloc'] > 0:
        why = 'template objects written (mutation), no new allocation'
    elif w['alloc'] < t['alloc']:
        why = 'template objects freed by the worker (page written by sweep/alloc?)'
    else: why = 'other'
    key = (why, w['kind'], w['cls'] if w['kind'] == 'small' else 0)
    groups[key] += priv * 4
    detail[why].append((pg, w['kind'], w['cls'], t['alloc'] if t else -1, w['alloc'], w['state'], w['flags']))
print(f"worker private arena pages: {private_kib} KiB in {sum(1 for w in W['rows'].values() if 'p' in w['state'])} collector pages")
by_why = collections.Counter()
for (why, kind, cls), kib in groups.items(): by_why[why] += kib
for why, kib in by_why.most_common():
    rows = detail[why]
    print(f"\n{kib:>6} KiB  {why}  ({len(rows)} pages)")
    cls_counts = collections.Counter((k, c) for _, k, c, *_ in rows)
    print('        classes: ' + ', '.join(f'{k}{c}x{n}' for (k, c), n in sorted(cls_counts.items(), key=lambda kv: -kv[1])[:24]))
    for pg, kind, cls, ta, wa, state, flags in rows[:12]:
        print(f'        page {pg:>5} {kind:<5} cls {cls:>5} template alloc {ta:>4} worker alloc {wa:>4} halves {state} flags {flags}')
# Private pages below the collector heap: the pinned data image (per-unit data at dbase, function
# records, names at 2 MiB, per-unit zero data at zbase). METADATA.json (4th argument) names the units.
if len(sys.argv) > 4:
    import json
    meta = json.load(open(sys.argv[4]))
    regions = sorted([(v, f'data:{u}') for u, v in meta['dbase'].items()] + [(v, f'zero:{u}') for u, v in meta['zbase'].items()]
                     + [(meta['fnrecBase'], 'function records'), (2097152, 'names'), (meta['staticEnd'], 'static end'), (meta['imageEnd'], 'image end')])
    wp = Proc(worker)
    hits = collections.Counter(); pages_below = 0
    for off in range(0, W['base'], 4096):
        if wp.page_state(W['mem'] + off) != 'p': continue
        pages_below += 1
        label = next((l for s_, l in reversed(regions) if s_ <= off), 'image head')
        hits[label] += 4
    print(f"\nworker private pages below the collector heap (data image): {pages_below * 4} KiB")
    for label, kib in hits.most_common(30): print(f'        {kib:>5} KiB  {label}')
# Private span pages: which large object they belong to (head page, page count, the object's type tag and first bytes).
wp2 = Proc(worker); seen = set()
for pg, w in sorted(W['rows'].items()):
    if 'p' not in w['state'] or w['kind'] not in ('span', 'tail'): continue
    head = pg
    while head > W['pg_lo'] and W['rows'][head]['kind'] != 'span': head -= 1
    if head in seen: continue
    seen.add(head)
    h = W['rows'][head]; t = T['rows'].get(head)
    raw = wp2.read(W['mem'] + (head << 13), 48)
    kinds_ptr = wp2.u64('porf_gc_kinds'); kind_byte = wp2.read(kinds_ptr + ((head << 13) >> 4), 1)[0]
    span_pages = [q for q in range(head, min(head + max(h['aux'], 1), W['pg_hi']))]
    priv = sum(W['rows'][q]['state'].count('p') for q in span_pages if q in W['rows'])
    print(f"span at page {head} ({h['aux']} pages, in template: {'yes' if t and t['kind'] == 'span' else 'no'}, gc kind {kind_byte}): worker private {priv * 4} KiB; head bytes {raw[:32].hex()} ascii {''.join(chr(b) if 32 <= b < 127 else '.' for b in raw[:48])}")
# Who points at those spans: the template's data image and heap are searched for the span's offset
# (a jsval's pointer is the arena offset), and every hit is named by region or heap page.
tp = Proc(template); arena = tp.read(T['mem'], T['top'])
regions = sorted([(v, f'data:{u}') for u, v in meta['dbase'].items()] + [(v, f'zero:{u}') for u, v in meta['zbase'].items()]
                 + [(meta['fnrecBase'], 'function records'), (2097152, 'names'), (meta['staticEnd'], 'static end'), (T['base'], 'heap')]) if len(sys.argv) > 4 else [(0, 'image'), (T['base'], 'heap')]
def where(off):
    if off >= T['base']:
        pg = off >> 13; r = T['rows'].get(pg, {})
        return f"heap page {pg} ({r.get('kind')} cls {r.get('cls')})"
    return next((l for s_, l in reversed(regions) if s_ <= off), 'image head')
for head in sorted(seen):
    hits = []
    # a jsval stores its pointer as a double, a raw field as a u32: look for both encodings
    for needle, align in [(struct.pack('<d', float(head << 13)), 8), (struct.pack('<I', head << 13), 4)]:
        at = arena.find(needle)
        while at >= 0 and len(hits) < 12:
            if at % align == 0: hits.append(at)
            at = arena.find(needle, at + 1)
    print(f"  references to span at page {head}: " + (', '.join(f'{where(h)} @{h}' for h in hits) if hits else 'none found'))
below = sum(1 for pg in W['partial'] if pg and (pg - 1) < T['pg_hi'])
print(f"\nworker partial-list heads: {sum(1 for p in W['partial'] if p)} classes, {below} pointing below the template top")
