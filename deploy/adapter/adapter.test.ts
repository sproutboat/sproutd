// bun test deploy/adapter   (no sproutd needed: a fake admin socket speaks the same lines)
//
// The adapter's black-box suite: the Rust binary (deploy/api-rs) as a child process against a fake admin socket. Run with
//   SPROUTD_ADAPTER_BIN=deploy/api-rs/target/release/sproutd-api bun test deploy/adapter
// Without SPROUTD_ADAPTER_BIN the tests are skipped (there is no other implementation to run).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeAdmin } from "./fake-admin";
import { appId, type Call, type Running, startTarget, targetBinary } from "./target";

const sha16 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex").slice(0, 16);
const elf = (tag: string) => new Uint8Array([0x7f, 0x45, 0x4c, 0x46, ...new TextEncoder().encode(tag)]);

let dir: string;
let fake: FakeAdmin;
let running: Running;
let call: Call;

const adapterTest = targetBinary() ? test : test.skip;

beforeEach(async () => {
  if (!targetBinary()) return;
  dir = mkdtempSync(join(tmpdir(), "sbd-adapter-"));
  const sproutdState = join(dir, "sproutd-state");
  mkdirSync(sproutdState);
  fake = new FakeAdmin(sproutdState);
  await fake.start(join(dir, "admin.sock"));
  running = await startTarget({ dir, adminSocket: join(dir, "admin.sock"), sproutdState, tailHandshakeMs: 400 });
  call = running.call;
});
afterEach(async () => {
  if (!targetBinary()) return;
  await running.stop();
  fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

const deployForm = (module: Uint8Array, extra: Record<string, string> = {}) => {
  const form = new FormData();
  form.set("module", new File([module], "app.so"));
  for (const [k, v] of Object.entries(extra)) form.set(k, v);
  return form;
};
const deploy = (owner: string, project: string, module: Uint8Array, extra: Record<string, string> = {}) =>
  call(`/v1/projects/${project}/deploy`, { method: "POST", owner, body: deployForm(module, extra) });

adapterTest("every call needs the token", async () => {
  expect((await call("/v1/health", { token: null })).status).toBe(401);
  expect((await call("/v1/health", { token: "x".repeat(40) })).status).toBe(401);
  expect((await call("/v1/health")).status).toBe(200);
});

adapterTest("app ids are derived per owner and never accepted from the caller", async () => {
  expect(appId("alice", "blog")).not.toBe(appId("bob", "blog"));
  expect(appId("alice", "blog")).toMatch(/^blog_[0-9a-f]{12}$/);
  const mine = await deploy("alice", "blog", elf("1"));
  const theirs = await deploy("bob", "blog", elf("2"));
  expect(((await mine.json()) as { id: string }).id).toBe(appId("alice", "blog"));
  expect(((await theirs.json()) as { id: string }).id).toBe(appId("bob", "blog"));
  expect(fake.apps.size).toBe(2);
  // Bob cannot name Alice's app by passing her id as a project: ids are not project names.
  const probe = await call(`/v1/projects/${appId("alice", "blog")}`, { owner: "bob" });
  expect(probe.status).toBe(400);
  // Without an owner, project calls are refused.
  expect((await call("/v1/projects/blog")).status).toBe(400);
});

adapterTest("deploy stores the module, reports the version sproutd serves, and keeps no staged copy", async () => {
  const module = elf("hello");
  const res = await deploy("alice", "blog", module);
  const body = (await res.json()) as { id: string; vid: string; created: boolean };
  expect(res.status).toBe(200);
  expect(body.vid).toBe(sha16(module));
  expect(body.created).toBe(true);
  expect(readdirSync(join(dir, "adapter", "staging", body.id))).toEqual([]);
  const again = (await (await deploy("alice", "blog", module)).json()) as { created: boolean };
  expect(again.created).toBe(false);
});

adapterTest("deploy refuses what is not a module, an unexpected hash, and oversize bodies", async () => {
  expect((await deploy("alice", "blog", new TextEncoder().encode("#!/bin/sh"))).status).toBe(400);
  expect((await deploy("alice", "blog", elf("x"), { expectedVid: "0".repeat(16) })).status).toBe(400);
  expect((await call("/v1/projects/blog/deploy", { method: "POST", owner: "alice", body: new FormData() })).status).toBe(400);
  expect(fake.apps.size).toBe(0);
});

adapterTest("secrets become a content-addressed NAME=VALUE file that survives for rollback and is pruned after", async () => {
  await deploy("alice", "blog", elf("1"), { secrets: JSON.stringify({ B: "two", A: "one" }) });
  const id = appId("alice", "blog");
  const dirSecrets = join(dir, "adapter", "secrets", id);
  const [file] = readdirSync(dirSecrets);
  expect(readFileSync(join(dirSecrets, file), "utf8")).toBe("#sproutd-secrets-v2\nA=one\nB=two\n");
  // New secrets, new module: the older version still names the older file, so both stay.
  await deploy("alice", "blog", elf("2"), { secrets: JSON.stringify({ A: "changed" }) });
  expect(readdirSync(dirSecrets).length).toBe(2);
  // The fake keeps every version; forget the first, as sproutd's versions-keep would, and the file goes.
  fake.apps.get(id)!.versions.shift();
  await deploy("alice", "blog", elf("2"), { secrets: JSON.stringify({ A: "changed" }) });
  expect(readdirSync(dirSecrets).length).toBe(1);
});

adapterTest("secrets that sproutd cannot carry are refused by name; newlines are carried by escaping", async () => {
  const bad = { OK: "fine", SB_TOKEN: "x", "BAD-NAME": "y", NUL: "a\0b" };
  const res = await deploy("alice", "blog", elf("1"), { secrets: JSON.stringify(bad) });
  expect(res.status).toBe(422);
  const body = (await res.json()) as { problems: { name: string }[] };
  expect(body.problems.map((p) => p.name).sort()).toEqual(["BAD-NAME", "NUL", "SB_TOKEN"]);
  expect(fake.apps.size).toBe(0);
  // Escaping is observable in the file the host reads: spaces, '=', '#' and empty values pass; \\, newline and CR are escaped.
  const tricky = { SPACES: "  keeps spaces  ", EQ: "a=b=c", EMPTY: "", HASH: "#x", MULTI: "one\ntwo\r\nthree", SLASH: "a\\nb\\" };
  expect((await deploy("alice", "blog", elf("2"), { secrets: JSON.stringify(tricky) })).status).toBe(200);
  const active = fake.apps.get(appId("alice", "blog"))!.active;
  expect(readFileSync(active.secrets!, "utf8")).toBe(
    "#sproutd-secrets-v2\nEMPTY=\nEQ=a=b=c\nHASH=#x\nMULTI=one\\ntwo\\r\\nthree\nSLASH=a\\\\nb\\\\\nSPACES=  keeps spaces  \n",
  );
});

adapterTest("limits are applied after the first deploy, and a new app's worker is restarted to take them", async () => {
  await deploy("alice", "blog", elf("1"), { limits: JSON.stringify({ memoryMb: 128, wallMs: 30000 }) });
  const app = fake.apps.get(appId("alice", "blog"))!;
  expect(app.limits["memory-mb"]).toBe(128);
  expect(fake.seen.filter((l) => l.startsWith("suspend")).length).toBe(1);
  expect(fake.seen.filter((l) => l.startsWith("resume")).length).toBe(1);
  fake.seen.length = 0;
  await deploy("alice", "blog", elf("2"), { limits: JSON.stringify({ memoryMb: 128 }) });
  expect(fake.seen.some((l) => l.startsWith("suspend"))).toBe(false); // a redeploy keeps limits, no restart needed
  const refused = await deploy("alice", "blog", elf("3"), { limits: JSON.stringify({ memoryMb: 7 }) });
  expect(refused.status).toBe(400);
  const unknown = await deploy("alice", "blog", elf("3"), { limits: JSON.stringify({ cpuQuota: 50 }) });
  expect(unknown.status).toBe(400);
});

adapterTest("rollback uses sproutd's verb when the secrets match, redeploys the stored module when they differ, and 404s a pruned version", async () => {
  const secrets = { A: "one" };
  const v1 = elf("1"), v2 = elf("2");
  await deploy("alice", "blog", v1, { secrets: JSON.stringify(secrets) });
  await deploy("alice", "blog", v2, { secrets: JSON.stringify(secrets) });
  fake.seen.length = 0;
  const back = await call("/v1/projects/blog/rollback", { method: "POST", owner: "alice", body: JSON.stringify({ vid: sha16(v1), secrets }) });
  expect(await back.json()).toMatchObject({ vid: sha16(v1), via: "rollback" });
  expect(fake.seen.some((l) => l.startsWith("rollback "))).toBe(true);
  fake.seen.length = 0;
  const changed = await call("/v1/projects/blog/rollback", { method: "POST", owner: "alice", body: JSON.stringify({ vid: sha16(v2), secrets: { A: "rotated" } }) });
  expect(await changed.json()).toMatchObject({ vid: sha16(v2), via: "deploy" });
  expect(fake.seen.some((l) => l.startsWith("rollback "))).toBe(false);
  expect(fake.apps.get(appId("alice", "blog"))!.active.id).toBe(sha16(v2));
  const gone = await call("/v1/projects/blog/rollback", { method: "POST", owner: "alice", body: JSON.stringify({ vid: "f".repeat(16), secrets }) });
  expect(gone.status).toBe(404);
  expect(await gone.json()).toMatchObject({ reason: "unknown-version" });
  expect((await call("/v1/projects/blog/rollback", { method: "POST", owner: "bob", body: JSON.stringify({ vid: sha16(v1) }) })).status).toBe(404);
});

adapterTest("hosts are set as a whole: added, removed, and a taken host is a conflict", async () => {
  await deploy("alice", "blog", elf("1"));
  await deploy("bob", "wiki", elf("2"));
  const put = (owner: string, project: string, hosts: string[]) => call(`/v1/projects/${project}/hosts`, { method: "PUT", owner, body: JSON.stringify({ hosts }) });
  expect((await put("alice", "blog", ["blog.alice.sb.test", "www.example.org"])).status).toBe(200);
  expect(fake.apps.get(appId("alice", "blog"))!.hosts.sort()).toEqual(["blog.alice.sb.test", "www.example.org"]);
  expect((await put("alice", "blog", ["blog.alice.sb.test"])).status).toBe(200);
  expect(fake.apps.get(appId("alice", "blog"))!.hosts).toEqual(["blog.alice.sb.test"]);
  const taken = await put("bob", "wiki", ["blog.alice.sb.test"]);
  expect(taken.status).toBe(409);
  expect((await put("alice", "blog", ["Bad Host"])).status).toBe(400);
  expect((await put("alice", "blog", ["a\nremove x"])).status).toBe(400);
  expect(fake.seen.some((l) => l.startsWith("remove"))).toBe(false);
});

adapterTest("nothing a caller sends can become a second admin command", async () => {
  await deploy("alice", "blog", elf("1"));
  fake.seen.length = 0;
  for (const project of ["blog%0Aremove%20x", "blog%20remove", "blog%00"]) {
    const res = await call(`/v1/projects/${project}`, { owner: "alice" }).catch(() => null);
    expect(res === null || res.status >= 400).toBe(true);
  }
  expect(fake.seen).toEqual([]);
});

adapterTest("tail subscribes to the owner's derived ids only, and drops events for any other app", async () => {
  await deploy("alice", "blog", elf("1"));
  await deploy("bob", "wiki", elf("2"));
  fake.seen.length = 0;
  const res = await call("/v1/tail?projects=blog", { owner: "alice" });
  expect(res.status).toBe(200);
  expect(fake.seen).toEqual([`tail ${appId("alice", "blog")}`]);
  for (const socket of fake.tails) {
    socket.write(JSON.stringify({ type: "log", app: appId("bob", "wiki"), message: "bob's line" }) + "\n");
    socket.write(JSON.stringify({ type: "log", app: appId("alice", "blog"), message: "alice's line" }) + "\n");
  }
  const reader = res.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  expect(first).toContain("alice's line");
  expect(first).not.toContain("bob");
  await reader.cancel();
  // Alice asking for Bob's project name fake.tails her own (nonexistent) app, not his.
  const other = await call("/v1/tail?projects=wiki", { owner: "alice" });
  expect(other.status).toBe(409);
  expect((await call("/v1/tail?projects=blog", {})).status).toBe(400);
});

adapterTest("status, versions, logs and removal", async () => {
  await deploy("alice", "blog", elf("1"), { limits: JSON.stringify({ memoryMb: 64 }) });
  const status = (await (await call("/v1/projects/blog", { owner: "alice" })).json()) as { exists: boolean; activeVersion: string; limits: { memoryMb: number } };
  expect(status).toMatchObject({ exists: true, activeVersion: sha16(elf("1")), limits: { memoryMb: 64 } });
  expect(await (await call("/v1/projects/ghost", { owner: "alice" })).json()).toMatchObject({ exists: false });
  expect(await (await call("/v1/projects/blog/logs?lines=2", { owner: "alice" })).json()).toMatchObject({ lines: ["line one", "line two"] });
  expect((await call("/v1/projects/blog/logs?lines=0", { owner: "alice" })).status).toBe(400);
  // Logs step 2: a time window is a page of the newest lines in it with a cursor; a host from before it refuses the window and the answer is the last lines, unflagged.
  const win = (await (await call("/v1/projects/blog/logs?since=1001&until=1003&lines=2", { owner: "alice" })).json()) as Record<string, unknown>;
  expect(win).toEqual({ id: appId("alice", "blog"), lines: ["@1002 l1002", "@1003 l1003"], windowed: true, more: true, next: { until: 1001, skip: 0 } });
  expect(fake.seen.at(-1)).toBe(`logs ${appId("alice", "blog")} 2 since 1001 until 1003`);
  const rest = (await (await call("/v1/projects/blog/logs?since=1001&until=1001&skip=0&lines=2", { owner: "alice" })).json()) as Record<string, unknown>;
  expect(rest).toMatchObject({ lines: ["@1001 l1001"], windowed: true, more: false });
  expect(rest).not.toHaveProperty("next");
  expect((await call("/v1/projects/blog/logs?since=abc", { owner: "alice" })).status).toBe(400);
  fake.logsWindow = false;
  expect(await (await call("/v1/projects/blog/logs?since=1001", { owner: "alice" })).json()).toEqual({ id: appId("alice", "blog"), lines: ["line one", "line two"] });
  fake.logsWindow = true;
  const id = appId("alice", "blog");
  await call("/v1/projects/blog", { method: "DELETE", owner: "alice" });
  expect(fake.apps.has(id)).toBe(false);
  expect(existsSync(join(dir, "adapter", "secrets", id))).toBe(false);
  expect((await (await call("/v1/apps")).json()) as { apps: unknown[] }).toEqual({ apps: [] });
});

adapterTest("an unreachable admin socket is a 503, not a crash", async () => {
  fake.stop();
  rmSync(join(dir, "admin.sock"), { force: true });
  const res = await call("/v1/health");
  expect(res.status).toBe(503);
});

adapterTest("applying secrets redeploys the running module only when they changed", async () => {
  const module = elf("1");
  await deploy("alice", "blog", module, { secrets: JSON.stringify({ A: "one" }) });
  const put = (secrets: Record<string, string>) => call("/v1/projects/blog/secrets", { method: "PUT", owner: "alice", body: JSON.stringify({ secrets }) });
  fake.seen.length = 0;
  expect(await (await put({ A: "one" })).json()).toMatchObject({ changed: false });
  expect(fake.seen.some((l) => l.startsWith("deploy"))).toBe(false);
  expect(await (await put({ A: "two" })).json()).toMatchObject({ changed: true });
  const id = appId("alice", "blog");
  expect(fake.apps.get(id)!.active.id).toBe(sha16(module));
  expect(readFileSync(fake.apps.get(id)!.active.secrets!, "utf8")).toBe("#sproutd-secrets-v2\nA=two\n");
  expect(await (await put({})).json()).toMatchObject({ changed: true });
  expect(fake.apps.get(id)!.active.secrets).toBeNull();
  expect((await put({ SB_X: "1" })).status).toBe(422);
  expect((await call("/v1/projects/ghost/secrets", { method: "PUT", owner: "alice", body: JSON.stringify({ secrets: {} }) })).status).toBe(404);
});

// Fixed quirks (BEHAVIOUR.md, "Fixed"): the same scenarios are in the Rust tests (deploy/api-rs/tests/api.rs).

adapterTest("a bad limits value is refused before anything is staged, written or activated", async () => {
  const id = appId("alice", "blog");
  // A new app: not a single admin line, no file.
  const fresh = await deploy("alice", "blog", elf("1"), { limits: JSON.stringify({ memoryMb: 7 }), secrets: JSON.stringify({ A: "one" }) });
  expect(fresh.status).toBe(400);
  expect(fake.seen).toEqual([]);
  expect(fake.apps.size).toBe(0);
  expect(existsSync(join(dir, "adapter", "secrets", id))).toBe(false);
  // An existing app keeps its live version, its secrets and its limits.
  await deploy("alice", "blog", elf("1"), { secrets: JSON.stringify({ A: "one" }), limits: JSON.stringify({ memoryMb: 64 }) });
  const before = JSON.stringify(fake.apps.get(id));
  fake.seen.length = 0;
  for (const limits of [{ memoryMb: 7 }, { cpuQuota: 50 }, { memoryMb: 128, wallMs: 5 }, { memoryMb: "128" }]) {
    const res = await deploy("alice", "blog", elf("2"), { limits: JSON.stringify(limits), secrets: JSON.stringify({ A: "two" }) });
    expect(res.status).toBe(400);
  }
  expect(fake.seen).toEqual([]);
  expect(JSON.stringify(fake.apps.get(id))).toBe(before);
  expect(readdirSync(join(dir, "adapter", "secrets", id)).length).toBe(1);
  expect(readdirSync(join(dir, "adapter", "staging", id))).toEqual([]);
});

adapterTest("a step that fails after the module is live rolls back to the previous version, or says what is live", async () => {
  const v1 = elf("1"), v2 = elf("2");
  await deploy("alice", "blog", v1);
  const id = appId("alice", "blog");
  fake.failures.set("limits", "error boom");
  const res = await deploy("alice", "blog", v2, { limits: JSON.stringify({ memoryMb: 128 }) });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ error: "boom", state: "rolled-back", activeVersion: sha16(v1) });
  expect(fake.apps.get(id)!.active.id).toBe(sha16(v1));
  // A new app has nothing to go back to: the answer names the version that is live.
  const fresh = await deploy("bob", "wiki", v2, { limits: JSON.stringify({ memoryMb: 128 }) });
  expect(fresh.status).toBe(409);
  expect(await fresh.json()).toMatchObject({ error: "boom", state: "deployed", activeVersion: sha16(v2) });
  expect(fake.apps.get(appId("bob", "wiki"))!.active.id).toBe(sha16(v2));
});

