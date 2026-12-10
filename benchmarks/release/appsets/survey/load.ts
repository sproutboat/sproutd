// Loader for the memsurvey app set: validate the manifest, select the apps a release stage may measure, and turn a
// prepared tree into (a) scan specs for the sproutd compile and (b) the request table `bench.ts` needs for workerd.
//
//   bun load.ts --print [--groups cf-examples,templates] [--include-refused]
//   bun load.ts --apps DIR --out specs.json [--requests requests.json] [--groups ...] [--include-refused]
//   bun load.ts --apps DIR --verify
//
// The prepared tree is the survey's apps layout, one directory per app:
//
//   <DIR>/<group>/<name>/PIN.json              { group, name, source } written by whatever fetched the source
//   <DIR>/<group>/<name>/wrangler.jsonc        the app's config as the survey translated it (stubs, dummy ids)
//   <DIR>/<group>/<name>/survey.json           the survey's request record; its name and request must match the manifest
//   <DIR>/<group>/<name>/worker.js             the app bundled to one ES module for workerd
//   <DIR>/<group>/<name>/.sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js
//   <DIR>/payload/{item,users,png,bigjson}.bin the request bodies, written by this loader
//
// Nothing here fetches or compiles: fetching at the pinned commits and building the standalone source is the
// prepared-tree step (see README.md). This module only accepts a tree that proves where it came from.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { APPS, GROUPS, SURVEY_PINS, type SurveyApp, type SurveyGroup, type SurveyRequest } from "./apps.ts";
import { BODY_FILES, bodyBytes, bodyFile } from "./payloads.ts";

export type PreparedApp = { app: SurveyApp; dir: string; worker: string; generated: string };
export type RequestRow = {
  index: number;
  id: number;
  family: string;
  group: SurveyGroup;
  name: string;
  boot: string;
  request: SurveyRequest;
  ws?: SurveyApp["ws"];
  secrets: Record<string, string>;
  worker: string;
  generated: string;
};
export type RequestsFile = { survey: true; appsRoot: string; pins: typeof SURVEY_PINS; apps: RequestRow[] };

const DUMMY_SECRET = /(dummy|survey)/i;
const SHA = /^[0-9a-f]{40}$/;
const familyOf = (a: SurveyApp) => `survey-${a.group}-${a.name}`;

/** Structural checks that do not need a prepared tree. Returns the problems; empty means the manifest is sound. */
export function validateManifest(apps: SurveyApp[] = APPS): string[] {
  const bad: string[] = [];
  const ids = new Set<number>(), names = new Set<string>();
  for (const a of apps) {
    const at = `${a.group}/${a.name}`;
    if (!GROUPS.includes(a.group)) bad.push(`${at}: unknown group`);
    if (!Number.isInteger(a.id) || a.id < 800_000 || a.id >= 900_000) bad.push(`${at}: id ${a.id} is outside the survey range`);
    if (ids.has(a.id)) bad.push(`${at}: duplicate id ${a.id}`);
    if (names.has(at)) bad.push(`${at}: duplicate name`);
    ids.add(a.id);
    names.add(at);
    if (a.source.kind === "repo") {
      if (!SHA.test(a.source.sha)) bad.push(`${at}: sha ${a.source.sha} is not a full 40-hex commit`);
      if (!a.source.repo.includes("/")) bad.push(`${at}: repo ${a.source.repo} is not owner/name`);
      if (a.source.repo === "cloudflare/cloudflare-docs" && a.public !== true) bad.push(`${at}: the docs examples are public`);
    } else if (!a.source.local) bad.push(`${at}: local source has no path`);
    if (a.public && a.source.kind !== "repo") bad.push(`${at}: a public app needs a repository pin`);
    if (a.boot && !a.boot.startsWith("/")) bad.push(`${at}: boot ${a.boot} is not a path`);
    if (a.request.path && !a.request.path.startsWith("/")) bad.push(`${at}: request path ${a.request.path} is not a path`);
    if (!["GET", "POST"].includes(a.request.method)) bad.push(`${at}: method ${a.request.method}`);
    if (a.request.body && !(BODY_FILES as readonly string[]).includes(a.request.body)) bad.push(`${at}: unknown body ${a.request.body}`);
    if (a.request.method === "GET" && a.request.body) bad.push(`${at}: a GET carries a body`);
    for (const [k, v] of Object.entries(a.secrets)) {
      if (!DUMMY_SECRET.test(v)) bad.push(`${at}: secret ${k} is not a marked dummy value`);
    }
    if (a.status === "ok" && (a.engines.includes("sproutd") === false || a.engines.includes("workerd") === false))
      bad.push(`${at}: an ok app must be measured on both engines`);
  }
  if (!apps.some((a) => a.group === "cf-examples")) bad.push("no cf-examples apps");
  if (!apps.some((a) => a.group === "templates")) bad.push("no templates apps");
  return bad;
}

