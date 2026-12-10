// The isolation pin (design 041, src/isolation.h): a host pinned to full isolation refuses to start without it, says what it lacks, and says its level
// on the start line and in the admin verb `isolation`. The pin comes from `isolation full` in the config or from SPROUTD_ISOLATION=full in the
// environment; the environment is what the Cloud uses, because an older sproutd refuses a config line it does not know (a rollback starts one on the
// same file) and never reads the environment variable.
//   bun test/isolation-pin-smoke.ts NATIVE_HOST_DIR [OLD_NATIVE_HOST]   (Linux; the generation's native-host/ with proof/init-timer-module.so)
// With OLD_NATIVE_HOST (the native-host of the generation before this one) it also runs the rollback checks: that host starts with the environment
// variable set and refuses the config word. No root, cgroup or Landlock needed: the checks are about the refusal, and a plain host starts without a pin.
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const old = process.argv[3] ? resolve(process.argv[3]) : "";
const fixture = join(dir, "proof/init-timer-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture) || (old && !existsSync(old))) {
  console.error("usage: bun test/isolation-pin-smoke.ts NATIVE_HOST_DIR [OLD_NATIVE_HOST] (NATIVE_HOST_DIR with native-host and proof/init-timer-module.so)");
  process.exit(2);
}
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-isolation-pin-${process.pid}`);
mkdirSync(scratch, { recursive: true });
symlinkSync(fixture, join(scratch, "module-a.so"));
writeFileSync(join(scratch, "app.so"), ""); // the stand-in runtime never loads its app
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};

let n = 0;
/** Run `serve` on a config with the extra lines and the environment; resolves once it exited, or (started) when it printed its start line. */
async function run(binary: string, extra: string[], env: Record<string, string>, query = false) {
  const id = ++n;
  const conf = join(scratch, `sproutd-${id}.conf`);
  const admin = join(scratch, `admin-${id}.sock`);
  writeFileSync(conf, ["runtime .", `state apps-${id}`, "port 0", "path-routing on", `admin ${admin}`, "app t app.so", ...extra, ""].join("\n"));
  const host = Bun.spawn([binary, "serve", conf], { cwd: scratch, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const stdout = host.stdout.getReader();
  const decoder = new TextDecoder();
  const first = await Promise.race([
    stdout.read().then((r) => ({ line: decoder.decode(r.value ?? new Uint8Array()) })),
    host.exited.then((code) => ({ code })),
    Bun.sleep(15000).then(() => ({ timeout: true })),
  ]);
  const result: { started: boolean; line: string; code: number | null; stderr: string; verb: string } = { started: false, line: "", code: null, stderr: "", verb: "" };
  if ("line" in first && first.line.startsWith("{")) {
    result.started = true;
    result.line = first.line.split("\n")[0];
    if (query) {
      const verb = await new Promise<string>((done) => {
        let buffer = "";
        Bun.connect({ unix: admin, socket: { open: (s) => void s.write("isolation\n"), data: (_s, d) => { buffer += decoder.decode(d); if (buffer.includes("\n")) done(buffer.trim()); }, error: () => done(buffer), close: () => done(buffer) } }).catch((e) => done(String(e)));
        setTimeout(() => done(buffer), 5000);
      });
      result.verb = verb;
    }
    host.kill();
  } else if ("code" in first) result.code = first.code;
  else host.kill();
  const code = await host.exited;
  if (result.code === null) result.code = code;
  result.stderr = await new Response(host.stderr).text();
  return result;
}

try {
  // Without a pin a plain host starts, and says what it has: the line, the field of the start line, and the admin verb all agree.
  const plain = await run(join(dir, "native-host"), [], {}, true);
  const level = plain.started ? (JSON.parse(plain.line).isolation as string | undefined) : undefined;
  check("an unpinned plain host starts", plain.started, plain.stderr);
  check("the start line carries the isolation level", typeof level === "string" && ["none", "shared-uid", "uids", "full"].includes(level), plain.line);
  check("a plain host (no uids, no cgroup, no quota) is not full", level !== "full" && /missing=/.test(plain.verb), plain.verb);
  check("the admin verb `isolation` answers the same level", plain.verb.startsWith(`ok isolation ${level}`), plain.verb);
  check("the daemon prints its isolation on stderr", /^isolation: (none|shared-uid|uids|full)/m.test(plain.stderr), plain.stderr);

  // The pin refuses, from the config and from the environment, and names what is missing.
  const byConfig = await run(join(dir, "native-host"), ["isolation full"], {});
  check("`isolation full` refuses a plain host", !byConfig.started && byConfig.code === 2, `exit ${byConfig.code} ${byConfig.stderr}`);
  check("the refusal names what is missing", /pinned to full/.test(byConfig.stderr) && /missing=[a-z0-9,-]*uid-per-app/.test(byConfig.stderr) && /cgroup/.test(byConfig.stderr) && /disk-quota/.test(byConfig.stderr), byConfig.stderr);
  const byEnv = await run(join(dir, "native-host"), [], { SPROUTD_ISOLATION: "full" });
  check("SPROUTD_ISOLATION=full refuses a plain host (it crosses the re-exec)", !byEnv.started && byEnv.code === 2 && /pinned to full/.test(byEnv.stderr), `exit ${byEnv.code} ${byEnv.stderr}`);
  const typo = await run(join(dir, "native-host"), [], { SPROUTD_ISOLATION: "ful" });
  check("a typo in SPROUTD_ISOLATION refuses to start, never reads as no pin", !typo.started && typo.code === 2 && /must be full or any/.test(typo.stderr), `exit ${typo.code} ${typo.stderr}`);
  const badWord = await run(join(dir, "native-host"), ["isolation maybe"], {});
  check("a bad `isolation` value is an invalid config line", !badWord.started && badWord.code === 2 && /invalid line/.test(badWord.stderr), `exit ${badWord.code} ${badWord.stderr}`);
  const anyEnv = await run(join(dir, "native-host"), [], { SPROUTD_ISOLATION: "any" });
  check("SPROUTD_ISOLATION=any and `isolation any` pin nothing", anyEnv.started, anyEnv.stderr);
  const anyConf = await run(join(dir, "native-host"), ["isolation any"], {});
  check("`isolation any` starts a plain host", anyConf.started, anyConf.stderr);

  if (old) {
    // Rollback: the generation before this one has no `isolation` word and no variable. It must start with the variable set (the Cloud's carrier), and it
    // does refuse the word (which is why the Cloud does not use it until the previous generation knows it).
    const oldEnv = await run(old, [], { SPROUTD_ISOLATION: "full" });
    check("rollback: the previous generation starts with SPROUTD_ISOLATION=full in its environment", oldEnv.started, `exit ${oldEnv.code} ${oldEnv.stderr}`);
    const oldWord = await run(old, ["isolation full"], {});
    check("rollback: the previous generation refuses the config word (so the word waits one generation)", !oldWord.started && oldWord.code === 2 && /invalid line/.test(oldWord.stderr), `exit ${oldWord.code} ${oldWord.stderr}`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(passed === checks.length ? 0 : 1);
