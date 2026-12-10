// The pure parts of lib.ts: the percentile and median the summary and the load rows rely on, and `sample`'s classification of
// a scope's processes into main / fork server / workers. `sample` is exercised against a fake /proc and a fake cgroup directory,
// so this file runs on any OS; nothing here starts a server or reads the real /proc.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cpuList, formatProbeFailure, median, pct, round, sample } from "../../lib.ts";

describe("pct", () => {
  test("is a nearest-rank percentile", () => {
    const one = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(pct(one, 0.5)).toBe(50);
    expect(pct(one, 0.99)).toBe(99);
    expect(pct(one, 1)).toBe(100);
    expect(pct(one, 0)).toBe(1);
  });

  test("does not sort the caller's array in place", () => {
    const a = [3, 1, 2];
    expect(pct(a, 0.5)).toBe(2);
    expect(a).toEqual([3, 1, 2]);
  });

  test("an empty list has no percentile", () => {
    expect(Number.isNaN(pct([], 0.5))).toBe(true);
  });
});

describe("median", () => {
  test("odd and even lengths", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([7])).toBe(7);
  });

  test("an empty list has no median", () => {
    expect(Number.isNaN(median([]))).toBe(true);
  });
});

describe("round and cpuList", () => {
  test("round keeps non-finite values as they are", () => {
    expect(round(1.2345, 2)).toBe(1.23);
    expect(round(Number.NaN)).toBeNaN();
    expect(round(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
  });

  test("cpuList parses the CPU layout the pins use", () => {
    expect(cpuList("2")).toEqual([2]);
    expect(cpuList("4-7")).toEqual([4, 5, 6, 7]);
    expect(cpuList("2,6")).toEqual([2, 6]);
  });
});

/** One fake process: its smaps_rollup values in KiB and its parent. */
type Fake = Record<number, { ppid: number; anon: number; pss: number }>;

const fakeBox = (procs: Fake) => {
  const dir = mkdtempSync(join(tmpdir(), "ds-bench-sample-"));
  const proc = join(dir, "proc");
  const cg = join(dir, "cg");
  mkdirSync(cg, { recursive: true });
  writeFileSync(join(cg, "cgroup.procs"), Object.keys(procs).join("\n") + "\n");
  writeFileSync(join(cg, "memory.stat"), "anon 5242880\nfile 1048576\nkernel 0\nshmem 0\nfile_mapped 0\npagetables 0\nslab 0\nsock 0\nkernel_stack 0\n");
  writeFileSync(join(cg, "memory.current"), "10485760\n");
  writeFileSync(join(cg, "memory.peak"), "20971520\n");
  writeFileSync(join(cg, "memory.events"), "low 0\nhigh 0\nmax 0\noom 1\noom_kill 0\n");
  for (const [pid, p] of Object.entries(procs)) {
    const d = join(proc, pid);
    mkdirSync(d, { recursive: true });
    // `pid (name) S ppid pgrp ...`: lib.ts reads the second field after the closing parenthesis.
    writeFileSync(join(d, "stat"), `${pid} (bench) S ${p.ppid} ${pid} ${pid} 0 -1\n`);
    writeFileSync(
      join(d, "smaps_rollup"),
      ["Rss", "Pss", "Pss_Anon", "Pss_File", "Shared_Clean", "Shared_Dirty", "Private_Clean", "Private_Dirty", "Anonymous"]
        .map((k) => `${k}: ${k === "Anonymous" ? p.anon : k === "Pss" ? p.pss : 0} kB`)
        .join("\n") + "\n",
    );
  }
  return { proc, cg };
};

describe("formatProbeFailure", () => {
  test("names the exit code and stderr when stdout was empty", () => {
    const msg = formatProbeFailure("Go is not installed, the benchmark pins 1.22.2", {
      exit: 1,
      err: "go: cannot determine current directory: stat .: permission denied",
    });
    expect(msg).toBe(
      "Go is not installed, the benchmark pins 1.22.2 (exit 1; stderr: go: cannot determine current directory: stat .: permission denied)",
    );
  });

  test("still names the exit code when stderr is empty", () => {
    expect(formatProbeFailure("Bun is 1.0.0, the benchmark pins 1.4.4", { exit: 0, err: "" })).toBe(
      "Bun is 1.0.0, the benchmark pins 1.4.4 (exit 0)",
    );
  });
});

describe("sample", () => {
  test("sums PSS, separates the workers, and reads the cgroup counters", () => {
    // 100 is the scope's entry point (its parent is outside the scope), 200 is its fork server, 300 and 400 are workers.
    const { proc, cg } = fakeBox({
      100: { ppid: 1, anon: 0, pss: 4096 },
      200: { ppid: 100, anon: 0, pss: 2048 },
      300: { ppid: 200, anon: 1000, pss: 1024 },
      400: { ppid: 200, anon: 3000, pss: 3072 },
    });
    const s = sample(cg, undefined, proc);
    expect(s.processes).toBe(4);
    expect(s.pssMiB).toBe(10); // 10240 KiB
    expect(s.cgroupCurrentMiB).toBe(10); // 10485760 bytes
    expect(s.cgroupPeakMiB).toBe(20);
    expect(s.memoryStatMiB.anon).toBe(5);
    expect(s.memoryStatMiB.file).toBe(1);
    expect(s.memoryEvents.oom).toBe("1");
    // Only the two children of the fork server are workers, and their anonymous memory is summarised, sorted.
    expect(s.workers).toBe(2);
    expect(s.workerAnonKiB).toEqual({ median: 2000, min: 1000, max: 3000 });
  });

  test("an explicit main pid reclasses its direct children as fork servers", () => {
    const { proc, cg } = fakeBox({
      100: { ppid: 1, anon: 0, pss: 4096 },
      200: { ppid: 100, anon: 0, pss: 2048 },
      300: { ppid: 200, anon: 1000, pss: 1024 },
      400: { ppid: 200, anon: 3000, pss: 3072 },
    });
    const s = sample(cg, 200, proc);
    expect(s.processes).toBe(4);
    expect(s.workers).toBe(0);
    expect(s.workerAnonKiB).toBeUndefined();
  });

  test("a process whose smaps_rollup is gone is skipped, not fatal", () => {
    const { proc, cg } = fakeBox({ 100: { ppid: 1, anon: 0, pss: 4096 } });
    // cgroup.procs still lists a pid that exited between the read and the sample.
    writeFileSync(join(cg, "cgroup.procs"), "100\n999\n");
    const s = sample(cg, undefined, proc);
    expect(s.processes).toBe(1);
    expect(s.pssMiB).toBe(4);
  });
});