/** The apps a stage may use: ok only by default; `includeRefused` adds the ones kept for their reason. */
export function selectApps(o: { groups?: SurveyGroup[]; includeRefused?: boolean; apps?: SurveyApp[] } = {}): SurveyApp[] {
  const groups = o.groups ?? [...GROUPS];
  const apps = (o.apps ?? APPS).filter((a) => groups.includes(a.group));
  return o.includeRefused ? apps : apps.filter((a) => a.status === "ok");
}

export const isBothEngines = (a: SurveyApp) => a.engines.includes("sproutd") && a.engines.includes("workerd");

export const appDir = (root: string, a: SurveyApp) => join(root, a.group, a.name);
export const generatedPath = (dir: string) =>
  join(dir, ".sproutboat", "porffor-units", "linux-x86_64-embedded-release", "sprout.generated.js");

type Pin = { group: string; name: string; source: SurveyApp["source"] };

/** Check one prepared app directory against its manifest entry. Returns the problems; empty means it will compile. */
export function verifyPrepared(app: SurveyApp, dir: string): string[] {
  const at = `${app.group}/${app.name}`;
  const bad: string[] = [];
  const pinFile = join(dir, "PIN.json");
  if (!existsSync(pinFile)) bad.push(`${at}: no PIN.json`);
  else {
    let pin: Pin | undefined;
    try {
      pin = JSON.parse(readFileSync(pinFile, "utf8")) as Pin;
    } catch {
      bad.push(`${at}: PIN.json is not JSON`);
    }
    if (pin) {
      if (pin.group !== app.group || pin.name !== app.name) bad.push(`${at}: PIN.json names ${pin.group}/${pin.name}`);
      if (JSON.stringify(pin.source) !== JSON.stringify(app.source)) bad.push(`${at}: PIN.json source does not match the manifest pin`);
    }
  }
  const surveyFile = join(dir, "survey.json");
  if (!existsSync(surveyFile)) bad.push(`${at}: no survey.json`);
  else {
    try {
      const s = JSON.parse(readFileSync(surveyFile, "utf8")) as { name?: string; request?: SurveyRequest; boot?: string };
      if (s.name !== app.name) bad.push(`${at}: survey.json is for ${s.name}`);
      if (s.request && (s.request.method !== app.request.method || s.request.path !== app.request.path))
        bad.push(`${at}: survey.json request ${s.request.method} ${s.request.path} is not ${app.request.method} ${app.request.path}`);
      if (s.boot && app.boot && s.boot !== app.boot) bad.push(`${at}: survey.json boot ${s.boot} is not ${app.boot}`);
    } catch {
      bad.push(`${at}: survey.json is not JSON`);
    }
  }
  if (!existsSync(join(dir, "wrangler.jsonc"))) bad.push(`${at}: no wrangler.jsonc`);
  if (!existsSync(join(dir, "worker.js"))) bad.push(`${at}: no worker.js (the bundled ES module workerd runs)`);
  if (!existsSync(generatedPath(dir))) bad.push(`${at}: no sprout.generated.js (run \`sproutboat build --standalone\` in the app)`);
  return bad;
}

/** Resolve and verify the apps to run. Throws with every problem, so a run never starts on a half-prepared tree. */
export function prepareTree(root: string, apps: SurveyApp[]): PreparedApp[] {
  const prepared: PreparedApp[] = [];
  const bad: string[] = [];
  for (const app of apps) {
    const dir = appDir(root, app);
    if (!existsSync(dir)) {
      bad.push(`${app.group}/${app.name}: no prepared directory ${dir}`);
      continue;
    }
    bad.push(...verifyPrepared(app, dir));
    prepared.push({ app, dir, worker: join(dir, "worker.js"), generated: generatedPath(dir) });
  }
  if (bad.length) throw new Error(`prepared tree is not usable (${bad.length} problems):\n${bad.slice(0, 40).join("\n")}`);
  return prepared;
}

