// Deterministic workload families, in bun (it replaces test/proof-workloads.py): SPECS.json [--mix N] [--heldout]
// [--heldout2] [--heldout3] [--heavy]. Writes the spec JSON the admission scan consumes; no Linux dependency.
import { writeFileSync } from "node:fs";

const FAMILIES = ["json-pipeline", "map-frequency", "set-dedup", "binary-dataview", "url-query", "regex-strings", "class-state",
  "async-closure", "stream-transform", "crypto-digest"];

const base = (family: number, k: number): string => [
  `const a=JSON.parse("[3,1,4,1,5]"); return Response.json(a.map(v=>v+x+${k}).filter(v=>v%2===0).reduce((a,b)=>a+b,0));`,
  `const m=new Map(); for(const v of [x,${k},x,3])m.set(v,(m.get(v)||0)+1); return Response.json(Array.from(m.entries()).sort((a,b)=>a[0]-b[0]));`,
  `const s=new Set([x,${k},x,3]); return Response.json(Array.from(s).sort((a,b)=>a-b));`,
  `const a=new Uint8Array([x,${k},255,7]); const d=new DataView(a.buffer); d.setUint16(0,x+${k},true); return Response.json(Array.from(a));`,
  `const u=new URL("https://example.test/a?z="+x+"&a=${k}&z=2"); u.searchParams.sort(); return new Response(u.pathname+"?"+u.searchParams.toString());`,
  `const text="  Sprout-"+x+"-${k}  "; return new Response(text.trim().toLowerCase().replace(/sprout/g,"native").split("-").reverse().join(":"));`,
  `class Counter {constructor(n){this.n=n;} add(v){this.n+=v;return this.n;}} const c=new Counter(${k}); return Response.json([c.add(x),c.add(2)]);`,
  `const f=base=>value=>base+value+${k}; const value=await Promise.resolve(x).then(f(7)); return Response.json(value);`,
  `const chunks=[]; await ReadableStream.from([x,${k},3]).pipeThrough(new TransformStream({transform(v,c){c.enqueue(v*2);}})).pipeTo(new WritableStream({write(v){chunks.push(v);}})); return Response.json(chunks);`,
  `const bytes=new TextEncoder().encode("proof-"+x+"-${k}"); const digest=await crypto.subtle.digest("SHA-256",bytes); return new Response(Array.from(new Uint8Array(digest)).map(v=>v.toString(16).padStart(2,"0")).join(""));`,
][family]!;

type Case = { id: number; family: string; body: string; parts?: string[] };
let cases: Case[] = [];
for (let family = 0; family < 10; family++) {
  for (let variant = 0; variant < 5; variant++) {
    const k = variant + family * 5;
    cases.push({ id: k, family: FAMILIES[family]!, body: base(family, k) });
  }
}

const args = process.argv.slice(2);
const has = (flag: string) => args.includes(flag);
const valueOf = (flag: string) => args[args.indexOf(flag) + 1]!;

// The same small seeded PRNG as the other bun smokes: the corpus is the same on every run.
const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};
// Python's random.sample: n distinct picks in draw order.
const sample = (r: () => number, pool: number, n: number): number[] => {
  const left = Array.from({ length: pool }, (_, i) => i), out: number[] = [];
  for (let i = 0; i < n; i++) out.push(...left.splice(Math.floor(r() * left.length), 1));
  return out;
};

// Density set: N programs, each a distinct ordered tuple of 3-4 base families with
// its own constants, so no two apps share a handler body or a call structure.
if (has("--mix")) {
  const r = rng(20261018), n = Number(valueOf("--mix"));
  const seen = new Set<string>();
  cases = [];
  while (cases.length < n) {
    const parts = sample(r, 10, r() < 0.5 ? 3 : 4);
    const key = parts.join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    const k = 10000 + cases.length * 10;
    cases.push({
      id: k, family: `mix${parts.length}`, parts: parts.map((f) => FAMILIES[f]!),
      body: "const parts=[]; " + parts.map((f, j) => `parts.push(await (async()=>{${base(f, k + j)}})().then(r=>r.text()));`).join(" ") + ' return new Response(parts.join("|"));',
    });
  }
}

// Held-out: builtins no proof family or hand anchor uses, to test the
// generated surface anchor without fitting it to the workloads above.
if (has("--heldout")) {
  cases = [];
  const names = ["flat-at", "entries-hypot", "set-algebra", "date-iso", "bigint-fixed"];
  for (let family = 0; family < 5; family++) {
    for (let variant = 0; variant < 2; variant++) {
      const k = 100 + family * 2 + variant;
      cases.push({
        id: k, family: names[family]!, body: [
          `return Response.json([[x,${k}],[3]].flatMap(v=>v).findLast(v=>v>2) + "abc".at(-1).padEnd(4,"z"));`,
          `return Response.json(Object.entries({a:x,b:${k}}).map(([k,v])=>k+Math.hypot(v,4).toFixed(2)));`,
          `return Response.json(Array.from(new Set([x,1]).union(new Set([${k},1]))).sort((a,b)=>a-b));`,
          `return new Response(new Date(Date.UTC(2026,0,x%28+1,${k}%24)).toISOString());`,
          `return new Response((BigInt(x)*${k}n**3n).toString()+":"+(x/${k}).toFixed(4)+":"+"a-b-a".replaceAll("a","c"));`,
        ][family]!,
      });
    }
  }
}

