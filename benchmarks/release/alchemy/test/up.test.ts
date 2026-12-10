// up.ts argument handling, without a box. Bad arguments must exit 2 and say what is wrong before anything is packed, spawned or
// sent to Hetzner; `--plan` must run the whole plan path offline (the same preload the Alchemy plan test uses) and reflect the
// arguments in what it would create. Nothing here needs a token, a server or the network.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const releaseDir = join(import.meta.dir, "..", "..");
const up = join(releaseDir, "up.ts");
const cli = join(releaseDir, "alchemy", "node_modules", "alchemy", "bin", "alchemy.js");
const preload = join(releaseDir, "alchemy", "test", "offline-hetzner.ts");

function run(args: string[], opts: { token?: string; offline?: boolean; env?: Record<string, string> } = {}) {
  const proc = Bun.spawnSync([process.execPath, up, ...args], {
    cwd: releaseDir,
    env: {
      ...process.env,
      // An empty token rather than an inherited one: these tests must never see a real project token.
      HCLOUD_TOKEN: opts.token ?? "",
      // up.ts spawns the Alchemy CLI as a child process, so the offline Hetzner stub has to be preloaded in the child: it is
      // applied to every bun it starts, which is exactly the one that would talk to the API.
      ...(opts.offline ? { BUN_OPTIONS: `--preload ${preload}` } : {}),
      ...opts.env,
    },
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

const needCli = () => {
  if (!existsSync(cli)) throw new Error(`Alchemy is not installed at ${cli}`);
};

describe("up.ts arguments", () => {
  test("an unknown profile exits 2 with the two that exist", () => {
    const r = run(["--profile", "tiny"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain('--profile must be full or smoke, not "tiny"');
  });

  test("a timeout that is not a positive number exits 2", () => {
    for (const value of ["0", "-5", "abc"]) {
      const r = run(["--profile", "smoke", "--timeout", value]);
      expect(r.code).toBe(2);
      expect(r.err).toContain("--timeout must be a positive number of minutes");
    }
  });

  test("no HCLOUD_TOKEN exits 2 before any deploy, and says what the token is for", () => {
    needCli();
    const r = run(["--profile", "smoke"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("HCLOUD_TOKEN is not set");
  });

  test("--plan runs offline and shows the arguments it was given", () => {
    needCli();
    const dir = mkdtempSync(join(tmpdir(), "ds-bench-up-"));
    const runId = `plantest-${process.pid}`;
    const r = run(["--plan", "--profile", "smoke", "--run-id", runId, "--results", join(dir, "results")], {
      token: "offline-test-token",
      offline: true,
    });
    expect(r.code).toBe(0);
    // The smoke profile's default sizes, and the selector a sweep would use, are printed from the parsed arguments.
    expect(r.out).toContain("profile smoke, limit 120, extra 0");
    expect(r.out).toContain(`labels: app=sproutd-release-bench,purpose=bench,run=${runId}`);
    // `--plan` sets BENCH_DRY_RUN=1, so the stack prints its plan instead of an action.
    expect(r.out).toContain("dry run:");
    expect(r.out).toContain('"cloudInitBytes"');
    // A plan is read-only: it wrote no results, packed no checkout and never reached the harness.
    expect(readdirSync(join(dir, "results"))).toEqual([]);
  });
});
