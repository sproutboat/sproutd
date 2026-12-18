// finalize.ts on synthetic timing rows and a throwaway result directory: merge remote and stage rows without duplicates,
// and write a checksum manifest that verifies with sha256sum (run.json, finished.json, every *.jsonl and, with --all-files,
// the evidence logs).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checksumFileNames, finalizeDir, mergeTimings, timingKey, writeChecksums } from "../finalize.ts";
import { sha256File } from "../schema.ts";

const remote = { schemaVersion: 2, phase: "remote", step: "build-base", startedAt: "2026-12-18T10:00:00.000Z", finishedAt: "2026-12-18T10:01:00.000Z", durationMs: 60000, exitCode: 0 };
const stage = { schemaVersion: 2, phase: "stage", stage: "sizes", startedAt: "2026-12-18T10:30:00.000Z", finishedAt: "2026-12-18T10:30:01.000Z", durationMs: 1000 };

describe("timings merge", () => {
  test("keeps remote steps before stages sorted by start time and drops an exact duplicate", () => {
    const merged = mergeTimings([stage, { ...stage }], [remote, { ...remote }]);
    expect(merged.map(timingKey)).toEqual([timingKey(remote), timingKey(stage)]);
    expect(merged.find((r) => r.phase === "remote")?.step).toBe("build-base");
    expect(merged.find((r) => r.phase === "stage")?.stage).toBe("sizes");
  });
});

describe("finalizeDir checksums and timings", () => {
  test("merges shared remote timings and writes SHA256SUMS over manifests, raw rows and evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-finalize-"));
    const remoteFile = join(mkdtempSync(join(tmpdir(), "bench-remote-timings-")), "remote-timings.jsonl");
    writeFileSync(remoteFile, JSON.stringify(remote) + "\n");
    writeFileSync(join(dir, "run.json"), "{}\n");
    writeFileSync(join(dir, "finished.json"), "{}\n");
    writeFileSync(join(dir, "load.jsonl"), JSON.stringify({ schema: 2, kind: "load" }) + "\n");
    writeFileSync(join(dir, "timings.jsonl"), JSON.stringify(stage) + "\n");
    writeFileSync(join(dir, "run.log"), "log\n");
    writeFileSync(join(dir, "build.json"), "{}\n");

    finalizeDir(dir, { remoteTimings: remoteFile, allFiles: true });

    const timings = readFileSync(join(dir, "timings.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(timings.map((r) => r.phase)).toEqual(["remote", "stage"]);
    expect(checksumFileNames(dir, true)).toEqual(["build.json", "finished.json", "load.jsonl", "run.json", "run.log", "timings.jsonl"]);
    const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8").trim().split("\n");
    expect(sums).toContain(`${sha256File(join(dir, "run.log"))}  run.log`);
    expect(sums.every((line) => {
      const [hash, name] = line.split("  ");
      return sha256File(join(dir, name!)) === hash;
    })).toBe(true);

    // A second finalize with the same remote rows does not duplicate timing rows or lose the checksum validity.
    finalizeDir(dir, { remoteTimings: remoteFile, allFiles: true });
    const again = readFileSync(join(dir, "timings.jsonl"), "utf8").trim().split("\n");
    expect(again.length).toBe(2);
  });

  test("without --all-files the checksum manifest covers only run.json, finished.json and *.jsonl", () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-finalize-"));
    writeFileSync(join(dir, "run.json"), "{}\n");
    writeFileSync(join(dir, "load.jsonl"), "");
    writeFileSync(join(dir, "run.log"), "log\n");
    writeChecksums(dir, false);
    expect(readFileSync(join(dir, "SHA256SUMS"), "utf8")).not.toContain("run.log");
    expect(checksumFileNames(dir, false)).toEqual(["load.jsonl", "run.json"]);
  });
});
