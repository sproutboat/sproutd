// Builds only what a host smoke needs, for Linux (x86_64, or SPROUTD_TARGET: build/deps.ts) from any machine with zig: native-host (the frontend and fork server) and the
// stand-in runtime fixtures, with no generation, no Porffor and no app compile. For the smokes that drive the host with a fixture
// module (test/init-timer-smoke.ts, test/storage-s1-smoke.ts); the generation build (build/build.ts) stays what qualifies a release.
//   bun build/host-smoke-build.ts OUT_DIR [fixture ...]     (default fixtures: storage-module init-timer-module)
// OUT_DIR/native-host and OUT_DIR/proof/<fixture>.so. Needs sproutd's dependency cache: run build/build.ts once on the machine, or
// point SPROUTD_CACHE at one that has uWebSockets-<commit>-patched, bearssl and zig.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CACHE, TARGET, bearssl, zig as ensureZig } from "./deps";
import { chooseProvider, providerFlags } from "./provider";
const out = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("usage: bun build/host-smoke-build.ts OUT_DIR [fixture ...]");
const fixtures = process.argv.slice(3).length ? process.argv.slice(3) : ["storage-module", "init-timer-module"];
const ROOT = resolve(import.meta.dir, "..");
// Same seam and switch as build/a21/build-native-host.ts: SPROUTD_PROVIDER=hardened fails without the header; unset follows the tree.
const provider = chooseProvider(ROOT, "host-smoke-build");
const providerArgs = providerFlags(provider);
const zig = await ensureZig();
const target = TARGET;
const uws = readdirSync(CACHE).filter((n) => n.startsWith("uWebSockets-") && n.endsWith("-patched")).map((n) => join(CACHE, n)).find((p) => existsSync(join(p, "src/App.h")));
if (!uws) throw new Error("no patched uWebSockets in " + CACHE + " (run build/build.ts once)");
const bear = await bearssl();
mkdirSync(join(out, "proof"), { recursive: true });
mkdirSync(join(out, "obj"), { recursive: true });
const run = async (command: string[]) => {
  const p = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  if (code !== 0) throw new Error(command.join(" ") + "\n" + stderr);
};
const flags = ["-target", target, "-O1", "-fPIC", "-ffunction-sections", "-fdata-sections", "-I", join(bear, "inc")];
const nativeFlags = ["-DUWS_NO_ZLIB", "-DUWS_HTTPRESPONSE_NO_WRITEMARK", "-DLIBUS_NO_SSL", "-I", join(uws, "src"), "-I", join(uws, "uSockets/src"), "-pthread"];
const sockets: string[] = [];
const compiles: Promise<void>[] = [];
for (const dir of ["src", "src/eventing", "src/crypto", "src/io_uring"])
  for (const f of readdirSync(join(uws, "uSockets", dir)).sort().filter((n) => n.endsWith(".c"))) {
    const o = join(out, "obj", "us-" + f + ".o");
    sockets.push(o);
    compiles.push(run([zig, "cc", ...flags, ...nativeFlags, "-c", join(uws, "uSockets", dir, f), "-o", o]));
  }
// the frontend checks egress with the runtime's own table (the same header build-native-host.ts writes)
const transport = readFileSync(join(ROOT, "inputs/transport.js.txt"), "utf8");
writeFileSync(join(out, "egress-policy.h"), transport.slice(transport.indexOf("// EGRESS:BEGIN"), transport.indexOf("// EGRESS:END")));
const host = join(out, "obj/host.o");
compiles.push(run([zig, "c++", ...flags, "-std=c++20", "-fno-rtti", ...nativeFlags, ...providerArgs, "-DUWS_REMOTE_ADDRESS_USERSPACE", "-I", join(ROOT, "src"), "-I", out, "-c", join(ROOT, "src/native-host.cpp"), "-o", host]));
await Promise.all(compiles);
await run([zig, "c++", "-target", target, "-s", host, ...sockets, "-pthread", "-ldl", "-o", join(out, "native-host")]);
for (const f of fixtures) await run([zig, "cc", "-target", target, "-shared", "-fPIC", "-s", "-I", join(ROOT, "src"), join(ROOT, "test/fixtures", f + ".c"), "-o", join(out, "proof", f + ".so")]);
console.log("built " + join(out, "native-host") + " and " + fixtures.map((f) => "proof/" + f + ".so").join(", "));