/** The scan specs for `build/a21/scan-dynamic-compatibility.ts`. `generated` is the standalone build's source. */
export function buildSpecs(prepared: PreparedApp[]) {
  return prepared.map(({ app, generated }) => ({ id: app.id, family: familyOf(app), generated, firstParty: app.group !== "cf-examples" }));
}

/** The request table `bench.ts prepare` copies next to the payload (paths relative to the apps root). */
export function buildRequests(prepared: PreparedApp[], root: string): RequestsFile {
  return {
    survey: true,
    appsRoot: root,
    pins: SURVEY_PINS,
    apps: prepared.map(({ app, dir }, index) => ({
      index,
      id: app.id,
      family: familyOf(app),
      group: app.group,
      name: app.name,
      boot: app.boot,
      request: app.request,
      ...(app.ws ? { ws: app.ws } : {}),
      secrets: app.secrets,
      worker: join(dir, "worker.js").slice(root.length + 1),
      generated: generatedPath(dir).slice(root.length + 1),
    })),
  };
}

/** Write the four request bodies under <root>/payload. Idempotent: a body already on disk is kept. */
export function writePayloads(root: string): string[] {
  const dir = join(root, "payload");
  mkdirSync(dir, { recursive: true });
  return BODY_FILES.map((name) => {
    const file = join(dir, bodyFile(name));
    if (!existsSync(file)) writeFileSync(file, bodyBytes(name));
    return file;
  });
}

function print(apps: SurveyApp[]) {
  const per = Object.fromEntries(GROUPS.map((g) => [g, apps.filter((a) => a.group === g).length]));
  for (const a of apps) {
    const pin = a.source.kind === "repo" ? `${a.source.repo}@${a.source.sha.slice(0, 12)} ${a.source.path}` : `local ${a.source.local}`;
    console.log(`${a.id} ${a.group.padEnd(11)} ${a.name.padEnd(28)} ${a.request.method.padEnd(4)} ${a.request.path.padEnd(42)} ${a.status.padEnd(16)} ${pin}`);
  }
  console.log(`${apps.length} apps: ${GROUPS.map((g) => `${g} ${per[g]}`).join(", ")}; ${apps.filter(isBothEngines).length} on both engines`);
  if (!apps.length) console.log("nothing selected");
}

function main() {
  const args = process.argv.slice(2);
  const opt = (n: string, d = "") => {
    const i = args.indexOf(`--${n}`);
    return i < 0 ? d : (args[i + 1] ?? d);
  };
  const groups = opt("groups").split(",").filter(Boolean) as SurveyGroup[];
  for (const g of groups) if (!GROUPS.includes(g)) throw new Error(`unknown group ${g}`);
  const includeRefused = args.includes("--include-refused");
  const apps = selectApps({ groups: groups.length ? groups : undefined, includeRefused });
  const manifestBad = validateManifest();
  if (manifestBad.length) throw new Error(`manifest is invalid:\n${manifestBad.join("\n")}`);
  if (apps.length === 0) throw new Error("no apps selected");
  if (args.includes("--print")) print(apps);
  const root = opt("apps");
  if (!root) {
    if (!args.includes("--print")) throw new Error("usage: bun load.ts --apps DIR --out specs.json [--requests FILE] [--groups a,b] [--include-refused] | --print");
    return;
  }
  const prepared = prepareTree(resolve(root), apps);
  if (args.includes("--verify")) {
    console.log(`${prepared.length} prepared apps match their pins`);
    return;
  }
  const out = opt("out");
  if (!out) throw new Error("--out is required with --apps");
  writeFileSync(out, JSON.stringify(buildSpecs(prepared)));
  const bodies = writePayloads(resolve(root));
  const requests = opt("requests");
  if (requests) writeFileSync(requests, JSON.stringify(buildRequests(prepared, resolve(root)), null, 1));
  console.log(`${prepared.length} survey apps -> ${out}${requests ? ` and ${requests}` : ""}; ${bodies.length} bodies in ${dirname(bodies[0]!)}`);
}

if (import.meta.main) main();
