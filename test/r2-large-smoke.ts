// Large-object conformance (R2 and transfer tickets), one check for every runtime, in bun (it replaces test/r2-large-smoke.ts).
//
//   r2-large-smoke.ts RUNTIME_DIR APP.so        sproutd: Linux, cgroup v2, systemd --user
//   r2-large-smoke.ts --standalone BINARY       a standalone executable of the same app
//   r2-large-smoke.ts --url http://HOST:PORT    a deployed app (no memory checks)
//   options: --size-mib N (default 100), --app-limit-mib N (the memory bound, default 32 on sproutd)
//
// The app is test/fixtures/r2-large-app. It holds no object in memory: a get() body goes straight into its Response, and 100 MB goes in and out through
// tickets. Large objects (sproutboat #56) were built and checked only on the standalone and broker runtimes; an earlier change were two gaps nothing
// caught. This is the check that runs on both, in every requal tier (the qualification run, the runtime smokes).
//
// Checks, on an object of --size-mib MiB whose bytes are a function of the offset, so a Range window is verified without keeping the object:
//   - an upload through a ticket streams 100 MiB in (201), once (second use 410), with the expected sha256 enforced (422) and maxBytes enforced (413);
//   - a streamed get of the whole object arrives intact (sha256), with content-length, and so does a slow reader's; HEAD reports the size and no body;
//   - Range: first byte, a window across a 1 MiB boundary, an open end, a suffix, 416 beyond the end;
//   - a download through a ticket: whole (sha256, content-length, once) and a Range (206);
//   - the peak memory of the app stays inside its limit (sproutd: the cgroup's memory.peak, 32 MiB; the frontend's RSS; standalone: the process's VmHWM),
//     and no worker was killed.
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
function option(name: string, fallback: number): number;
function option(name: string, fallback: string): string;
function option(name: string, fallback: number | string): number | string {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = args[i + 1]; args.splice(i, 2);
  return typeof fallback === "number" ? parseInt(value, 10) : value;
}
const sizeMib = option("--size-mib", 100);
const appLimitMib = option("--app-limit-mib", 32);
const standalone = option("--standalone", "") || null;
const MEASURE = option("--measure", "");
const urlMode = option("--url", "") || null;
const SIZE = sizeMib << 20;
// A streamed response of a declared length is sent with Content-Length on sproutd (the host writes it identity-framed). A standalone executable's server
// writes a stream chunked whatever the app declared (uWS write()), so there the length of a streamed GET or Range is not checked; HEAD, which has no body,
// carries it on both.
const STREAM_LENGTH = !standalone;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok, detail: String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, String(detail).slice(0, 240));
};

// The object: block i (4 KiB) is shake_128(seed + i); the bytes at any offset are computable on their own.
const SEED = Buffer.from("sb-r2-large-conformance"), BLOCK = 4096;
const cache = new Map<number, Buffer>();
const block = (i: number): Buffer => {
  let b = cache.get(i);
  if (b === undefined) {
    const index = Buffer.alloc(8); index.writeBigUInt64LE(BigInt(i));
    const h = crypto.createHash("shake128", { outputLength: BLOCK } as any);
    h.update(Buffer.concat([SEED, index]));
    b = h.digest();
    if (cache.size > 64) cache.clear();
    cache.set(i, b);
  }
  return b;
};
const window = (offset: number, length: number): Buffer => {
  const parts: Buffer[] = [];
  while (length > 0) {
    const i = Math.floor(offset / BLOCK), at = offset % BLOCK;
    const part = block(i).subarray(at, at + length);
    parts.push(part); offset += part.length; length -= part.length;
  }
  return Buffer.concat(parts);
};
const expectedSha256 = (offset = 0, length?: number): string => {
  const total = length === undefined ? SIZE - offset : length;
  const h = crypto.createHash("sha256");
  let done = 0;
  while (done < total) { const n = Math.min(1 << 20, total - done); h.update(window(offset + done, n)); done += n; }
  return h.digest("hex");
};

