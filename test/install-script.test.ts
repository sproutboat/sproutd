/**
 * scripts/install.sh, the installer that sproutboat.com serves at /sproutd/install.sh. These tests run it with no network and
 * no root: they cover the checks that happen before anything is downloaded. The download, checksum and unpack path was
 * run by hand against a release served from a local web server (tamper, --prefix and re-run cases included).
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../scripts/install.sh");

/** Run the installer with a fake `uname` (so the tests behave the same on macOS and Linux) and a clean HOME. */
function run(env: Record<string, string>, args: string[] = [], arch = "x86_64", tools: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sproutd-install-test-"));
  const shim = join(dir, "shim");
  mkdirSync(shim);
  writeFileSync(join(shim, "uname"), `#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo ${arch};; *) echo Linux;; esac\n`);
  chmodSync(join(shim, "uname"), 0o755);
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(shim, name), body);
    chmodSync(join(shim, name), 0o755);
  }
  const p = Bun.spawnSync(["/bin/sh", script, ...args], {
    // PATH_EXTRA (a test's own tools dir) replaces the system PATH, so a tool can be left out.
    env: { HOME: join(dir, "home"), TMPDIR: dir, ...env, PATH: `${shim}:${env.PATH_EXTRA ?? process.env.PATH}` },
    stderr: "pipe",
    stdout: "pipe",
  });
  return { code: p.exitCode, err: p.stderr.toString(), home: join(dir, "home") };
}

test("refuses a platform other than Linux x86-64", () => {
  const r = run({}, [], "aarch64");
  expect(r.code).toBe(1);
  expect(r.err).toContain("Linux x86-64 only");
});

test("refuses a version that is not YYYY.MM.DD or YYYY.MM.DD.N, before any URL is built", () => {
  for (const v of ["../../etc", "2026.12", "v2026.12.10", "abc", "2026.12.10.0", "2026.12.10.01", "2026.12.10.x", "2026.12.10.1x", "2026.12.10.1.2"]) {
    const r = run({ SPROUTD_VERSION: v });
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not a sproutd version");
  }
});

test("accepts a release candidate (-rc.K) and goes on to the download", () => {
  for (const v of ["2026.12.10-rc.1", "2026.12.10.2-rc.12", "2026.12.10.1-rc.100"]) {
    const r = run({ SPROUTD_VERSION: v, SPROUTD_DOWNLOAD_BASE: "https://127.0.0.1:1/x" });
    expect(r.err).not.toContain("is not a sproutd version");
  }
});

test("refuses -rc.0, -rc.01, -rc, -RC.1, -rc.1.2, -beta.1 and a second suffix, before any URL is built", () => {
  for (const v of ["2026.12.10-rc.0", "2026.12.10-rc.01", "2026.12.10-rc", "2026.12.10-rc.", "2026.12.10-RC.1", "2026.12.10-rc.1.2", "2026.12.10-beta.1", "2026.12.10-rc.1-rc.2", "2026.12.10.0-rc.1", "-rc.1", "v2026.12.10-rc.1"]) {
    const r = run({ SPROUTD_VERSION: v });
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not a sproutd version");
  }
});

test("latest never installs a release candidate", () => {
  // A fake curl that answers the latest-release lookup with a candidate: the installer refuses it before any download.
  const r = run({ SPROUTD_VERSION: "latest" }, [], "x86_64", {
    curl: '#!/bin/sh\necho \'{"tag_name": "v2026.12.10-rc.1"}\'\n',
  });
  expect(r.code).toBe(1);
  expect(r.err).toContain("a release candidate");
});

