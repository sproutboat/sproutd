# Exposing sproutd

This page is for putting `sproutd serve` behind a hostname on a server. It lists what the default install does and
does not do, and gives two reverse proxy recipes. Read [Security](../README.md#security) first: `sproutd serve` is not a
sandbox, it is not multi-tenant, and apps run as your user.

## What the default install does

- **Listens on loopback only.** `sproutd serve` binds `127.0.0.1` and `::1` on port 8787. `--listen [HOST:]PORT` changes
  that. Binding any other address prints `listening beyond this machine` with the reason to put a proxy in front.
- **No TLS.** The daemon speaks plain HTTP. HTTPS comes from the proxy in front of it.
- **No admin surface on the network.** The operator API (`sproutd status`, `list`, `logs`, `reload`) is a unix socket
  with mode 0600 in the state directory, which has mode 0700, and every call needs the bearer token in that directory.
  The modes keep other users of the machine away from it. An app can reach it, because apps run as your user (see
  [operations.md](operations.md), section 6).
- **One more port for each `dev.port`.** An app whose wrangler file sets `"dev": {"port": N}` is also served on port N, on
  the same addresses as the main port. With `--listen` on a public address that is another public door, and the firewall
  is yours.
- **Routing is by host name.** The daemon picks the app from the `Host` header. A request to the bare address answers
  404.

## Name the public host in `routes`

An app is reached by the names in its wrangler `routes`. Without `routes`, an app is `NAME.localhost` only. Setting
`routes` turns `NAME.localhost` off (checked: `Host: NAME.localhost` answered 404 once the app had a `routes` entry), so list every name the app should answer to:

```jsonc
{
  "name": "visits",
  "main": "src/index.js",
  "compatibility_date": "2026-12-01",
  "routes": [{ "pattern": "visits.example.com", "custom_domain": true }]
}
```

Each app needs its own host name. A route is `HOST` or `HOST/PREFIX`; wildcard host names, ports, schemes and a `*` in the
path are refused (operations.md, section 6, "Routing").

## The proxy must keep the Host header

Because routing is by host name, a proxy that rewrites `Host` to `127.0.0.1:8787` sends every request to the 404.
Both recipes below keep the `Host` the client sent.

### Caddy

```
visits.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

Caddy serves a site address that is a domain name over HTTPS by itself ([reverse proxy quick start](https://caddyserver.com/docs/quick-starts/reverse-proxy)). For a plain HTTP upstream, `reverse_proxy`
passes the incoming `Host` through unchanged ([reverse_proxy, "Defaults"](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)),
so there is nothing to add. Do not add `header_up Host ...`.

Checked on a boat VM with sproutd 2026.12.18 and Caddy 2.11.9, on a plain HTTP site address (`http://app.example.test:2080`) and an app with a `routes` entry for `app.example.test`: the request through Caddy reached the app with the `Host` the client sent (`app.example.test:2080`, the port is ignored for routing). The HTTPS and certificate step was not run.

### Cloudflare Tunnel

With a locally managed tunnel, `~/.cloudflared/config.yml`:

```yaml
tunnel: <TUNNEL-UUID>
credentials-file: /home/USER/.cloudflared/<TUNNEL-UUID>.json
ingress:
  - hostname: visits.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
```

Leave `originRequest.httpHostHeader` unset: it is the setting that replaces the `Host` header on requests to the local
service, and its default is empty ([origin parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/)).
In a dashboard-managed tunnel, leave the "HTTP Host Header" field of the public hostname empty. The ingress file format
is in [configuration file](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/),
and creating the tunnel in [create a locally managed tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/).

Not run: the Cloudflare Tunnel snippet needs a Cloudflare account and tunnel credentials. It follows the pages above and
was not tested against sproutd.

With a tunnel, sproutd can stay on loopback and the machine needs no open inbound port.

### Cloudflare Access in front

To ask people to sign in before a request reaches the app, add a self-hosted Access application for the same public
host name, with an Allow policy ([self-hosted applications](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/);
its page says applications are deny by default until a policy allows). Access decides who reaches the host name. sproutd
does not see the login. Access only covers requests that arrive through Cloudflare, so use it with the tunnel and keep the
listener on loopback: a request that reaches sproutd another way, for example straight to sproutd on a public
address, or to a second port from `dev.port`, does not pass through Access. A Caddy site on a public address is such a path.

## Limits

- Apps run as your user with limits only: [README](../README.md#security) and [SECURITY.md](../SECURITY.md).
- sproutd itself has no TLS and no login.
- Not measured here: how much traffic a proxy in front of sproutd adds.
