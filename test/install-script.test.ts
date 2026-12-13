/**
 * scripts/install.sh, the installer that sproutboat.com serves at /sproutd/install.sh. These tests run it with no network and
 * no root: they cover the checks that happen before anything is downloaded. The download, checksum and unpack path was
 * run by hand against a release served from a local web server (tamper, --prefix and re-run cases included).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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
    // https_proxy points at a closed port, so a test that reaches the real GitHub by mistake fails at once instead of using the network.
    env: { HOME: join(dir, "home"), TMPDIR: dir, https_proxy: "http://127.0.0.1:9", ...env, PATH: `${shim}:${env.PATH_EXTRA ?? process.env.PATH}` },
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
  const r = run({ SPROUTD_VERSION: "2026.12.10", SPROUTD_BUN_DOWNLOAD_BASE: "http://127.0.0.1:1/bun" });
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

// ---------------------------------------------------------------------------------------------------------------------
// --service and --uninstall-service. A fake `id`, `systemctl` and `loginctl` stand in for the machine's: the refusals and the
// uninstall run anywhere; the install flow needs the glibc loader the installer checks for, so it runs on Linux only (a fake
// release is served from a local http server, with SPROUTD_ALLOW_HTTP). The real systemd run is test/install-service-vm.sh.
// ---------------------------------------------------------------------------------------------------------------------
const idShim = (uid: number) => `#!/bin/sh\ncase "$1" in -u) echo ${uid};; *) echo tester;; esac\n`;
/** A systemctl that keeps "active" as a file and logs every call; FAKE_UNIT_FAIL makes `--user show-environment` fail. */
const systemctlShim = `#!/bin/sh
echo "$*" >> "$FAKE_STATE/calls"
[ "$1" = --user ] || exit 2
shift
case "$1" in
  show-environment) [ -z "\${FAKE_NO_USER_MANAGER:-}" ] || exit 1 ;;
  start|restart) touch "$FAKE_STATE/active" ;;
  disable) rm -f "$FAKE_STATE/active" ;;
  is-active) [ -e "$FAKE_STATE/active" ] || exit 3 ;;
esac
exit 0
`;
/** A loginctl with linger as a file; enable-linger works only when FAKE_LINGER_ALLOWED is set. */
const loginctlShim = `#!/bin/sh
echo "loginctl $*" >> "$FAKE_STATE/calls"
case "$*" in
  *show-user*) echo "Linger=$(cat "$FAKE_STATE/linger" 2>/dev/null || echo no)" ;;
  *enable-linger*) [ -n "\${FAKE_LINGER_ALLOWED:-}" ] || exit 1; echo yes > "$FAKE_STATE/linger" ;;
esac
exit 0
`;
const serviceTools = { id: idShim(1000), systemctl: systemctlShim, loginctl: loginctlShim };

function fakeState(): string {
  return mkdtempSync(join(tmpdir(), "sproutd-install-state-"));
}

test("an ARM machine is told there is no ARM release yet", () => {
  for (const arch of ["aarch64", "arm64", "armv7l"]) {
    const r = run({}, ["--service"], arch);
    expect(r.code).toBe(1);
    expect(r.err).toContain("sproutd has no ARM release yet");
    expect(r.err).toContain("Linux x86-64 only");
  }
});

test("--service refuses a system without systemd, before anything is downloaded or created", () => {
  const r = run({ SPROUTD_SYSTEMD_DIR: "/nonexistent/systemd", FAKE_STATE: fakeState() }, ["--service"], "x86_64", serviceTools);
  expect(r.code).toBe(1);
  expect(r.err).toContain("needs systemd");
  expect(r.err).not.toContain("Downloading");
  expect(Bun.spawnSync(["test", "-e", r.home]).exitCode).toBe(1);
});

