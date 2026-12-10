// The programs a release benchmark compiles, as scan specs (build/a21/scan-dynamic-compatibility.ts).
//
//   bun benchmarks/release/specs.ts OUT.json [--extra K] [--limit N]
//
// - `--limit N` keeps the first N of the 1,000 handler programs in test/corpus/density-workloads.json; 0 or unset keeps all.
//   The smoke profile uses it to compile 120 programs instead of 3,004.
// - `--extra K` adds K more sets of that corpus with new ids (id + 100000 * k) and moved constants, for the 3 GiB density
//   ladder. They are different programs: different constants, compiled separately, different module bytes.
// - The `bench-*` programs (ids 910000 and up) are the single-app cases: hello, the 18 CPU-heavy workloads from study 117,
//   and the noisy neighbour's burner. Their bodies are the handler bodies the template wraps: `x` comes from /proof?x=N.
//
// Every program answers GET /proof?x=N from its body. sproutd compiles the body into its app template; workerd runs the same
// body as a plain module Worker. The expected answer is computed by the harness with Bun, not trusted from either engine.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Spec = { id: number; family: string; body: string; parts?: string[] };

// Study 117's 18 CPU-heavy workloads plus hello. Each answer is a checksum that depends on all the work. The fib case asks
// for fib(x + 16), so /proof?x=11 is fib(27) and the noisy neighbour's burner is /proof?x=14 (fib(30)). `ballast` is the
// noisy neighbour's memory-pressure app (S9): the first request allocates x MiB, touches every page and keeps the reference,
// every later one answers without allocating, so the app holds its MiB for as long as it lives and the row measures what an
// what an app at its memory limit does to the apps beside it. The array is kept on the template's `globalThis.__forkHandler`
// object rather than a new global: a new global name is an ABI change the frozen runtime refuses (bench-ballast was
// abi_rejected with `__ballast`), while a property on an object the template already exports is app state. It is not a CPU
// workload (the cpu stage skips it).
export const W: Record<string, string> = {
  hello: `return new Response("hello");`,
  fib27: `function fib(n){return n<2?n:fib(n-1)+fib(n-2);} return new Response(String(fib(x+16)));`,
  ballast: `const mib=x|0; const n=mib*1024*1024; const g=globalThis.__forkHandler||(globalThis.__forkHandler={}); const held=g.ballast; if(!held||held.length!==n){ const a=new Uint8Array(n); for(let i=0;i<n;i+=4096) a[i]=1; g.ballast=a; } return new Response(String(mib));`,
  json5000: `const rows=[]; for(let i=0;i<5000;i++) rows.push({id:i,name:"row-"+i,score:i*x%97,tags:["a","b",String(i%7)],ok:i%3===0}); const text=JSON.stringify(rows); const back=JSON.parse(text); let sum=0; for(const r of back) sum+=r.score; return new Response(back.length+":"+text.length+":"+sum);`,
  sieve: `const n=2000000; const a=new Uint8Array(n+1); let c=0; for(let i=2;i<=n;i++){ if(!a[i]){ c++; for(let j=i*2;j<=n;j+=i) a[j]=1; } } return new Response(String(c+x));`,
  "json-parse": `const rows=[]; for(let i=0;i<20000;i++) rows.push({id:i,name:"user-"+i,email:"u"+i+"@example.com",score:i*7%1000/10,active:i%2===0,tags:["t"+(i%5),"t"+(i%11)],addr:{city:"C"+(i%50),zip:String(10000+x+i)}}); const t=JSON.stringify(rows); let s=x; for(let r=0;r<3;r++){ const back=JSON.parse(t); for(let i=0;i<back.length;i++){ s+=back[i].score+back[i].addr.city.length+back[i].tags.length; } } return new Response(t.length+":"+Math.round(s));`,
  "json-stringify": `const rows=[]; for(let i=0;i<20000;i++) rows.push({id:i,name:"user-"+i,email:"u"+i+"@example.com",score:i*7%1000/10,active:i%2===0,tags:["t"+(i%5),"t"+(i%11)],addr:{city:"C"+(i%50),zip:String(10000+x+i)}}); const t=JSON.stringify(rows); let h=0; for(let i=0;i<t.length;i+=97) h=(h*31+t.charCodeAt(i))|0; return new Response(t.length+":"+h);`,
  html: `const esc=s=>String(s).replace(/[&<>"']/g,c=>c==="&"?"&amp;":c==="<"?"&lt;":c===">"?"&gt;":c==='"'?"&quot;":"&#39;"); const items=[]; for(let i=0;i<10000;i++) items.push({id:i,title:"Item <"+i+"> & \\"quoted\\"",price:(i*1.37+x).toFixed(2),tags:["alpha","beta","gamma"].slice(0,i%3+1)}); let html="<table>"; for(const it of items){ html+=\`<tr id="r\${it.id}"><td>\${esc(it.title)}</td><td>\${it.price}</td><td>\${it.tags.map(t=>\`<span class="tag">\${esc(t)}</span>\`).join("")}</td></tr>\`; } html+="</table>"; let h=0; for(let i=0;i<html.length;i+=31) h=(h*31+html.charCodeAt(i))|0; return new Response(html.length+":"+h);`,
  "string-build": `let s=""; for(let i=0;i<200000;i++){ s+=i%10; } const parts=[]; for(let i=0;i<100000;i++) parts.push("k"+i+"=v"+(i*x)); const j=parts.join("&"); return new Response(s.length+":"+j.length+":"+j.charCodeAt(j.length-3)+":"+s.charCodeAt(12345));`,
  "regex-route": `const routes=[]; for(let i=0;i<30;i++) routes.push(new RegExp("^/api/v"+(i%3+1)+"/r"+i+"/(\\\\d+)(?:/([a-z0-9-]+))?$")); let hits=0,sum=0; for(let k=0;k<20000;k++){ const p="/api/v"+(k%3+1)+"/r"+(k%37)+"/"+(k*x)+(k%2?"/slug-"+k:""); for(let r=0;r<routes.length;r++){ const m=routes[r].exec(p); if(m){ hits++; sum+=m[1].length+(m[2]?m[2].length:0); break; } } } return new Response(hits+":"+sum);`,
  markdown: `const lines=[]; for(let i=0;i<10000;i++) lines.push(i%10===0?"## Heading "+i:"Some **bold "+i+"** and *em "+x+"* with \`code_"+i+"\` and [link "+i+"](https://ex.com/"+i+")."); const md=lines.join("\\n"); const out=md.split("\\n").map(l=>{ if(l.startsWith("## ")) return "<h2>"+l.slice(3)+"</h2>"; return "<p>"+l.replace(/\\*\\*([^*]+)\\*\\*/g,"<b>$1</b>").replace(/\\*([^*]+)\\*/g,"<i>$1</i>").replace(/\`([^\`]+)\`/g,"<code>$1</code>").replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g,'<a href="$2">$1</a>')+"</p>"; }).join("\\n"); let h=0; for(let i=0;i<out.length;i+=13) h=(h*31+out.charCodeAt(i))|0; return new Response(out.length+":"+h);`,
  "sha256-js": `const K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]; const n=1<<20; const data=new Uint8Array(n); for(let i=0;i<n;i++) data[i]=(i*31+x)&255; const H=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]; const w=new Int32Array(64); for(let off=0;off<n;off+=64){ for(let t=0;t<16;t++){ const p=off+t*4; w[t]=(data[p]<<24)|(data[p+1]<<16)|(data[p+2]<<8)|data[p+3]; } for(let t=16;t<64;t++){ const a=w[t-15],b=w[t-2]; const s0=((a>>>7)|(a<<25))^((a>>>18)|(a<<14))^(a>>>3); const s1=((b>>>17)|(b<<15))^((b>>>19)|(b<<13))^(b>>>10); w[t]=(w[t-16]+s0+w[t-7]+s1)|0; } let a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7]; for(let t=0;t<64;t++){ const S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7)); const ch=(e&f)^(~e&g); const t1=(h+S1+ch+K[t]+w[t])|0; const S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10)); const mj=(a&b)^(a&c)^(b&c); const t2=(S0+mj)|0; h=g; g=f; f=e; e=(d+t1)|0; d=c; c=b; b=a; a=(t1+t2)|0; } H[0]=(H[0]+a)|0; H[1]=(H[1]+b)|0; H[2]=(H[2]+c)|0; H[3]=(H[3]+d)|0; H[4]=(H[4]+e)|0; H[5]=(H[5]+f)|0; H[6]=(H[6]+g)|0; H[7]=(H[7]+h)|0; } return new Response(H.map(v=>(v>>>0).toString(16).padStart(8,"0")).join(""));`,
  "sha256-webcrypto": `const n=1<<20; const data=new Uint8Array(n); for(let i=0;i<n;i++) data[i]=(i*31+x)&255; let out=""; for(let k=0;k<4;k++){ data[0]=k; const d=new Uint8Array(await crypto.subtle.digest("SHA-256",data)); out+=d[0].toString(16)+d[31].toString(16); } return new Response(out);`,
  mandelbrot: `let inside=0; for(let py=0;py<300;py++){ for(let px=0;px<300;px++){ const cr=px/150-2+x/1000, ci=py/150-1; let zr=0, zi=0, k=0; while(k<100 && zr*zr+zi*zi<4){ const t=zr*zr-zi*zi+cr; zi=2*zr*zi+ci; zr=t; k++; } if(k===100) inside++; } } return new Response(String(inside));`,
  "int-loop": `let a=x|0, b=12345, acc=0; for(let i=0;i<5000000;i++){ a^=a<<13; a^=a>>>17; a^=a<<5; b=(Math.imul(b,1103515245)+12345)|0; acc=(acc+((a^b)&1023))|0; } return new Response(String(acc));`,
  "map-set": `let seed=x*2654435761%4294967296; const rnd=()=>{seed=(seed*1664525+1013904223)%4294967296; return seed/4294967296;}; const words=[]; for(let i=0;i<2000;i++) words.push("w"+i.toString(36)); const m=new Map(); const s=new Set(); const o={}; for(let i=0;i<300000;i++){ const w=words[(rnd()*2000)|0]; m.set(w,(m.get(w)||0)+1); s.add(w); o[w]=(o[w]||0)+1; } let best="",bc=0; for(const [k,v] of m){ if(v>bc){bc=v;best=k;} } return new Response(m.size+":"+s.size+":"+Object.keys(o).length+":"+best+":"+bc);`,
  objects: `class P{ constructor(a,b){ this.a=a; this.b=b; this.c=a+b; } sum(){ return this.a+this.b+this.c; } } const arr=[]; for(let i=0;i<200000;i++) arr.push(new P(i,x)); let t=0; for(let r=0;r<5;r++) for(let i=0;i<arr.length;i++){ const p=arr[i]; t+=p.sum()+p.a; } const lits=[]; for(let i=0;i<100000;i++) lits.push({id:i,v:i*x,k:"k"+(i%10)}); let u=0; for(const l of lits) u+=l.v+l.k.length; return new Response(t+":"+u);`,
  "array-sort": `let seed=x*2654435761%4294967296; const rnd=()=>{seed=(seed*1664525+1013904223)%4294967296; return seed/4294967296;}; const a=[]; for(let i=0;i<100000;i++) a.push(rnd()*1e6); a.sort((p,q)=>p-q); const objs=[]; for(let i=0;i<30000;i++) objs.push({name:"n"+((rnd()*1e9)|0).toString(36),v:i}); objs.sort((p,q)=>p.name<q.name?-1:p.name>q.name?1:0); const r=a.filter(v=>v>5e5).map(v=>v*2).reduce((s,v)=>s+v,0); return new Response(Math.round(a[500])+":"+objs[0].name+":"+objs[29999].v+":"+Math.round(r/1000));`,
  base64: `const parts=[]; for(let i=0;i<40000;i++) parts.push("line "+i+" héllo wörld "+x+"\\n"); const text=parts.join(""); const bytes=new TextEncoder().encode(text); let bin=""; for(let i=0;i<bytes.length;i+=8192) bin+=String.fromCharCode.apply(null,bytes.subarray(i,i+8192)); const b64=btoa(bin); const back=atob(b64); const u=new Uint8Array(back.length); for(let i=0;i<back.length;i++) u[i]=back.charCodeAt(i); const dec=new TextDecoder().decode(u); return new Response(bytes.length+":"+b64.length+":"+(dec===text)+":"+b64.slice(1000,1010));`,
  image: `const W=256,H=256; const src=new Uint8ClampedArray(W*H*4); for(let i=0;i<src.length;i++) src[i]=(i*7+x)&255; const g=new Uint8ClampedArray(W*H); for(let i=0,p=0;i<W*H;i++,p+=4) g[i]=(src[p]*77+src[p+1]*150+src[p+2]*29)>>8; const out=new Uint8ClampedArray(W*H); for(let rep=0;rep<24;rep++){ for(let y=1;y<H-1;y++) for(let xx=1;xx<W-1;xx++){ let s=0; for(let dy=-1;dy<=1;dy++) for(let dx=-1;dx<=1;dx++) s+=g[(y+dy)*W+xx+dx]; out[y*W+xx]=s/9; } } let h=0; for(let i=0;i<out.length;i++) h=(h*31+out[i])|0; return new Response(String(h));`,
};
const BENCH: Spec[] = Object.entries(W).map(([name, body], i) => ({ id: 910000 + i * 10, family: "bench-" + name, body }));

