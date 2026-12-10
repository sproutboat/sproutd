// An address family that does not route must not eat the deadline: NATIVE_HOST EGRESS_MODULE.so. Linux, root through `sudo -n` for /etc/hosts, nft and `ip addr`; skipped without it.
//
// A name has an IPv6 address whose packets are dropped (an nft rule of its own, table sbv6) and an IPv4 address that answers (added to lo, on egress-allow).
// The first connect waits for the IPv6 attempt for at most about 3 s and then connects over IPv4; the next one, within a minute, goes to IPv4 first and answers at once.
import { createServer } from "node:net";
import { check, cleanup, finish, scratchDir, startDaemon } from "./smoke-host";

const [hostBin, module] = process.argv.slice(2);
if (!hostBin || !module) { console.error("usage: bun egress-v6-fallback-smoke.ts NATIVE_HOST EGRESS_MODULE.so"); process.exit(2); }
const sudo = (...a: string[]) => Bun.spawnSync(["sudo", "-n", ...a]);
const MARK = "# sbv6-smoke", V4 = "11.3.0.77", V6 = "2600:9000:ffff::dead";
const dir = scratchDir("egress-v6", module);
let daemon: { stop: () => Promise<void> } | undefined;
let hosts = false, table = false, added = false;
let accepted = 0;
const listener = createServer((c) => { accepted++; c.destroy(); });
await new Promise<void>((r) => listener.listen(0, "0.0.0.0", r));
const port = (listener.address() as { port: number }).port;
try {
  if (sudo("true").exitCode !== 0 || sudo("nft", "--version").exitCode !== 0) { console.log("SKIP: needs sudo and nft"); finish(); process.exit(0); }
  added = sudo("ip", "addr", "add", `${V4}/32`, "dev", "lo").exitCode === 0;
  hosts = sudo("sh", "-c", `printf '%s\\n' '${V6} sbv6.test ${MARK}' '${V4} sbv6.test ${MARK}' >> /etc/hosts`).exitCode === 0;
  table = sudo("sh", "-c", `nft add table ip6 sbv6 && nft 'add chain ip6 sbv6 out { type filter hook output priority 0; }' && nft add rule ip6 sbv6 out ip6 daddr ${V6} drop`).exitCode === 0;
  if (!added || !hosts || !table) check("test setup (ip addr, hosts and nft)", false, `addr ${added} hosts ${hosts} nft ${table}`);
  else {
    const d = await startDaemon(hostBin, dir, "v6", ["app e app.so", "host e e.localhost", `egress-allow ${V4}`]); daemon = d;
    const ask = async () => { const t0 = performance.now(); const text = (await d.get("e.localhost", `/ask?host=sbv6.test&port=${port}`)).body; return { text, s: (performance.now() - t0) / 1000 }; };
    const first = await ask();
    check("the unrouted IPv6 address does not stop the connect: it goes over IPv4", first.text === "ok" && accepted === 1, `${accepted} ${first.s.toFixed(1)} s ${first.text}`);
    check("and within about 3 s, not the 10 s deadline", first.s < 6, `${first.s.toFixed(1)} s`);
    const second = await ask();
    check("the next one tries IPv4 first and answers at once", second.text === "ok" && second.s < 1.5, `${second.s.toFixed(1)} s ${second.text}`);
  }
} finally {
  if (daemon) await daemon.stop().catch(() => {});
  listener.close();
  if (table) sudo("nft", "delete", "table", "ip6", "sbv6");
  if (hosts) sudo("sed", "-i", `/${MARK}$/d`, "/etc/hosts");
  if (added) sudo("ip", "addr", "del", `${V4}/32`, "dev", "lo");
  cleanup(dir);
}
finish();