test("--service refuses when systemd has no user manager for this login, and says what to do", () => {
  const r = run({ SPROUTD_SYSTEMD_DIR: tmpdir(), FAKE_STATE: fakeState(), FAKE_NO_USER_MANAGER: "1" }, ["--service"], "x86_64", serviceTools);
  expect(r.code).toBe(1);
  expect(r.err).toContain("no user manager");
  expect(r.err).toContain("sudo loginctl enable-linger");
  expect(Bun.spawnSync(["test", "-e", r.home]).exitCode).toBe(1);
});

test("--service refuses to run as root", () => {
  const r = run({ SPROUTD_SYSTEMD_DIR: tmpdir(), FAKE_STATE: fakeState() }, ["--service"], "x86_64", { ...serviceTools, id: idShim(0) });
  expect(r.code).toBe(1);
  expect(r.err).toContain("not as root");
});

test("--service, --uninstall-service, --listen and --with-bun are checked against each other", () => {
  const tools = serviceTools;
  const env = { SPROUTD_SYSTEMD_DIR: tmpdir(), FAKE_STATE: fakeState() };
  expect(run(env, ["--service", "--uninstall-service"], "x86_64", tools).err).toContain("cannot be used together");
  expect(run(env, ["--listen", "8080"], "x86_64", tools).err).toContain("--listen is for --service");
  for (const bad of ["host name:80", "127.0.0.1", "127.0.0.1:", ":x", "a;b:80", "$HOME:80", "127.0.0.1:80%n"]) {
    const r = run(env, ["--service", "--listen", bad], "x86_64", tools);
    expect([bad, r.code]).toEqual([bad, 1]);
    expect(r.err).toContain("--listen takes [HOST:]PORT");
  }
  const sp = run(env, ["--service", "--prefix", "/opt/my sproutd"], "x86_64", tools);
  expect(sp.code).toBe(1);
  expect(sp.err).toContain("goes into a systemd unit");
  expect(run(env, ["--service", "--listen"], "x86_64", tools).err).toContain("--listen needs");
});

test("--service is serve-only: it does not need unzip unless --with-bun asks for the compiler", () => {
  const env = { SPROUTD_SYSTEMD_DIR: tmpdir(), FAKE_STATE: fakeState(), PATH_EXTRA: bareTools() };
  const serveOnly = run(env, ["--service"], "x86_64", serviceTools);
  expect(serveOnly.err).not.toContain("unzip");
  const withBun = run({ ...env, PATH_EXTRA: bareTools() }, ["--service", "--with-bun"], "x86_64", serviceTools);
  expect(withBun.code).toBe(1);
  expect(withBun.err).toContain("unzip is required");
});

test("--uninstall-service stops and removes the unit, keeps the apps, the state and the install, and is safe to repeat", () => {
  const state = fakeState();
  const dir = mkdtempSync(join(tmpdir(), "sproutd-install-un-"));
  const home = join(dir, "home");
  const unit = join(home, ".config/systemd/user/sproutd.service");
  mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
  writeFileSync(unit, "[Service]\n");
  const apps = join(home, ".local/share/sproutd/apps");
  mkdirSync(apps, { recursive: true });
  writeFileSync(join(apps, "keep.txt"), "x");
  const env = { SPROUTD_SYSTEMD_DIR: tmpdir(), FAKE_STATE: state, HOME: home };
  const first = run(env, ["--uninstall-service"], "x86_64", serviceTools);
  expect(first.code).toBe(0);
  expect(existsSync(unit)).toBe(false);
  expect(existsSync(join(apps, "keep.txt"))).toBe(true);
  const calls = readFileSync(join(state, "calls"), "utf8");
  expect(calls).toContain("--user disable --now sproutd.service");
  expect(calls).toContain("--user daemon-reload");
  const second = run(env, ["--uninstall-service"], "x86_64", serviceTools);
  expect(second.code).toBe(0);
  expect(existsSync(join(apps, "keep.txt"))).toBe(true);
});