test("refuses a plain http download URL unless the test hatch is set with a custom base", () => {
  const r = run({ SPROUTD_DOWNLOAD_BASE: "http://127.0.0.1:1/x" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("https only");
  const f = run({ SPROUTD_DOWNLOAD_BASE: "ftp://example.com/x" });
  expect(f.code).toBe(1);
  expect(f.err).toContain("must start with https://");
});

test("refuses a relative --prefix and an unknown option", () => {
  expect(run({}, ["--prefix", "rel"]).err).toContain("absolute");
  expect(run({}, ["--bogus"]).err).toContain("unknown option");
});

test("a refused run creates nothing under HOME", () => {
  const r = run({ SPROUTD_VERSION: "nope" });
  expect(r.code).toBe(1);
  expect(Bun.spawnSync(["test", "-e", r.home]).exitCode).toBe(1);
});

test("refuses a musl system (Alpine) or one without the glibc loader, before anything is downloaded", () => {
  // A fake ldd that answers as musl's does; on a host without /lib64/ld-linux-x86-64.so.2 the loader check refuses first.
  const r = run({ SPROUTD_VERSION: "2026.12.10", SPROUTD_DOWNLOAD_BASE: "https://127.0.0.1:1/x" }, [], "x86_64", {
    ldd: "#!/bin/sh\necho 'musl libc (x86_64)' >&2\nexit 1\n",
  });
  expect(r.code).toBe(1);
  expect(r.err).toContain("needs glibc Linux x86-64");
  expect(r.err).toContain("NixOS without nix-ld");
  expect(r.err).not.toContain("could not download");
  expect(Bun.spawnSync(["test", "-e", r.home]).exitCode).toBe(1);
});

test("accepts a later release of the same day (YYYY.MM.DD.N) and goes on to the download", () => {
  for (const v of ["2026.12.10.1", "2026.12.10.12", "2026.12.10.100", "2026.12.10.1000"]) {
    const r = run({ SPROUTD_VERSION: v, SPROUTD_DOWNLOAD_BASE: "https://127.0.0.1:1/x" });
    expect(r.err).not.toContain("is not a sproutd version");
  }
});

test("--no-bun is an option (serve-only), and a plain http Bun mirror is refused like the release one", () => {
  expect(run({}, ["--no-bun", "--help"]).code).toBe(0);
  const r = run({ SPROUTD_BUN_DOWNLOAD_BASE: "http://127.0.0.1:1/bun" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("https only");
});

/** A PATH with only the tools the installer checks first (curl, tar, tr, sed) and the uname shim: no unzip, no busybox. */
function bareTools() {
  const dir = mkdtempSync(join(tmpdir(), "sproutd-install-bare-"));
  for (const t of ["curl", "tar", "tr", "sed"]) {
    const at = Bun.which(t);
    if (at) symlinkSync(at, join(dir, t));
  }
  return dir;
}

test("no unzip: one line with the distro's install command, before anything is downloaded or created", () => {
  const cases: [string, string][] = [
    ["ID=ubuntu\nID_LIKE=debian\n", "sudo apt install unzip"],
    ['ID="rocky"\nID_LIKE="rhel centos fedora"\n', "sudo dnf install unzip"],
    ["ID=arch\n", "sudo pacman -S unzip"],
    ['ID="opensuse-leap"\nID_LIKE="suse opensuse"\n', "sudo zypper install unzip"],
    ["ID=gentoo\n", "install unzip with your package manager"],
  ];
  for (const [osRelease, hint] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "sproutd-install-os-"));
    writeFileSync(join(dir, "os-release"), osRelease);
    const r = run({ SPROUTD_OS_RELEASE: join(dir, "os-release"), PATH_EXTRA: bareTools() });
    expect([osRelease, r.code]).toEqual([osRelease, 1]);
    expect(r.err).toContain("unzip is required");
    expect(r.err).toContain(hint);
    expect(r.err).toContain("--no-bun");
    expect(r.err).not.toContain("Downloading");
    expect(Bun.spawnSync(["test", "-e", r.home]).exitCode).toBe(1);
  }
});

test("--no-bun does not need unzip", () => {
  const r = run({ PATH_EXTRA: bareTools() }, ["--no-bun"]);
  expect(r.err).not.toContain("unzip");
});
