// One deadline per outbound question (A3 review fix): NATIVE_HOST EGRESS_MODULE.so. Linux, root through `sudo -n` for /etc/hosts and nft; skipped without it.
//
// A name with twenty A records, every one of them dropped by the firewall (so each connect would wait its own 10 s), must be answered after about
// 10 s in total ("could not connect"), not after 20 x 10 s; and a name with one refused (private) and one dropped address reports the failed
// connect, not the refusal. Setup and teardown are by marker lines in /etc/hosts and an nft table of its own (sbdl), removed in `finally`.
import { check, cleanup, finish, scratchDir, startDaemon } from "./smoke-host";

const [hostBin, module] = process.argv.slice(2);
if (!hostBin || !module) { console.error("usage: bun egress-deadline-smoke.ts NATIVE_HOST EGRESS_MODULE.so"); process.exit(2); }
const sudo = (...a: string[]) => Bun.spawnSync(["sudo", "-n", ...a]);
const MARK = "# sbdl-smoke";
const dir = scratchDir("egress-deadline", module);
let daemon: { stop: () => Promise<void> } | undefined;
let hosts = false, table = false;
try {
  if (sudo("true").exitCode !== 0 || sudo("nft", "--version").exitCode !== 0) { console.log("SKIP: needs sudo and nft"); finish(); process.exit(0); }
  const lines = [...Array.from({ length: 20 }, (_, i) => `11.2.0.${i + 1} sbdl.test ${MARK}`), `10.0.0.1 sbdl-mixed.test ${MARK}`, `11.2.0.50 sbdl-mixed.test ${MARK}`].join("\n");
  hosts = sudo("sh", "-c", `printf '%s\\n' '${lines}' >> /etc/hosts`).exitCode === 0;
  table = sudo("sh", "-c", "nft add table ip sbdl && nft 'add chain ip sbdl out { type filter hook output priority 0; }' && nft add rule ip sbdl out ip daddr 11.2.0.0/24 drop").exitCode === 0;
  if (!hosts || !table) { check("test setup (hosts and nft)", false, `hosts ${hosts} nft ${table}`); }
  else {
    const d = await startDaemon(hostBin, dir, "deadline", ["app e app.so", "host e e.localhost"]); daemon = d;
    const ask = async (host: string, port: number) => { const t0 = performance.now(); const r = (await d.get("e.localhost", `/ask?host=${host}&port=${port}`)).body; return { text: r, s: (performance.now() - t0) / 1000 }; };
    let r = await ask("sbdl.test", 9000);
    check("twenty dropped addresses: answered after one deadline (about 10 s), not twenty", r.s >= 9 && r.s <= 14, `${r.s.toFixed(1)} s ${r.text}`);
    check("and it says the connect failed", /could not connect/.test(r.text), r.text);
    r = await ask("sbdl-mixed.test", 9000);
    check("a refused address and a dropped one: the failed connect is reported, not the refusal", /could not connect/.test(r.text) && !/private or reserved/.test(r.text), `${r.s.toFixed(1)} s ${r.text}`);
    const stats = JSON.parse((await d.admin("stats e")).replace(/^ok /, "")).apps[0];
    check("both are counted as failed, none as refused", stats.egress && stats.egress.failed === 2 && stats.egress.refused === 0, JSON.stringify(stats.egress));
  }
} finally {
  if (daemon) await daemon.stop().catch(() => {});
  if (table) sudo("nft", "delete", "table", "ip", "sbdl");
  if (hosts) sudo("sed", "-i", `/${MARK}$/d`, "/etc/hosts");
  cleanup(dir);
}
finish();