// The install flow, with a fake release. Needs the glibc loader the installer insists on, so Linux only.
const flow = existsSync("/lib64/ld-linux-x86-64.so.2") ? describe : describe.skip;

/** Build a fake release for VERSION in DIR: the daemon tarball, the kit, their .sha256 files and the checksums file. */
function fakeRelease(dir: string, version: string) {
  const sums: Record<string, { sha256: string }> = {};
  const pack = (name: string, files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-fake-rel-"));
    const top = join(root, "pkg");
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(top, rel, ".."), { recursive: true });
      writeFileSync(join(top, rel), body);
      chmodSync(join(top, rel), 0o755);
    }
    Bun.spawnSync(["tar", "-czf", join(dir, name), "-C", root, "--transform", "s,^pkg,pkg,", "pkg"]);
    const sha = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
    writeFileSync(join(dir, `${name}.sha256`), `${sha}  *${name}\n`);
    sums[name] = { sha256: sha };
  };
  mkdirSync(dir, { recursive: true });
  pack(`sproutd-${version}-linux-x64.tar.gz`, { sproutd: `#!/bin/sh\necho daemon ${version}\n`, "bin/sproutd": `#!/bin/sh\necho front ${version}\n` });
  pack(`sproutd-kit-${version}.tar.gz`, { compile: "#!/bin/sh\n" });
  writeFileSync(join(dir, `sproutd-${version}-checksums.json`), JSON.stringify({ version, files: sums }));
}

