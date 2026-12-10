#!/usr/bin/env python3
"""Where a forked alpha 21 worker's private memory goes: N apps (one module under N names) on one host,
then /proc/PID/smaps per mapping for the first and last worker and the fork server at four points
(after the fork, after one request, after the quiet collection, after 20 more requests and a quiet
collection). Private_Dirty by mapping tells anon heap from relocated data from stack.
  test/a21-smaps-probe.py RUNTIME_DIR APP.so [COUNT] [PORT] [--mapping-top N]
Prints a table per point, the deltas between points, and a JSON summary on the last line."""
import http.client, json, os, pathlib, subprocess, sys, time
_skip = {'--mapping-top', '--heap-pages', '--heap-meta'}
_flags = {'--dynamic'}
args = [a for i, a in enumerate(sys.argv[1:], 1) if not a.startswith('--') and sys.argv[i - 1] not in _skip]
top = int(sys.argv[sys.argv.index('--mapping-top') + 1]) if '--mapping-top' in sys.argv else 14
# --heap-pages LIB: at every point, classify the first worker's private collector pages against the
# template (test/a21-heap-pages.py, reads both processes through /proc/PID/mem).
heap_pages = sys.argv[sys.argv.index('--heap-pages') + 1] if '--heap-pages' in sys.argv else None
heap_meta = sys.argv[sys.argv.index('--heap-meta') + 1] if '--heap-meta' in sys.argv else None
# --dynamic: args[0] is a prepared density payload (PAYLOAD/native with app-N.so, test/bench-distinct.py
# prepare) and the host runs as the gate runs it: COUNT distinct apps, --dynamic-template, one port.
dynamic = '--dynamic' in sys.argv
runtime = pathlib.Path(args[0]).resolve() / ('native' if dynamic else '')
module = None if dynamic else pathlib.Path(args[1]).resolve()
count = int(args[1 if dynamic else 2]) if len(args) > (1 if dynamic else 2) else 20
port = int(args[2 if dynamic else 3]) if len(args) > (2 if dynamic else 3) else 18453
scratch = pathlib.Path(os.environ.get('TMPDIR', '/tmp')) / f'sb-a21s-{os.getpid()}'
(scratch / 'state').mkdir(parents=True)
for name in ['module-a.so', 'libsprout-native.so']: os.symlink(runtime / name, scratch / name)
if dynamic:
    for i in range(count): os.symlink(runtime / f'app-{i}.so', scratch / f'slot-{i}.so')
    command = [str(runtime / 'native-host'), str(count), '0', str(scratch), '--dynamic-template']
else:
    lines = [f'runtime {scratch}', 'state apps', f'port {port}']
    for i in range(count): lines += [f'app a{i} {module}', f'host a{i} a{i}.localhost']
    (scratch / 'sproutd.conf').write_text('\n'.join(lines) + '\n')
    command = [str(runtime / 'native-host'), 'serve', str(scratch / 'sproutd.conf')]
proc = subprocess.Popen(command, cwd=scratch / 'state',
                        stdout=subprocess.PIPE, stderr=open(scratch / 'stderr.log', 'w'), text=True, start_new_session=True)
KEYS = ('Rss', 'Pss', 'Shared_Clean', 'Shared_Dirty', 'Private_Clean', 'Private_Dirty', 'Anonymous', 'Size')
def get(app, path):
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=20)
    if dynamic: c.request('GET', f'/{app[1:]}{path}')
    else: c.request('GET', path, headers={'Host': f'{app}.localhost'})
    r = c.getresponse(); data = r.read(); c.close()
    return r.status, data
def smaps(pid):
    """One row per mapping: (range, perms, name, {KEYS})."""
    rows, cur = [], None
    for line in open(f'/proc/{pid}/smaps'):
        if '-' in line.split()[0] and not line.startswith(('VmFlags', 'THPeligible')) and ':' not in line.split()[0]:
            parts = line.split(None, 5)
            cur = {'range': parts[0], 'perms': parts[1], 'name': parts[5].strip() if len(parts) > 5 else '[anon]'}; rows.append(cur)
        elif cur is not None:
            k, _, v = line.partition(':')
            if k in KEYS: cur[k] = int(v.split()[0])
    return rows
