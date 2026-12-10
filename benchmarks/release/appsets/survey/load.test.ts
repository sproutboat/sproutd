// Unit tests for the survey app-set loader. No app source, no build, no network: the manifest and a synthesized
// prepared tree are enough to prove the loader's contract.
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { APPS, GROUPS, SURVEY_PINS, type SurveyApp } from "./apps.ts";
import {
  buildRequests,
  buildSpecs,
  generatedPath,
  isBothEngines,
  prepareTree,
  selectApps,
  validateManifest,
  verifyPrepared,
  writePayloads,
} from "./load.ts";

const EXPECTED: Record<string, number> = { "cf-examples": 46, templates: 26, heavy: 8 };
const ROOT = mkdtempSync(join(tmpdir(), "survey-appset-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function fakeTree(apps: SurveyApp[], where: string) {
  for (const app of apps) {
    const dir = join(where, app.group, app.name);
    mkdirSync(join(dir, ".sproutboat", "porffor-units", "linux-x86_64-embedded-release"), { recursive: true });
    writeFileSync(join(dir, "PIN.json"), JSON.stringify({ group: app.group, name: app.name, source: app.source }));
    writeFileSync(join(dir, "survey.json"), JSON.stringify({ name: app.name, boot: app.boot, request: app.request }));
    writeFileSync(join(dir, "wrangler.jsonc"), "{}\n");
    writeFileSync(join(dir, "worker.js"), "export default { fetch() { return new Response('ok'); } };\n");
    writeFileSync(generatedPath(dir), "// generated\n");
  }
}

describe("manifest", () => {
  test("is structurally valid", () => {
    expect(validateManifest()).toEqual([]);
  });

  test("has 80 of the survey's apps in three groups (its four private own apps are left out)", () => {
    expect(APPS.length).toBe(80);
    for (const [group, n] of Object.entries(EXPECTED)) expect(APPS.filter((a) => a.group === group)).toHaveLength(n);
    expect([...GROUPS]).toEqual(Object.keys(EXPECTED));
  });

  test("every app has pinned provenance, a request and a note", () => {
    for (const a of APPS) {
      if (a.source.kind === "repo") {
        expect(a.source.sha).toMatch(/^[0-9a-f]{40}$/);
        expect(a.source.repo).toContain("/");
      } else {
        expect(a.source.local).toMatch(new RegExp(`^apps/${a.name}$`));
      }
      expect(a.request.method).toMatch(/^(GET|POST)$/);
      expect(a.request.path.startsWith("/")).toBe(true);
      expect(a.note.length).toBeGreaterThan(0);
    }
  });

  test("ids are unique and clear of the corpus and bench ranges", () => {
    const ids = APPS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Math.min(...ids)).toBeGreaterThan(300_000);
    expect(Math.max(...ids)).toBeLessThan(900_000);
  });

  test("the three template repositories are pinned at the survey's commits", () => {
    for (const a of APPS.filter((x) => x.group === "templates" && x.source.kind === "repo")) {
      const pin = (SURVEY_PINS.templates as Record<string, string>)[a.source.kind === "repo" ? a.source.repo : ""];
      expect(pin).toBe(a.source.kind === "repo" ? a.source.sha : undefined);
    }
  });

  test("nothing third-party is vendored", () => {
    // The survey tree is fetched on the box at its pins; only our own heavy apps live here, under `apps/`.
    const files = readdirSync(import.meta.dir);
    expect(files.sort()).toEqual(["README.md", "apps", "apps.ts", "load.test.ts", "load.ts", "payloads.ts", "prep.ts"]);
    const heavy = new Set(APPS.filter((a) => a.source.kind === "local").map((a) => a.name));
    expect(readdirSync(join(import.meta.dir, "apps")).sort()).toEqual([...heavy].sort());
    for (const name of heavy) {
      const entries = readdirSync(join(import.meta.dir, "apps", name));
      expect(entries.every((e) => e === "src" || e === "public" || e === "wrangler.jsonc")).toBe(true);
    }
  });

  test("secrets are marked dummies and every repository pin is public", () => {
    for (const a of APPS) for (const [k, v] of Object.entries(a.secrets)) expect(v).toMatch(/dummy|survey/i);
    for (const a of APPS) if (a.source.kind === "repo") expect(a.public).toBe(true);
  });

  test("only ok apps claim both engines, and 80 have rows on both", () => {
    expect(APPS.filter(isBothEngines)).toHaveLength(80);
    for (const a of APPS.filter((x) => x.status === "ok")) expect(isBothEngines(a)).toBe(true);
  });
});

