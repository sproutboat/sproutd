#!/usr/bin/env bun
// Build the survey app tree on the benchmark box: the one step `load.ts` refuses to do.
//
//   bun benchmarks/release/appsets/survey/prep.ts --apps /srv/sproutd-bench/memsurvey-apps [--groups ...]
//
// For every app the manifest selects it writes `<DIR>/<group>/<name>/` with the survey's own layout:
// the source fetched at the pinned commit (never copied into this repository), the translated Wrangler config with
// dummy resource ids, `survey.json` (the manifest's request), the app bundled to one ES module for workerd, the
// `workerd.capnp` worker line for the bindings workerd cannot take from a plain module, and the standalone source
// `sproutboat build --standalone --emit-only` emits. `load.ts` then only checks the tree.
//
// Sources, per group:
//   cf-examples  `test/fetch-examples.ts` (same pinned cloudflare-docs commit, same 48 handlers) + the make-cf-examples
//                layout: the handler verbatim, a `GET /__health` shim for the eight examples that cannot answer a boot GET
//   templates    the pinned cloudflare/templates, honojs/starter and honojs/examples trees, `%%PROJECT_NAME%%` filled
//                in, `bun install` and the app's own build, then the survey's Wrangler translation
//   heavy        ours, kept in this directory under `apps/<name>`
//
// Nothing here is required to be in the repository: the fetched trees live under `--cache`, which defaults to a
// sibling of the app tree.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { PINS } from "../../versions.ts";
import { fetchExamples } from "../../../../test/fetch-examples.ts";
import { APPS, SURVEY_PINS, type SurveyApp, type SurveyGroup } from "./apps.ts";
import { appDir, generatedPath, selectApps, validateManifest, verifyPrepared } from "./load.ts";

const args = process.argv.slice(2);
const opt = (name: string, fallback = "") => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? fallback : (args[at + 1] ?? fallback);
};

const GROUPS = opt("groups").split(",").filter(Boolean) as SurveyGroup[];
const ONLY = opt("only").split(",").filter(Boolean);
const JOBS = Math.max(1, Number(opt("jobs", "3")));
const FORCE = args.includes("--force");
const ALLOW_FAILURES = args.includes("--allow-failures");
const ROOT = resolve(opt("apps", process.env.SURVEY_APPS ?? "/srv/sproutd-bench/memsurvey-apps"));
const CACHE = resolve(opt("cache", join(ROOT, "..", "survey-cache")));
const OWN_SRC = resolve(opt("own-src", join(CACHE, "own-src")));

// The instructions the box needs but `versions.ts` does not pin: the CLI and the bundler that produce the tree.
const SPROUTBOAT = "sproutboat@0.73.0";
const ESBUILD = "0.25.0";

// --- shell -----------------------------------------------------------------
const git = (cwd: string, ...a: string[]) => {
  const p = Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode) throw new Error(`git ${a.join(" ")}: ${p.stderr.toString().trim().slice(-800)}`);
  return p.stdout.toString().trim();
};
function sh(cmd: string, cwd: string, timeoutMs = 900_000) {
  const t = performance.now();
  const p = Bun.spawnSync(["bash", "-lc", cmd], {
    cwd,
    env: { ...process.env, PATH: `${process.env.HOME}/.bun/bin:${process.env.PATH}`, CI: "1", NO_COLOR: "1" },
    timeout: timeoutMs,
  });
  return { code: p.exitCode, out: `${p.stdout.toString()}\n${p.stderr.toString()}`.trim().slice(-4000), ms: Math.round(performance.now() - t) };
}
const repoUrl = (repo: string) => (repo.startsWith("http") ? repo : `https://github.com/${repo}.git`);

/** A repository at one commit under `dir`; a different commit is refetched, a matching one reused. */
function ensureRepo(repo: string, sha: string, dir: string) {
  if (existsSync(join(dir, ".git")) && git(dir, "rev-parse", "HEAD") === sha) return;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", repoUrl(repo));
  git(dir, "fetch", "-q", "--depth", "1", "origin", sha);
  git(dir, "checkout", "-q", "FETCH_HEAD");
  if (git(dir, "rev-parse", "HEAD") !== sha) throw new Error(`${dir} is not at ${sha}`);
}

