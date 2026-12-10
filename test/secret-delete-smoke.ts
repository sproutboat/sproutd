// A secret deleted through the Cloud (a redeploy of the SAME module with a secrets file that lacks it), on the real runtime and daemon:
//   bun test/secret-delete-smoke.ts NATIVE_HOST_DIR SECRET_DELETE_APP.so      (Linux, cgroup v2, systemd --user; the app is test/fixtures/secret-delete-app)
// It used to end with the deleted secret served again: the app threw "secret not set" on every request, the daemon's probation (3 failures in the first 5 requests)
// rolled back to the previous stored version, which is the same module WITH the old secrets file, and marked the secret-less one rolled back for good.
//   1. runtime: an app that handles a missing secret answers 200 and reads undefined, with no probation line and no mark;
//   2. host: an app that cannot cope (GONE.trim()) keeps failing on the new version, but the old secrets are NOT brought back and nothing is marked
//      (a secrets-only deploy is not on probation: the only rollback target is the same code with the stale secrets);
//   3. a deploy of other code that fails still rolls back (probation is intact for new modules): that is S8 of deploy-drain-smoke.ts.
// The app runs at compatibility date 2026-10-29 on purpose: the runtime change has no date gate, so an app on an old date is fixed too.
import { symlinkSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { check, cleanup, finish, scratchDir, sleep, startDaemon } from "./smoke-host";

const [hostDir, app] = process.argv.slice(2);
if (!hostDir || !app) { console.error("usage: bun secret-delete-smoke.ts NATIVE_HOST_DIR SECRET_DELETE_APP.so"); process.exit(2); }
const dir = scratchDir("secret-delete", join(hostDir, "module-a.so"));
symlinkSync(resolve(hostDir, "libsprout-native.so"), join(dir, "libsprout-native.so"));
writeFileSync(join(dir, "sd.so"), Buffer.from(await Bun.file(app).arrayBuffer()));
const secretsFile = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text, { mode: 0o644 }); return p; };
const both = secretsFile("both.env", "KEEP=  kept  \nGONE=  secret  \n");
const keepOnly = secretsFile("keep-only.env", "KEEP=  kept  \n");
type V = { id: string; active: boolean; secrets: string | null; rolledBackAt: number | null };
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
const versions = async (id: string): Promise<V[]> => { try { return JSON.parse((await daemon!.admin(`versions ${id}`)).slice(3)); } catch { return []; } };
const logOf = (id: string) => { const p = join(dir, "state-sd", `${id}.log`); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
const hit = async (id: string, path: string, n: number) => {
  const out: { status: number; body: string }[] = [];
  for (let i = 0; i < n; i++) { out.push(await daemon!.get(`${id}.localhost`, path)); await sleep(30); }
  return out;
};
try {
  daemon = await startDaemon(resolve(hostDir, "native-host"), dir, "sd", ["versions-keep 10", "app a sd.so", "app b sd.so", "host a a.localhost", "host b b.localhost"]);
  // 1. The runtime: the secret is deleted, the app that copes answers 200.
  for (const id of ["a", "b"]) {
    const r = await daemon.admin(`deploy ${id} ${join(dir, "sd.so")} ${both}`);
    if (!r.startsWith("ok")) throw new Error(`deploy ${id}: ${r}`);
  }
  let got = await hit("a", "/", 3);
  check("with both secrets the app reads both", got.every((g) => g.status === 200 && JSON.parse(g.body).gone === "secret"), JSON.stringify(got));
  const r = await daemon.admin(`deploy a ${join(dir, "sd.so")} ${keepOnly}`);
  check("the secrets-only deploy is accepted", r.startsWith("ok"), r);
  got = await hit("a", "/", 20);
  check("a deleted secret reads as undefined and the app answers 200 on every request", got.every((g) => g.status === 200 && JSON.parse(g.body).gone === "undefined" && JSON.parse(g.body).keep === "kept"), JSON.stringify(got.slice(0, 3)));
  check("\"GONE\" in env is false after the first read", got.every((g) => JSON.parse(g.body).has === false), JSON.stringify(got.slice(0, 2)));
  let list = await versions("a");
  check("the version without the secret is the active one and is not marked", list.find((v) => v.active)?.secrets?.endsWith("keep-only.env") === true && list.every((v) => !v.rolledBackAt), JSON.stringify(list));
  check("the app's log has no rollback line", !/rolling back|probation/.test(logOf("a")), logOf("a").slice(-300));

  // 2. The host: an app that does not cope keeps failing, but the old secrets do not come back.
  const r2 = await daemon.admin(`deploy b ${join(dir, "sd.so")} ${keepOnly}`);
  check("the secrets-only deploy of the app that cannot cope is accepted", r2.startsWith("ok"), r2);
  got = await hit("b", "/trim", 20);
  check("that app answers 500 (the check measures something)", got.filter((g) => g.status === 500).length >= 15, JSON.stringify(got.map((g) => g.status)));
  await sleep(1500);
  list = await versions("b");
  check("yet the deleted secret is not served again: the active version is still the one without it", list.find((v) => v.active)?.secrets?.endsWith("keep-only.env") === true, JSON.stringify(list));
  check("and nothing is marked rolled back", list.every((v) => !v.rolledBackAt), JSON.stringify(list));
  check("and its log has no rollback line", !/rolling back|probation/.test(logOf("b")), logOf("b").slice(-300));
  got = await hit("b", "/", 3);
  check("the app's other route still shows the secret is gone", got.every((g) => g.status === 200 && JSON.parse(g.body).gone === "undefined"), JSON.stringify(got));
} catch (e) {
  check("the smoke ran to the end", false, e);
} finally {
  await daemon?.stop().catch(() => {});
  cleanup(dir);
}
finish();