// ---- how the app runs -----------------------------------------------------------------------------------------------
let hostHeader = "rl.localhost";
let port = 0;
const peak = { app: 0, frontend: 0, file: 0, dirty: 0, oom: 0 };
let proc: ReturnType<typeof spawn> | null = null;
let scratch: string | null = null;
let stderrLog = "";
let sampler: ReturnType<typeof setInterval> | null = null;
const headers = (res: http.IncomingMessage): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers)) out[k.toLowerCase()] = Array.isArray(v) ? v.join(",") : String(v);
  return out;
};
const rssHwmKib = (pid: number): number => {
  try { return parseInt(readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((l) => l.startsWith("VmHWM"))!.split(/\s+/)[1], 10); }
  catch { return -1; }
};
const firstLine = (p: ReturnType<typeof spawn>, log: () => string) => new Promise<string>((done, fail) => {
  let buf = ""; const timer = setTimeout(() => fail(new Error("process did not start: " + log().slice(-300))), 30000);
  p.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); } });
  p.on("error", fail); p.on("exit", (c) => { clearTimeout(timer); fail(new Error("process exited " + c)); });
});

const startSproutd = async (runtimeDir: string, module: string) => {
  const runtime = resolve(runtimeDir), mod = resolve(module);
  // on a disk, not tmpfs: object files in tmpfs would count as unreclaimable memory of the app
  scratch = join(process.env.SB_SCRATCH || process.cwd(), `sb-r2l-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
  const conf = [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "reap-ms 120000", "admin admin.sock",
    `app rl ${mod}`, `host rl ${hostHeader}`];
  if (appLimitMib !== 32) conf.push(`limits rl memory-mb ${appLimitMib}`);
  writeFileSync(join(scratch, "sproutd.conf"), conf.join("\n") + "\n");
  stderrLog = "";
  proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=sb-r2l-${process.pid}`, "-p", "Delegate=yes", "-p", `MemoryMax=${Math.max(1024, 2 * appLimitMib)}M`, "-p", "MemorySwapMax=0",
    join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
  proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); });
  writeFileSync(join(scratch, "stderr.log"), "");
  port = JSON.parse(await firstLine(proc, () => stderrLog)).port as number;
  let root = join("/sys/fs/cgroup", readFileSync(`/proc/${proc.pid}/cgroup`, "utf8").trim().split("::")[1].replace(/^\//, ""));
  if (root.endsWith("/host")) root = join(root, "..");
  sampler = setInterval(() => {
    try {
      for (const group of readdirSync(root).filter((n) => n.startsWith("app-0-"))) {
        const g = join(root, group);
        const stat: Record<string, string> = Object.fromEntries(readFileSync(join(g, "memory.stat"), "utf8").trim().split("\n").map((l) => l.split(/\s+/)));
        // anon: what the worker holds. memory.peak also counts the page cache of the object files, which the kernel reclaims before it kills anything.
        peak.app = Math.max(peak.app, parseInt(stat.anon, 10));
        peak.file = Math.max(peak.file, parseInt(stat.file, 10));
        peak.dirty = Math.max(peak.dirty, parseInt(stat.file_dirty, 10) + parseInt(stat.file_writeback, 10));
        const events: Record<string, string> = Object.fromEntries(readFileSync(join(g, "memory.events"), "utf8").trim().split("\n").map((l) => l.split(/\s+/)));
        peak.oom = Math.max(peak.oom, parseInt(events.oom_kill ?? "0", 10));
      }
    } catch {}
    if (proc) peak.frontend = Math.max(peak.frontend, rssHwmKib(proc.pid!) << 10);
  }, 20);
};

const startStandalone = async (binary: string) => {
  const bin = resolve(binary);
  scratch = join(process.env.SB_SCRATCH || process.cwd(), `sb-r2l-${process.pid}`);
  mkdirSync(scratch, { recursive: true });
  const p = await new Promise<number>((done, fail) => {
    const s = net.createServer(); s.on("error", fail);
    s.listen(0, "127.0.0.1", () => { const pp = (s.address() as net.AddressInfo).port; s.close(() => done(pp)); });
  });
  port = p; hostHeader = `127.0.0.1:${port}`;
  // Capped like every process on a shared box: a standalone that buffered a 100 MB object must fail here, not take the machine.
  proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=sb-r2l-sa-${process.pid}`, "-p", "MemoryMax=768M", "-p", "MemorySwapMax=0",
    `--setenv=PORT=${port}`, `--setenv=SB_DATA_DIR=${join(scratch, "data")}`, bin], { cwd: scratch, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const stdout = join(scratch, "stdout.log"), stderr = join(scratch, "stderr.log");
  writeFileSync(stdout, ""); writeFileSync(stderr, "");
  proc.stdout!.on("data", () => {}); proc.stderr!.on("data", () => {});
  for (let i = 0; i < 100; i++) {
    const ok = await new Promise<boolean>((done) => {
      const s = net.connect(port, "127.0.0.1");
      s.setTimeout(200);
      s.on("connect", () => { s.destroy(); done(true); });
      s.on("error", () => done(false)); s.on("timeout", () => { s.destroy(); done(false); });
    });
    if (ok) break;
    await sleep(100);
  }
  sampler = setInterval(() => { if (proc) peak.app = Math.max(peak.app, rssHwmKib(proc.pid!) << 10); }, 20);
};

const stop = async () => {
  if (sampler) { clearInterval(sampler); sampler = null; }
  if (proc && proc.exitCode === null) {
    try { process.kill(-proc.pid!, "SIGTERM"); } catch {}
    await new Promise<void>((done) => { const t = setTimeout(done, 10000); proc!.on("exit", () => { clearTimeout(t); done(); }); });
    if (proc.exitCode === null) { try { process.kill(-proc.pid!, "SIGKILL"); } catch {} }
  }
  if (scratch && !process.env.KEEP_SCRATCH) rmSync(scratch, { recursive: true, force: true });
};

// ---- client ----------------------------------------------------------------------------------------------------------
const connect = (timeout = 120000) => ({ host: "127.0.0.1", port, timeout });
type Call = { status: number; body: Buffer; hdrs: Record<string, string> };
const call = (method: string, path: string, hdrs?: Record<string, string>, body?: Buffer, host?: string) => new Promise<Call>((done) => {
  let settled = false;
  const fin = (v: Call) => { if (!settled) { settled = true; done(v); } };
  const req = http.request({ ...connect(), method, path, headers: { Host: host || hostHeader, ...(hdrs ?? {}) } }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (d: Buffer) => chunks.push(d));
    res.on("end", () => fin({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), hdrs: headers(res) }));
  });
  req.on("error", (e) => fin({ status: 0, body: Buffer.from(e.message), hdrs: {} }));
  req.on("timeout", () => { req.destroy(); fin({ status: 0, body: Buffer.from("timeout"), hdrs: {} }); });
  req.end(body);
});
const ticket = async (kind: string, key: string, query: Record<string, string> = {}) => {
  const qs = Object.entries({ key, ...query }).map(([k, v]) => `${k}=${v}`).join("&");
  const { status, body } = await call("POST", `/ticket/${kind}?${qs}`);
  return status === 200 ? (JSON.parse(body.toString()) as { url: string }).url : null;
};
// PUT `total` bytes of the object, streamed; returns the status (a string like "0 ..." on a connection error).
const putStream = (path: string, total: number, declared?: number | null, chunk = 1 << 20, timeout = 300000) => new Promise<number | string>((done) => {
  let settled = false, sent = 0;
  const fin = (v: number | string) => { if (!settled) { settled = true; done(v); } };
  const req = http.request({ ...connect(timeout), method: "PUT", path,
    headers: { Host: hostHeader, "Content-Length": String(declared ?? total), "Content-Type": "application/octet-stream" } }, (res) => {
    res.resume(); res.on("end", () => fin(res.statusCode ?? 0));
  });
  req.on("error", (e) => fin(`0 ${e.message}`));
  req.on("timeout", () => { req.destroy(); fin("0 timeout"); });
  const more = () => {
    if (settled) return;
    while (sent < total) {
      const n = Math.min(chunk, total - sent);
      let ok = false;
      try { ok = req.write(window(sent, n)); } catch (e) { fin(`0 ${(e as Error).message}`); return; }
      sent += n;
      if (!ok) { req.once("drain", more); return; }
    }
    req.end();
  };
  more();
});
// Read a response in 64 KiB pieces: (status, sha256 hex of the bytes, byte count, headers, error).
const getStream = (path: string, hdrs: Record<string, string> = {}, limit?: number | null, delay = 0, method = "GET") =>
  new Promise<{ status: number; sha: string; n: number; hdrs: Record<string, string>; err: string | null }>((done) => {
    const h = crypto.createHash("sha256"); let n = 0, settled = false;
    const fin = (v: { status: number; sha: string; n: number; hdrs: Record<string, string>; err: string | null }) => { if (!settled) { settled = true; done(v); } };
    const req = http.request({ ...connect(300000), method, path, headers: { Host: hostHeader, ...hdrs } }, async (res) => {
      const rh = headers(res);
      try {
        for await (const piece of res) { const b = piece as Buffer; h.update(b); n += b.length; if (delay) await sleep(delay * 1000); }
        fin({ status: res.statusCode ?? 0, sha: h.digest("hex"), n, hdrs: rh, err: null });
      } catch (e) { fin({ status: 0, sha: h.digest("hex"), n, hdrs: {}, err: (e as Error).message }); }
    });
    req.on("error", (e) => fin({ status: 0, sha: h.digest("hex"), n, hdrs: {}, err: e.message }));
    req.on("timeout", () => { req.destroy(); fin({ status: 0, sha: h.digest("hex"), n, hdrs: {}, err: "timeout" }); });
    req.end();
  });
const getWindow = (path: string, hdrs: Record<string, string>) => call("GET", path, hdrs);

const measure = async (sizes: number[]) => {
  // --measure 25,100: for each size seed an object of that many MiB (multipart, from the app), download it whole through the app and report the peak
  // memory. For runtimes that cannot take a ticket upload (before an earlier change).
  for (const mib of sizes) {
    const { status } = await call("POST", `/seed?key=m${mib}&mib=${mib}`);
    const seeded = peak.app; await sleep(3000); peak.app = 0; // the peak of the download alone, from the heap the seeding left
    const got = await getStream(`/obj/m${mib}`);
    console.log(JSON.stringify({ mib, seed: status, get: got.status, bytes: got.n, error: got.err, peak_seed_mib: Math.round((seeded / (1 << 20)) * 10) / 10, peak_get_mib: Math.round((peak.app / (1 << 20)) * 10) / 10 }));
    await call("POST", `/delete/m${mib}`);
  }
};

const EXIT = Symbol("measure done");
// ---- the checks ------------------------------------------------------------------------------------------------------
try {
  if (urlMode) {
    const m = urlMode.match(/^https?:\/\/([^:/]+):?(\d*)/);
    if (!m) throw new Error("bad --url: " + urlMode);
    port = parseInt(m[2] || "80", 10); hostHeader = m[1];
  } else if (standalone) await startStandalone(standalone);
  else await startSproutd(args[0] ?? "", args[1] ?? "");
  const answered = await call("GET", "/");
  check("the app answers", answered.status === 200 && answered.body.toString() === "ok", `${answered.status} ${answered.body.toString().slice(0, 50)}`);
  if (MEASURE) { await measure(MEASURE.split(",").map((x) => parseInt(x, 10))); throw EXIT; }
  // Tickets are scoped to the bucket and key; the URL is whatever the runtime returns, used as given.
  const key = "big/object.bin", K = "big%2Fobject.bin";
  const want = expectedSha256();

  // --- upload through a ticket --------------------------------------------------------------------------------------
  let url = await ticket("upload", key, { sha256: want });
  check("createUploadUrl returns a transfer URL", !!url && url.includes("/__sb/r2/transfer/"), url);
  let t0 = performance.now();
  let status = url ? await putStream(url, SIZE) : null;
  let took = (performance.now() - t0) / 1000;
  check(`a ${sizeMib} MiB upload through the ticket streams in (201)`, status === 201, `${status} in ${took.toFixed(1)} s`);
  check("the ticket is good once (410)", url ? (await putStream(url, 1024)) === 410 : false);
  let r = await call("HEAD", `/obj/${K}`);
  check("HEAD reports the size in content-length, with no body", r.status === 200 && r.hdrs["content-length"] === String(SIZE) && r.body.length === 0, `${r.status} ${r.hdrs["content-length"]} ${r.body.length}`);
  check("HEAD carries the etag and Accept-Ranges", !!r.hdrs.etag && r.hdrs["accept-ranges"] === "bytes", r.hdrs);
  const bad = await ticket("upload", "big/bad-sha.bin", { sha256: "0".repeat(64) });
  check("a wrong expected sha256 is refused (422)", !!bad && (await putStream(bad, 4096)) === 422);
  check("the refused upload stored nothing", (await call("HEAD", "/obj/big%2Fbad-sha.bin")).status === 404);
  const small = await ticket("upload", "big/small.bin", { max: "1000" });
  check("a body over maxBytes is refused (413)", !!small && (await putStream(small, 4096)) === 413);
  check("an unknown ticket is gone (404/410)", url ? [404, 410].includes(await putStream(url.slice(0, url.lastIndexOf("/") + 1) + "0".repeat(24), 16) as number) : false);

  // --- streamed get --------------------------------------------------------------------------------------------------
  t0 = performance.now();
  let got = await getStream(`/obj/${K}`);
  took = (performance.now() - t0) / 1000;
  check(`a streamed get of ${sizeMib} MiB arrives intact (sha256)`, got.status === 200 && got.n === SIZE && got.sha === want, `${got.status} ${got.n} bytes ${got.err ?? ""} in ${took.toFixed(1)} s`);
  if (STREAM_LENGTH) check("it carries content-length and is not chunked", got.hdrs["content-length"] === String(SIZE) && !("transfer-encoding" in got.hdrs), got.hdrs);
  const slow = Math.min(SIZE, 24 << 20);
  got = await getStream(`/obj/${K}`, { Range: `bytes=0-${slow - 1}` }, null, 0.004);
  check("a slow reader is not cut off (flow control)", got.status === 206 && got.n === slow && got.sha === expectedSha256(0, slow), `${got.status} ${got.n}/${slow} ${got.err ?? ""}`);

  // --- Range ---------------------------------------------------------------------------------------------------------
  const ranged = async (name: string, header: string, offset: number, length: number) => {
    const { status: s, body, hdrs } = await getWindow(`/obj/${K}`, { Range: header });
    const ok = s === 206 && body.equals(window(offset, length)) && hdrs["content-range"] === `bytes ${offset}-${offset + length - 1}/${SIZE}` && (hdrs["content-length"] === String(length) || !STREAM_LENGTH);
    check(`Range ${name} (206)`, ok, `${s} ${body.length}/${length} ${hdrs["content-range"]}`);
  };
  await ranged("first byte", "bytes=0-0", 0, 1);
  await ranged("across a 1 MiB boundary", `bytes=${(1 << 20) - 5}-${(1 << 20) + 4}`, (1 << 20) - 5, 10);
  await ranged("a 5 MiB window in the middle", `bytes=${SIZE >>> 1}-${(SIZE >>> 1) + (5 << 20) - 1}`, SIZE >>> 1, 5 << 20);
  await ranged("open end", `bytes=${SIZE - 1000}-`, SIZE - 1000, 1000);
  await ranged("suffix", "bytes=-777", SIZE - 777, 777);
  await ranged("past the end is clipped", `bytes=${SIZE - 10}-${SIZE + 99999}`, SIZE - 10, 10);
  for (const [name, header] of [["start at the size", `bytes=${SIZE}-`], ["start far past the end", `bytes=${SIZE * 50}-`], ["end before start", "bytes=9-3"]] as const) {
    const { status: s, hdrs } = await getWindow(`/obj/${K}`, { Range: header });
    check(`Range ${name} is refused (416)`, s === 416 && hdrs["content-range"] === `bytes */${SIZE}`, `${s} ${hdrs["content-range"]}`);
  }
  got = await getStream(`/obj/${K}`, { Range: "bytes=10-19" }, null, 0, "HEAD");
  check("HEAD with a Range reports the window", got.status === 206 && got.hdrs["content-length"] === "10" && got.n === 0, `${got.status} ${got.hdrs["content-length"]} ${got.n}`);

  // --- download through a ticket -------------------------------------------------------------------------------------
  url = await ticket("download", key);
  check("createDownloadUrl returns a transfer URL", !!url && url.includes("/__sb/r2/transfer/"), url);
  got = url ? await getStream(url) : { status: 0, sha: "", n: 0, hdrs: {}, err: "no url" };
  check(`a ${sizeMib} MiB download through the ticket arrives intact (sha256)`, got.status === 200 && got.n === SIZE && got.sha === want, `${got.status} ${got.n} bytes ${got.err ?? ""}`);
  check("it carries content-length, the etag and Accept-Ranges", (got.hdrs["content-length"] === String(SIZE) || !STREAM_LENGTH) && !!got.hdrs.etag && got.hdrs["accept-ranges"] === "bytes", got.hdrs);
  check("the download ticket is good once (410)", url ? (await call("GET", url)).status === 410 : false);
  url = await ticket("download", key);
  const off = (3 << 20) + 17;
  const win = url ? await getWindow(url, { Range: `bytes=${off}-${off + (2 << 20) - 1}` }) : { status: 0, body: Buffer.alloc(0), hdrs: {} as Record<string, string> };
  check("a ticket download honours Range (206)", win.status === 206 && win.body.equals(window(off, 2 << 20)) && win.hdrs["content-range"] === `bytes ${off}-${off + (2 << 20) - 1}/${SIZE}`, `${win.status} ${win.body.length} ${win.hdrs["content-range"]}`);
  url = await ticket("download", "big/missing.bin");
  check("a download ticket for a missing object is refused (404)", url ? (await call("GET", url)).status === 404 : false);
  check("a method other than GET or PUT is refused (405)", (await call("POST", (await ticket("download", key)) ?? "/")).status === 405);

  // --- cumulative: many requests in one worker (the kitchen-sink on box-a was OOM-killed after about 90 MB up and 65 MB back) ---
  const soakN = 96;
  let badRun: string | null = null; t0 = performance.now();
  for (let i = 0; i < soakN; i++) {
    const res = await call("PUT", `/put/soak%2F${i}`, { "Content-Type": "application/octet-stream" }, window(i << 20, 1 << 20));
    if (res.status !== 200) { badRun = `put ${i}: ${res.status} ${res.body.toString().slice(0, 80)}`; break; }
  }
  check(`${soakN} uploads of 1 MiB through the app (one object each) in one worker`, badRun === null, `${badRun ?? ""} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
  badRun = null;
  for (let i = 0; i < soakN; i += 3) {
    const o = (i << 20) + 1000;
    const res = await getWindow(`/obj/soak%2F${i}`, { Range: `bytes=${o - (i << 20)}-${o - (i << 20) + (1 << 20) - 2001}` });
    if (res.status !== 206 || !res.body.equals(window(o, (1 << 20) - 2000))) { badRun = `range ${i}: ${res.status} ${res.body.length}`; break; }
  }
  check("Range reads of those objects come back right", badRun === null, badRun ?? "");
  badRun = null;
  for (let i = 0; i < soakN; i += 8) {
    const g = await getStream(`/obj/soak%2F${i}`);
    if (g.status !== 200 || g.n !== 1 << 20 || g.sha !== crypto.createHash("sha256").update(window(i << 20, 1 << 20)).digest("hex")) { badRun = `get ${i}: ${g.status} ${g.n} ${g.err}`; break; }
  }
  check("whole reads of those objects come back right", badRun === null, badRun ?? "");
  for (let i = 0; i < soakN; i++) await call("POST", `/delete/soak%2F${i}`);

  // --- memory --------------------------------------------------------------------------------------------------------
  await sleep(200);
  if (!urlMode) {
    const limit = appLimitMib << 20;
    const who = standalone ? "process VmHWM" : "worker anonymous memory";
    const mib = (v: number) => `${(v / (1 << 20)).toFixed(1)} MiB`;
    const bound = standalone ? 96 << 20 : limit;
    check(`the app stayed inside ${mib(bound)} for the whole run (${who})`, peak.app > 0 && peak.app <= bound, mib(peak.app));
    if (!standalone) {
      check("the frontend held a bounded amount (peak RSS under 160 MiB)", peak.frontend > 0 && peak.frontend < (160 << 20), mib(peak.frontend));
      const applog = existsSync(join(scratch!, "apps", "rl.log")) ? readFileSync(join(scratch!, "apps", "rl.log"), "utf8") : "";
      const killed = applog.includes("worker stopped") || stderrLog.includes("app unavailable");
      check("no worker was stopped", !killed && !peak.oom, `oom_kill ${peak.oom}, page cache peak ${mib(peak.file)} (dirty ${mib(peak.dirty)}) ` + (applog + stderrLog).slice(-200));
    }
  }
  await call("POST", `/delete/${K}`);
} catch (e) {
  if (e !== EXIT) check("the run completed", false, e instanceof Error ? e.message : String(e));
} finally {
  await stop();
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, peak_app_mib: Math.round((peak.app / (1 << 20)) * 10) / 10, peak_frontend_mib: Math.round((peak.frontend / (1 << 20)) * 10) / 10, size_mib: sizeMib }));
process.exit(passed === checks.length ? 0 : 1);
