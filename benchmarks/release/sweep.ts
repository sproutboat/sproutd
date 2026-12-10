// List (and with `--yes`, delete) every Hetzner resource the release benchmark labels, without Alchemy state. This is the
// recovery path for a run that was killed, a laptop that slept, or a teardown that could not finish.
//
//   HCLOUD_TOKEN=... bun benchmarks/release/sweep.ts                          # everything this harness ever made
//   HCLOUD_TOKEN=... bun benchmarks/release/sweep.ts --label run=20261207-120000
//   HCLOUD_TOKEN=... bun benchmarks/release/sweep.ts --label purpose=bench --yes
//
// Nothing is deleted without `--yes`. Deletion covers servers, the primary IPs attached to them, SSH keys and firewalls;
// every delete is retried and verified with a GET until the resource is 404. Any server with the label is billable until it
// is gone, so a leftover listing means a leftover bill.
import { parseSweepArgs } from "./alchemy/labels.ts";
import { KINDS, kindLabel, sweepByLabel } from "./alchemy/hetzner.ts";

if (!process.env.HCLOUD_TOKEN) {
  console.error("HCLOUD_TOKEN is not set: the sweep lists and deletes resources in the Hetzner project.");
  process.exit(2);
}

let args;
try {
  args = parseSweepArgs(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exit(2);
}

const report = await sweepByLabel(args.label, {
  yes: args.yes,
  log: (line) => console.log(line),
});

if (!args.yes) {
  const total = KINDS.reduce((n, kind) => n + report.listed[kind].length, 0);
  if (total > 0) {
    console.log(`\n${total} resource(s) listed. Nothing was deleted: re-run with --yes to delete them.`);
    process.exit(1);
  }
  console.log("nothing to delete");
  process.exit(0);
}

const left = KINDS.reduce((n, kind) => n + report.remaining[kind].length, 0);
if (left > 0 || report.failed.length > 0) {
  for (const failure of report.failed) console.error(`${failure.what}: ${failure.reason}`);
  for (const kind of KINDS)
    for (const item of report.remaining[kind]) console.error(`${kindLabel(kind)} ${item.id} ${item.name ?? ""} is still listed`);
  console.error(`\n${left} labeled resource(s) remain; re-run the sweep, and check the Hetzner console for anything without labels`);
  process.exit(1);
}
console.log(`\ndeleted ${report.deleted.length} resource(s); nothing labeled ${args.label} is left`);
