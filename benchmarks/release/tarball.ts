// The checkout a run ships: the committed tree only (`git archive HEAD`), never the working tree.
// A dirty tree is refused: an untracked credential file or a half-finished edit must not reach a rented box, and it must not
// sit in a published run either. Review 184 finding 5.
//
// `up.ts` calls `packCheckout({ root, out: tarball })` before it deploys anything and prints the summary it returns; `--plan`
// skips it, because a plan reads the project and ships no tarball. The module also runs alone:
//   bun benchmarks/release/tarball.ts --out benchmarks/release/results/<run-id>/checkout.tgz
import { mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

export type PackCheckoutOptions = {
  /** The repository root to archive. */
  root: string;
  /** Where the .tgz is written. */
  out: string;
};

export type PackedCheckout = {
  tarball: string;
  commit: string;
  /** Files in the commit (`git ls-tree -r`). This repository has no submodules, so every entry is a blob. */
  files: number;
  bytes: number;
};

export type PackRefOptions = {
  /** The repository root to archive. */
  root: string;
  /** A committed ref (release tag, branch or commit): `git rev-parse --verify <ref>^{commit}` must resolve it. */
  ref: string;
  /** Where the .tgz is written. */
  out: string;
};

const git = (root: string, args: string[]) =>
  Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });

const fail = (root: string, args: string[], what: string) => {
  const r = git(root, args);
  if (r.exitCode !== 0) throw new Error(`${what} failed in ${root}: ${r.stderr.toString().trim() || `exit ${r.exitCode}`}`);
  return r.stdout.toString();
};

/**
 * Packs the commit at HEAD into `<out>`. Refuses a dirty tree: modified, staged, deleted or untracked paths all mean the run
 * would not be reproducible from the recorded commit, and the untracked ones are exactly the files that must never ship.
 * Results, `node_modules` and Alchemy state are untracked or ignored, so the committed tree excludes them on its own.
 */
export function packCheckout({ root, out }: PackCheckoutOptions): PackedCheckout {
  const status = fail(root, ["status", "--porcelain", "--untracked-files=normal"], "git status")
    .split("\n")
    .filter((line) => line.trim() !== "");
  if (status.length > 0) {
    const untracked = fail(root, ["ls-files", "--others", "--exclude-standard"], "git ls-files")
      .split("\n")
      .filter(Boolean);
    const changed = status.length - untracked.length;
    const shown = untracked.slice(0, 15).map((f) => `  untracked: ${f}`);
    if (untracked.length > shown.length) shown.push(`  untracked: ... and ${untracked.length - shown.length} more`);
    throw new Error(
      [
        "dirty tree refused: a run ships the committed tree only (git archive HEAD), so there is nothing to pack.",
        `  ${changed} modified, staged or deleted path(s); ${untracked.length} untracked path(s) that the old packer would have sent to the box:`,
        ...shown,
        "  commit or stash them first (results, node_modules and .alchemy state stay untracked and are not needed).",
      ].join("\n"),
    );
  }

  return packCommit(root, "HEAD", out);
}

/**
 * Packs a committed ref (`git archive <ref>^{commit}`), used by the three-arm same-box path for the previous and new
 * sproutd release trees. The working tree is never read: the result is reproducible from the ref alone. An unknown or
 * non-commit ref fails before any tarball is written.
 */
export function packRef({ root, ref, out }: PackRefOptions): PackedCheckout {
  const wanted = ref.trim();
  if (!wanted) throw new Error("packRef: --ref must be a non-empty git ref");
  return packCommit(root, wanted, out);
}

function packCommit(root: string, ref: string, out: string): PackedCheckout {
  const commit = fail(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], `git rev-parse ${ref}`).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`git rev-parse ${ref} did not name a commit: ${JSON.stringify(commit)}`);
  const files = fail(root, ["ls-tree", "-r", "--name-only", "-z", commit], `git ls-tree ${ref}`).split("\0").filter(Boolean).length;
  const tarball = resolve(out);
  mkdirSync(dirname(tarball), { recursive: true });
  fail(root, ["archive", "--format=tar.gz", "-o", tarball, commit], `git archive ${ref}`);
  return { tarball, commit, files, bytes: statSync(tarball).size };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (name: string) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args[i + 1];
  };
  const out = value("--out");
  const ref = value("--ref");
  if (!out) {
    console.error("usage: bun benchmarks/release/tarball.ts --out <path.tgz> [--root <repository>] [--ref <committed ref>]");
    process.exit(2);
  }
  const root = resolve(value("--root") ?? resolve(import.meta.dir, "../.."));
  try {
    const packed = ref ? packRef({ root, ref, out }) : packCheckout({ root, out });
    console.log(
      `checkout: ${packed.files} committed files, ${(packed.bytes / 1e6).toFixed(1)} MB -> ${packed.tarball} (commit ${packed.commit.slice(0, 12)})`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
