// The closed-path part of build/prepublish-check.ts, on small scratch trees: renames, case variants, deep paths,
// out/ directories, dropped-in design notes and symlinks must all be caught, and an ordinary tree must pass.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { closedPathIssues } from "../build/prepublish-check.ts";

const roots: string[] = [];
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "sproutd-prepublish-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const ordinary = { "src/a.cpp": "int a;\n", "docs/x.md": "# x\n", "test/foo-smoke.ts": "export {};\n" };
const issuesFor = (extra: Record<string, string>, hashes?: Set<string>, paths?: Set<string>) => closedPathIssues(undefined, tree({ ...ordinary, ...extra }), hashes, paths);
const shaOf = (s: string) => createHash("sha256").update(s).digest("hex");

describe("closedPathIssues", () => {
  test("an ordinary tree passes", () => {
    expect(issuesFor({})).toEqual([]);
  });

  test("a moved file at its own path fails, in any case", () => {
    // The list holds the sha256 of each lower-cased path, so a case variant of the same path is the same hash.
    const paths = new Set([shaOf("test/some-closed-test.ts")]);
    expect(issuesFor({ "test/some-closed-test.ts": "x" }, undefined, paths).join("\n")).toContain("test/some-closed-test.ts: a file that moved");
    expect(issuesFor({ "test/Some-CLOSED-test.ts": "x" }, undefined, paths).join("\n")).toContain("a file that moved");
    expect(issuesFor({ "test/some-open-test.ts": "x" }, undefined, paths)).toEqual([]);
  });

  test("a moved file saved under another name or directory fails by its content", () => {
    const body = "closed content that is not in any other file\n";
    const hashes = new Set([createHash("sha256").update(body).digest("hex")]);
    const issues = issuesFor({ "test/fixtures/renamed-module.c": body }, hashes);
    expect(issues).toEqual(["test/fixtures/renamed-module.c: has the content of a file that moved to the Cloud repository"]);
    expect(issuesFor({ "test/fixtures/renamed-module.c": `${body}x` }, hashes)).toEqual([]);
  });

  test("benchmarks/ fails at any depth and in any case, except release/", () => {
    const deep = `benchmarks/${Array.from({ length: 12 }, (_, i) => `d${i}`).join("/")}/x.json`;
    expect(issuesFor({ [deep]: "{}" })).toHaveLength(1);
    expect(issuesFor({ "Benchmarks/foo/a.json": "{}" })).toHaveLength(1);
    expect(issuesFor({ "benchmarks/out/x.json": "{}" })).toHaveLength(1);
    expect(issuesFor({ "benchmarks/release/run.ts": "export {};\n" })).toEqual([]);
  });

  test("a directory named out or node_modules is walked below the top level", () => {
    expect(issuesFor({ "benchmarks/out/x.json": "{}" })).toHaveLength(1);
    expect(issuesFor({ "deploy/adapter-rs/out/new.rs": "fn main() {}\n" }).length).toBeGreaterThan(0);
    expect(issuesFor({ "test/node_modules/hostile-thing.c": "x" }).length).toBeGreaterThan(0);
  });

  test("only the top-level out/ and node_modules/ are skipped", () => {
    expect(issuesFor({ "out/benchmarks/x.json": "{}", "node_modules/hostile-pkg/a.js": "x" })).toEqual([]);
  });

  test("closed directories fail in any case and at any depth", () => {
    expect(issuesFor({ "deploy/Adapter-RS/src/new.rs": "x" }).length).toBeGreaterThan(0);
    expect(issuesFor({ "x/y/z/adapter-rs/a.rs": "x" }).length).toBeGreaterThan(0);
    expect(issuesFor({ "PROTOTYPE/a.txt": "x" }).length).toBeGreaterThan(0);
    expect(issuesFor({ "history/a.txt": "x" }).length).toBeGreaterThan(0);
  });

  test("closed names fail: hostile, quota, proof-native, data-helper, sandbox-hardened, red-team, reviews", () => {
    for (const rel of [
      "test/fixtures/hostile2-module.c",
      "test/HOSTILE-smoke.ts",
      "src/quota-common.h",
      "src/Quota.h",
      "test/fixtures/proof-native-thing.c",
      "test/data-helper-smoke.ts",
      "src/sandbox-hardened.h",
      "src/SANDBOX-HARDENED-v2.h",
      "docs/red-team-notes.md",
      "docs/architecture-review-x.md",
    ]) {
      expect(issuesFor({ [rel]: "x" }), rel).toHaveLength(1);
    }
  });

  test("a dropped-in numbered design note fails, a dated or word-named doc does not", () => {
    expect(issuesFor({ "docs/123-some-note.md": "# note\n" })).toHaveLength(1);
    expect(issuesFor({ "123-anything.MD": "# note\n" })).toHaveLength(1);
    expect(issuesFor({ "docs/2026-12-bindings.md": "# ok\n", "docs/bindings.md": "# ok\n" })).toEqual([]);
  });

  test("a symlink fails and is not followed", () => {
    const root = tree(ordinary);
    symlinkSync(join(root, "src/a.cpp"), join(root, "link.cpp"));
    expect(closedPathIssues(undefined, root)).toEqual(["link.cpp: a symlink (the gate does not follow them; use a file)"]);
  });

  test("--moved-json: a listed path that is present fails, and an unknown path must be added to the gate", () => {
    const root = tree({ ...ordinary, "src/pretend-moved.h": "x" });
    const list = join(root, "..", `moved-${Date.now()}.json`);
    writeFileSync(list, JSON.stringify({ files: [{ path: "src/pretend-moved.h" }] }));
    try {
      const issues = closedPathIssues(list, root).join("\n");
      expect(issues).toContain("src/pretend-moved.h: listed in MOVED.json but present");
      expect(issues).toContain("not in MOVED_PATH_SHA256");
    } finally {
      rmSync(list, { force: true });
    }
  });

  test("the repository itself passes", () => {
    expect(closedPathIssues()).toEqual([]);
  });
});
