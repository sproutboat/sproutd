import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { api, backoff, deleteVerified, listKind, serverPrimaryIpIds, sweepByLabel, type HetznerItem } from "../hetzner.ts";

const realFetch = globalThis.fetch;
const realSleep = Bun.sleep;
let calls: { method: string; url: URL }[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const nothing = () => new Response(null, { status: 204 });

/** Route every request through `handler`; an unrouted request 404s instead of reaching the network. */
function route(handler: (request: { method: string; url: URL }) => Response | undefined) {
  calls = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : (input?.url ?? String(input)));
    const method = init?.method ?? "GET";
    calls.push({ method, url });
    return handler({ method, url }) ?? json({ error: { code: "not_found" } }, 404);
  }) as typeof fetch;
}
const deleted = () => calls.filter((call) => call.method === "DELETE");
const item = (id: number, name: string, extra: Partial<HetznerItem> = {}): HetznerItem => ({
  id,
  name,
  labels: {},
  ...extra,
});

beforeAll(() => {
  process.env.HCLOUD_TOKEN ??= "offline-test-token";
  (Bun as any).sleep = async () => {};
});
afterEach(() => {
  globalThis.fetch = realFetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  (Bun as any).sleep = realSleep;
});

describe("pure helpers", () => {
  test("backoff grows and is capped", () => {
    expect([backoff(0), backoff(1), backoff(2), backoff(3), backoff(10)]).toEqual([1_000, 2_000, 4_000, 8_000, 15_000]);
  });

  test("serverPrimaryIpIds reads the attached public IPs, v4 and v6", () => {
    expect(serverPrimaryIpIds(item(1, "box", { public_net: { ipv4: { id: 4 }, ipv6: { id: 6 } } }))).toEqual([4, 6]);
    expect(serverPrimaryIpIds(item(1, "box", { public_net: { ipv4: { id: 4 }, ipv6: null } }))).toEqual([4]);
    expect(serverPrimaryIpIds(item(1, "box"))).toEqual([]);
  });
});

describe("api", () => {
  test("lists every page and URL-encodes the selector", async () => {
    route(({ method, url }) => {
      if (method !== "GET" || url.pathname !== "/v1/servers") return undefined;
      const page = url.searchParams.get("page");
      expect(url.searchParams.get("label_selector")).toBe("app=sproutd-release-bench,purpose=bench");
      return page === "1"
        ? json({ servers: [item(1, "one")], meta: { pagination: { next_page: 2 } } })
        : json({ servers: [item(2, "two")], meta: { pagination: {} } });
    });
    expect((await listKind("servers", "app=sproutd-release-bench,purpose=bench")).map((s) => s.id)).toEqual([1, 2]);
  });

  test("retries a 500 and returns the eventual body", async () => {
    let attempts = 0;
    route(() => (++attempts === 1 ? json({ error: { code: "unavailable" } }, 503) : json({ servers: [] })));
    expect(await api("/servers")).toEqual({ data: { servers: [] } });
    expect(attempts).toBe(2);
  });

  test("does not retry an auth failure", async () => {
    route(() => json({ error: { code: "unauthorized" } }, 401));
    await expect(api("/servers")).rejects.toThrow(/401/);
    expect(calls.length).toBe(1);
  });

  test("reports 404 instead of throwing", async () => {
    route(() => undefined);
    expect(await api("/servers/1")).toEqual({ missing: true });
  });

  test("does not build a call without a token", async () => {
    const token = process.env.HCLOUD_TOKEN;
    delete process.env.HCLOUD_TOKEN;
    try {
      await expect(api("/servers")).rejects.toThrow(/HCLOUD_TOKEN/);
    } finally {
      process.env.HCLOUD_TOKEN = token;
    }
  });
});

describe("deleteVerified", () => {
  test("deletes and proves the resource is gone", async () => {
    route(({ method }) => (method === "DELETE" ? nothing() : undefined));
    expect(await deleteVerified("firewalls", 7, 2)).toBe(true);
    expect(deleted().length).toBe(1);
  });

  test("retries a failed DELETE", async () => {
    let deletes = 0;
    route(({ method, url }) => {
      if (method === "DELETE") return ++deletes === 1 ? json({}, 503) : nothing();
      if (url.pathname === "/v1/firewalls/7") return undefined; // 404 from the router
      return undefined;
    });
    expect(await deleteVerified("firewalls", 7, 2)).toBe(true);
    expect(deletes).toBe(2);
  });
});

