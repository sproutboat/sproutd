/**
 * scripts/notify-site.sh, the release workflow's dispatch to sproutboat.com. No network: the dry run prints the request, and the
 * real path runs against a fake `gh` that records what it was given. A release candidate must never be announced.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../scripts/notify-site.sh");

function run(args: string[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "notify-site-test-"));
  const shim = join(dir, "shim");
  mkdirSync(shim);
  // A fake gh: record its arguments and stdin, print nothing.
  writeFileSync(join(shim, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" > "${dir}/gh-args"\ncat > "${dir}/gh-stdin"\n`);
  chmodSync(join(shim, "gh"), 0o755);
  const p = Bun.spawnSync(["/bin/sh", script, ...args], {
    env: { PATH: `${shim}:${process.env.PATH}`, HOME: dir, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const read = (n: string) => { try { return readFileSync(join(dir, n), "utf8"); } catch { return null; } };
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), ghArgs: read("gh-args"), ghStdin: read("gh-stdin") };
}

test("dry run prints the request and needs no token and calls no gh", () => {
  const r = run(["v2026.12.15"], { NOTIFY_DRY_RUN: "1" });
  expect(r.code).toBe(0);
  expect(r.out).toContain("would POST https://api.github.com/repos/sproutboat/site/dispatches");
  expect(JSON.parse(r.out.split("\n")[1])).toEqual({
    event_type: "sproutd-release",
    client_payload: { tag: "v2026.12.15", repository: "sproutboat/sproutd" },
  });
  expect(r.ghArgs).toBeNull();
});

test("a later release the same day (.N) is a final release", () => {
  expect(run(["v2026.12.15.2"], { NOTIFY_DRY_RUN: "1" }).code).toBe(0);
});

test("a release candidate, a bad tag and an empty tag are refused, even in a dry run", () => {
  for (const tag of ["v2026.12.15-rc.1", "2026.12.15", "v2026.12.15.0", "v2026.12.15.1-rc.2", "v2026.12.15;x", '"},"x":"', ""]) {
    const r = run(tag ? [tag] : [], { NOTIFY_DRY_RUN: "1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("not a final release tag");
  }
});

test("a repository that is not owner/name is refused", () => {
  expect(run(["v2026.12.15"], { NOTIFY_DRY_RUN: "1", SITE_REPO: "a/b/c" }).code).toBe(1);
});

test("without a token the real send refuses, before gh", () => {
  const r = run(["v2026.12.15"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("GH_TOKEN is not set");
  expect(r.ghArgs).toBeNull();
});

test("the real send gives gh the payload on stdin, only to the site repository", () => {
  const r = run(["v2026.12.15"], { GH_TOKEN: "not-a-real-token" });
  expect(r.code).toBe(0);
  expect(r.ghArgs?.trim()).toBe("api -X POST repos/sproutboat/site/dispatches --input -");
  expect(JSON.parse(r.ghStdin ?? "").client_payload.tag).toBe("v2026.12.15");
  expect(r.out + r.err).not.toContain("not-a-real-token");
});
