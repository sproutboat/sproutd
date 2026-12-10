// Cloud assets, host side (config `assets-views DIR`): the view directory a worker is given and what the sandbox lets it reach.
//   bun test/assets-views-smoke.ts NATIVE_HOST_DIR     (Linux with Landlock ABI 4+; native-host and proof/assets-module.so, from
//                                                       bun build/host-smoke-build.ts DIR assets-module)
// A stand-in runtime (test/fixtures/assets-module.c) plays the tenant: it opens the paths a request names. Pinned:
//   dark        no `assets-views` line: no SB_ASSETS_DIR, no views directory made, nothing else changes
//   on          SB_ASSETS_DIR=DIR/ID; the host made DIR/ID 0755; a file hardlinked into it reads, its directory lists; another app's view, the
//               store beside it, DIR itself, a symlink inside the view that points out, and a write into the view are all refused
//   closed      a view that is a symlink (to a real directory outside) or a regular file fails that spawn and leaves the outside untouched; the
//               other app still serves
//   config      `assets-views` with no value, or with only a slash, refuses the config; a relative DIR is relative to the config file
//   drop-in     the line in sproutd.conf.d/NAME.conf works as in the main file (a later name wins); a bad line there refuses the config; a symlink or
//               a group-writable drop-in is not read
// As root with SB_ASSETS_UIDS=1 it also runs the per-app uid part (`uids 61000`): the view is made by the host user and readable by the tenant.
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/assets-module.so");
if (process.platform !== "linux" || !existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/assets-views-smoke.ts NATIVE_HOST_DIR (Linux; native-host and proof/assets-module.so)");
  process.exit(2);
}
const root = process.getuid?.() === 0;
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " " + detail.slice(0, 400)}`);
};
const mode = (path: string) => statSync(path).mode & 0o777;

interface Daemon {
  scratch: string;
  state: string;
  get(app: string, path: string): Promise<{ status: number; text: string }>;
  stop(): Promise<void>;
  log(): string;
  appLogs(): string;
}
async function start(label: string, conf: string[], relative = false, dropins: Record<string, { text: string; mode?: number; link?: boolean }> = {}, before?: (scratch: string) => void): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-assets-${label}-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  chmodSync(scratch, 0o755);
  symlinkSync(fixture, join(scratch, "module-a.so"));
  for (const id of ["t", "u", "s", "f"]) writeFileSync(join(scratch, `${id}.so`), "");
  const lines = conf.map((l) => l.replaceAll("$S", relative ? "." : scratch));
  // The views root is the operator's (the installer makes it): it exists before the host starts, in the main file and in a drop-in alike.
  const readable = Object.entries(dropins).filter(([name, d]) => name.endsWith(".conf") && !d.link && d.mode === undefined).map(([, d]) => d.text.replaceAll("$S", scratch));
  for (const l of [...lines, ...readable]) {
    const m = /^assets-views (\S+)$/m.exec(l);
    if (m && m[1]!.length > 1) mkdirSync(m[1]!.startsWith("/") ? m[1]! : join(scratch, m[1]!), { recursive: true });
  }
  writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "path-routing on", ...lines, ""].join("\n"));
  if (Object.keys(dropins).length) mkdirSync(join(scratch, "sproutd.conf.d"));
  for (const [name, d] of Object.entries(dropins)) {
    const text = d.text.replaceAll("$S", scratch);
    if (d.link) {
      writeFileSync(join(scratch, "elsewhere.conf"), text);
      symlinkSync(join(scratch, "elsewhere.conf"), join(scratch, "sproutd.conf.d", name));
    } else {
      writeFileSync(join(scratch, "sproutd.conf.d", name), text);
      chmodSync(join(scratch, "sproutd.conf.d", name), d.mode ?? 0o644);
    }
  }
  before?.(scratch);
  const host = Bun.spawn([join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
  let stderr = "";
  const stderrDone = new Response(host.stderr).text().then((t) => (stderr = t));
  const first = await Promise.race([host.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())), Bun.sleep(15000).then(() => "")]);
  if (!first.startsWith("{")) {
    host.kill();
    await host.exited;
    const message = "the host did not start: " + stderr.slice(0, 400);
    rmSync(scratch, { recursive: true, force: true });
    throw new Error(message);
  }
  const port = JSON.parse(first.split("\n")[0]).port as number;
  return {
    scratch,
    state: join(scratch, "apps"),
    get: async (app, path) => {
      const r = await fetch(`http://127.0.0.1:${port}/${app}${path}`).catch((e) => new Response(String(e), { status: 599 }));
      return { status: r.status, text: (await r.text()).trim() };
    },
    // The host's stderr is complete only once it has exited: read log() after stop().
    async stop() {
      host.kill();
      await host.exited;
      await stderrDone;
      rmSync(scratch, { recursive: true, force: true });
    },
    log: () => stderr,
    appLogs: () => readdirSync(join(scratch, "apps")).filter((n) => n.endsWith(".log")).map((n) => readFileSync(join(scratch, "apps", n), "utf8")).join("\n"),
  };
}
const env = (text: string) => Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const failsToStart = async (label: string, conf: string[], dropins: Record<string, { text: string; mode?: number; link?: boolean }> = {}) => {
  try {
    await (await start(label, conf, false, dropins)).stop();
    return false;
  } catch {
    return true;
  }
};
const HASH = "a".repeat(64);

