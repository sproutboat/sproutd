// The checkout a run ships is the committed tree only. `packCheckout` (`tarball.ts`) archives HEAD with `git archive` and
// refuses a dirty tree, so an untracked file can never reach the box; `up.ts` is wired to it. These tests pin that wiring:
// the archive up.ts writes holds the committed files and none of the other ones, an untracked path stops the run before
// anything is packed or deployed, and the summary line is the packer's own.
//
// Offline and cheap: every test builds a throwaway git repository in a temp directory and copies the scripts `up.ts`
// imports into it, so the real checkout is never packed, no token is used and nothing reaches Hetzner (the deploy the stub
// CLI answers and the sweep run against `offline-hetzner.ts`, the same preload the plan test uses).
import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { packCheckout, packRef } from "../../tarball.ts";

const releaseDir = join(import.meta.dir, "..", "..");
const preload = join(releaseDir, "alchemy", "test", "offline-hetzner.ts");

const git = (cwd: string, args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString().trim()}`);
  return r.stdout.toString();
};

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** An empty git repository with one commit, owned by a throwaway identity so the user's config is never needed. */
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ds-bench-checkout-"));
  for (const [name, text] of Object.entries(files)) write(join(dir, name), text);
  repoInto(dir);
  return dir;
}

/** The files `tar -tzf` says are in the archive (directory entries end with `/` and are dropped), `./` normalised away. */
const entries = (tarball: string) =>
  Bun.spawnSync(["tar", "-tzf", tarball], { stdout: "pipe", stderr: "pipe" })
    .stdout.toString()
    .split("\n")
    .map((line) => line.trim().replace(/^\.\//, ""))
    .filter((line) => line !== "" && !line.endsWith("/"));

const IGNORE = ["node_modules/", "", "# local credentials: never committed, and never packed into a run's checkout", ".env*", "!.env.example", ""].join("\n");

describe("packCheckout archives the committed tree only", () => {
  test("an ignored .env file and node_modules are not in the archive", () => {
    const dir = repo({ ".gitignore": IGNORE, "README.md": "committed\n", "src/app.ts": "export {};\n" });
    // Both are on disk and both are ignored: exactly the files the old `git ls-files --others` packer could ship.
    write(join(dir, ".env"), "SECRET=1\n");
    write(join(dir, "node_modules/dep/index.js"), "module.exports = 1;\n");

    const packed = packCheckout({ root: dir, out: join(dir, "out/checkout.tgz") });

    expect(packed.files).toBe(3); // .gitignore, README.md, src/app.ts
    const names = entries(packed.tarball);
    expect(names.sort()).toEqual([".gitignore", "README.md", "src/app.ts"]);
    expect(names.some((name) => name.startsWith(".env"))).toBe(false);
    expect(names.some((name) => name.startsWith("node_modules"))).toBe(false);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("SECRET=1\n");
  });

  test("an untracked file is refused, and named, before anything is written", () => {
    const dir = repo({ ".gitignore": IGNORE, "README.md": "committed\n" });
    write(join(dir, "notes.txt"), "half-finished edit\n");

    expect(() => packCheckout({ root: dir, out: join(dir, "out/checkout.tgz") })).toThrow(/dirty tree refused/);
    expect(existsSync(join(dir, "out"))).toBe(false);
  });
});

describe("packRef archives a committed release ref only", () => {
  test("a tag archive holds that tag's tree, not the working tree or HEAD", () => {
    const dir = repo({ ".gitignore": IGNORE, "README.md": "base\n" });
    git(dir, ["tag", "v-base"]);
    write(join(dir, "README.md"), "candidate\n");
    write(join(dir, "extra.txt"), "candidate only\n");
    repoInto(dir);
    git(dir, ["tag", "v-candidate"]);
    // An ignored file on disk never enters a release archive.
    write(join(dir, ".env"), "SECRET=1\n");

    const base = packRef({ root: dir, ref: "v-base", out: join(dir, "out/base.tgz") });
    const cand = packRef({ root: dir, ref: "v-candidate", out: join(dir, "out/cand.tgz") });
    expect(base.commit).toBe(git(dir, ["rev-parse", "v-base"]).trim());
    expect(cand.commit).toBe(git(dir, ["rev-parse", "v-candidate"]).trim());
    expect(base.commit).not.toBe(cand.commit);
    expect(entries(base.tarball).sort()).toEqual([".gitignore", "README.md"]);
    expect(entries(cand.tarball).sort()).toEqual([".gitignore", "README.md", "extra.txt"]);
  });

  test("an unknown ref fails before any tarball is written", () => {
    const dir = repo({ ".gitignore": IGNORE, "README.md": "committed\n" });
    const out = join(dir, "out/missing.tgz");
    expect(() => packRef({ root: dir, ref: "no-such-tag", out })).toThrow(/git rev-parse/);
    expect(existsSync(out)).toBe(false);
  });
});

/**
 * A tree shaped like this repository: `benchmarks/release` holds the scripts `up.ts` imports, one commit, and a stub
 * `alchemy` CLI so nothing real is spawned. `up.ts` derives its root as `../..` from its own directory, so the repository
 * under test is the temp directory itself.
 */
function upTree(): string {
  const dir = mkdtempSync(join(tmpdir(), "ds-bench-uptree-"));
  const out = join(dir, "benchmarks/release");
  mkdirSync(join(out, "alchemy"), { recursive: true });
  for (const file of ["up.ts", "tarball.ts", "versions.ts", "schema.ts"]) copyFileSync(join(releaseDir, file), join(out, file));
  for (const file of ["hetzner.ts", "labels.ts", "teardown.ts"]) copyFileSync(join(releaseDir, "alchemy", file), join(out, "alchemy", file));
  // Exists, so up.ts's install check passes; exits 0 for deploy and destroy, so the run reaches its teardown.
  write(join(out, "alchemy/node_modules/alchemy/bin/alchemy.js"), "process.exit(0);\n");

  write(join(dir, ".gitignore"), IGNORE);
  repoInto(dir);
  return dir;
}

function repoInto(dir: string) {
  git(dir, ["init", "-q"]);
  git(dir, ["add", "-A"]);
  git(dir, [
    "-c",
    "user.name=bench test",
    "-c",
    "user.email=bench@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "up.ts under test",
  ]);
}

function run(dir: string, args: string[]) {
  const proc = Bun.spawnSync([process.execPath, join(dir, "benchmarks/release/up.ts"), ...args], {
    cwd: join(dir, "benchmarks/release"),
    env: {
      ...process.env,
      // Never a real project token: the stub CLI answers deploy and destroy, the sweep talks to the offline stub only.
      HCLOUD_TOKEN: "offline-test-token",
      BUN_OPTIONS: `--preload ${preload}`,
    },
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

describe("up.ts packs through the clean-tree packer", () => {
  test("the tarball holds the commit and no untracked file", () => {
    const dir = upTree();
    // On disk, ignored, never committed: an untracked credential file the old packer could have sent to the box.
    write(join(dir, ".env.local"), "SECRET=1\n");
    const results = join(dir, "results");
    const committed = git(dir, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n").filter(Boolean);

    const r = run(dir, ["--profile", "smoke", "--run-id", `s2checkout-${process.pid}`, "--results", results]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    // The summary is `packCheckout`'s: the number of entries `git ls-tree` lists, not the number of files on disk.
    expect(r.out).toContain(`checkout: ${committed.length} committed files`);
    expect(r.out).toContain(`-> ${join(results, "checkout.tgz")}`);
    // The run went on to deploy and tear down, so the tarball is the one it would have scp'd to the box.
    expect(r.out).toContain("teardown:");

    const names = entries(join(results, "checkout.tgz"));
    expect(names.sort()).toEqual(committed.sort());
    expect(names.some((name) => name.startsWith(".env"))).toBe(false);
  });

  test("an untracked path stops the run before the deploy", () => {
    const dir = upTree();
    write(join(dir, "id_ed25519"), "-----BEGIN OPENSSH PRIVATE KEY-----\n");
    const results = join(dir, "results");

    const r = run(dir, ["--profile", "smoke", "--run-id", `s2dirty-${process.pid}`, "--results", results]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("dirty tree refused");
    expect(r.err).toContain("  untracked: id_ed25519");
    // Nothing was packed and the deploy never ran: no tarball, no run line, no teardown.
    expect(existsSync(join(results, "checkout.tgz"))).toBe(false);
    expect(readdirSync(results)).toEqual([]);
    expect(r.out).not.toContain("estimate:");
    expect(r.out).not.toContain("teardown:");
  });
});

describe("up.ts three-arm same-box packing", () => {
  function twoReleaseTree(): { dir: string; baseCommit: string; candidateCommit: string } {
    const dir = upTree();
    git(dir, ["tag", "v-base"]);
    const baseCommit = git(dir, ["rev-parse", "HEAD"]).trim();
    write(join(dir, "release.txt"), "candidate release\n");
    repoInto(dir);
    git(dir, ["tag", "v-candidate"]);
    const candidateCommit = git(dir, ["rev-parse", "HEAD"]).trim();
    return { dir, baseCommit, candidateCommit };
  }

  test("packs the harness plus both release trees and records their commits", () => {
    const { dir, baseCommit, candidateCommit } = twoReleaseTree();
    const results = join(dir, "results");
    const r = run(dir, [
      "--profile",
      "smoke",
      "--run-id",
      `s3arm-${process.pid}`,
      "--results",
      results,
      "--base-ref",
      "v-base",
      "--candidate-ref",
      "v-candidate",
    ]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`base release (v-base):`);
    expect(r.out).toContain(`candidate release (v-candidate):`);
    expect(r.out).toContain("shared pinned workerd 1.20261203.1");
    expect(r.out).toContain("teardown:");
    expect(entries(join(results, "checkout-base.tgz")).includes("release.txt")).toBe(false);
    expect(entries(join(results, "checkout-candidate.tgz")).includes("release.txt")).toBe(true);
    const meta = JSON.parse(readFileSync(join(results, "three-arm.json"), "utf8"));
    expect(meta.base.commit).toBe(baseCommit);
    expect(meta.candidate.commit).toBe(candidateCommit);
    expect(meta.base.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(meta.candidate.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(results, "checkout.tgz"))).toBe(true);
  });

  test("refuses missing refs, same ref, and candidate-ref without base-ref", () => {
    const { dir } = twoReleaseTree();
    const results = join(dir, "results");
    const missing = run(dir, ["--profile", "smoke", "--run-id", `s3bad-${process.pid}`, "--results", results, "--base-ref", "no-such-tag", "--candidate-ref", "v-candidate"]);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain("does not name a commit");
    const same = run(dir, ["--profile", "smoke", "--run-id", `s3same-${process.pid}`, "--results", results, "--base-ref", "v-base", "--candidate-ref", "v-base"]);
    expect(same.code).toBe(2);
    expect(same.err).toContain("two release commits");
    const onlyCandidate = run(dir, ["--profile", "smoke", "--run-id", `s3only-${process.pid}`, "--results", results, "--candidate-ref", "v-candidate"]);
    expect(onlyCandidate.code).toBe(2);
    expect(onlyCandidate.err).toContain("--candidate-ref requires --base-ref");
    expect(existsSync(results)).toBe(false);
  });
});
