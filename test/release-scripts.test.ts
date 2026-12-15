// scripts/stage-release.sh and scripts/release-checksums.sh: what release.yml and ci.yml pack with. They need GNU coreutils (sha256sum,
// stat -c), so the tests run where those are, and jq for the checksums file. The x86-64 and aarch64 names, the layout the installer expects,
// and the refusals.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const stage = join(ROOT, "scripts/stage-release.sh");
const sums = join(ROOT, "scripts/release-checksums.sh");
const haveGnu = Bun.which("sha256sum") !== null && Bun.spawnSync(["stat", "-c", "%s", "/"]).exitCode === 0;
const gnu = haveGnu ? describe : describe.skip;
const jq = haveGnu && Bun.which("jq") !== null ? describe : describe.skip;

const scratch = () => mkdtempSync(join(tmpdir(), "sproutd-release-scripts-"));

/** A fake built generation: the four files stage-release.sh reads. */
function fakeGeneration() {
  const gen = scratch();
  const host = join(gen, "generation/native-host");
  mkdirSync(host, { recursive: true });
  for (const f of ["native-host", "module-a.so", "module-b.so", "libsprout-native.so"]) writeFileSync(join(host, f), `fake ${f}\n`);
  return gen;
}

function run(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawnSync(["sh", stage, ...args], { env: { PATH: process.env.PATH ?? "", TMPDIR: tmpdir(), ...env }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
}

const listing = (tarball: string) => Bun.spawnSync(["tar", "-tzf", tarball]).stdout.toString().trim().split("\n").sort();

gnu("scripts/stage-release.sh", () => {
  test("x86-64: sproutd-VERSION-linux-x64.tar.gz, one flat directory of the same name, and its checksum", () => {
    const out = scratch();
    const r = run([fakeGeneration(), "2026.12.15", out]);
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(r.out).toBe(join(out, "sproutd-2026.12.15-linux-x64.tar.gz"));
    const d = "sproutd-2026.12.15-linux-x64";
    expect(listing(r.out)).toEqual(
      [`${d}/`, `${d}/LICENSE`, `${d}/NOTICE`, `${d}/THIRD-PARTY.md`, `${d}/VERSION`, `${d}/bin/`, `${d}/bin/sproutd`, `${d}/libsprout-native.so`, `${d}/module-a.so`, `${d}/module-b.so`, `${d}/native-host`, `${d}/sproutd`].sort(),
    );
    const sha = Bun.spawnSync(["sha256sum", "-c", "sproutd-2026.12.15-linux-x64.tar.gz.sha256"], { cwd: out });
    expect(sha.exitCode).toBe(0);
    expect(readdirSync(out).sort()).toEqual(["sproutd-2026.12.15-linux-x64.tar.gz", "sproutd-2026.12.15-linux-x64.tar.gz.sha256"]);
  });

  test("the version is inside, the daemon answers to sproutd, bin/sproutd is the front command", () => {
    const out = scratch();
    const r = run([fakeGeneration(), "2026.12.15.2-rc.3", out]);
    expect(r.code).toBe(0);
    const un = scratch();
    expect(Bun.spawnSync(["tar", "-xzf", r.out, "-C", un]).exitCode).toBe(0);
    const d = join(un, "sproutd-2026.12.15.2-rc.3-linux-x64");
    expect(readFileSync(join(d, "VERSION"), "utf8")).toBe("2026.12.15.2-rc.3\n");
    expect(Bun.spawnSync(["readlink", join(d, "sproutd")]).stdout.toString().trim()).toBe("native-host");
    expect(readFileSync(join(d, "bin/sproutd"), "utf8")).toBe(readFileSync(join(ROOT, "scripts/sproutd"), "utf8"));
    expect(Bun.spawnSync(["test", "-x", join(d, "bin/sproutd")]).exitCode).toBe(0);
  });

  test("aarch64: SPROUTD_TARGET picks sproutd-VERSION-linux-arm64.tar.gz", () => {
    const out = scratch();
    const r = run([fakeGeneration(), "2026.12.15", out], { SPROUTD_TARGET: "aarch64-linux-gnu.2.31" });
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(r.out).toBe(join(out, "sproutd-2026.12.15-linux-arm64.tar.gz"));
    expect(existsSync(`${r.out}.sha256`)).toBe(true);
    expect(listing(r.out)).toContain("sproutd-2026.12.15-linux-arm64/native-host");
  });

  test("refuses a version that is not a date version, a target it does not know, and a generation that is not built", () => {
    for (const v of ["2026.12", "v2026.12.15", "2026.12.15-rc.0", "2026.12.15-rc.01", "../x", "2026.12.15.0"]) {
      const r = run([fakeGeneration(), v, scratch()]);
      expect([v, r.code]).toEqual([v, 2]);
      expect(r.err).toContain("is not a date version");
    }
    const t = run([fakeGeneration(), "2026.12.15", scratch()], { SPROUTD_TARGET: "riscv64-linux-gnu" });
    expect(t.code).toBe(2);
    expect(t.err).toContain("SPROUTD_TARGET");
    const empty = scratch();
    mkdirSync(join(empty, "generation/native-host"), { recursive: true });
    writeFileSync(join(empty, "generation/native-host/native-host"), "x");
    const m = run([empty, "2026.12.15", scratch()]);
    expect(m.code).toBe(1);
    expect(m.err).toContain("module-a.so is missing");
    expect(run([]).code).toBe(2);
  });
});

jq("scripts/release-checksums.sh", () => {
  test("lists every sproutd tarball in the directory, with its SHA-256 and size, for both architectures", () => {
    const dist = scratch();
    const names = ["sproutd-2026.12.15-linux-x64.tar.gz", "sproutd-kit-2026.12.15.tar.gz", "sproutd-2026.12.15-linux-arm64.tar.gz", "sproutd-kit-2026.12.15-linux-arm64.tar.gz"];
    for (const n of names) writeFileSync(join(dist, n), `bytes of ${n}`);
    writeFileSync(join(dist, "sproutd-2026.12.15-linux-x64.tar.gz.sha256"), "not listed");
    const p = Bun.spawnSync(["sh", sums, dist, "2026.12.15", "v2026.12.15", "sproutboat/sproutd", "a".repeat(40)], { stdout: "pipe", stderr: "pipe" });
    expect([p.exitCode, p.stderr.toString()]).toEqual([0, ""]);
    const json = JSON.parse(p.stdout.toString());
    expect(json).toMatchObject({ schema: 1, version: "2026.12.15", tag: "v2026.12.15", repository: "sproutboat/sproutd", commit: "a".repeat(40) });
    expect(Object.keys(json.assets).sort()).toEqual([...names].sort());
    for (const n of names) {
      const want = Bun.spawnSync(["sha256sum", join(dist, n)]).stdout.toString().split(" ")[0];
      expect(json.assets[n]).toEqual({ sha256: want, size: `bytes of ${n}`.length });
    }
  });

  test("an empty directory is an error, and the installer's sed pattern finds each file's SHA-256 in the output", () => {
    const empty = scratch();
    const p = Bun.spawnSync(["sh", sums, empty, "2026.12.15", "v2026.12.15", "r", "c"], { stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toContain("no sproutd-*.tar.gz");
    const dist = scratch();
    writeFileSync(join(dist, "sproutd-kit-2026.12.15-linux-arm64.tar.gz"), "kit");
    const ok = Bun.spawnSync(["sh", sums, dist, "2026.12.15", "v2026.12.15", "r", "c"], { stdout: "pipe" });
    // scripts/install.sh strips whitespace and then matches "NAME":{"sha256":"<64 hex>" for each file it downloaded.
    const squashed = ok.stdout.toString().replace(/[ \n\r\t]/g, "");
    const sed = Bun.spawnSync(["sed", "-n", 's/.*"sproutd-kit-2026.12.15-linux-arm64.tar.gz":{"sha256":"\\([0-9a-f]\\{64\\}\\)".*/\\1/p'], { stdin: Buffer.from(squashed) });
    expect(sed.stdout.toString().trim()).toMatch(/^[0-9a-f]{64}$/);
  });
});
