// Compatibility wave 2, on the real runtime: NATIVE_HOST_DIR (a generation's native-host folder) COMPAT2_APP.so. Linux, cgroup v2, systemd --user.
// COMPAT2_APP.so is test/fixtures/compat2-app compiled for the generation (it compiling at all is the ABI and intrinsic-name check). The host runs it with
// `trusted-proxies 127.0.0.1`, so the headers the Cloud's Caddy sends reach request.cf and make request.url https.
import { request } from "node:http";
import { symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { check, cleanup, finish, scratchDir, startDaemon } from "./smoke-host";

const [hostDir, app] = process.argv.slice(2);
if (!hostDir || !app) { console.error("usage: bun compat2-smoke.ts NATIVE_HOST_DIR COMPAT2_APP.so"); process.exit(2); }
const dir = scratchDir("compat2", join(hostDir, "module-a.so"));
for (const name of ["libsprout-native.so"]) symlinkSync(resolve(hostDir, name), join(dir, name));
writeFileSync(join(dir, "compat2.so"), Buffer.from(await Bun.file(app).arrayBuffer()));
const daemons: { stop: () => Promise<void> }[] = [];
const call = (port: number, method: string, path: string, headers: Record<string, string>, body?: string) => new Promise<{ status: number; body: string }>((res) => {
  const r = request({ host: "127.0.0.1", port, method, path, headers: { Host: "c.localhost", ...headers }, timeout: 20000 }, (m) => { let b = ""; m.on("data", (d) => (b += d)); m.on("end", () => res({ status: m.statusCode ?? 0, body: b })); });
  r.on("error", (e) => res({ status: 0, body: String(e) })); r.on("timeout", () => r.destroy());
  if (body !== undefined) r.write(body);
  r.end();
});
const json = (r: { body: string }) => { try { return JSON.parse(r.body); } catch { return r.body; } };
try {
  const trusted = await startDaemon(resolve(hostDir, "native-host"), dir, "trusted", ["app c compat2.so", "host c c.localhost", "trusted-proxies 127.0.0.1"]); daemons.push(trusted);
  const tls = { "x-sb-http-protocol": "HTTP/2", "x-sb-tls-version": "TLSv1.3", "x-forwarded-for": "203.0.113.9" };
  let r = json(await call(trusted.port, "GET", "/url", tls));
  check("behind a trusted proxy request.url is https and request.cf has the TLS facts", r.url === "https://c.localhost/url" && r.cf.httpProtocol === "HTTP/2" && r.cf.tlsVersion === "TLSv1.3" && r.cf.clientIp === "203.0.113.9", JSON.stringify(r));
  r = json(await call(trusted.port, "GET", "/url", {}));
  check("without the proxy's headers it stays http and has no TLS facts", r.url === "http://c.localhost/url" && r.cf.httpProtocol === null && r.cf.tlsVersion === null, JSON.stringify(r));

  const plain = await startDaemon(resolve(hostDir, "native-host"), dir, "plain", ["app c compat2.so", "host c c.localhost"]); daemons.push(plain);
  r = json(await call(plain.port, "GET", "/url", tls));
  check("with no trusted-proxies the same headers are ignored: http, no TLS facts, the peer is the client", r.url === "http://c.localhost/url" && r.cf.httpProtocol === null && r.cf.clientIp === "127.0.0.1", JSON.stringify(r));

  r = json(await call(trusted.port, "POST", "/form", { "content-type": "application/x-www-form-urlencoded" }, "name=Ada&lang=js"));
  check("request.formData() urlencoded awaits the body", JSON.stringify(r.entries) === JSON.stringify([["name", "Ada"], ["lang", "js"]]), JSON.stringify(r));
  const part = (name: string, value: string, file?: string) => `--XX\r\nContent-Disposition: form-data; name="${name}"${file ? `; filename="${file}"` : ""}\r\n\r\n${value}\r\n`;
  r = json(await call(trusted.port, "POST", "/form", { "content-type": "multipart/form-data; boundary=XX" }, part("a", "1") + part("f", "x", "f.txt") + "--XX--\r\n"));
  check("request.formData() multipart awaits the body", JSON.stringify(r.entries) === JSON.stringify([["a", "1"], ["f", "file:f.txt"]]), JSON.stringify(r));
  r = json(await call(trusted.port, "GET", "/d1date", {}));
  check("a Date bound to D1 is refused with workerd's D1_TYPE_ERROR; its ISO string is accepted", /^D1_TYPE_ERROR: Type 'object' not supported for value '/.test(r.refused) && r.row.at === "2026-11-26T01:02:03.456Z" && r.row.bad === "Invalid Date", JSON.stringify(r));
  r = json(await call(trusted.port, "GET", "/dates", {}));
  check("Date parses the en-US locale shape, RFC 2822 with an offset and toString with an offset", JSON.stringify(r) === JSON.stringify([Date.UTC(2026, 10, 25, 18, 22, 39), Date.UTC(2026, 10, 26), Date.UTC(2026, 10, 26, 9), Date.UTC(2026, 10, 26, 15), null]), JSON.stringify(r));
  r = json(await call(trusted.port, "GET", "/scrypt", {}));
  check("native scrypt answers the RFC 7914 vector", r.hex === "fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e77376634b3731622eaf30d92e22a3886ff109279d9830dac727afb94a83ee6d8360cbdfa2cc0640", JSON.stringify(r));
  // Better Auth's scrypt (N 16384, r 16: 32 MiB plainly) in the default 32 MiB worker: it must answer node:crypto's bytes, three times over, and the worker must not be killed.
  const { scryptSync } = await import("node:crypto");
  const want = scryptSync("correct horse battery staple", "0123456789abcdef", 64, { N: 16384, r: 16, p: 1, maxmem: 1 << 28 }).toString("hex");
  r = json(await call(trusted.port, "GET", "/scrypt-ba?count=3", {}));
  check("Better Auth's scrypt parameters hash to node:crypto's bytes in a 32 MiB worker (three in a row)", r.hex === want, JSON.stringify(r));
  r = json(await call(trusted.port, "GET", "/scrypt-ba?n=65536&r=16", {}));
  check("scrypt parameters past the memory ceiling are a RangeError naming the limit, not an OOM kill", /^RangeError: Invalid scrypt params: N=65536 r=16 needs 128 MiB.*memory-mb/.test(r.error), JSON.stringify(r));
  r = json(await call(trusted.port, "GET", "/names", {}));
  check("a prototype-less object stored by string index, Intl, and names that used to reject an app", r.length === 3 && r.relative === "1 day ago" && r.names === 3, JSON.stringify(r));
} finally {
  for (const d of daemons) await d.stop().catch(() => {});
  cleanup(dir);
}
finish();