describe("sweepByLabel", () => {
  test("lists without deleting unless --yes", async () => {
    route(({ method, url }) => {
      if (method !== "GET") return undefined;
      if (url.pathname === "/v1/servers") return json({ servers: [item(1, "box", { status: "running" })] });
      if (url.pathname === "/v1/ssh_keys") return json({ ssh_keys: [item(2, "bench-key")] });
      return json({ [url.pathname.split("/")[2]!]: [] });
    });
    const report = await sweepByLabel("app=sproutd-release-bench");
    expect(deleted()).toEqual([]);
    expect(report.listed.servers.map((s) => s.id)).toEqual([1]);
    expect(report.listed.ssh_keys.map((k) => k.id)).toEqual([2]);
    expect(report.remaining).toEqual(report.listed);
    expect(report.deleted).toEqual([]);
  });

  test("with --yes deletes the server, its attached primary IP and the labeled key, then verifies", async () => {
    const gone = { servers: false, ips: false, keys: false };
    const server = item(1, "box", { status: "running", public_net: { ipv4: { id: 9, ip: "1.2.3.4" }, ipv6: null } });
    route(({ method, url }) => {
      const path = url.pathname;
      if (path === "/v1/servers") return method === "GET" ? json({ servers: gone.servers ? [] : [server] }) : undefined;
      if (path === "/v1/servers/1") {
        if (method === "DELETE") {
          gone.servers = true;
          return nothing();
        }
        return gone.servers ? undefined : json({ server });
      }
      if (path === "/v1/primary_ips") return json({ primary_ips: [] });
      if (path === "/v1/primary_ips/9") {
        if (method === "DELETE") {
          gone.ips = true;
          return nothing();
        }
        return gone.ips ? undefined : json({});
      }
      if (path === "/v1/ssh_keys") return json({ ssh_keys: gone.keys ? [] : [item(2, "bench-key")] });
      if (path === "/v1/ssh_keys/2") {
        if (method === "DELETE") {
          gone.keys = true;
          return nothing();
        }
        return gone.keys ? undefined : json({});
      }
      if (path === "/v1/firewalls") return json({ firewalls: [] });
      return undefined;
    });

    const report = await sweepByLabel("app=sproutd-release-bench", { yes: true });
    expect(report.deleted).toEqual([
      "server 1 box",
      "primary IP 9 (attached to a deleted server)",
      "SSH key 2 bench-key",
    ]);
    expect(report.failed).toEqual([]);
    expect(KINDS_EMPTY(report)).toBe(true);
    const paths = deleted().map((call) => call.url.pathname);
    expect(paths).toEqual(["/v1/servers/1", "/v1/primary_ips/9", "/v1/ssh_keys/2"]);
  });

  test("a delete that never reaches 404 is reported, not hidden", async () => {
    const server = item(1, "box", { status: "running" });
    // The DELETE is accepted, but the box stays: every GET still finds it.
    route(({ method, url }) => {
      if (url.pathname === "/v1/servers" && method === "GET") return json({ servers: [server] });
      if (url.pathname === "/v1/servers/1") return method === "DELETE" ? nothing() : json({ server });
      return undefined;
    });
    const report = await sweepByLabel("app=sproutd-release-bench", { yes: true });
    expect(report.failed).toEqual([{ what: "server 1", reason: "did not reach 404" }]);
    expect(report.remaining.servers.map((s) => s.id)).toEqual([1]);
  });

  test("refuses an invalid selector before any call", async () => {
    route(() => undefined);
    await expect(sweepByLabel("app")).rejects.toThrow(/invalid label selector/);
    expect(calls.length).toBe(0);
  });
});

/** `remaining` is per kind; this keeps the assertion readable. */
const KINDS_EMPTY = (report: Awaited<ReturnType<typeof sweepByLabel>>) =>
  Object.values(report.remaining).every((items) => items.length === 0);