// --- the survey's Wrangler translation (ported from the survey's prep/prep.ts) -----------------------------
const KEEP = ["compatibility_date", "compatibility_flags", "vars", "kv_namespaces", "d1_databases", "r2_buckets", "durable_objects", "migrations", "triggers", "queues", "ratelimits", "services"];
const DROP_PRODUCTS = ["ai", "analytics_engine_datasets", "hyperdrive", "browser", "vectorize", "dispatch_namespaces", "tail_consumers", "streaming_tail_consumers", "wasm_modules", "text_blobs", "data_blobs", "send_email", "images", "media", "containers", "workflows"];

type RawConfig = Record<string, any>;

function readConfig(dir: string, name?: string) {
  for (const f of name ? [name] : ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8");
    return { file: f, data: (f.endsWith(".toml") ? Bun.TOML.parse(text) : Bun.JSONC.parse(text)) as RawConfig };
  }
  return null;
}

const fakeId = (kind: string, binding: string) => {
  const h = new Bun.CryptoHasher("sha256").update(`${kind}:${binding}`).digest("hex");
  if (kind === "kv") return h.slice(0, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

/** The Wrangler fields both engines read, with fake-but-shaped resource ids. */
function translate(raw: RawConfig, name: string, dropped: string[], opts: { main?: string | null; assets?: { directory: string; binding?: string; not_found_handling?: string } | null }) {
  const out: RawConfig = {};
  for (const k of KEEP) if (raw[k] !== undefined) out[k] = raw[k];
  for (const k of DROP_PRODUCTS) if (raw[k] !== undefined) dropped.push(k);
  out.name = name;
  if (opts.main === null) delete out.main;
  else out.main = opts.main ?? raw.main ?? "src/index.ts";
  out.compatibility_date = raw.compatibility_date ?? PINS.workerdCompatDate;
  if (Array.isArray(out.kv_namespaces)) out.kv_namespaces = out.kv_namespaces.map((e: any) => ({ binding: e.binding, id: fakeId("kv", e.binding) }));
  if (Array.isArray(out.d1_databases)) out.d1_databases = out.d1_databases.map((e: any) => ({ binding: e.binding, database_name: e.database_name ?? e.binding, database_id: fakeId("d1", e.binding) }));
  if (Array.isArray(out.r2_buckets)) out.r2_buckets = out.r2_buckets.map((e: any) => ({ binding: e.binding, bucket_name: e.bucket_name ?? e.binding }));
  if (out.durable_objects && !Array.isArray(out.durable_objects) && !Array.isArray(out.durable_objects.bindings)) {
    out.durable_objects = { bindings: Object.entries(out.durable_objects).map(([n, c]) => ({ name: n, class_name: c })) };
  }
  if (opts.assets) out.assets = opts.assets;
  return out;
}

const writeJson = (file: string, value: unknown) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const copyFilter = (src: string) => (p: string) => !/(^|\/)(node_modules|\.git|\.wrangler|dist|build|\.astro)(\/|$)/.test(p.slice(src.length));

// --- template specs (ported verbatim from the survey's prep/prep.ts) -------------------------------------
type Spec = { id: string; dir: string; config?: string; main?: string; build?: string };
const TEMPLATES: Spec[] = [
  { id: "hono-starter-workers", dir: "hono-starter/templates/cloudflare-workers", main: "src/index.ts" },
  { id: "hono-starter-workers-vite", dir: "hono-starter/templates/cloudflare-workers+vite", main: "src/index.tsx" },
  { id: "hono-starter-honox", dir: "hono-starter/templates/x-basic", main: "./dist/index.js", build: "bun run build" },
  { id: "hono-basic", dir: "honoexamples/basic", main: "src/index.ts" },
  { id: "hono-blog-kv", dir: "honoexamples/blog", config: "wrangler.example.toml", main: "src/index.ts" },
  { id: "hono-durable-objects", dir: "honoexamples/durable-objects", main: "src/index.ts" },
  { id: "hono-env-vars-stripe", dir: "honoexamples/env-vars", main: "src/index.ts" },
  { id: "hono-jsx-ssr", dir: "honoexamples/jsx-ssr", main: "src/index.tsx" },
  { id: "hono-serve-static", dir: "honoexamples/serve-static", main: "src/index.ts" },
  { id: "tpl-chanfana-openapi", dir: "cf-templates/chanfana-openapi-template" },
  { id: "tpl-d1", dir: "cf-templates/d1-template" },
  { id: "tpl-d1-starter", dir: "cf-templates/d1-starter-sessions-api-template" },
  { id: "tpl-to-do-list-kv", dir: "cf-templates/to-do-list-kv-template", build: "bun run build" },
  { id: "tpl-hello-world-do", dir: "cf-templates/hello-world-do-template" },
  { id: "tpl-durable-chat", dir: "cf-templates/durable-chat-template" },
  { id: "tpl-r2-explorer", dir: "cf-templates/r2-explorer-template" },
  { id: "tpl-openauth", dir: "cf-templates/openauth-template" },
  { id: "tpl-x402-proxy", dir: "cf-templates/x402-proxy-template" },
  { id: "tpl-nodejs-http-server", dir: "cf-templates/nodejs-http-server-template" },
  { id: "tpl-commerce-llms-txt", dir: "cf-templates/commerce-llms-txt-template", main: "./src/llms-txt-worker/index.ts" },
  { id: "tpl-vite-react", dir: "cf-templates/vite-react-template", main: "./src/worker/index.ts" },
  { id: "tpl-react-starter", dir: "cf-templates/react-starter-template", main: "worker/index.ts" },
  { id: "tpl-react-router-starter", dir: "cf-templates/react-router-starter-template", build: "bun run build" },
  // tpl-react-router-hono is missing on purpose: its Vite build is multi-module and lazily `import()`s a hashed chunk,
  // which sproutboat's bundler refuses (the manifest marks it refused:sproutd).
  { id: "tpl-remix-starter", dir: "cf-templates/remix-starter-template", build: "bun run build" },
  { id: "tpl-astro-blog", dir: "cf-templates/astro-blog-starter-template", main: "./dist/_worker.js/index.js", build: "bun run build" },
];
const TEMPLATE_REPOS: Record<string, { repo: string; sha: string }> = {
  "hono-starter": { repo: "honojs/starter", sha: SURVEY_PINS.templates["honojs/starter"] },
  honoexamples: { repo: "honojs/examples", sha: SURVEY_PINS.templates["honojs/examples"] },
  "cf-templates": { repo: "cloudflare/templates", sha: SURVEY_PINS.templates["cloudflare/templates"] },
};

// --- cf-examples (ported from the survey's tools/make-cf-examples.ts) -------------------------------------
const SHIM = (handler: string) =>
  `// Boot shim for the survey harness: GET /__health answers 200 so the app can be\n` +
  `// measured; every other request is the example's handler unchanged.\n` +
  `import example from "./${handler}";\n\n` +
  `export default {\n  fetch(request, env, ctx) {\n` +
  `    if (new URL(request.url).pathname === "/__health") return new Response("ok");\n` +
  `    return example.fetch(request, env, ctx);\n  },\n};\n`;

function prepareCfExamples(app: SurveyApp) {
  const handlers = join(CACHE, "cf-handlers");
  if (!existsSync(join(handlers, ".fetched"))) {
    rmSync(handlers, { recursive: true, force: true });
    fetchExamples(handlers, join(CACHE, "cloudflare-docs"));
    writeFileSync(join(handlers, ".fetched"), `${SURVEY_PINS.cfExamples.sha}\n`);
  }
  const ext = (["js", "ts"] as const).find((e) => existsSync(join(handlers, `${app.name}.${e}`)));
  if (!ext) throw new Error(`no ${app.name}.js|ts in the pinned docs corpus`);
  const dir = appDir(ROOT, app);
  mkdirSync(join(dir, "src"), { recursive: true });
  const handler = `handler.${ext}`;
  copyFileSync(join(handlers, `${app.name}.${ext}`), join(dir, "src", handler));
  let main = `src/index.${ext}`;
  if (app.shim) {
    writeFileSync(join(dir, "src", "index.js"), SHIM(handler));
    main = "src/index.js";
  } else {
    copyFileSync(join(dir, "src", handler), join(dir, "src", `index.${ext}`));
    rmSync(join(dir, "src", handler));
  }
  const cfg: RawConfig = { name: app.name, main, compatibility_date: PINS.workerdCompatDate };
  if (app.vars && Object.keys(app.vars).length) cfg.vars = app.vars;
  if (app.assets) {
    cfg.assets = { directory: "./public", binding: "ASSETS" };
    mkdirSync(join(dir, "public"), { recursive: true });
    writeFileSync(join(dir, "public", "index.html"), `<!doctype html>\n<html><body><div id="app"></div></body></html>\n`);
  }
  writeJson(join(dir, "wrangler.jsonc"), cfg);
  return ["handler from the pinned docs corpus"];
}

// --- templates ---------------------------------------------------------------------------------------------
function prepareTemplate(app: SurveyApp) {
  const spec = TEMPLATES.find((s) => s.id === app.name);
  if (!spec) throw new Error(`no template spec for ${app.name}`);
  const [first, ...rest] = spec.dir.split("/");
  const pin = TEMPLATE_REPOS[first!];
  if (!pin) throw new Error(`no repository pin for ${first}`);
  const corpus = join(CACHE, `repo-${pin.repo.replace("/", "_")}`);
  ensureRepo(pin.repo, pin.sha, corpus);
  const src = join(corpus, ...rest);
  if (!existsSync(src)) throw new Error(`missing ${spec.dir} at ${pin.sha}`);
  const dir = appDir(ROOT, app);
  rmSync(dir, { recursive: true, force: true });
  cpSync(src, dir, { recursive: true, filter: copyFilter(src) });
  for (const f of ["package.json", "wrangler.jsonc", "wrangler.json", "wrangler.toml", "wrangler.example.toml"]) {
    const p = join(dir, f);
    if (existsSync(p) && readFileSync(p, "utf8").includes("%%PROJECT_NAME%%")) writeFileSync(p, readFileSync(p, "utf8").replaceAll("%%PROJECT_NAME%%", app.name));
  }
  const log: string[] = [];
  if (existsSync(join(dir, "package.json"))) {
    const r = sh("bun install --ignore-scripts", dir);
    log.push(`install ${r.code === 0 ? "ok" : "FAILED"} ${r.ms}ms`);
    if (r.code) throw new Error(`bun install: ${r.out.slice(-800)}`);
    if (spec.build) {
      const b = sh(spec.build, dir);
      log.push(`build ${b.code === 0 ? "ok" : "FAILED"} ${b.ms}ms`);
      if (b.code) throw new Error(`${spec.build}: ${b.out.slice(-800)}`);
    }
  }
  // A template whose build goes through a bundler hands Wrangler a generated config
  // (`.wrangler/deploy/config.json` -> `configPath`) whose `main` is the built entry, not the template's source entry:
  // that is the module workerd must load. Without one, `spec.main` (or the app's own config) names it.
  const redirect = join(dir, ".wrangler", "deploy", "config.json");
  let cfgPath = "";
  if (!spec.main && existsSync(redirect)) {
    // configPath is relative to the redirect's own directory (`.wrangler/deploy`), not the app root.
    const target = (JSON.parse(readFileSync(redirect, "utf8")) as { configPath?: string }).configPath;
    const p = target ? resolve(dirname(redirect), target) : "";
    if (p && existsSync(p)) cfgPath = p;
  }
  const cfg = cfgPath
    ? { file: relative(dir, cfgPath), data: Bun.JSONC.parse(readFileSync(cfgPath, "utf8")) as RawConfig }
    : readConfig(dir, spec.config);
  if (!cfg) throw new Error("no config found");
  const cfgDir = cfgPath ? dirname(cfgPath) : dir;
  const dropped: string[] = [];
  const translated = translate(cfg.data, app.name, dropped, { main: relative(dir, resolve(cfgDir, spec.main ?? cfg.data.main ?? "src/index.ts")), assets: null });
  if (translated.main && !existsSync(join(dir, translated.main))) log.push(`WARNING main ${translated.main} is missing after build`);
  writeJson(join(dir, "wrangler.jsonc"), translated);
  // The translated file is the one both engines read: an original Wrangler file next to it would win with the CLI.
  for (const stale of ["wrangler.json", "wrangler.toml"]) rmSync(join(dir, stale), { force: true });
  const from = [`config from ${cfg.file}`, spec.build ? `built with \`${spec.build}\`` : "no build step"];
  if (dropped.length) from.push(`dropped bindings with no sproutd engine: ${[...new Set(dropped)].join(", ")}`);
  return [...log, ...from];
}

// --- heavy apps (ours, in this directory) ------------------------------------------------------------------
function prepareHeavy(app: SurveyApp) {
  if (app.source.kind !== "local") throw new Error(`${app.name} is not a local app`);
  const src = join(import.meta.dir, app.source.local);
  if (!existsSync(src)) throw new Error(`missing ${src}`);
  const dir = appDir(ROOT, app);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const rel of ["wrangler.jsonc", "src", "public"]) if (existsSync(join(src, rel))) cpSync(join(src, rel), join(dir, rel), { recursive: true });
  return [`source from ${app.source.local}`];
}

// --- workerd.capnp: the worker line for bindings a plain module cannot have --------------------------------
const quote = (s: string) => JSON.stringify(s);

/** The `worker = ( ... )` fields: modules, compatibility, text bindings, KV/D1/R2, Durable Objects and the ASSETS
 * service. `__MODULE__`, `__ASSETS__` and `__DO_STORAGE__` are filled in by `bench.ts`, which knows the run's module
 * name and scratch directory. `null` means the app needs no stanza and runs as a plain module with its secrets. */
function workerdStanza(app: SurveyApp, cfg: RawConfig): string | null {
  const bindings: string[] = [];
  for (const [k, v] of Object.entries(cfg.vars ?? {})) bindings.push(`(name = ${quote(k)}, text = ${quote(String(v))})`);
  for (const [k, v] of Object.entries(app.secrets)) bindings.push(`(name = ${quote(k)}, text = ${quote(v)})`);
  for (const e of cfg.kv_namespaces ?? []) bindings.push(`(name = ${quote(e.binding)}, kvNamespace = (name = "kv", props = (json = ${quote(JSON.stringify({ namespace: e.id ?? e.binding }))})))`);
  for (const e of cfg.d1_databases ?? [])
    bindings.push(
      `(name = ${quote(e.binding)}, wrapped = (moduleName = "cloudflare-internal:d1-api", innerBindings = [(name = "fetcher", service = (name = "d1", props = (json = ${quote(JSON.stringify({ database: e.database_id ?? e.binding }))})))]))`,
    );
  for (const e of cfg.r2_buckets ?? []) bindings.push(`(name = ${quote(e.binding)}, r2Bucket = (name = "r2", props = (json = ${quote(JSON.stringify({ bucket: e.bucket_name ?? e.binding }))})))`);
  if (cfg.assets) bindings.push(`(name = ${quote(cfg.assets.binding ?? "ASSETS")}, service = (name = __ASSETS__, entrypoint = "AssetWorker"))`);
  const classes = cfg.durable_objects?.bindings ?? [];
  for (const b of classes) bindings.push(`(name = ${quote(b.name)}, durableObjectNamespace = ${quote(b.class_name)})`);

  const sqlite = new Set<string>();
  for (const m of cfg.migrations ?? []) for (const c of m.new_sqlite_classes ?? []) sqlite.add(c);
  const flags: string[] = Array.isArray(cfg.compatibility_flags) && cfg.compatibility_flags.length ? [`compatibilityFlags = [${cfg.compatibility_flags.map(quote).join(", ")}]`] : [];
  const fields = [
    `modules = [(name = "__MODULE__", esModule = embed "__MODULE__")]`,
    `compatibilityDate = ${quote(cfg.compatibility_date ?? PINS.workerdCompatDate)}`,
    ...flags,
    ...(bindings.length ? [`bindings = [${bindings.join(", ")}]`] : []),
    ...(classes.length
      ? [`durableObjectNamespaces = [${classes.map((b: any) => `(className = ${quote(b.class_name)}, uniqueKey = ${quote(`${app.name}-${b.class_name}`)}, enableSql = ${sqlite.has(b.class_name)})`).join(", ")}]`, `durableObjectStorage = (localDisk = __DO_STORAGE__)`]
      : []),
  ];
  if (fields.length === 2 && !bindings.length && !classes.length && !flags.length && !cfg.vars && !Object.keys(app.secrets).length) return null;
  return `${fields.join(",\n  ")}`;
}

// --- esbuild: the same bundle wrangler hands workerd -------------------------------------------------------
const NODE_BUILTINS = ["assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "http", "http2", "https", "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode", "querystring", "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls", "trace_events", "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib"];
const REQUIRE_BRIDGE = `var require = (id) => {
  const builtin = process.getBuiltinModule(String(id));
  if (builtin === undefined) {
    const error = new Error(\`Cannot find module '\${id}'\`);
    error.code = "MODULE_NOT_FOUND";
    throw error;
  }
  return builtin;
};`;

type Esbuild = { build: (o: Record<string, unknown>) => Promise<unknown> };
let bundler: Esbuild | undefined;
async function esbuildOf(): Promise<Esbuild> {
  if (bundler) return bundler;
  const p = join(ROOT, "node_modules", "esbuild", "lib", "main.js");
  if (!existsSync(p)) throw new Error(`esbuild is not installed at ${p}`);
  bundler = (await import(p)) as Esbuild;
  return bundler;
}

async function bundleWorker(dir: string, main: string) {
  const esbuild = await esbuildOf();
  try {
    await esbuild.build({
      entryPoints: [main],
      absWorkingDir: dir,
      outfile: join(dir, "worker.js"),
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2024",
      conditions: ["workerd", "worker", "browser"],
      logLevel: "silent",
      external: ["node:*", "cloudflare:*", "workerd:*", ...NODE_BUILTINS, ...NODE_BUILTINS.map((b) => `node:${b}`)],
      loader: { ".wasm": "copy", ".txt": "text", ".html": "text", ".sql": "text", ".bin": "binary" },
      banner: { js: REQUIRE_BRIDGE },
    });
  } catch (error) {
    const e = error as { errors?: { text: string; location?: { file?: string; line?: number } }[]; message: string };
    const detail = e.errors?.map((x) => `${x.location?.file ?? ""}:${x.location?.line ?? ""} ${x.text}`).join("; ") ?? e.message;
    throw new Error(`esbuild: ${detail.slice(0, 800)}`);
  }
}

// --- one app ---------------------------------------------------------------------------------------------
async function prepare(app: SurveyApp): Promise<string[]> {
  const dir = appDir(ROOT, app);
  const log: string[] =
    app.group === "cf-examples"
      ? prepareCfExamples(app)
      : app.group === "templates"
        ? prepareTemplate(app)
        : prepareHeavy(app);

  writeJson(join(dir, "PIN.json"), { group: app.group, name: app.name, source: app.source });
  writeJson(join(dir, "survey.json"), {
    name: app.name,
    boot: app.boot,
    request: app.request,
    ...(app.ws ? { ws: app.ws } : {}),
    note: `${app.note} Prepared on the box from ${app.source.kind === "repo" ? `${app.source.repo}@${app.source.sha.slice(0, 12)}` : app.source.local}.`,
  });

  const cfg = readConfig(dir, "wrangler.jsonc");
  if (!cfg) throw new Error("no wrangler.jsonc after prep");
  const stanza = workerdStanza(app, cfg.data);
  if (stanza) writeFileSync(join(dir, "workerd.capnp"), `${stanza}\n`);
  else rmSync(join(dir, "workerd.capnp"), { force: true });

  if (!cfg.data.main) throw new Error("no main: an assets-only app has no worker to bundle");
  await bundleWorker(dir, cfg.data.main);
  log.push(`worker.js ${(readFileSync(join(dir, "worker.js")).length / 1024).toFixed(0)} KiB`);

  const b = sh(`sproutboat build --standalone --emit-only`, dir);
  if (b.code || !existsSync(generatedPath(dir))) throw new Error(`sproutboat build: ${b.out.slice(-800)}`);
  log.push(`sprout.generated.js ${(readFileSync(generatedPath(dir)).length / 1024).toFixed(0)} KiB`);
  return log;
}

// --- the shared dependency tree the cf-examples and heavy apps resolve through -----------------------------
function ensureDeps() {
  const pkg = join(ROOT, "package.json");
  const wanted = {
    name: "survey-apps",
    private: true,
    type: "module",
    dependencies: {
      hono: "^4.9.7",
      react: "^19.2.0",
      "react-dom": "^19.2.0",
      preact: "^10.27.2",
      "preact-render-to-string": "^6.6.3",
      cookie: "^1.0.2",
      "@streamparser/json-whatwg": "^0.0.20",
      openai: "^4.104.0",
    },
    devDependencies: { esbuild: ESBUILD },
  };
  const text = `${JSON.stringify(wanted, null, 2)}\n`;
  const changed = !existsSync(pkg) || readFileSync(pkg, "utf8") !== text;
  if (changed) writeFileSync(pkg, text);
  if (changed || !existsSync(join(ROOT, "node_modules", "esbuild"))) {
    const r = sh("bun install --ignore-scripts", ROOT);
    if (r.code) throw new Error(`bun install (shared deps): ${r.out.slice(-800)}`);
    console.log(`shared deps installed in ${ROOT} (${r.ms}ms)`);
  }
}

// --- main -------------------------------------------------------------------------------------------------
async function main() {
  const bad = validateManifest();
  if (bad.length) throw new Error(`manifest is invalid:\n${bad.join("\n")}`);
  let apps = selectApps({ groups: GROUPS.length ? GROUPS : undefined, includeRefused: args.includes("--include-refused") });
  if (ONLY.length) apps = apps.filter((a) => ONLY.includes(a.name));
  if (!apps.length) throw new Error("no apps selected");
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(CACHE, { recursive: true });
  ensureDeps();
  for (const g of new Set(apps.map((a) => a.group))) mkdirSync(join(ROOT, g), { recursive: true });

  const todo = FORCE ? apps : apps.filter((a) => verifyPrepared(a, appDir(ROOT, a)).length > 0);
  console.log(`${apps.length} selected, ${todo.length} to prepare (${apps.length - todo.length} already match their pins), ${JOBS} jobs`);
  console.log(`sources: cloudflare-docs@${SURVEY_PINS.cfExamples.sha.slice(0, 12)}, templates at the survey's pins`);

  const logs = join(ROOT, "prep", "logs");
  mkdirSync(logs, { recursive: true });
  const results: { name: string; group: SurveyGroup; ok: boolean; detail: string }[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(JOBS, todo.length) }, async () => {
      while (next < todo.length) {
        const app = todo[next++]!;
        const at = `${app.group}/${app.name}`;
        try {
          const log = await prepare(app);
          writeFileSync(join(logs, `${app.group}-${app.name}.log`), `${log.join("\n")}\n`);
          results.push({ name: app.name, group: app.group, ok: true, detail: log.at(-1) ?? "" });
          console.log(`${at.padEnd(42)} ok    ${log.at(-1) ?? ""}`);
        } catch (error) {
          const detail = String(error instanceof Error ? error.message : error).slice(0, 600);
          writeFileSync(join(logs, `${app.group}-${app.name}.log`), `${detail}\n`);
          results.push({ name: app.name, group: app.group, ok: false, detail });
          console.log(`${at.padEnd(42)} FAIL  ${detail.slice(0, 200)}`);
        }
      }
    }),
  );
  writeJson(join(ROOT, "prep", "prep-summary.json"), { root: ROOT, at: new Date().toISOString(), results });

  const failed = results.filter((r) => !r.ok);
  console.log(`${results.filter((r) => r.ok).length}/${todo.length} prepared; ${failed.length} failed, ${apps.length - todo.length} were already current`);
  if (failed.length) {
    console.error(`failed:\n${failed.map((r) => `${r.group}/${r.name}: ${r.detail.slice(0, 200)}`).join("\n")}`);
    if (!ALLOW_FAILURES) process.exitCode = 1;
  }
}

if (import.meta.main) await main();