// 1. Dark: no directive, no new environment, no views directory.
{
  const d = await start("dark", ["app t t.so"]);
  const e = env((await d.get("t", "/env")).text);
  check("dark: no SB_ASSETS_DIR", e.SB_ASSETS_DIR === "-" && e.SB_DATA_DIR === join(d.state, "t"), JSON.stringify(e));
  check("dark: no views directory is made anywhere", !existsSync(join(d.scratch, "views")) && !readdirSync(d.scratch).includes("views"));
  await d.stop();
}

// 2. The config line.
{
  check("assets-views without a value refuses the config", await failsToStart("c1", ["app t t.so", "assets-views"]));
  check("assets-views of only a slash refuses the config", await failsToStart("c2", ["app t t.so", "assets-views /"]));
  check("assets-views with two values refuses the config", await failsToStart("c3", ["app t t.so", "assets-views /a /b"]));
}

// 3. On: the view, the grant and nothing else.
{
  const d = await start("on", ["assets-views $S/views", "app t t.so", "app u u.so"]);
  const views = join(d.scratch, "views");
  mkdirSync(views, { recursive: true });
  // The adapter's side, by hand: a store beside the views, a blob hardlinked into the view of t, and a secret blob only u has.
  const store = join(d.scratch, "store");
  mkdirSync(join(store, "blobs"), { recursive: true });
  writeFileSync(join(store, "blobs", HASH), "tenant file");
  writeFileSync(join(store, "blobs", "b".repeat(64)), "someone else");
  mkdirSync(join(views, "u", "blobs"), { recursive: true });
  linkSync(join(store, "blobs", "b".repeat(64)), join(views, "u", "blobs", "b".repeat(64)));
  const first = env((await d.get("t", "/env")).text);
  const view = join(views, "t");
  check("SB_ASSETS_DIR is DIR/ID", first.SB_ASSETS_DIR === view, JSON.stringify(first));
  check("the host made the view, 0755", existsSync(view) && mode(view) === 0o755, existsSync(view) ? mode(view).toString(8) : "missing");
  // Now the adapter fills it.
  mkdirSync(join(view, "blobs"), { recursive: true });
  linkSync(join(store, "blobs", HASH), join(view, "blobs", HASH));
  writeFileSync(join(view, "manifest.json"), "{}");
  symlinkSync(join(store, "blobs", "b".repeat(64)), join(view, "blobs", "link"));
  const read = async (path: string) => (await d.get("t", `/read?p=${path}`)).text;
  const list = async (path: string) => (await d.get("t", `/list?p=${path}`)).text;
  check("a blob in its own view reads", (await read(join(view, "blobs", HASH))) === "open=ok bytes=11");
  check("its manifest.json reads", (await read(join(view, "manifest.json"))) === "open=ok bytes=2");
  check("its view lists", /^list=ok entries=2$/.test(await list(view)), await list(view));
  check("another app's view is refused", /^open=errno:13$/.test(await read(join(views, "u", "blobs", "b".repeat(64)))) && /^list=errno:13$/.test(await list(join(views, "u"))));
  check("the store beside the views is refused", /^open=errno:13$/.test(await read(join(store, "blobs", HASH))) && /^list=errno:13$/.test(await list(join(store, "blobs"))));
  check("the views directory itself is not listable", /^list=errno:13$/.test(await list(views)));
  check("a symlink in the view that points at the store does not open it", /^open=errno:13$/.test(await read(join(view, "blobs", "link"))));
  check("a write into the view is refused", /^write=errno:13$/.test((await d.get("t", `/write?p=${join(view, "blobs", "new")}`)).text) && !existsSync(join(view, "blobs", "new")));
  check("a write beside the view is refused", /^write=errno:13$/.test((await d.get("t", `/write?p=${join(views, "t2")}`)).text));
  const other = env((await d.get("u", "/env")).text);
  check("the other app gets its own view", other.SB_ASSETS_DIR === join(views, "u"), JSON.stringify(other));
  check("and reads its own blob, not t's", (await d.get("u", `/read?p=${join(views, "u", "blobs", "b".repeat(64))}`)).text === "open=ok bytes=12" && /^open=errno:13$/.test((await d.get("u", `/read?p=${join(view, "blobs", HASH)}`)).text));
  await d.stop();
}

