// bun pairs.ts RESULTS.jsonl BASE_ARM: per handler, each arm against BASE_ARM, round by round (same round = neighbours in time):
// median of the paired CPU-us-per-request ratios and of the paired rps ratios, the arm medians, and the share of rounds the arm won.
import { readFileSync } from "node:fs";
const [file, baseArm = "sb:base"] = process.argv.slice(2);
const rows = readFileSync(file!, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.round !== undefined && r.tenants === 1);
const med = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2; };
for (const h of [...new Set(rows.map((r) => r.handler))]) {
  const arms = [...new Set(rows.filter((r) => r.handler === h).map((r) => r.arm))];
  for (const a of arms) {
    const cpu: number[] = [], rps: number[] = [], rounds = new Set(rows.filter((r) => r.handler === h && r.arm === a).map((r) => r.round));
    let wins = 0;
    for (const r of rounds) {
      const x = rows.find((q) => q.handler === h && q.arm === a && q.round === r), b = rows.find((q) => q.handler === h && q.arm === baseArm && q.round === r);
      if (!x || !b) continue;
      cpu.push(x.cpuUs / b.cpuUs); rps.push(x.rps / b.rps); if (x.cpuUs < b.cpuUs) wins++;
    }
    const mine = rows.filter((r) => r.handler === h && r.arm === a);
    console.log(h, a.padEnd(8), "cpu us", med(mine.map((r) => r.cpuUs)).toFixed(1), "rps", Math.round(med(mine.map((r) => r.rps))), "| vs", baseArm, "cpu ratio", med(cpu).toFixed(3), "rps ratio", med(rps).toFixed(3), `faster in ${wins}/${cpu.length} rounds`);
  }
}
