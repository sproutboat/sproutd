// A fake sproutd admin socket that speaks the same lines as native-host's admin protocol (docs/operations.md),
// shared by adapter.test.ts and the Cloud's contract tests so the adapter meets the same daemon in both.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

const sha16 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex").slice(0, 16);

export type FakeApp = {
  id: string;
  versions: { id: string; uploadedAt: number; secrets: string | null }[];
  active: { id: string; secrets: string | null };
  limits: Record<string, number>;
  hosts: string[];
  suspended: boolean;
};

export class FakeAdmin {
  apps = new Map<string, FakeApp>();
  /** Every request line received, in order. */
  seen: string[] = [];
  /** Sockets that sent `tail`; tests write events into them. */
  tails: net.Socket[] = [];
  /** When set, `uploadedAt` is this constant (differential runs compare bodies byte for byte). */
  fixedClock: number | null = null;
  /** Commands to refuse: `failures.set("limits", "error boom")` answers every `limits` line with that reply. */
  failures = new Map<string, string>();
  /** When set, `tail` is accepted but never answered (sproutd stuck before `ok tailing`). */
  hangTail = false;
  /** False: a host from before logs step 2, which refuses a window with the old usage line. */
  logsWindow = true;
  private server!: net.Server;

  constructor(private readonly sproutdState: string) {}

  start(path: string): Promise<void> {
    this.server = net.createServer((socket) => {
      let buffer = "";
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        let at: number;
        while ((at = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          this.handle(socket, line);
        }
      });
    });
    return new Promise<void>((resolve) => this.server.listen(path, resolve));
  }

  stop() {
    for (const t of this.tails) t.destroy();
    this.server.close();
  }

  private handle(socket: net.Socket, line: string) {
    this.seen.push(line);
    const apps = this.apps;
    const w = line.split(" ");
    const app = apps.get(w[1]);
    const reply = (text: string) => socket.write(`${text}\n`);
    const failure = this.failures.get(w[0]);
    if (failure !== undefined) return reply(failure);
    if (w[0] === "tail" && this.hangTail) return void this.tails.push(socket);
    if (w[0] === "list") {
      for (const a of apps.values()) reply(`app ${a.id} ${a.suspended ? "suspended" : "asleep"} ${join(this.sproutdState, a.id + ".versions", a.active.id + ".so")}${a.hosts.map((h) => " " + h).join("")}`);
      reply(`ok ${apps.size}`);
    } else if (w[0] === "deploy") {
      const bytes = readFileSync(w[2]);
      const vid = sha16(bytes);
      const secrets = w[3] ?? null;
      let a = app;
      if (!a) apps.set(w[1], (a = { id: w[1], versions: [], active: { id: vid, secrets }, limits: { "cpu-ms": 2000, "wall-ms": 30000, "memory-mb": 32 }, hosts: [], suspended: false }));
      const dirv = join(this.sproutdState, `${w[1]}.versions`);
      mkdirSync(dirv, { recursive: true });
      writeFileSync(join(dirv, `${vid}.so`), bytes);
      const newest = a.versions[a.versions.length - 1];
      if (!newest || newest.id !== vid || newest.secrets !== secrets) a.versions.push({ id: vid, uploadedAt: this.fixedClock ?? Date.now(), secrets });
      a.active = { id: vid, secrets };
      reply(app ? `ok replaced ${w[1]}` : `ok deployed ${w[1]}`);
    } else if (w[0] === "versions") {
      if (!app) return reply("error unknown app");
      reply("ok " + JSON.stringify([...app.versions].reverse().map((v) => ({ ...v, active: v.id === app.active.id && v.secrets === app.active.secrets, percent: 0 }))));
    } else if (w[0] === "rollback") {
      if (!app) return reply("error unknown app");
      const target = [...app.versions].reverse().find((v) => v.id === w[2]);
      if (!target) return reply(`error unknown version ${w[2]}`);
      app.active = { id: target.id, secrets: target.secrets };
      reply(`ok rolled back ${w[1]} to ${w[2]}`);
    } else if (w[0] === "limits") {
      if (!app) return reply("error unknown app");
      for (let i = 2; i < w.length; i += 2) app.limits[w[i]] = Number(w[i + 1]);
      reply(`ok ${w[1]} ${Object.entries(app.limits).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    } else if (w[0] === "suspend" || w[0] === "resume") {
      if (!app) return reply("error unknown app");
      app.suspended = w[0] === "suspend";
      reply(`ok ${w[0]}ed ${w[1]}`);
    } else if (w[0] === "host") {
      if (!app) return reply("error unknown app");
      if ([...apps.values()].some((a) => a.hosts.includes(w[2]))) return reply("error host taken");
      app.hosts.push(w[2]);
      reply("ok");
    } else if (w[0] === "unhost") {
      for (const a of apps.values()) a.hosts = a.hosts.filter((h) => h !== w[1]);
      reply("ok");
    } else if (w[0] === "remove") {
      if (!app) return reply("error unknown app");
      apps.delete(w[1]);
      reply(`ok removed ${w[1]}`);
    } else if (w[0] === "purge") {
      reply(`ok purged ${w[1]}`);
    } else if (w[0] === "logs") {
      if (w.length > 3) {
        // The real old host (native-host e727364, the gen c48a4e0b one) matches `logs` only with 2 or 3 words, so five words fall through to its generic refusal.
        if (!this.logsWindow) return reply("error unknown command");
        // 5 stored lines at stamps 1000..1004: the newest `w[2]` of those in [since, until], oldest first, `more` and a cursor when the page is short of them
        const o = Object.fromEntries(w.slice(3).reduce<string[][]>((a, x, i) => (i % 2 ? (a[a.length - 1].push(x), a) : [...a, [x]]), []));
        const all = [1000, 1001, 1002, 1003, 1004].filter((t) => t >= Number(o.since ?? 0) && t <= Number(o.until ?? Infinity));
        const page = all.slice(-Number(w[2]));
        return reply(`ok ${JSON.stringify(page.length < all.length ? { lines: page.map((t) => `@${t} l${t}`), more: true, until: all[all.length - page.length - 1], skip: 0 } : { lines: page.map((t) => `@${t} l${t}`), more: false })}`);
      }
      reply(`ok ${JSON.stringify(["line one", "line two"])}`);
    } else if (w[0] === "tail") {
      for (const id of w.slice(1)) if (!apps.has(id)) return reply(`error unknown app ${id}`);
      this.tails.push(socket);
      reply(`ok tailing ${w.length - 1}`);
    } else reply("error unknown command");
  }
}
