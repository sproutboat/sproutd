// The memory survey's app set as an input of the release benchmark.
//
// Generated from the survey's own records: results/{group}.jsonl (rows, and therefore which engines each app has a
// number on), apps/*/survey.json (the measured request), prep/prep.ts (the template specs) and the survey's pins.
// The source pins are provenance, not copies: no third-party code lives in this repository, and the loader only
// accepts a prepared tree whose PIN.json says it was built from the same repo, commit and path.
//
// status: "ok" is an app the survey measured on both engines. "refused:sproutd" means the app does not compile for
// sproutd (the survey's generation); it is kept so a release run can show the refusal and so a later generation can
// flip it. "no-workerd-row", "no-sproutd-row", "needs-live-key", "unmeasured" and "unbuildable" say why there is no
// number. The loader excludes every status but "ok" unless --include-refused is given.
//
// secrets holds dummy values with the right shape only. None of them is a credential, and the loader rejects any
// value that does not carry the "survey-dummy" marker.

export type SurveyEngine = "sproutd" | "workerd";
export type SurveyGroup = "cf-examples" | "templates" | "heavy";
export type SurveyRequest = { method: "GET" | "POST"; path: string; body?: "item" | "users" | "png" | "bigjson"; headers?: Record<string, string> };
export type SurveyWebSocket = { path: string; message: string; intervalMs?: number };
export type SurveySource =
  | { kind: "repo"; repo: string; sha: string; path: string }
  | { kind: "local"; local: string };
export type SurveyApp = {
  /** Scan-spec id: above the corpus and the bench ids, below nothing else the release harness mints. */
  id: number;
  name: string;
  group: SurveyGroup;
  source: SurveySource;
  /** True when the source can be fetched with no credential; a private repository is false. */
  public: boolean;
  boot: string;
  request: SurveyRequest;
  ws?: SurveyWebSocket;
  secrets: Record<string, string>;
  vars?: Record<string, string | number>;
  status: "ok" | "refused:sproutd" | "no-workerd-row" | "no-sproutd-row" | "needs-live-key" | "unmeasured" | "unbuildable";
  engines: SurveyEngine[];
  note: string;
  seed?: string;
  /** The survey's own wrapper puts a GET /__health route in front of the example; the handler is unchanged. */
  shim?: boolean;
  assets?: boolean;
};

/** The pins the survey measured, repeated here so a run can be compared with the results without opening the survey. */
export const SURVEY_PINS = {
  cfExamples: { repo: "cloudflare/cloudflare-docs", sha: "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd" },
  templates: {
    "cloudflare/templates": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
    "honojs/starter": "c59d199151b2f54d03dc2c2ccd9dd18654e9e7a2",
    "honojs/examples": "3b0b62875a0e1265763fea1c6388866d5697ef81",
  },
  workerd: "1.20261203.1",
  generation: { channel: "alpha-26", abi: "8764ffd9a703d9cbeb5d28375e07ed21b9cfa24d0d0e1c911cecb863b7af1901" },
  measured: "2026-12-07",
} as const;