adapterTest("tail ends the HTTP stream when sproutd closes the admin connection", async () => {
  await deploy("alice", "blog", elf("1"));
  const res = await call("/v1/tail?projects=blog", { owner: "alice" });
  expect(res.status).toBe(200);
  for (const socket of fake.tails) {
    socket.write(JSON.stringify({ type: "log", app: appId("alice", "blog"), message: "last words" }) + "\n");
    socket.end();
  }
  const reader = res.body!.getReader();
  let text = "";
  const finished = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      text += new TextDecoder().decode(value);
    }
  })();
  expect(await Promise.race([finished.then(() => "ended"), Bun.sleep(3000).then(() => "hung")])).toBe("ended");
  expect(text).toContain("last words");
});

adapterTest("tail answers 504 when sproutd never says ok tailing", async () => {
  await deploy("alice", "blog", elf("1"));
  fake.hangTail = true;
  const started = Date.now();
  const res = await call("/v1/tail?projects=blog", { owner: "alice" });
  expect(res.status).toBe(504);
  expect(await res.json()).toEqual({ error: "sproutd did not answer the tail request in time" });
  expect(Date.now() - started).toBeLessThan(3000);
});

adapterTest("concurrent deploys of one module to one app each stage their own file and both succeed", async () => {
  const module = elf("same");
  const id = appId("alice", "blog");
  const results = await Promise.all([1, 2, 3, 4].map(() => deploy("alice", "blog", module)));
  expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  const bodies = (await Promise.all(results.map((r) => r.json()))) as { created: boolean }[];
  expect(bodies.filter((b) => b.created).length).toBe(1);
  const paths = fake.seen.filter((l) => l.startsWith("deploy ")).map((l) => l.split(" ")[2]);
  expect(paths.length).toBe(4);
  expect(new Set(paths).size).toBe(4);
  expect(readdirSync(join(dir, "adapter", "staging", id))).toEqual([]);
  // Applied one at a time: every deploy's own admin lines (list, [versions], deploy, versions) stay together.
  const verbs = fake.seen.map((l) => l.split(" ")[0]);
  for (let i = 0; i < verbs.length; ) {
    expect(verbs[i]).toBe("list");
    const seq = verbs[i + 1] === "versions" ? 4 : 3;
    expect(verbs.slice(i + seq - 2, i + seq)).toEqual(["deploy", "versions"]);
    i += seq;
  }
});