def classify(row):
    n = row['name']
    if n in ('[heap]',): return 'brk heap'
    if n.startswith('[stack'): return 'stack'
    if n.startswith('[anon'): return 'anon mmap'
    if n.startswith('['): return n
    base = os.path.basename(n)
    return base + (' text' if 'x' in row['perms'] else ' data' if 'w' in row['perms'] else ' ro')
def tree(root):
    kids, pp = {}, {}
    for pid in os.listdir('/proc'):
        if not pid.isdigit(): continue
        try: st = open(f'/proc/{pid}/stat').read()
        except OSError: continue
        ppid = int(st[st.rindex(')') + 2:].split()[1]); kids.setdefault(ppid, []).append(int(pid)); pp[int(pid)] = ppid
    out, todo = [], [root]
    while todo:
        p = todo.pop(); out.append((p, pp.get(p, 0), len(kids.get(p, [])))); todo += kids.get(p, [])
    return out
def pagemap(pid, lo, hi):
    """Per 4 KiB page of [lo, hi): 'p' private (present and exclusively mapped), 's' shared, '.' absent.
    /proc/PID/pagemap bits 63 (present) and 56 (exclusive) are readable without CAP_SYS_ADMIN."""
    import struct
    n = (hi - lo) // 4096; out = []
    with open(f'/proc/{pid}/pagemap', 'rb') as f:
        f.seek(lo // 4096 * 8); data = f.read(n * 8)
    for (v,) in struct.iter_unpack('<Q', data):
        out.append('p' if v >> 63 & 1 and v >> 56 & 1 else 's' if v >> 63 & 1 else '.')
    return ''.join(out)
def big_anon(rows):
    """The two regions that matter: the collector's arena (the fixed-hint mapping at 0x400000000) and its
    side table (the largest other anonymous mapping)."""
    anon = [r for r in rows if r['name'] == '[anon]']
    arena = next((r for r in anon if r['range'].startswith('400000000-')), None)
    side = max((r for r in anon if r is not arena), key=lambda r: r.get('Size', 0), default=None)
    return arena, side
def pages(label, pid, rows, template_pid=None):
    """Private pages of the arena and the side table, split at the template's resident top (what the fork
    server had populated: writes below it are copy-on-write copies of template pages)."""
    out = {}
    for name, r in zip(['arena', 'side'], big_anon(rows)):
        if r is None: continue
        lo, hi = (int(x, 16) for x in r['range'].split('-'))
        m = pagemap(pid, lo, hi)
        top = len(m)
        if template_pid:
            try:
                tm = pagemap(template_pid, lo, hi); top = max((i for i, c in enumerate(tm) if c != '.'), default=-1) + 1
            except OSError: pass
        below, above = m[:top], m[top:]
        res = {'templateTopKiB': top * 4, 'privateBelowTopKiB': below.count('p') * 4, 'sharedBelowTopKiB': below.count('s') * 4,
               'privateAboveTopKiB': above.count('p') * 4, 'residentAboveTopKiB': (above.count('p') + above.count('s')) * 4}
        # Where the copy-on-write pages sit: 64 KiB buckets below the top with their private page count.
        buckets = [below[i:i + 16].count('p') for i in range(0, len(below), 16)]
        res['privateBelowTopBy64KiB'] = ''.join(str(min(b, 9)) for b in buckets)
        out[name] = res
        print(f"   {label} {name}: template top {res['templateTopKiB']} KiB; private below top {res['privateBelowTopKiB']} KiB (shared {res['sharedBelowTopKiB']}), private above top {res['privateAboveTopKiB']} KiB of {res['residentAboveTopKiB']} resident")
        print(f"     private pages per 64 KiB bucket below the top (0-9): {res['privateBelowTopBy64KiB']}")
    return out
def by_class(rows):
    out = {}
    for r in rows:
        c = out.setdefault(classify(r), {k: 0 for k in KEYS}); c['n'] = c.get('n', 0) + 1
        for k in KEYS: c[k] += r.get(k, 0)
    return out
def show(label, pid, rows, prev=None):
    tot = {k: sum(r.get(k, 0) for r in rows) for k in KEYS}
    print(f"== {label} pid {pid}: Rss {tot['Rss']} Anonymous {tot['Anonymous']} Private_Dirty {tot['Private_Dirty']} Private_Clean {tot['Private_Clean']} Shared_Dirty {tot['Shared_Dirty']} Shared_Clean {tot['Shared_Clean']} KiB")
    classes = by_class(rows)
    for name, c in sorted(classes.items(), key=lambda kv: -kv[1]['Private_Dirty']):
        if c['Private_Dirty'] or c['Anonymous'] or c['Rss'] > 256:
            print(f"   {name:<34} maps {c['n']:>3} size {c['Size']:>8} rss {c['Rss']:>7} anon {c['Anonymous']:>7} privdirty {c['Private_Dirty']:>7} shdirty {c['Shared_Dirty']:>7} privclean {c['Private_Clean']:>6} shclean {c['Shared_Clean']:>7}")
    print(f"   top mappings by Private_Dirty:")
    for r in sorted(rows, key=lambda r: -r.get('Private_Dirty', 0))[:top]:
        if r.get('Private_Dirty', 0): print(f"     {r['range']:<28} {r['perms']} size {r.get('Size', 0):>8} privdirty {r.get('Private_Dirty', 0):>7} shdirty {r.get('Shared_Dirty', 0):>7} anon {r.get('Anonymous', 0):>7}  {r['name']}")
    if prev is not None:
        pc = by_class(prev)
        deltas = {n: c['Private_Dirty'] - pc.get(n, {}).get('Private_Dirty', 0) for n, c in classes.items()}
        deltas = {n: d for n, d in deltas.items() if d}
        print(f"   delta Private_Dirty vs previous point: {deltas}")
    return tot, {n: c['Private_Dirty'] for n, c in classes.items()}
result = {'count': count, 'points': {}}
try:
    line = proc.stdout.readline(); result['host'] = line.strip()
    if dynamic: globals()['port'] = json.loads(line)['port']
    PATH = '/proof?x=11' if dynamic else '/runtime-math'
    time.sleep(1)
    nodes = tree(proc.pid)
    workers = sorted(n[0] for n in nodes if n[2] == 0 and n[0] != proc.pid)
    server = [n[0] for n in nodes if n[2] > 0 and n[0] != proc.pid]
    first, last = workers[0], workers[-1]
    print(f"host {proc.pid} fork-server {server} workers {len(workers)} (first {first}, last {last})")
    snaps = {}
    def point(name):
        snaps[name] = {'first': smaps(first), 'last': smaps(last), 'server': smaps(server[0]) if server else []}
        prevname = list(snaps)[-2] if len(snaps) > 1 else None
        res = {}
        for who in ['first', 'last', 'server']:
            pid = {'first': first, 'last': last, 'server': server[0] if server else 0}[who]
            if not pid: continue
            tot, classes = show(f'{name} {who} worker' if who != 'server' else f'{name} fork-server', pid, snaps[name][who], snaps[prevname][who] if prevname else None)
            res[who] = {'totals': tot, 'privateDirtyByClass': classes}
            if who != 'server' and server: res[who]['pages'] = pages(f'{name} {who}', pid, snaps[name][who], server[0])
        if heap_pages and server:
            r = subprocess.run([sys.executable, str(pathlib.Path(__file__).with_name('a21-heap-pages.py')), heap_pages, str(first), str(server[0]), *([heap_meta] if heap_meta else [])], capture_output=True, text=True)
            print('   -- heap pages (first worker against the template) --'); print('\n'.join('   ' + l for l in (r.stdout + r.stderr).rstrip().splitlines()))
        allw = [sum(r.get('Private_Dirty', 0) for r in smaps(w)) for w in workers]
        res['allWorkersPrivateDirtyKiB'] = {'min': min(allw), 'median': sorted(allw)[len(allw) // 2], 'max': max(allw)}
        print(f"   all workers Private_Dirty KiB: {res['allWorkersPrivateDirtyKiB']}")
        result['points'][name] = res
    point('T0 after fork, no request')
    for i in range(count):
        s, b = get(f'a{i}', PATH); assert s == 200, (i, s, b[:80])
    point('T1 after one request')
    time.sleep(5)
    point('T2 after the quiet collection')
    for i in range(count):
        for _ in range(20): get(f'a{i}', PATH)
    time.sleep(5)
    point('T3 after 20 more requests and a quiet collection')
finally:
    proc.terminate()
    try: proc.wait(5)
    except subprocess.TimeoutExpired: proc.kill()
print(json.dumps(result))
