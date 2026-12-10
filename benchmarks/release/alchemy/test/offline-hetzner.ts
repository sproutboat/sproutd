// Offline Hetzner for the plan test (`bun --preload`). The plan diffs the Server by reading
// `GET /v1/servers?name=...`; an empty list means "create", so every list endpoint answers empty and nothing else is needed.
// Telemetry is accepted so a plan's exit code reflects the plan, not a dropped metrics POST. Any other request 404s, which
// would surface as a planning failure instead of a silent real call.
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === "string" ? input : (input?.url ?? String(input)));
  const method = init?.method ?? input?.method ?? "GET";
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.hostname === "otel.alchemy.run") return json({});
  if (url.hostname !== "api.hetzner.cloud") return json({ error: { code: "not_found" } }, 404);
  if (method === "GET" && /^\/v1\/(servers|ssh_keys|firewalls|primary_ips)$/.test(url.pathname))
    return json({ [url.pathname.split("/")[2]!]: [], meta: { pagination: {} } });
  return json({ error: { code: "not_found", message: `offline stub: ${method} ${url.pathname}` } }, 404);
}) as typeof fetch;
