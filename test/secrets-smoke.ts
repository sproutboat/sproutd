// Secrets file formats smoke: RUNTIME_DIR APP.so [UTF8_APP.so]. Linux, cgroup v2, systemd --user.
//   bun test/secrets-smoke.ts RUNTIME_DIR APP.so [UTF8_APP.so]
//
// APP.so is test/fixtures/secrets-app compiled for the generation. `deploy ID MODULE SECRETS` hands the worker a file
// (native-host.cpp, load_secrets). The original format (raw NAME=VALUE lines) must keep working exactly as before;
// a file whose first line is `#sproutd-secrets-v2` escapes backslash, newline and carriage return in values so any
// value can be carried; a malformed v2 file or a reserved name fails the app closed (the deploy is rejected).
import { spawn } from "bun";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";
import { jsonEqual } from "./json-equal.ts";

const args = process.argv.slice(2);
if (!args[0] || !args[1]) { console.error("usage: bun test/secrets-smoke.ts RUNTIME_DIR APP.so [UTF8_APP.so]"); process.exit(2); }
const runtime = resolve(args[0]);
const module = resolve(args[1]);
const utf8Module = args[2] ? resolve(args[2]) : null;  // the same app at compatibility date 2026-11-07
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: String(detail).slice(0, 300) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : String(detail).slice(0, 200));
};

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-secrets-${process.pid}`);
mkdirSync(scratch, { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
writeFileSync(join(scratch, "sproutd.conf"), [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "admin admin.sock", ""].join("\n"));
const admin = (...lines: string[]) => adminSocket(join(scratch, "admin.sock"), ...lines);
let port = 0;
const get = (host: string) => new Promise<{ status: number; body: string }>((res) => {
  const r = request({ host: "127.0.0.1", port, path: "/", headers: { Host: `${host}:${port}` }, timeout: 15000 }, (m) => {
    let b = ""; m.on("data", (d) => (b += d)); m.on("end", () => res({ status: m.statusCode ?? 0, body: b }));
  });
  r.on("error", (e) => res({ status: 0, body: String(e) })); r.on("timeout", () => r.destroy()); r.end();
});

const NAMES = ["PLAIN", "SPACES", "EQUALS", "HASH", "MULTI", "BACKSLASH", "CR"] as const;
const caseSecrets = async (name: string, content: Buffer, want: Record<string, string> | null = null) => {
  // Deploy MODULE with a secrets file; with WANT, the app must answer these values (all others null), else the deploy must be rejected.
  const path = join(scratch, `${name}.env`);
  writeFileSync(path, content, { mode: 0o644 });
  chmodSync(path, 0o644);
  const reply = await admin(`deploy ${name} ${module} ${path}\nhost ${name} ${name}.localhost`);
  if (want === null) {
    check(`${name}: rejected, nothing served`, reply.startsWith("error") && (await get(`${name}.localhost`)).status === 404, reply);
    return;
  }
  const { status, body } = await get(`${name}.localhost`);
  const got = status === 200 ? JSON.parse(body) : body;
  const full: Record<string, string | null> = { PLAIN: null, SPACES: null, EQUALS: null, HASH: null, MULTI: null, BACKSLASH: null, CR: null };
  Object.assign(full, want);
  check(name, jsonEqual(got, full), JSON.stringify({ reply, got }));
};

const firstLine = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader(); let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return buf.split("\n")[0] ?? "";
    buf += new TextDecoder().decode(value);
    const i = buf.indexOf("\n");
    if (i >= 0) return buf.slice(0, i);
  }
};
const unit = `sb-secrets-${process.pid}`;
const proc = spawn(["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) });
try {
  const first = await firstLine(proc.stdout);
  port = JSON.parse(first).port as number;
  const V2 = Buffer.from("#sproutd-secrets-v2\n");
  // The original format is unchanged: raw bytes to the newline, a backslash is a backslash.
  await caseSecrets("legacy", Buffer.from(
    "PLAIN=abc\nSPACES=  a b  \nEQUALS=a=b=c\nHASH=#not a comment\nBACKSLASH=a\\nb\\\\c\n# a comment\n\nCR=x\r\n"),
    { PLAIN: "abc", SPACES: "  a b  ", EQUALS: "a=b=c", HASH: "#not a comment", BACKSLASH: "a\\nb\\\\c", CR: "x\r" });
  await caseSecrets("legacy_newline", Buffer.from("PLAIN=abc\nMULTI=line one\nline two\n"));  // the old limitation: the second line is not NAME=VALUE
  // v2 carries any value.
  await caseSecrets("v2", Buffer.concat([V2, Buffer.from(
    "PLAIN=abc\nMULTI=line one\\nline two\\n\\nend\nBACKSLASH=a\\\\nb\\\\\nCR=a\\r\\nb\nSPACES=  a b  \nEQUALS=a=b\nHASH=#x\n")]),
    { PLAIN: "abc", MULTI: "line one\nline two\n\nend", BACKSLASH: "a\\nb\\", CR: "a\r\nb", SPACES: "  a b  ", EQUALS: "a=b", HASH: "#x" });
  await caseSecrets("v2_bad_escape", Buffer.concat([V2, Buffer.from("PLAIN=a\\qb\n")]));
  await caseSecrets("v2_trailing_backslash", Buffer.concat([V2, Buffer.from("PLAIN=ab\\\n")]));
  await caseSecrets("v2_reserved", Buffer.concat([V2, Buffer.from("SB_X=1\n")]));
  if (utf8Module) {
    // Bytes in the file are UTF-8; before 2026-11-07 the app saw one char per byte, from it the text.
    const text = "héllo ✓";
    const bytes = new TextEncoder().encode(text);
    const path = join(scratch, "u.env");
    writeFileSync(path, Buffer.concat([Buffer.from("#sproutd-secrets-v2\nPLAIN="), Buffer.from(bytes), Buffer.from("\n")]), { mode: 0o644 });
    const latin1 = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
    for (const [name, mod, want] of [["utf8_old", module, latin1], ["utf8_new", utf8Module, text]] as const) {
      await admin(`deploy ${name} ${mod} ${path}\nhost ${name} ${name}.localhost`);
      const { status, body } = await get(`${name}.localhost`);
      const got = status === 200 ? JSON.parse(body).PLAIN : body;
      check(`${name}: UTF-8 secret`, got === want, JSON.stringify(got));
    }
  }
  check("the daemon is still running", proc.exitCode === null);
} finally {
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  try { proc.kill(); } catch {}
  await proc.exited;
  rmSync(scratch, { recursive: true, force: true });
}
console.log(JSON.stringify({ checks, passed: checks.filter((c) => c.ok).length, total: checks.length }));
process.exit(checks.every((c) => c.ok) ? 0 : 1);