describe("selection", () => {
  test("default keeps only the apps measured on both engines", () => {
    const picked = selectApps();
    expect(picked).toHaveLength(64);
    expect(picked.every((a) => a.status === "ok")).toBe(true);
  });

  test("--include-refused adds the 18 kept with a reason", () => {
    expect(selectApps({ includeRefused: true })).toHaveLength(80);
    expect(selectApps({ includeRefused: true }).filter((a) => a.status !== "ok")).toHaveLength(16);
  });

  test("groups filter before status", () => {
    expect(selectApps({ groups: ["heavy"] })).toHaveLength(7);
    expect(selectApps({ groups: ["heavy"], includeRefused: true })).toHaveLength(8);
  });
});

describe("prepared tree", () => {
  test("a complete tree matches its pins", () => {
    const root = join(ROOT, "good");
    fakeTree(APPS, root);
    const prepared = prepareTree(root, APPS);
    expect(prepared).toHaveLength(80);
    expect(prepared[0]!.app).toBe(APPS[0]!);
  });

  test("a mismatched pin is a problem, not a warning", () => {
    const root = join(ROOT, "badpin");
    const app = APPS.find((a) => a.group === "cf-examples")!;
    fakeTree([app], root);
    const pin = join(root, app.group, app.name, "PIN.json");
    writeFileSync(pin, JSON.stringify({ group: app.group, name: app.name, source: { ...app.source, sha: "0".repeat(40) } }));
    expect(verifyPrepared(app, join(root, app.group, app.name)).join("\n")).toContain("does not match the manifest pin");
    expect(() => prepareTree(root, [app])).toThrow(/does not match the manifest pin/);
  });

  test("a missing generated source is reported with its path", () => {
    const root = join(ROOT, "nogenerated");
    const app = APPS[0]!;
    fakeTree([app], root);
    rmSync(generatedPath(join(root, app.group, app.name)));
    expect(verifyPrepared(app, join(root, app.group, app.name)).join("\n")).toContain("sprout.generated.js");
  });

  test("survey.json must describe the manifest's request", () => {
    const root = join(ROOT, "badrequest");
    const app = APPS[0]!;
    fakeTree([app], root);
    writeFileSync(join(root, app.group, app.name, "survey.json"), JSON.stringify({ name: app.name, request: { method: "GET", path: "/other" } }));
    expect(verifyPrepared(app, join(root, app.group, app.name)).join("\n")).toContain("is not GET /");
  });

  test("specs and requests keep order, ids and paths", () => {
    const root = join(ROOT, "emit");
    const apps = selectApps();
    fakeTree(apps, root);
    const prepared = prepareTree(root, apps);
    const specs = buildSpecs(prepared);
    expect(specs).toHaveLength(apps.length);
    expect(specs.map((s) => s.id)).toEqual(apps.map((a) => a.id));
    expect(new Set(specs.map((s) => s.id)).size).toBe(apps.length);
    for (const s of specs) expect(s.family.startsWith("survey-")).toBe(true);
    const requests = buildRequests(prepared, root);
    expect(requests.survey).toBe(true);
    expect(requests.apps.map((r) => r.index)).toEqual(apps.map((_, i) => i));
    expect(requests.apps.every((r) => r.worker.endsWith("worker.js"))).toBe(true);
  });

  test("payload bodies are the four survey shapes and are written once", () => {
    const root = join(ROOT, "payload");
    const files = writePayloads(root);
    expect(files).toHaveLength(4);
    const item = JSON.parse(readFileSync(join(root, "payload", "item.bin"), "utf8"));
    expect(item.name).toBe("item 1");
    const users = JSON.parse(readFileSync(join(root, "payload", "users.bin"), "utf8"));
    expect(users.users).toHaveLength(20);
    expect(readFileSync(join(root, "payload", "png.bin")).subarray(1, 4).toString()).toBe("PNG");
    expect(writePayloads(root)).toEqual(files);
  });
});