// Second held-out round, written after round one informed the generator.
if (has("--heldout2")) {
  cases = [];
  const names = ["sorted-with", "fromentries-assign", "groupby-all", "codepoint-uri", "float-math"];
  for (let family = 0; family < 5; family++) {
    for (let variant = 0; variant < 2; variant++) {
      const k = 200 + family * 2 + variant;
      cases.push({
        id: k, family: names[family]!, body: [
          `return Response.json([x,${k},3].toSorted((a,b)=>b-a).with(1,0).toReversed());`,
          `return Response.json(Object.assign({},Object.fromEntries([["a",x],["b",${k}]]),Object.freeze({c:Reflect.ownKeys({z:1}).length})));`,
          `const g=Map.groupBy([x,${k},4],v=>v%2); const all=await Promise.allSettled([Promise.resolve(g.size),Promise.reject(1)]); return Response.json(all.map(r=>r.status));`,
          `return new Response(String.fromCharCode(65+x%26)+"\u00e9".codePointAt(0)+encodeURIComponent("a b/${k}")+btoa("p${k}"));`,
          `const f=new Float64Array([x,${k}]).subarray(1); return Response.json([Math.cbrt(f[0]).toFixed(3),Math.sign(-x),Math.clz32(x),Number.isInteger(f[0]),Number.parseFloat("1.5e1")]);`,
        ][family]!,
      });
    }
  }
}

// Third held-out round: language features (generators, private fields, spread,
// tagged templates, async iteration) whose internal helpers no anchor names.
if (has("--heldout3")) {
  cases = [];
  const names = ["generator-spread", "private-getter", "tagged-template", "async-iterate", "destructure-optional"];
  for (let family = 0; family < 5; family++) {
    for (let variant = 0; variant < 2; variant++) {
      const k = 300 + family * 2 + variant;
      cases.push({
        id: k, family: names[family]!, body: [
          `function* g(n){for(let i=0;i<n;i++)yield i*${k};} return Response.json([...g(x%5+1)].slice(-2));`,
          `class P{#v=${k}; static base=x; get v(){return this.#v+P.base;} set v(n){this.#v=n;}} const p=new P(); p.v=3; return Response.json([p.v, Object.keys(p).length]);`,
          `const tag=(s,...v)=>s.raw.join("|")+v.reduceRight((a,b)=>a+b,0); return new Response(tag\`a\${x}b\${` + k + `}c\`);`,
          `async function* s(){yield x; yield ${k};} let t=0; for await (const v of s())t+=v; return Response.json(t);`,
          `const o={a:{b:[x,${k}]},n:null}; const {a:{b:[first,...rest]}}=o; return Response.json([first,rest,o.n?.z??"none",{...o.a,c:1}.c]);`,
        ][family]!,
      });
    }
  }
}

// CPU-heavy set for the JIT versus AOT comparison: real work per request,
// deterministic integer outputs, no Math.random or locale-dependent formatting.
if (has("--heavy")) {
  cases = [];
  const names = ["json-roundtrip", "prime-sieve", "regex-scan", "lcg-sort", "map-aggregate", "class-alloc"];
  for (let family = 0; family < 6; family++) {
    for (let variant = 0; variant < 4; variant++) {
      const k = 400 + family * 4 + variant, m = family * 10 + variant + 3;
      cases.push({
        id: k, family: names[family]!, body: [
          `const a=[]; for(let i=0;i<2000;i++)a.push({id:i,name:"n"+(i*${m}%97),v:[i,i*2]}); const s=JSON.stringify(a); const b=JSON.parse(s); let t=0; for(const o of b)t+=o.v[1]+o.name.length; return new Response(String(t+s.length+x));`,
          `const n=50000+${m}; const c=new Uint8Array(n+1); let count=0; for(let i=2;i<=n;i++){if(!c[i]){count++; for(let j=i*i;j<=n;j+=i)c[j]=1;}} return new Response(String(count+x));`,
          `let s=""; for(let i=0;i<3000;i++)s+="item"+(i*${m}%1000)+","; const hits=s.match(/item(\\d+)7,/g)||[]; const r=s.replace(/\\d+/g,d=>String(d.length)); return new Response(hits.length+":"+r.length+":"+x);`,
          `let v=${m}+x; const a=[]; for(let i=0;i<20000;i++){v=(v*48271)%2147483647; a.push(v);} a.sort((p,q)=>p-q); let h=0; for(let i=0;i<a.length;i+=97)h=(h+a[i])%1000000007; return new Response(String(h));`,
          `const m=new Map(); for(let i=0;i<20000;i++){const key="k"+(i*${m}%5000); m.set(key,(m.get(key)||0)+i);} let t=0; for(const [kk,v] of m)t=(t+v*kk.length)%1000000007; return new Response(m.size+":"+t+":"+x);`,
          `class V{constructor(a,b){this.a=a;this.b=b;} add(o){return new V(this.a+o.a,this.b+o.b);}} let v=new V(0,x); for(let i=0;i<50000;i++)v=v.add(new V(i%${m}+1,1)); return new Response(v.a+":"+v.b);`,
        ][family]!,
      });
    }
  }
}

// Python's json.dumps escapes non-ASCII (the held-out corpora carry "é"), so the
// spec stays byte-identical to the one the recorded benchmarks were made from.
const text = JSON.stringify(cases, null, 2).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
writeFileSync(args[0]!, text);
console.log(`Wrote ${cases.length} independent program cases in ${new Set(cases.map((c) => c.family)).size} families`);