export const APPS: SurveyApp[] = [
  {
    "id": 800001,
    "name": "return-json",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/return-json.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / returns Response.json({hello:'world'})"
  },
  {
    "id": 800002,
    "name": "return-html",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/return-html.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / returns the example's static HTML page"
  },
  {
    "id": 800003,
    "name": "logging-headers",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/logging-headers.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / logs the whole request Headers as a Map and returns 'Hello world'"
  },
  {
    "id": 800004,
    "name": "103-early-hints",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/103-early-hints.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / serves the HTML page with a Link: </test.css> preload header (the early-hints demo)"
  },
  {
    "id": 800005,
    "name": "accessing-the-cloudflare-object",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/accessing-the-cloudflare-object.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / returns request.cf as JSON (the object is present; geo fields are not populated locally)"
  },
  {
    "id": 800006,
    "name": "aggregate-requests",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/aggregate-requests.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches two jsonplaceholder todos in Promise.all and returns them as JSON"
  },
  {
    "id": 800007,
    "name": "alter-headers",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/alter-headers.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches https://example.com, clones the response and adds/deletes/sets headers"
  },
  {
    "id": 800008,
    "name": "cors-header-proxy",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/cors-header-proxy.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / serves the example's demo HTML page (the /corsproxy/ path needs the old cloudflareworkers demo API)"
  },
  {
    "id": 800009,
    "name": "country-code-redirect",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/country-code-redirect.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / with no cf.country falls through to fetch https://example.com"
  },
  {
    "id": 800010,
    "name": "extract-cookie-value",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/extract-cookie-value.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "cookie": "__uid=abc123"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / with Cookie: __uid=abc123 parses it with the cookie package and echoes the value"
  },
  {
    "id": 800011,
    "name": "fetch-json",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/fetch-json.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches jsonplaceholder's todo/1, re-reads it as JSON and returns it"
  },
  {
    "id": 800012,
    "name": "geolocation-hello-world",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/geolocation-hello-world.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / renders the cf field list as HTML (fields are absent locally)"
  },
  {
    "id": 800013,
    "name": "geolocation-custom-styling",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/geolocation-custom-styling.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / renders the hour-based gradient page from cf.timezone (absent locally; the page still renders)"
  },
  {
    "id": 800014,
    "name": "protect-against-timing-attacks",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/protect-against-timing-attacks.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "authorization": "123"
      }
    },
    "secrets": {
      "MY_SECRET_VALUE": "survey-dummy-123"
    },
    "vars": {
      "MY_SECRET_VALUE": 123
    },
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / with Authorization matching the binding runs the constant-time compare (the survey's serve config has no secrets file, so the binding is the baked number 123)"
  },
  {
    "id": 800015,
    "name": "read-post",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/read-post.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "POST",
      "path": "/",
      "body": "item"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "POST / with a small JSON body reads and echoes it (the example's documented JSON form path)"
  },
  {
    "id": 800016,
    "name": "fetch-html",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/fetch-html.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / is forwarded to https://example.com with fetch(remote, request)",
    "shim": true
  },
  {
    "id": 800017,
    "name": "respond-with-another-site",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/respond-with-another-site.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / proxies to https://example.com"
  },
  {
    "id": 800018,
    "name": "post-json",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/post-json.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / POSTs the example's JSON to examples.cloudflareworkers.com (404 there) and returns the gathered body with status 200"
  },
  {
    "id": 800019,
    "name": "modify-request-property",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/modify-request-property.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / builds a new POST Request to https://example.com/api.js (404 there) and returns the origin response"
  },
  {
    "id": 800020,
    "name": "images-workers",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/images-workers.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/83eb7b2-5392-4565-b69e-aff66acddd00/public"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET /<id>/public fetches imagedelivery.net with the example's empty account hash: the CDN answers 400 (any HTTP answer is up)"
  },
  {
    "id": 800021,
    "name": "redirect",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/redirect.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / returns the example's fixed 301 to https://example.com (any HTTP answer is up)"
  },
  {
    "id": 800022,
    "name": "block-on-tls",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/block-on-tls.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / reads request.cf.tlsVersion: not populated behind the harness's plain-HTTP peer, so the example answers 403 by its own rule"
  },
  {
    "id": 800023,
    "name": "conditional-response",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/conditional-response.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "POST",
      "path": "/",
      "body": "item"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "POST / takes the example's method branch and answers 'Response for POST'",
    "shim": true
  },
  {
    "id": 800024,
    "name": "bulk-redirects",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/bulk-redirects.mdx"
    },
    "public": true,
    "boot": "/bulk1",
    "request": {
      "method": "GET",
      "path": "/bulk1"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET /bulk1 returns the map's 301 to examples.cloudflareworkers.com/redirect2"
  },
  {
    "id": 800025,
    "name": "bulk-origin-proxy",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/bulk-origin-proxy.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / with Host example.com (not a key in ORIGINS) proxies the request unchanged to example.com",
    "shim": true
  },
  {
    "id": 800026,
    "name": "ab-testing",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/ab-testing.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / with no cookie picks a group and proxies to http://example.com/control/ (404 there; Host example.com is the pass-through origin)",
    "shim": true
  },
  {
    "id": 800027,
    "name": "cache-api",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/cache-api.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / misses caches.default, fetches the request (example.com), stores it with s-maxage=10; later requests are cache hits",
    "shim": true
  },
  {
    "id": 800028,
    "name": "cache-post-request",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/cache-post-request.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "POST",
      "path": "/",
      "body": "item",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "POST / hashes the body with SHA-256 for the cache key and passes the POST to example.com (405 there), caching it",
    "shim": true
  },
  {
    "id": 800029,
    "name": "cache-using-fetch",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/cache-using-fetch.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches the request with cf.cacheTtl/cacheEverything and a custom cache key",
    "shim": true
  },
  {
    "id": 800030,
    "name": "cache-tags",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/cache-tags.mdx"
    },
    "public": true,
    "boot": "/?uri=https://example.com/",
    "request": {
      "method": "GET",
      "path": "/?uri=https://example.com/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET /?uri=https://example.com/ fetches the uri with cf.cacheTags and returns its cache/last-modified headers"
  },
  {
    "id": 800031,
    "name": "data-loss-prevention",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/data-loss-prevention.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches example.com's text/html and runs the email/phone/credit-card scan over it",
    "shim": true
  },
  {
    "id": 800032,
    "name": "debugging-logs",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/debugging-logs.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches example.com; the good response passes through, the catch path posts the stack via waitUntil",
    "shim": true
  },
  {
    "id": 800033,
    "name": "hot-link-protection",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/hot-link-protection.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches example.com's text/html; with no image/referer it returns the origin response",
    "shim": true
  },
  {
    "id": 800034,
    "name": "modify-response",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/modify-response.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/todos/1",
      "headers": {
        "host": "jsonplaceholder.typicode.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET /todos/1 proxies to that JSON origin, then rewrites status/statusText/body (the example's status 500 is its own)",
    "shim": true
  },
  {
    "id": 800035,
    "name": "rewrite-links",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/rewrite-links.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches example.com's text/html and rewrites a/img links with HTMLRewriter",
    "shim": true
  },
  {
    "id": 800036,
    "name": "security-headers",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/security-headers.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches example.com and sets the security headers; cf.tlsVersion is absent locally so the example answers 400 by its own rule",
    "shim": true
  },
  {
    "id": 800037,
    "name": "turnstile-html-rewriter",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/turnstile-html-rewriter.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "vars": {
      "SITE_KEY": "0x4AAAAAAAsurveysitekey"
    },
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / fetches example.com's HTML and appends the Turnstile script/widget with HTMLRewriter",
    "shim": true
  },
  {
    "id": 800038,
    "name": "analytics-engine",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/analytics-engine.mdx"
    },
    "public": true,
    "boot": "/__health",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com"
      }
    },
    "secrets": {},
    "status": "no-workerd-row",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / writes two Analytics Engine data points around a pass-through fetch(url) to example.com",
    "shim": true
  },
  {
    "id": 800039,
    "name": "auth-with-headers",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/auth-with-headers.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/",
      "headers": {
        "host": "example.com",
        "x-custom-psk": "mypresharedkey"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / with the example's preshared header proxies the request to example.com (boot is GET / without the header: 403, any HTTP answer is up)"
  },
  {
    "id": 800040,
    "name": "geolocation-app-weather",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/geolocation-app-weather.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / builds a waqi weather URL from cf.latitude/longitude: absent locally, the API answers an error object and the page throws (any HTTP answer is up)"
  },
  {
    "id": 800041,
    "name": "spa-shell",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/spa-shell.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "static-asset SPA shell: the assets are baked into the module (env.ASSETS), so GET / rewrites index.html; the API_BASE_URL string var is not delivered by the survey's serve config and the example's own catch keeps the shell",
    "assets": true
  },
  {
    "id": 800042,
    "name": "basic-auth",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/basic-auth.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET / without Authorization answers the example's public homepage; the node:buffer import (Buffer, timingSafeEqual) bundles and runs (COMPATIBILITY.md: PASS)"
  },
  {
    "id": 800043,
    "name": "signing-requests",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/signing-requests.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/generate/hello"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "GET /generate/hello signs a 60 s HMAC token for /hello with the example's default key (node:buffer bundles and runs; COMPATIBILITY.md: PASS)"
  },
  {
    "id": 800044,
    "name": "openai-sdk-streaming",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/openai-sdk-streaming.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {
      "OPENAI_API_KEY": "sk-survey-dummy-not-a-real-key"
    },
    "status": "needs-live-key",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "needs a live OpenAI key"
  },
  {
    "id": 800045,
    "name": "streaming-json",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/streaming-json.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "POST",
      "path": "/",
      "body": "users"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "POST / pipes a 20-user JSON body through @streamparser/json-whatwg and returns the names as they stream in (COMPATIBILITY.md: PASS)"
  },
  {
    "id": 800046,
    "name": "websockets",
    "group": "cf-examples",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/cloudflare-docs",
      "sha": "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd",
      "path": "src/content/docs/workers/examples/websockets.mdx"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "ws": {
      "path": "/",
      "message": "hello"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "the example upgrades every path to a Hono WebSocket and echoes each message; the harness drives 1/10/50 ws clients sending 'hello' (COMPATIBILITY.md: PASS)"
  },
  {
    "id": 800047,
    "name": "hono-starter-workers",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/starter",
      "sha": "c59d199151b2f54d03dc2c2ccd9dd18654e9e7a2",
      "path": "templates/cloudflare-workers"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "Hono's Cloudflare Workers starter; GET / renders the index page; no build step"
  },
  {
    "id": 800048,
    "name": "hono-starter-workers-vite",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/starter",
      "sha": "c59d199151b2f54d03dc2c2ccd9dd18654e9e7a2",
      "path": "templates/cloudflare-workers+vite"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "the Hono starter with Vite; compile refused for the survey's sproutd generation (shared-runtime ABI)"
  },
  {
    "id": 800049,
    "name": "hono-starter-honox",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/starter",
      "sha": "c59d199151b2f54d03dc2c2ccd9dd18654e9e7a2",
      "path": "templates/x-basic"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "HonoX: built with `bun run build` before compile"
  },
  {
    "id": 800050,
    "name": "hono-basic",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/examples",
      "sha": "3b0b62875a0e1265763fea1c6388866d5697ef81",
      "path": "basic"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "Hono's basic example; GET / returns the greeting; no build step"
  },
  {
    "id": 800051,
    "name": "hono-blog-kv",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/examples",
      "sha": "3b0b62875a0e1265763fea1c6388866d5697ef81",
      "path": "blog"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/api/posts"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "config from wrangler.example.toml; KV posts"
  },
  {
    "id": 800052,
    "name": "hono-durable-objects",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/examples",
      "sha": "3b0b62875a0e1265763fea1c6388866d5697ef81",
      "path": "durable-objects"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "Durable Object counter example; GET / reads the counter"
  },
  {
    "id": 800053,
    "name": "hono-env-vars-stripe",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/examples",
      "sha": "3b0b62875a0e1265763fea1c6388866d5697ef81",
      "path": "env-vars"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {
      "STRIPE_SECRET_KEY": "sk_test_survey_dummy"
    },
    "status": "unbuildable",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "upstream is broken: its package.json has no hono"
  },
  {
    "id": 800054,
    "name": "hono-jsx-ssr",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/examples",
      "sha": "3b0b62875a0e1265763fea1c6388866d5697ef81",
      "path": "jsx-ssr"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "JSX server-side rendering example; compile refused for the survey's sproutd generation (shared-runtime ABI)"
  },
  {
    "id": 800055,
    "name": "hono-serve-static",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "honojs/examples",
      "sha": "3b0b62875a0e1265763fea1c6388866d5697ef81",
      "path": "serve-static"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "assets"
  },
  {
    "id": 800056,
    "name": "tpl-chanfana-openapi",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "chanfana-openapi-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "Chanfana OpenAPI template; GET / serves the generated spec page; no build step; it compiles, but its invoke tables insert the template's `handler` thunk into the frozen runtime's common range, so packing it next to any other app would misdispatch common slots (the pack refuses it)"
  },
  {
    "id": 800057,
    "name": "tpl-d1",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "d1-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "the only route reads a table the template's migrations create; the migrations must run first"
  },
  {
    "id": 800058,
    "name": "tpl-d1-starter",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "d1-starter-sessions-api-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/api/orders"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "the worker creates its own tables on first request"
  },
  {
    "id": 800059,
    "name": "tpl-to-do-list-kv",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "to-do-list-kv-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "built with `bun run build`"
  },
  {
    "id": 800060,
    "name": "tpl-hello-world-do",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "hello-world-do-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "minimal Durable Object template; GET / calls the object"
  },
  {
    "id": 800061,
    "name": "tpl-durable-chat",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "durable-chat-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "ws": {
      "path": "/parties/chat/bench",
      "message": "{\"type\":\"add\",\"id\":\"bench\",\"user\":\"bench\",\"role\":\"user\",\"content\":\"hi\"}",
      "intervalMs": 500
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "hibernating WebSocket chat Durable Object (partyserver); the load is WebSocket clients"
  },
  {
    "id": 800062,
    "name": "tpl-r2-explorer",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "r2-explorer-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {
      "ADMIN_PASSWORD": "survey-dummy-password"
    },
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "needs ADMIN_PASSWORD; the stub in the manifest is not a real secret; refused for this generation: compiling the emitted module fails with `static data exceeds module ABI region` (the region is 1 MiB)"
  },
  {
    "id": 800063,
    "name": "tpl-openauth",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "openauth-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/authorize?client_id=your-client-id&redirect_uri=https%3A%2F%2Fexample.com%2Fcallback&response_type=code"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "OpenAuth template; GET /authorize with a dummy client id; compile refused for the survey's sproutd generation (shared-runtime ABI)"
  },
  {
    "id": 800064,
    "name": "tpl-x402-proxy",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "x402-proxy-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/__x402/health"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "x402 payment proxy; /__x402/health is the route that needs no payment; sproutd's compile exceeded the module ABI region"
  },
  {
    "id": 800065,
    "name": "tpl-nodejs-http-server",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "nodejs-http-server-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "nodejs_compat HTTP server template; sproutd's compile cannot bundle cloudflare:node"
  },
  {
    "id": 800066,
    "name": "tpl-commerce-llms-txt",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "commerce-llms-txt-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/api"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "the ai binding is dropped (sproutd has no engine); /api is the route that does not call it"
  },
  {
    "id": 800067,
    "name": "tpl-vite-react",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "vite-react-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/api/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "Vite + React template; GET /api/ is the worker route; no build step"
  },
  {
    "id": 800068,
    "name": "tpl-react-starter",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "react-starter-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/api/"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "React starter template; GET /api/ is the worker route; no build step"
  },
  {
    "id": 800069,
    "name": "tpl-react-router-starter",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "react-router-starter-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "built with `bun run build`"
  },
  {
    "id": 800070,
    "name": "tpl-react-router-hono",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "react-router-hono-fullstack-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "built with `bun run build`; Vite's output is multi-module (`no_bundle`) and the server entry lazily `import()`s a hashed chunk, which sproutboat's bundler rejects with `dynamic import() is not supported`"
  },
  {
    "id": 800071,
    "name": "tpl-remix-starter",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "remix-starter-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "built with `bun run build`"
  },
  {
    "id": 800072,
    "name": "tpl-astro-blog",
    "group": "templates",
    "source": {
      "kind": "repo",
      "repo": "cloudflare/templates",
      "sha": "9674298a122ac464f8d4d8d2b38c3491d6b35d18",
      "path": "astro-blog-starter-template"
    },
    "public": true,
    "boot": "/",
    "request": {
      "method": "GET",
      "path": "/"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "built with `bun run build`"
  },
  {
    "id": 800077,
    "name": "png-resize",
    "group": "heavy",
    "source": {
      "kind": "local",
      "local": "apps/png-resize"
    },
    "public": false,
    "boot": "/health",
    "request": {
      "method": "POST",
      "path": "/resize?w=384",
      "body": "png"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "a ~1 MB PNG in, a 384x384 PNG out; pure JS decode/resize/encode (no WebAssembly on sproutd, so no image library)"
  },
  {
    "id": 800078,
    "name": "og-image",
    "group": "heavy",
    "source": {
      "kind": "local",
      "local": "apps/og-image"
    },
    "public": false,
    "boot": "/health",
    "request": {
      "method": "GET",
      "path": "/og?title=How%20we%20cut%20cold%20starts%20by%20half%20on%20a%20tiny%20runtime&author=Ada%20Lovelace&tag=Engineering"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "satori-like layout (wrap, measure, flex rows) returning SVG: no wasm rasterizer on sproutd, so the layout is measured, not the PNG encode"
  },
  {
    "id": 800079,
    "name": "big-json",
    "group": "heavy",
    "source": {
      "kind": "local",
      "local": "apps/big-json"
    },
    "public": false,
    "boot": "/health",
    "request": {
      "method": "POST",
      "path": "/ingest",
      "body": "bigjson"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "an 8 MB JSON batch (20,000 rows) parsed, grouped, sorted and answered with a summary"
  },
  {
    "id": 800080,
    "name": "hono-api",
    "group": "heavy",
    "source": {
      "kind": "local",
      "local": "apps/hono-api"
    },
    "public": false,
    "boot": "/health",
    "request": {
      "method": "GET",
      "path": "/api/items?limit=50&offset=100",
      "headers": {
        "authorization": "Bearer survey-token"
      }
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "real Hono with six middlewares (request id, logger, cors, timing, bearer auth, per-ip rate limit) over a 500-item in-memory store"
  },
  {
    "id": 800081,
    "name": "ssr",
    "group": "heavy",
    "source": {
      "kind": "local",
      "local": "apps/ssr"
    },
    "public": false,
    "boot": "/health",
    "request": {
      "method": "GET",
      "path": "/page?id=42"
    },
    "secrets": {},
    "status": "refused:sproutd",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "React 19 renderToString of a medium page: nav, hero, 60 cards, a 40-row table, footer"
  },
  {
    "id": 800082,
    "name": "ssr-preact",
    "group": "heavy",
    "source": {
      "kind": "local",
      "local": "apps/ssr-preact"
    },
    "public": false,
    "boot": "/health",
    "request": {
      "method": "GET",
      "path": "/page?id=42"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "the same medium SSR page as apps/ssr, on preact-render-to-string: React 19 is refused by the compile (its scheduler needs MessageChannel)"
  },
  {
    "id": 800083,
    "name": "d1-heavy",
    "group": "heavy",
    "source": {
      "kind": "local",
      "local": "apps/d1-heavy"
    },
    "public": false,
    "boot": "/health",
    "request": {
      "method": "GET",
      "path": "/search?q=number%201"
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "D1 with 10,000 rows; the measured request is a LIKE scan over all of them, ordered by price, LIMIT 50",
    "seed": {
      "method": "POST",
      "path": "/seed"
    }
  },
  {
    "id": 800084,
    "name": "chat-do",
    "group": "heavy",
    "source": {
      "kind": "local",
      "local": "apps/chat-do"
    },
    "public": false,
    "boot": "/health",
    "request": {
      "method": "GET",
      "path": "/health"
    },
    "ws": {
      "path": "/room/bench",
      "message": "hello from a survey client",
      "intervalMs": 500
    },
    "secrets": {},
    "status": "ok",
    "engines": [
      "sproutd",
      "workerd"
    ],
    "note": "a Durable Object chat room, hibernatable WebSockets: every message is broadcast to every connected client; c10/c50 are 10/50 connected clients"
  }
];

export const GROUPS: SurveyGroup[] = ["cf-examples","templates","heavy"];