// 4. Closed: what is not a real directory fails that spawn, and the outside is untouched.
{
  // The wrong things are in place before the host starts; workers boot on their first request (lazy), so one refused spawn is that app's alone.
  const d = await start("closed", ["boot lazy", "assets-views $S/views", "app t t.so", "app s s.so", "app f f.so"], false, {}, (scratch) => {
    const views = join(scratch, "views");
    mkdirSync(join(scratch, "outside"), { recursive: true });
    writeFileSync(join(scratch, "outside", "precious"), "x");
    symlinkSync(join(scratch, "outside"), join(views, "s"));
    writeFileSync(join(views, "f"), "a file");
  });
  const views = join(d.scratch, "views");
  const outside = join(d.scratch, "outside");
  const s = await d.get("s", "/env");
  check("a view that is a symlink fails the spawn", s.status !== 200 && !/SB_ASSETS_DIR=/.test(s.text), `${s.status} ${s.text}`);
  const f = await d.get("f", "/env");
  check("a view that is a regular file fails the spawn", f.status !== 200 && !/SB_ASSETS_DIR=/.test(f.text), `${f.status} ${f.text}`);
  check("the outside directory is untouched", readdirSync(outside).join() === "precious" && readFileSync(join(outside, "precious"), "utf8") === "x");
  const t = env((await d.get("t", "/env")).text);
  check("another app still serves", t.SB_ASSETS_DIR === join(views, "t"), JSON.stringify(t));
  const appLogs = d.appLogs();
  await d.stop();
  // The child's own line goes down the app's log pipe, which a worker that never started does not leave behind; the host's lines say that those two failed.
  const said = appLogs + d.log();
  check("the host reports the refused spawns", /cannot prepare its assets view/.test(said) || (/app 1 initialization failed/.test(said) && /app 2 initialization failed/.test(said)), said.slice(0, 300));
}

// 5. A relative DIR is relative to the config file.
{
  const d = await start("rel", ["assets-views $S/rviews", "app t t.so"], true);
  const e = env((await d.get("t", "/env")).text);
  check("a relative DIR resolves against the config's directory", e.SB_ASSETS_DIR?.endsWith("/rviews/t") === true && e.SB_ASSETS_DIR.startsWith(d.scratch), JSON.stringify(e));
  await d.stop();
}

// 5b. The line in a drop-in, sproutd.conf.d/*.conf, which an older host never reads.
{
  const d = await start("dropin", ["app t t.so"], false, { "10-assets.conf": { text: "assets-views $S/views-a\n" } });
  const e = env((await d.get("t", "/env")).text);
  check("a drop-in turns the feature on", e.SB_ASSETS_DIR === join(d.scratch, "views-a", "t") && existsSync(join(d.scratch, "views-a", "t")), JSON.stringify(e));
  await d.stop();
  const later = await start("dropin2", ["app t t.so", "assets-views $S/views-main"], false, {
    "10-a.conf": { text: "assets-views $S/views-a\n" },
    "20-b.conf": { text: "# the later name wins\nassets-views $S/views-b\n" },
  });
  const l = env((await later.get("t", "/env")).text);
  check("drop-ins read in name order after the main file, the last value wins", l.SB_ASSETS_DIR === join(later.scratch, "views-b", "t"), JSON.stringify(l));
  await later.stop();
  check("a bad line in a drop-in refuses the config", await failsToStart("d1", ["app t t.so"], { "10-bad.conf": { text: "assets-views\n" } }));
  check("an unknown directive in a drop-in refuses the config", await failsToStart("d2", ["app t t.so"], { "10-bad.conf": { text: "nonsense 1\n" } }));
  const skipped = await start("dropin3", ["app t t.so"], false, {
    "10-writable.conf": { text: "assets-views $S/views-w\n", mode: 0o664 },
    "20-link.conf": { text: "assets-views $S/views-l\n", link: true },
    "30-ignored.txt": { text: "nonsense 1\n" },
  });
  const k = env((await skipped.get("t", "/env")).text);
  check("a group-writable drop-in, a symlink and a name not ending .conf are not read", k.SB_ASSETS_DIR === "-" && !existsSync(join(skipped.scratch, "views-w")) && !existsSync(join(skipped.scratch, "views-l")), JSON.stringify(k));
  await skipped.stop();
  check("the skipped writable drop-in is reported", /10-writable\.conf: skipped/.test(skipped.log()), skipped.log().slice(0, 300));
}

// 6. Per-app uids (root only): the host user makes the view, the tenant reads from it.
if (root && process.env.SB_ASSETS_UIDS === "1") {
  const d = await start("uids", ["uids 61000", "assets-views $S/views", "app t t.so"]);
  const views = join(d.scratch, "views");
  const view = join(views, "t");
  mkdirSync(views, { recursive: true });
  chmodSync(views, 0o755);
  const e = env((await d.get("t", "/env")).text);
  check("uids: SB_ASSETS_DIR is set", e.SB_ASSETS_DIR === view, JSON.stringify(e));
  writeFileSync(join(view, "manifest.json"), "{}");
  chmodSync(join(view, "manifest.json"), 0o644);
  check("uids: the tenant reads a file in its view", (await d.get("t", `/read?p=${join(view, "manifest.json")}`)).text === "open=ok bytes=2");
  check("uids: and cannot write there", /^write=errno:1[34]$/.test((await d.get("t", `/write?p=${join(view, "x")}`)).text));
  await d.stop();
} else console.log("SKIP the per-app uid part (needs root and SB_ASSETS_UIDS=1)");

const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(passed === checks.length ? 0 : 1);