flow("--service install flow (fake release, fake systemd)", () => {
  /** Serve the fake releases and /ready; count downloads. */
  function serve(root: string) {
    const hits: string[] = [];
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/ready") return new Response("ok");
        hits.push(p);
        const f = Bun.file(join(root, p));
        return f.size ? new Response(f) : new Response("no", { status: 404 });
      },
    });
    return { srv, hits };
  }

  /** A fresh machine: a HOME, a fake-systemd state dir, and the releases served locally. */
  function machine(versions: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "sproutd-install-flow-"));
    const rel = join(dir, "rel");
    for (const v of versions) fakeRelease(rel, v);
    const { srv, hits } = serve(rel);
    const state = join(dir, "fake");
    mkdirSync(state);
    const home = join(dir, "home");
    mkdirSync(home);
    const port = srv.port;
    const install = async (version: string, extra: string[] = [], env: Record<string, string> = {}) => {
      const shim = join(dir, "shim");
      mkdirSync(shim, { recursive: true });
      writeFileSync(join(shim, "uname"), `#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; *) echo Linux;; esac\n`);
      chmodSync(join(shim, "uname"), 0o755);
      for (const [n, b] of Object.entries(serviceTools)) {
        writeFileSync(join(shim, n), b);
        chmodSync(join(shim, n), 0o755);
      }
      const p = Bun.spawn(["/bin/sh", script, "--service", "--listen", `127.0.0.1:${port}`, ...extra], {
        env: {
          HOME: home, TMPDIR: dir, PATH: `${shim}:${process.env.PATH}`, FAKE_STATE: state, SPROUTD_SYSTEMD_DIR: dir,
          SPROUTD_VERSION: version, SPROUTD_DOWNLOAD_BASE: `http://127.0.0.1:${port}`, SPROUTD_ALLOW_HTTP: "1", ...env,
        },
        stdout: "pipe", stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, code };
    };
    const calls = () => (existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8").split("\n").filter(Boolean) : []);
    return { dir, home, state, srv, hits, port, install, calls, stop: () => srv.stop(true) };
  }

  test("a fresh install writes the unit, enables and starts it, and waits for /ready", async () => {
    const m = machine(["2026.12.10.2"]);
    try {
      const r = await m.install("2026.12.10.2", [], { FAKE_LINGER_ALLOWED: "1" });
      expect([r.code, r.err]).toEqual([0, ""]);
      const share = join(m.home, ".local/share/sproutd");
      const unit = readFileSync(join(m.home, ".config/systemd/user/sproutd.service"), "utf8");
      expect(unit).toBe(`[Unit]
Description=sproutd, the Workers-compatible runtime
Documentation=https://sproutboat.com/docs/get-started/sproutd
After=network.target

[Service]
Type=simple
ExecStart=${share}/current/daemon/bin/sproutd serve ${share}/apps --state ${share}/state --listen 127.0.0.1:${m.port}
Restart=on-failure
RestartSec=2
KillMode=mixed
TimeoutStopSec=20
SyslogIdentifier=sproutd

[Install]
WantedBy=default.target
`);
      expect(readdirSync(share).sort()).toEqual(["2026.12.10.2", "apps", "current", "state"]);
      expect(existsSync(join(share, "2026.12.10.2/bun"))).toBe(false); // serve-only
      const c = m.calls().filter((l) => l.startsWith("--user") && !l.includes("show-environment") && !l.includes("is-active"));
      expect(c).toEqual(["--user daemon-reload", "--user enable sproutd.service", "--user start sproutd.service"]);
      expect(r.out).toContain("Linger is on");
      expect(r.out).not.toContain("sudo");
    } finally { m.stop(); }
  });

  test("when linger cannot be turned on without sudo, the installer prints the one sudo line and does not run it", async () => {
    const m = machine(["2026.12.10.2"]);
    try {
      const r = await m.install("2026.12.10.2");
      expect(r.code).toBe(0);
      expect(r.out).toContain("sudo loginctl enable-linger tester");
      expect(m.calls().some((l) => l.includes("sudo"))).toBe(false);
    } finally { m.stop(); }
  });

  test("a second run changes nothing: no download, no restart, same unit", async () => {
    const m = machine(["2026.12.10.2"]);
    try {
      await m.install("2026.12.10.2");
      const unitPath = join(m.home, ".config/systemd/user/sproutd.service");
      const before = readFileSync(unitPath, "utf8");
      const hitsBefore = m.hits.length;
      const callsBefore = m.calls().length;
      const r = await m.install("2026.12.10.2");
      expect(r.code).toBe(0);
      expect(r.out).toContain("nothing downloaded");
      expect(r.out).toContain("nothing changed");
      expect(m.hits.length).toBe(hitsBefore);
      expect(readFileSync(unitPath, "utf8")).toBe(before);
      expect(m.calls().slice(callsBefore).some((l) => /--user (re)?start/.test(l))).toBe(false);
    } finally { m.stop(); }
  });

  test("an upgrade keeps the apps and the state, moves current and restarts the unit; a re-run keeps --listen", async () => {
    const m = machine(["2026.12.10.2", "2026.12.11"]);
    try {
      await m.install("2026.12.10.2");
      const share = join(m.home, ".local/share/sproutd");
      writeFileSync(join(share, "apps/marker.txt"), "mine");
      writeFileSync(join(share, "state/admin.token"), "tok");
      const callsBefore = m.calls().length;
      // No --listen is given on an upgrade of a unit that has one: the installed address stays. (The helper always passes
      // --listen, so run the script by hand here.)
      const shim = join(m.dir, "shim");
      const p = Bun.spawn(["/bin/sh", script, "--service"], {
        env: { HOME: m.home, TMPDIR: m.dir, PATH: `${shim}:${process.env.PATH}`, FAKE_STATE: m.state, SPROUTD_SYSTEMD_DIR: m.dir, SPROUTD_VERSION: "2026.12.11", SPROUTD_DOWNLOAD_BASE: `http://127.0.0.1:${m.port}`, SPROUTD_ALLOW_HTTP: "1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect(code).toBe(0);
      expect(out).toContain(`serving on 127.0.0.1:${m.port}`);
      expect(readFileSync(join(share, "apps/marker.txt"), "utf8")).toBe("mine");
      expect(readFileSync(join(share, "state/admin.token"), "utf8")).toBe("tok");
      expect(Bun.spawnSync(["readlink", join(share, "current")]).stdout.toString().trim()).toBe(join(share, "2026.12.11"));
      expect(m.calls().slice(callsBefore).some((l) => l === "--user restart sproutd.service")).toBe(true);
    } finally { m.stop(); }
  });

  test("a tampered download installs nothing and leaves no unit", async () => {
    const m = machine(["2026.12.10.2"]);
    try {
      writeFileSync(join(m.dir, "rel", "sproutd-kit-2026.12.10.2.tar.gz"), "tampered");
      const r = await m.install("2026.12.10.2");
      expect(r.code).toBe(1);
      expect(r.err).toContain("checksum mismatch");
      expect(existsSync(join(m.home, ".config/systemd/user/sproutd.service"))).toBe(false);
      expect(m.calls().some((l) => l.includes("enable"))).toBe(false);
    } finally { m.stop(); }
  });
});

// ---- Which release: the newest final one, asked of GitHub when the script runs (a fake GitHub on a local port) ----

type GhMode = {
  /** What https://github.com/sproutboat/sproutd/releases/latest answers: a version (302 to its tag page), "none" (302 to /releases), or an HTTP status. */
  web?: string | number;
  /** What the API's releases/latest answers: a version (200 with its tag_name), or an HTTP status. */
  api?: string | number;
};

/** A fake GitHub: the two lookups, plus the release files in ROOT under /sproutboat/sproutd/releases/download/v<version>/. */
function fakeGithub(root: string, mode: GhMode) {
  const hits: string[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/ready") return new Response("ok");
      hits.push(u.pathname);
      if (u.pathname === "/sproutboat/sproutd/releases/latest") {
        const w = mode.web;
        if (typeof w === "number") return new Response("x", { status: w });
        const to = w === "none" || w === undefined ? "/sproutboat/sproutd/releases" : `/sproutboat/sproutd/releases/tag/v${w}`;
        return new Response(null, { status: 302, headers: { location: `${u.origin}${to}` } });
      }
      if (u.pathname === "/repos/sproutboat/sproutd/releases/latest") {
        const a = mode.api;
        if (typeof a === "number") return new Response(JSON.stringify({ message: "x" }), { status: a });
        if (a === undefined) return new Response("{}", { status: 404 });
        return Response.json({ url: "x", tag_name: `v${a}`, name: `sproutd ${a}`, prerelease: false });
      }
      const m = u.pathname.match(/^\/sproutboat\/sproutd\/releases\/download\/v[^/]+\/(.+)$/);
      const f = m ? Bun.file(join(root, m[1]!)) : undefined;
      return f && f.size ? new Response(f) : new Response("no", { status: 404 });
    },
  });
  return { srv, hits, origin: `http://127.0.0.1:${srv.port}` };
}

