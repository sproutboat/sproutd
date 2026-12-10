// Builds test/fork-server-test.cpp (a hostile frontend against the real fork server, src/native-host.cpp compiled into the test) from a
// generation's uWebSockets and egress policy, then runs it on Linux:
//   bun test/fork-server-test.ts GENERATION_DIR   (out/ci/generation: a build of this tree's host must exist, for uWebSockets and the us-*.o)
// No root; temporary files only, under TMPDIR.
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, TARGET, bearssl, zig as ensureZig } from "../build/deps";
import { chooseProvider, providerFlags } from "../build/provider";

// The host is compiled into the test, with the same provider switch as build/a21/build-native-host.ts: SPROUTD_PROVIDER=hardened
// fails when the hardened provider is not in the tree instead of running the open provider's version of the test.
const providerFlagsForTest = providerFlags(chooseProvider(ROOT, "fork-server-test"));

const gen = resolve(process.argv[2] ?? "");
const host = join(gen, "native-host"), uws = join(gen, "uWebSockets");
if (!existsSync(join(host, "egress-policy.h")) || !existsSync(join(uws, "src/App.h"))) {
  console.error("usage: bun test/fork-server-test.ts GENERATION_DIR (with native-host/egress-policy.h and uWebSockets/)");
  process.exit(2);
}
const objects = readdirSync(host).filter((f) => f.startsWith("us-") && f.endsWith(".o")).sort().map((f) => join(host, f));
const zig = await ensureZig(), bear = await bearssl();
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-fork-server-test-${process.pid}`);
mkdirSync(scratch, { recursive: true });
const binary = join(scratch, "fork-server-test");
try {
  const compile = Bun.spawnSync([zig, "c++", "-target", TARGET,"-std=c++20", "-fno-rtti", "-O1", "-Wno-deprecated",
    "-DUWS_NO_ZLIB", "-DUWS_HTTPRESPONSE_NO_WRITEMARK", "-DLIBUS_NO_SSL", ...providerFlagsForTest, "-I", join(uws, "src"), "-I", join(uws, "uSockets/src"), "-I", join(bear, "inc"), "-I", host,
    "-pthread", join(import.meta.dir, "fork-server-test.cpp"), ...objects, "-ldl", "-o", binary], { stdout: "pipe", stderr: "pipe" });
  if (compile.exitCode !== 0) { console.error(compile.stderr.toString()); process.exit(1); }
  if (process.platform !== "linux") { console.error(`built ${binary}; run it on Linux (the fork server uses fsuid, capabilities and SOCK_SEQPACKET)`); process.exit(3); }
  const run = Bun.spawnSync([binary], { stdout: "inherit", stderr: "inherit" });
  process.exit(run.exitCode ?? 1);
} finally {
  if (process.platform === "linux") rmSync(scratch, { recursive: true, force: true });
}
