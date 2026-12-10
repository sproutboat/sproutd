// The Hetzner API calls behind teardown: list by label, delete with bounded retries, and verify 404. No Alchemy, no SSH.
//
// `up.ts` runs `alchemy destroy` (which deletes the Server and its deploy key from state) and then this sweep for the run's
// selector, so a failed destroy, a `kill -9` or a stale state folder cannot leave a billable box. `sweep.ts` exposes the same
// sweep by hand. Every delete is retried on 429/5xx/transport errors and checked with a GET until it is gone; nothing here is
// one fire-and-forget DELETE.
import { assertLabelSelector } from "./labels.ts";

const BASE = "https://api.hetzner.cloud/v1";
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

export type Kind = "servers" | "ssh_keys" | "firewalls" | "primary_ips";
export const KINDS: readonly Kind[] = ["servers", "ssh_keys", "firewalls", "primary_ips"];

export const kindLabel = (kind: Kind) =>
  ({ servers: "server", ssh_keys: "SSH key", firewalls: "firewall", primary_ips: "primary IP" })[kind];

export interface HetznerItem {
  id: number;
  name: string;
  labels: Record<string, string>;
  created?: string;
  status?: string;
  public_net?: { ipv4?: { id?: number; ip?: string } | null; ipv6?: { id?: number; ip?: string } | null };
}

type ApiResult = { data: Record<string, any> } | { missing: true };

/** Exponential with a ceiling: 1 s, 2 s, 4 s ... at most 15 s between attempts. */
export const backoff = (attempt: number) => Math.min(1_000 * 2 ** attempt, 15_000);

const isRetryable = (error: unknown) => (error as { retryable?: boolean } | undefined)?.retryable !== false;

/** One API call, retried on the statuses a lost box is worth retrying on. 404 is reported, never thrown. */
export async function api(path: string, method = "GET", attempts = 5): Promise<ApiResult> {
  const token = process.env.HCLOUD_TOKEN;
  if (!token) throw new Error("HCLOUD_TOKEN is not set: the Hetzner project cannot be read or changed without it");
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 404) return { missing: true };
      if (res.ok) return { data: (await res.json().catch(() => ({}))) as Record<string, any> };
      const error = Object.assign(new Error(`Hetzner ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`), {
        status: res.status,
        retryable: RETRYABLE_STATUS.has(res.status),
      });
      if (!error.retryable) throw error;
      last = error;
    } catch (error) {
      if (!isRetryable(error)) throw error;
      last = error;
    }
    if (attempt < attempts - 1) await Bun.sleep(backoff(attempt));
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** Every page of a labeled list. */
export async function listKind(kind: Kind, labelSelector: string): Promise<HetznerItem[]> {
  assertLabelSelector(labelSelector);
  const items: HetznerItem[] = [];
  for (let page = 1; page <= 20; page++) {
    const result = await api(`/${kind}?label_selector=${encodeURIComponent(labelSelector)}&per_page=50&page=${page}`);
    if ("missing" in result) return items;
    const batch = (result.data[kind] ?? []) as HetznerItem[];
    items.push(...batch);
    if (!result.data.meta?.pagination?.next_page) break;
  }
  return items;
}

/** The public primary IP ids attached to a server (they count as network resources and must be deleted too). */
export const serverPrimaryIpIds = (server: HetznerItem): number[] =>
  [server.public_net?.ipv4?.id, server.public_net?.ipv6?.id].filter((id): id is number => typeof id === "number");

/** GET until 404 (or the polls run out). */
export async function waitGone(kind: Kind, id: number, polls = 4): Promise<boolean> {
  for (let i = 0; i < polls; i++) {
    const result = await api(`/${kind}/${id}`, "GET", 2);
    if ("missing" in result) return true;
    if (i < polls - 1) await Bun.sleep(2_000);
  }
  return false;
}

