// A plan must be read-only: it may read the Hetzner project (to diff the box) and it must never start SSH, copy a tarball or
// run a delete. The stack's deploy-time work lives in an Action for exactly this reason, and the action body writes
// BENCH_TEST_MARKER as its first statement, so a marker that does not exist after a plan is proof the body did not run.
//
// The preload replaces fetch with an empty Hetzner project, so this test is offline and needs no token or box.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const alchemyDir = join(import.meta.dir, "..");
const cli = join(alchemyDir, "node_modules", "alchemy", "bin", "alchemy.js");
const preload = join(import.meta.dir, "offline-hetzner.ts");

let plans = 0;

function plan(extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ds-bench-plan-"));
  const marker = join(dir, "action-ran");
  const stage = `bench-plan-${process.pid}-${++plans}`;
  const proc = Bun.spawnSync(["bun", "--preload", preload, cli, "plan", "./stack.ts", "--stage", stage, "--no-input"], {
    cwd: alchemyDir,
    env: {
      ...process.env,
      HCLOUD_TOKEN: "offline-test-token",
      BENCH_RUN_ID: "plantest",
      BENCH_TEST_MARKER: marker,
      BENCH_RESULTS_DIR: join(dir, "results"),
      BENCH_TARBALL: join(dir, "does-not-exist.tgz"),
      BENCH_DRY_RUN: "0",
      ...extraEnv,
    },
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { dir, marker, code: proc.exitCode, output: `${proc.stdout.toString()}\n${proc.stderr.toString()}` };
}

test("a plan creates the box and plans the action without running it", () => {
  if (!existsSync(cli)) throw new Error(`Alchemy is not installed at ${cli}`);
  const result = plan();
  expect(result.output).toContain("[BenchBox] create");
  expect(result.code).toBe(0);
  // The action body would have written this before its first SSH call.
  expect(existsSync(result.marker)).toBe(false);
  expect(result.output).not.toContain("waiting for cloud-init");
  expect(result.output).not.toContain("harness started");
});

test("BENCH_DRY_RUN=1 prints the plan and still runs nothing", () => {
  const result = plan({ BENCH_DRY_RUN: "1" });
  expect(result.code).toBe(0);
  expect(result.output).toContain("dry run:");
  expect(result.output).toContain('"deleteOnExit"');
  expect(existsSync(result.marker)).toBe(false);
});

test("the dry run is the plan for the arguments it was given", () => {
  // up.ts passes --type/--location through the environment; the offline plan must reflect them and the cloud-init document it
  // would send, without creating anything.
  const result = plan({ BENCH_DRY_RUN: "1", BENCH_SERVER_TYPE: "ccx43", BENCH_LOCATION: "hel1", BENCH_PROFILE: "smoke", BENCH_LIMIT: "120" });
  expect(result.code).toBe(0);
  expect(result.output).toContain('"serverType": "ccx43"');
  expect(result.output).toContain('"location": "hel1"');
  expect(result.output).toContain('"profile": "smoke"');
  expect(result.output).toContain('"stages": "all"');
  expect(result.output).not.toContain('"cloudInitBytes": 0');
  expect(existsSync(result.marker)).toBe(false);
});