/** CLI: bun specs.ts OUT.json [--extra K] [--limit N]. Importing this module (the Rivet actor does) runs nothing. */
function main() {
  const out = process.argv[2];
  if (!out) throw new Error("usage: bun specs.ts OUT.json [--extra K] [--limit N]");
  // The 1,000 handler programs with a body (the other 24 are real projects with a `generated` path).
  const corpusFile = (JSON.parse(readFileSync(join(import.meta.dir, "../../test/corpus/density-workloads.json"), "utf8")) as Spec[]).filter((s) => s.body);
  const int = (name: string, fallback: number) => {
    const at = process.argv.indexOf(name);
    if (at < 0) return fallback;
    const n = Number(process.argv[at + 1]);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} needs a non-negative integer`);
    return n;
  };
  const extra = int("--extra", 0);
  const limit = int("--limit", 0);
  const corpus = limit > 0 ? corpusFile.slice(0, limit) : corpusFile;
  if (corpus.length < corpusFile.length && corpus.length < 2) throw new Error("--limit keeps too few programs");

  const specs: Spec[] = [];
  for (let k = 1; k <= extra; k++)
    for (const s of corpus) {
      const id = s.id + 100000 * k;
      // The corpus writes its constants as id, id+1, id+2, id+3 (one per snippet): move them with the id.
      const body = s.body.replace(/\b(\d{5})\b/g, (m) => {
        const n = Number(m);
        return n >= s.id && n <= s.id + 9 ? String(n - s.id + id) : m;
      });
      if (body === s.body) throw new Error(`program ${s.id}: no constant moved`);
      specs.push({ ...s, id, body });
    }
  specs.unshift(...BENCH, ...corpus);
  if (new Set(specs.map((s) => s.id)).size !== specs.length) throw new Error("duplicate ids");
  writeFileSync(out, JSON.stringify(specs));
  console.log(out, specs.length, "programs");
}

if (import.meta.main) main();