/** Delete a resource, retrying, and prove it is gone before calling it done. */
export async function deleteVerified(kind: Kind, id: number, attempts = 6): Promise<boolean> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await api(`/${kind}/${id}`, "DELETE", 3);
    } catch (error) {
      if (!isRetryable(error)) throw error;
      last = error;
    }
    if (await waitGone(kind, id, 3)) return true;
    if (attempt < attempts - 1) await Bun.sleep(backoff(attempt));
  }
  if (last !== undefined) console.warn(`[teardown] ${kind}/${id}: ${last instanceof Error ? last.message : String(last)}`);
  return false;
}

export interface SweepReport {
  label: string;
  yes: boolean;
  listed: Record<Kind, HetznerItem[]>;
  deleted: string[];
  failed: { what: string; reason: string }[];
  remaining: Record<Kind, HetznerItem[]>;
}

const empty = (): Record<Kind, HetznerItem[]> => ({ servers: [], ssh_keys: [], firewalls: [], primary_ips: [] });

const describe = (kind: Kind, item: HetznerItem) =>
  `${kindLabel(kind)} ${item.id} ${item.name ?? ""}${item.status ? ` status=${item.status}` : ""}${
    item.created ? ` created=${item.created}` : ""
  }${item.labels?.expires ? ` expires=${item.labels.expires}` : ""}`;

/**
 * List everything carrying `labelSelector`. With `yes` delete it: servers first (with the primary IPs attached to them),
 * then keys, firewalls and any labeled primary IPs; re-list afterwards so `remaining` is what is actually still there.
 */
export async function sweepByLabel(
  labelSelector: string,
  options: { yes: boolean; log?: (line: string) => void } = { yes: false },
): Promise<SweepReport> {
  const log = options.log ?? (() => {});
  assertLabelSelector(labelSelector);
  const listed = empty();
  const reports = await Promise.all(KINDS.map((kind) => listKind(kind, labelSelector)));
  KINDS.forEach((kind, i) => (listed[kind] = reports[i]!));

  const total = KINDS.reduce((n, kind) => n + listed[kind].length, 0);
  log(`label ${labelSelector}: ${total} resource(s)`);
  for (const kind of KINDS)
    for (const item of listed[kind]) log(`  ${describe(kind, item)}`);

  const report: SweepReport = { label: labelSelector, yes: options.yes, listed, deleted: [], failed: [], remaining: empty() };
  if (!options.yes) {
    report.remaining = listed;
    return report;
  }

  const attachedIps = [...new Set(listed.servers.flatMap(serverPrimaryIpIds))];

  for (const server of listed.servers) {
    if (await deleteVerified("servers", server.id))
      report.deleted.push(`server ${server.id} ${server.name ?? ""}`.trim());
    else report.failed.push({ what: `server ${server.id}`, reason: "did not reach 404" });
  }
  // A server's automatically created primary IPs belong to the run even when they carry no labels of their own. They may
  // only become deletable after the server is gone, so they are deleted after it and retried.
  for (const id of attachedIps) {
    if (await deleteVerified("primary_ips", id)) report.deleted.push(`primary IP ${id} (attached to a deleted server)`);
    else report.failed.push({ what: `primary IP ${id}`, reason: "did not reach 404" });
  }

  const ownIps = new Set(attachedIps);
  for (const kind of ["primary_ips", "ssh_keys", "firewalls"] as const)
    for (const item of listed[kind]) {
      if (kind === "primary_ips" && ownIps.has(item.id)) continue;
      if (await deleteVerified(kind, item.id)) report.deleted.push(`${kindLabel(kind)} ${item.id} ${item.name ?? ""}`.trim());
      else report.failed.push({ what: `${kindLabel(kind)} ${item.id}`, reason: "did not reach 404" });
    }

  for (const kind of KINDS) report.remaining[kind] = await listKind(kind, labelSelector);
  const left = KINDS.reduce((n, kind) => n + report.remaining[kind].length, 0);
  log(`deleted ${report.deleted.length}; ${left} still listed${report.failed.length ? `; ${report.failed.length} failed` : ""}`);
  if (left === 0 && report.failed.length === 0 && attachedIps.length > 0) {
    // The attached IPs are unlabeled, so they do not show in `remaining`; a failed one is in `failed`.
    log("all labeled resources and the servers' primary IPs are gone");
  }
  return report;
}
