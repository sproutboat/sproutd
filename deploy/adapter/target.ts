// Runs the adapter under test: the Rust binary named by SPROUTD_ADAPTER_BIN, as a child process against a fake admin socket.
//
//   SPROUTD_ADAPTER_BIN=path/to/sproutd-api bun test deploy/adapter
//
// Everything goes through `call(path, init)`, so adapter.test.ts does not care how the binary is reached.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The sproutd app id for an owner's project: stable, charset-safe, and unguessable across owners (the adapter's `app_id`). */
export function appId(owner: string, project: string): string {
  return `${project}_${createHash("sha256").update(`owner\0${owner}`).digest("hex").slice(0, 12)}`;
}

export const TOKEN = "t".repeat(40);

export type Call = (path: string, init?: RequestInit & { owner?: string; token?: string | null }) => Promise<Response>;
export type Running = { call: Call; stop: () => Promise<void> };

export type Layout = { dir: string; adminSocket: string; sproutdState: string; tailHandshakeMs?: number };

export function targetBinary(): string | undefined {
  return process.env.SPROUTD_ADAPTER_BIN || undefined;
}

function headersFor(init: RequestInit & { owner?: string; token?: string | null }): Headers {
  const headers = new Headers(init.headers);
  if (init.token !== null) headers.set("authorization", `Bearer ${init.token ?? TOKEN}`);
  if (init.owner) headers.set("x-sb-owner", init.owner);
  return headers;
}

/** Start the implementation under test against `layout`. */
export async function startTarget(layout: Layout, bin: string | undefined = targetBinary()): Promise<Running> {
  const stateDir = join(layout.dir, "adapter");
  if (!bin) throw new Error("SPROUTD_ADAPTER_BIN must name the built sproutd-api binary");
  const socket = join(layout.dir, "adapter.sock");
  const tokenFile = join(layout.dir, "adapter.token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  mkdirSync(stateDir, { recursive: true });
  const child = Bun.spawn([bin], {
    env: {
      PATH: process.env.PATH ?? "",
      SPROUTD_ADMIN_SOCKET: layout.adminSocket,
      SPROUTD_ADAPTER_SOCKET: socket,
      SPROUTD_ADAPTER_TOKEN_FILE: tokenFile,
      SPROUTD_ADAPTER_STATE: stateDir,
      SPROUTD_STATE: layout.sproutdState,
      ...(layout.tailHandshakeMs ? { SPROUTD_ADAPTER_TAIL_HANDSHAKE_MS: String(layout.tailHandshakeMs) } : {}),
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  // The first stdout line is {"adapter":"listening",...}; wait for it so the socket exists.
  const reader = child.stdout.getReader();
  const first = await reader.read();
  if (!new TextDecoder().decode(first.value).includes('"adapter":"listening"')) throw new Error("adapter did not start");
  reader.releaseLock();
  return {
    call: (path, init = {}) =>
      // Bun's fetch takes a unix socket path; the host in the URL is not used.
      fetch(`http://adapter${path}`, { ...init, headers: headersFor(init), unix: socket } as RequestInit),
    stop: async () => {
      child.kill(); // this child's own PID only
      await child.exited;
    },
  };
}