/** Run the installer (serve-only, so no unzip and no Bun download) against a fake GitHub; the fake HOME is returned. */
async function installFrom(gh: { origin: string }, args: string[] = [], env: Record<string, string> = {}, dir = mkdtempSync(join(tmpdir(), "sproutd-install-gh-"))) {
  const shim = join(dir, "shim");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "uname"), `#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; *) echo Linux;; esac\n`);
  chmodSync(join(shim, "uname"), 0o755);
  const home = join(dir, "home");
  const p = Bun.spawn(["/bin/sh", script, "--no-bun", ...args], {
    env: { HOME: home, TMPDIR: dir, PATH: `${shim}:${process.env.PATH}`, SPROUTD_GITHUB_WEB: gh.origin, SPROUTD_GITHUB_API: gh.origin, SPROUTD_ALLOW_HTTP: "1", ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, home, dir };
}

const current = (home: string) => Bun.spawnSync(["readlink", join(home, ".local/share/sproutd/current")]).stdout.toString().trim().split("/").pop();
// The steps after the lookup need the glibc loader the installer insists on, so those tests run on Linux only.
const onLinux = existsSync("/lib64/ld-linux-x86-64.so.2") ? test : test.skip;

describe("which release: the latest final one, looked up when the script runs", () => {
  const withReleases = (versions: string[], mode: GhMode) => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-gh-root-"));
    for (const v of versions) fakeRelease(join(root), v);
    return fakeGithub(root, mode);
  };

  test("no version baked in: the script names no release", () => {
    const text = readFileSync(script, "utf8");
    expect(text).not.toContain("DEFAULT_VERSION");
    expect(text).not.toMatch(/^[A-Z_]*VERSION=20\d\d\./m);
  });

  onLinux("with no version it installs the newest final release the redirect names, and never calls the API", async () => {
    const gh = withReleases(["2026.12.10", "2026.12.10.2"], { web: "2026.12.10.2", api: 500 });
    try {
      const r = await installFrom(gh);
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(r.out).toContain("Latest release: 2026.12.10.2");
      expect(current(r.home)).toBe("2026.12.10.2");
      expect(gh.hits[0]).toBe("/sproutboat/sproutd/releases/latest");
      expect(gh.hits.some((h) => h.startsWith("/repos/"))).toBe(false);
      expect(gh.hits.some((h) => h.endsWith("sproutd-2026.12.10.2-linux-x64.tar.gz"))).toBe(true);
    } finally { gh.srv.stop(true); }
  });

  onLinux("--version, --version=, SPROUTD_VERSION and latest: a pin asks GitHub nothing; the flag wins over the variable", async () => {
    const gh = withReleases(["2026.12.10", "2026.12.10.2"], { web: "2026.12.10.2" });
    try {
      for (const [args, env] of [[["--version", "2026.12.10"], {}], [["--version=2026.12.10"], {}], [[], { SPROUTD_VERSION: "2026.12.10" }], [["--version", "2026.12.10"], { SPROUTD_VERSION: "2026.12.10.2" }]] as [string[], Record<string, string>][]) {
        gh.hits.length = 0;
        const r = await installFrom(gh, args, env);
        expect([r.code, r.err]).toEqual([0, ""]);
        expect(current(r.home)).toBe("2026.12.10");
        expect(r.out).not.toContain("Latest release");
        expect(gh.hits.some((h) => h.endsWith("/releases/latest"))).toBe(false);
      }
      for (const [args, env] of [[["--version", "latest"], {}], [[], { SPROUTD_VERSION: "latest" }]] as [string[], Record<string, string>][]) {
        const r = await installFrom(gh, args, env);
        expect(current(r.home)).toBe("2026.12.10.2");
      }
    } finally { gh.srv.stop(true); }
  });

  onLinux("when the release page gives no answer, the API's releases/latest is asked", async () => {
    const gh = withReleases(["2026.12.11"], { web: 500, api: "2026.12.11" });
    try {
      const r = await installFrom(gh);
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(current(r.home)).toBe("2026.12.11");
      expect(gh.hits.filter((h) => h.startsWith("/repos/")).length).toBe(1);
    } finally { gh.srv.stop(true); }
  });

  onLinux("the resolved release is checked like a pinned one: a tampered download installs nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-gh-root-"));
    fakeRelease(root, "2026.12.11");
    writeFileSync(join(root, "sproutd-kit-2026.12.11.tar.gz"), "tampered");
    const gh = fakeGithub(root, { web: "2026.12.11" });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("checksum mismatch");
      expect(existsSync(join(r.home, ".local/share/sproutd/current"))).toBe(false);
    } finally { gh.srv.stop(true); }
  });

  onLinux("--service installs the resolved release", async () => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-gh-root-"));
    fakeRelease(root, "2026.12.11");
    const gh = fakeGithub(root, { web: "2026.12.11" });
    const state = fakeState();
    try {
      const dir = mkdtempSync(join(tmpdir(), "sproutd-install-gh-"));
      const shim = join(dir, "shim");
      mkdirSync(shim, { recursive: true });
      for (const [n, b] of Object.entries(serviceTools)) { writeFileSync(join(shim, n), b); chmodSync(join(shim, n), 0o755); }
      const r = await installFrom(gh, ["--service", "--listen", `127.0.0.1:${gh.srv.port}`], { FAKE_STATE: state, SPROUTD_SYSTEMD_DIR: dir }, dir);
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(r.out).toContain("Latest release: 2026.12.11");
      expect(current(r.home)).toBe("2026.12.11");
    } finally { gh.srv.stop(true); }
  });

  test("GitHub unreachable: a clear message that names --version, and nothing is created", async () => {
    const r = await installFrom({ origin: "http://127.0.0.1:1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot reach GitHub");
    expect(r.err).toContain("--version X");
    expect(existsSync(r.home)).toBe(false);
  });

  test("rate-limited (the release page 429, the API 403): says so, and names --version", async () => {
    const gh = withReleases([], { web: 429, api: 403 });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("rate-limiting");
      expect(r.err).toContain("--version X");
      expect(existsSync(r.home)).toBe(false);
    } finally { gh.srv.stop(true); }
  });

  test("another HTTP error from the API is named, not swallowed", async () => {
    const gh = withReleases([], { web: 500, api: 502 });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("HTTP 502");
    } finally { gh.srv.stop(true); }
  });

  test("a repository with no release: says there is none", async () => {
    const gh = withReleases([], { web: "none" });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("no published release");
    } finally { gh.srv.stop(true); }
  });

  test("a latest that is a release candidate, by the page or by the API, is refused", async () => {
    for (const mode of [{ web: "2026.12.10-rc.1" }, { web: 500, api: "2026.12.10-rc.1" }] as GhMode[]) {
      const gh = withReleases([], mode);
      try {
        const r = await installFrom(gh);
        expect(r.code).toBe(1);
        expect(r.err).toContain("a release candidate");
      } finally { gh.srv.stop(true); }
    }
  });

  test("a latest tag that is not a sproutd version is refused before any URL is built", async () => {
    const gh = withReleases([], { web: "1.2.3" });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("not a sproutd version");
    } finally { gh.srv.stop(true); }
  });

  test("a mirror (SPROUTD_DOWNLOAD_BASE) cannot say what is latest: it needs a version, and nothing asks GitHub", async () => {
    const gh = withReleases([], { web: "2026.12.10.2" });
    try {
      const r = await installFrom(gh, [], { SPROUTD_DOWNLOAD_BASE: "http://127.0.0.1:1/x" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("cannot say which release");
      expect(r.err).toContain("--version X");
      expect(gh.hits).toEqual([]);
    } finally { gh.srv.stop(true); }
  });

  test("--version without a value is an error", async () => {
    const r = await installFrom({ origin: "http://127.0.0.1:1" }, ["--version"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--version needs a version");
  });

  test("a plain http GitHub URL is refused without the test hatch", async () => {
    const r = await installFrom({ origin: "http://127.0.0.1:1" }, [], { SPROUTD_ALLOW_HTTP: "" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("plain http");
  });
});

// The website serves a byte-for-byte copy of this script (sproutboat/site, web/public/sproutd/install.sh). Its test pins the same hash.
// Change this script and this test fails until the hash below is the new one: that is the reminder to copy the script to the site.
test("the script's hash is the one the website's copy is pinned to", () => {
  const SITE_COPY_SHA256 = "1650ae6c87a9f51d6e305e25dfa0afbf106a5108a6e5a08b8636111b7a3d01ca";
  const got = createHash("sha256").update(readFileSync(script)).digest("hex");
  expect(
    got,
    "scripts/install.sh changed: copy it to sproutboat/site web/public/sproutd/install.sh, put the new hash in that repo's test/sproutd-installer.test.js, and put it here",
  ).toBe(SITE_COPY_SHA256);
});
