# sproutd control adapter: externally visible behaviour

This is the contract `deploy/api-rs` (Rust) keeps. It was written from the first adapter (a Bun program, deleted on 2026-11-30 once nothing ran it; see git history, `deploy/adapter/adapter.ts`), its client and the deploy staging script, and was checked against that program by a differential test while both existed. Where the source was ambiguous or looked like a bug it is described as it was, in "Quirks kept on purpose" at the end; none of them was changed in the port. Three of the original quirks have since been fixed; they are listed under "Fixed" in section 6.

## 1. Process

| | |
|---|---|
| Listens on | a unix socket, `SPROUTD_ADAPTER_SOCKET` (default `/run/sproutd/adapter.sock`), HTTP/1.1. Any stale file at that path is removed first. Mode `SPROUTD_ADAPTER_SOCKET_MODE` (octal, default `0660`; an unparsable value leaves the mode bind produced). |
| Talks to | sproutd's admin socket, `SPROUTD_ADMIN_SOCKET` (default `/run/sproutd/admin.sock`): one connection per command, newline-framed, space-split lines. |
| Token | `SPROUTD_ADAPTER_TOKEN_FILE` (default `/etc/sproutd/adapter.token`), read once at start, trimmed (JavaScript whitespace), at least 32 characters. Missing, unreadable or short: message on stderr, exit 1, nothing listens. |
| State | `SPROUTD_ADAPTER_STATE` (default `/var/lib/sproutd-adapter`; created `0750` if absent), with `staging/` (`0750`) and `secrets/` (`0700`) created at start. |
| sproutd's state | `SPROUTD_STATE` (default `/var/lib/sproutd`), read only: `<id>.versions/<vid>.so`. |
| Tail handshake | `SPROUTD_ADAPTER_TAIL_HANDSHAKE_MS` (default `10000`; unset, empty, zero or unparsable means the default): how long `GET /v1/tail` waits for sproutd's `ok tailing`. |
| Startup log | one JSON line on stdout once the socket is listening: `{"adapter":"listening","socket":"<listen>","admin":"<admin>"}`. |
| Other logs | stderr, only for unexpected failures: `adapter: <METHOD> <pathname>: <message>`. Nothing is logged per request, for 4xx, or for tokens. |
| Signals | none handled. SIGTERM/SIGINT end the process at once (exit by signal); the socket file stays until the next start (systemd's `RuntimeDirectory` removes it). In-flight requests are cut. |
| Body bound | 65 MiB (`64 MiB + 1 MiB`). A `Content-Length` above it is answered `413` with an empty body and `Connection: close` before authentication; a body that grows past it while being read is the same. |
| Concurrency | requests run concurrently; admin sequences for one app id are serialised in the order they take the app's lock (deploy, rollback, secrets, hosts, limits, delete; see "Deploy ordering" below). A client that disconnects does not cancel a started sequence. |

## 2. Request rules

* **Authentication, first.** `Authorization: Bearer <token>`. The value has `/^Bearer\s+/i` removed if present (a bare
  token is accepted too). Compared as SHA-256 digests in constant time. Missing or wrong: `401 {"error":"unauthorized"}`,
  before routing, so unknown paths also answer 401 without a token.
* **Owner.** `X-Sb-Owner` names the acting owner. Header bytes are read as Latin-1 (a UTF-8 owner is hashed as its
  Latin-1 reading); repeated headers are joined with `, `. Required (`400 {"error":"X-Sb-Owner is required"}`) when
  absent, empty, longer than 256 characters, or containing NUL.
* **App id** (never taken from the caller): `<project>_<first 12 hex of sha256("owner\0" + owner)>`.
* **Project name**: `/^[a-z0-9](?:[a-z0-9-]{1,49}[a-z0-9])?$/`, so one character, or three to fifty-one (an app id is the name, `_` and 12 hex digits, and the daemon takes 64) with `-` only
  inside (two characters are not a valid name). Else `400 {"error":"invalid project name"}`.
* **Paths** are matched after dot-segment resolution (`/v1/x/../health` is `/v1/health`); a trailing slash, an
  uppercase action or an extra segment is `404 {"error":"not found"}`. The query is ignored for routing.
* **Replies** are JSON with `content-type: application/json;charset=utf-8`, compact, keys in the order shown below. An
  error is `{"error": <message>, ...extras}`.
* **Check order inside a project route:** token, then (for `/v1/projects/...`) owner, then project name, then the
  verb's own checks.
* **Admin arguments** (ids, paths, hosts, limits) may not be empty or contain whitespace (JavaScript `\s`) or NUL:
  `400 {"error":"invalid argument"}`. So no caller input can become a second admin command.

## 3. Errors common to every route

| Status | Body | When |
|---|---|---|
| 400 / 404 / 409 / 422 / 413 / 500 | `{"error": ...}` | as listed per route |
| 409 | `{"error": "<text after 'error '>"}` (or `sproutd refused`) | sproutd answered `error ...` to a verb that had to succeed |
| 503 | `{"error":"sproutd admin socket unavailable"}` | any I/O error of kind not-found or connection-refused (the admin socket is missing or dead; the same mapping applies to file errors) |
| 504 | `{"error":"sproutd did not answer the tail request in time"}` | `tail` only: sproutd accepted the admin connection but sent no reply line within the tail handshake time |
| 500 | `{"error":"adapter failure"}` and a stderr line | anything else: admin timeout (45 s per command: sproutd's swap waits for the old worker's work for at most 30 s), admin closed without a reply, unparsable `versions`/`logs` JSON, other I/O errors |
| 404 | `{"error":"unknown app","reason":"unknown-app"}` | an owner route that needs an existing app has none |

## 4. Routes

### Operator scope (no owner)

* `GET /v1/health`: sends `list`. `200 {"ok":true,"apps":<n>}` where n counts `app ` lines.
* `GET /v1/apps`: `200 {"apps":[{"id","state","module","hosts":[...]}]}`, one per `app <id> <state> <module> <host>...`
  line of `list`, split on single spaces (a short line leaves out the missing keys). A `list` that answers `error ...` is an empty list.

### Owner scope

* `GET /v1/projects/:p`: `200 {"id","exists":false}` for an unknown app, else
  `{"id","exists":true,"state","hosts","activeVersion","versions","limits"}`. `versions` is sproutd's `versions` JSON
  passed through, newest first; `activeVersion` is the id of the first entry whose `active` is truthy, or null;
  `limits` is `{memoryMb,cpuMs,wallMs,storageMb}` from `limits <id>` (`memory-mb` etc.; absent keys omitted).
  Admin lines: `list`, `versions <id>`, `limits <id>`.
* `GET /v1/projects/:p/versions`: `404 unknown-app`, else `200 {"id","versions"}`.
* `GET /v1/projects/:p/logs?lines=N` (default 100): N is `Number(...)` and must be an integer 1..1000 (so `5.0`, `0x10`,
  ` 5 `, `1e2` pass; empty, `abc`, `0`, `1001` do not): `400 {"error":"lines must be 1 to 1000"}`, checked before the app.
  Then `404 unknown-app`, then `logs <id> <N>`, `200 {"id","lines":<sproutd's JSON>}`.
  With `since`, `until` or `skip` (a present parameter; digits only, 1 to 15, else `400 {name} must be a whole number`, after the `lines` check and before the app; `lines` defaults to 1000)
  it is a window: `logs <id> <N> [since S] [until U] [skip K]`, `200 {"id","lines","windowed":true,"more","next":{"until","skip"}}` (`next` only when `more`). A host that
  lacks the window verb (the old native-host answers `unknown command` to five words; the `usage: logs ID [1-1000]` refusal counts too) is answered with the last N lines and no `windowed`; any other refusal is the usual 409.
* `PUT /v1/projects/:p/limits`: body JSON object (an array is accepted too and is empty-or-invalid), else
  `400 {"error":"limits must be a JSON object"}`. Then `404 unknown-app`, then each entry in body order is validated:
  unknown key `400 unknown limit <k>`; value must be an integer in range else
  `400 <k> must be an integer from <min> to <max>`. Ranges: `memoryMb` 8..4096, `cpuMs` 10..600000, `wallMs` 100..600000,
  `storageMb` 1..1048576. Sends one `limits <id> memory-mb N cpu-ms N ...` (not sent for an empty object).
  `200 {"id","ok":true}`. Integral JSON floats (`128.0`, `1e2`) count as integers.
* `PUT /v1/projects/:p/hosts`: body `{"hosts":[...]}`, every entry a route key (below), else `400 {"error":"hosts must be an array of routes (lowercase hostname, optionally followed by /prefix)"}`.
  Then `404 unknown-app`. The list is a set (duplicates collapse): hosts the app has and the set lacks get `unhost <h>`
  (must answer `ok`), then missing ones `host <id> <h>`, whose final line must be exactly `ok` else
  `409 {"error":"<h>: <text after 'error '>"}`. `200 {"id","hosts":[sorted]}`.

**Route keys.** A `hosts` entry (here and in a record) is `hostname` or `hostname/prefix`. The hostname is
  `/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/`. The prefix is 1 to 8 segments, each 1 or more of `A-Za-z0-9._~-` and
  well-formed `%XX` escapes, never `.` or `..`, no trailing slash, at most 200 bytes; the whole key at most 255 bytes.
  The prefix is case-sensitive and not decoded. sproutd picks the app by the longest matching prefix (`/docs` matches `/docs`
  and `/docs/...`, not `/docsx`), else the bare hostname; the app sees the full URL. Two apps cannot hold one exact key.
* `PUT /v1/projects/:p/secrets`: body `{"secrets":{...}}` (object, not array, not null) else
  `400 {"error":"secrets must be an object"}`. Then `404 unknown-app`; stage the secrets file (section 5, `422` possible);
  `409 {"error":"no active version"}` if no version is active. If the active version's `secrets` path equals the staged
  path (both none counts): prune, `200 {"id","changed":false}`. Else the stored module
  (`<state>/<id>.versions/<active id>.so`, `404 unknown-version` if missing) is redeployed:
  `deploy <id> <stored> [<secrets path>]`, the active version must be unchanged (else `500 sproutd is serving a different version than the one requested`), prune,
  `200 {"id","changed":true}`.
* `POST /v1/projects/:p/rollback`: body `{"vid":"<16 lowercase hex>","secrets":{...}?,"force":<bool>?}` else `400 vid must be 16 hex digits`
  (before anything else). `404 unknown-app`; stage secrets (`422` possible); find `vid` in `versions` and require
  `<state>/<id>.versions/<vid>.so` to exist else `404 {"error":"version is not stored","reason":"unknown-version"}`.
  If that version's `secrets` equals the staged path: `rollback <id> <vid>`, prune, `200 {"id","vid","via":"rollback"}`.
  If it differs and that version's secrets file is gone (the prune wipes the files of replaced versions): `409 {"error":"version <vid> ran with secrets that were wiped from this host: send force to roll back the code with the current secrets","reason":"secrets-wiped"}`, nothing sent, unless the body says `"force":true`.
  Otherwise `deploy <id> <stored> [<secrets>]`, check the active vid is `vid` (else `500 ... requested`), prune,
  `200 {"id","vid","via":"deploy"}`.
* `POST /v1/projects/:p/deploy`: multipart/form-data (see below), `200 {"id","vid","created"}`.
* `DELETE /v1/projects/:p[?purge=1]`: if the app does not exist `200 {"id","removed":false}` (and `purge` is not run).
  Else `remove <id>`, delete `secrets/<id>/` and `staging/<id>/` recursively, then if `purge=1` `purge <id>`;
  `200 {"id","removed":true,"purged":<bool>}`.
* `GET /v1/tail?projects=a,b`: owner required; `projects` is a comma list (empties dropped) of valid project names,
  else `400 {"error":"projects must be a comma list of project names"}`. Sends `tail <id> <id>...` (duplicates kept) and waits
  for the first reply line; one not starting with `ok tailing` is `409 {"error":"<text>"}` (e.g. unknown app).
  Otherwise `200`, `content-type: application/x-ndjson`, `x-sb-tailing: <count from the reply>`, chunked, and every
  line sproutd sends is written as `<line>\n` **only if** it parses as a JSON object whose `type` is `"dropped"` or
  whose `app` is one of the derived ids; everything else (other apps, non-JSON, non-objects) is dropped. The admin
  socket's write side stays open for the life of the stream; the client closing the HTTP connection closes it.
  Sproutd closing the admin connection ends the HTTP stream (after every line already sent). If sproutd does not
  answer within the tail handshake time (10 s) the admin connection is dropped and the answer is `504`; a refused tail
  also drops the connection. Only `GET /v1/tail` exists (another method is `404`).

Anything else under the prefix, or a known path with the wrong method, is `404 {"error":"not found"}`.

### Deploy in detail

Form fields: `module` (a file part; required), `expectedVid` (string), `secrets` (string, JSON object), `limits` (string, JSON object).
The first part with a given name wins; a field sent as the wrong kind is treated as absent (`module` as plain text is "required").

1. Not parseable as `multipart/form-data` or urlencoded: `400 expected multipart: module, optional secrets and limits (JSON)`.
   Urlencoded has no files, so `400 module is required`.
2. No `module` file: `400 module is required`. Empty, or over 64 MiB: `413 module must be 1 byte to 67108864 bytes`.
   Not starting `7f 45 4c 46`: `400 module is not an ELF shared object`.
3. `vid` = first 16 hex of sha256(module). `expectedVid` present and different: `400 module is <vid>, caller expected <x>`.
4. `secrets`, then `limits`, if present must be JSON objects else `400 <field> must be a JSON object`.
5. **Everything is validated before anything is written or activated**: the secrets are rendered (`422` possible, section 5)
   and every `limits` entry is checked as for `PUT limits` (`400 unknown limit <k>` / `400 <k> must be an integer from <min> to <max>`).
   A refusal here sends no admin line and writes no file, so the previous version stays live untouched.
6. The secrets file is written, and the module is written to `staging/<id>/<vid>.<16 random hex>.so` (`0644`), a path of
   this request's own. Then, serialised with the app's other work: `list` (to learn `created = !exists`), for an existing
   app `versions <id>` (to remember the version that is live), `deploy <id> <path> [<secrets path>]`, `versions <id>`, the
   active version must be `vid` (else `500 sproutd is serving a different version than the one deployed`).
   If `limits` was sent they are applied (`limits <id> ...`), and for a new app only `suspend <id>` then `resume <id>`. Then prune.
   The staged module is removed whatever happens.
7. If `limits`/`suspend`/`resume` fails once the module is live, the adapter restores the previous version (`rollback <id> <previous>`;
   for a redeploy of the same module with different secrets, see below) and
   answers the original error with two more keys: `"state":"rolled-back","activeVersion":"<previous>"`. For a redeploy of the same module with other secrets nothing
   is restored (the old secrets would bring a deleted secret back): the new secrets stay and the answer is `"state":"deployed","activeVersion":"<vid>","failedStep":"limits"`. When there is nothing to
   go back to (a new app) or the restore failed, it says so: `"state":"deployed","activeVersion":"<vid>"` (plus `"rollback":"failed"`
   if the restore was tried). A failure of the final prune answers its error with `"state":"deployed"`, no rollback.
8. `200 {"id","vid","created"}`.

**Deploy ordering.** Deploys, and every other admin sequence for one app id, take that app's lock in the order the requests
reach it, which is after the upload is read and validated and the files are staged; the sequences then run one at a time, each
whole (`list`, `versions`, `deploy`, `versions`, ... with no other request's lines between), so the last to take the lock
is the version left live. Requests for different apps never wait for each other. Two deploys of the same module share
nothing on disk: each has its own staged path, and removes only that.

## 5. Files

* `secrets/<id>/<sha256(text)[0..16]>.env`, mode `0600`, written to `<file>.<pid>.tmp`, chmod, renamed; skipped if present.
  Content-addressed because sproutd stores the *path* and `rollback` re-reads it. Parent directories `0755` subject to the unit's umask (`0027`).
* Text is format v2: the header line `#sproutd-secrets-v2`, then `NAME=VALUE\n` sorted by name (UTF-16 order), where `\`, LF
  and CR in a value are escaped as `\\`, `\n`, `\r`. Nothing is written for no secrets (null/empty) and the version's secrets path is then none.
* Problems (all reported together, `422 {"error":"secrets cannot be represented by sproutd","problems":[{"name","reason"}]}`),
  checked per name in this order: not `/^[A-Za-z_][A-Za-z0-9_]*$/` ("name is not a valid environment variable name"),
  starts `SB_` or `SPROUTBOAT_` ("SB_ and SPROUTBOAT_ names are reserved by sproutd"), value not a string
  ("value is not a string"), NUL in value ("value contains a NUL byte"). If the whole text exceeds 61440 bytes one more
  problem `{"name":"*","reason":"secrets exceed 61440 bytes"}`.
* **Prune** (a wipe): after deploy/rollback/secrets, and at startup for every app sproutd has, if `secrets/<id>/` exists, every `*.env` in it is removed except the
  active version's `secrets` path, a running split's, and the path of the version a probation rollback would go back to when that is another module (the newest
  entry before the active one without `rolledBackAt`; a secrets-only change is not on probation, so the old secrets it replaced are not kept). Nothing is removed
  when no version is active. A deleted secret does not stay on disk in the files of the versions sproutd keeps.
* `staging/<id>/<vid>.<random>.so` (16 hex digits of randomness, one per request) exists only during a deploy; the request that wrote it removes it. Delete removes both directories.
* The adapter never writes under sproutd's state.

## 6. Quirks kept on purpose

These look like bugs or are unspecified in the source; the Rust port reproduces them, and any change should be its own PR.
The numbers are kept from the original list, so 1, 3 and 4 (now fixed, below) are missing here.

2. **Rollback stages secrets before it checks the version**, so a 404 `unknown-version` can leave an unreferenced secrets file until the next prune.
5. **`list` is not checked for `ok`/`error`**: an error reply reads as "no apps", so `GET /v1/projects/:p` says `exists:false`.
6. **Any ENOENT or ECONNREFUSED error is a 503** "sproutd admin socket unavailable", including one from a file operation, not only a missing admin socket.
7. **Auth accepts a bare token** (no `Bearer ` prefix).
8. **`PUT limits` accepts a JSON array** (`[]` is a no-op `200`; a non-empty one is `400 unknown limit 0`).
9. **Header text is Latin-1**, so a UTF-8 owner hashes differently from its Unicode spelling.
10. **`GET /v1/projects/:p` and `DELETE` of an unknown app are `200`** (`exists:false`, `removed:false`) where other verbs are `404`.
11. **A repeated project in `tail`** is subscribed twice.
12. **Bun's 120 s idle timeout** closes idle connections; the Rust adapter has none (control opens a connection per call).

### Fixed

Quirks 1, 3 and 4 above were bugs; `adapter.test.ts` and the Rust tests cover them.

1. **Bad `limits` on deploy** used to answer 400 after the module was live. Now every input, limits included, is validated before
   anything is staged or activated (Deploy in detail, steps 5 to 7); a step that fails after activation rolls back or reports the true state.
   Tests: "a bad limits value is refused before anything is staged, written or activated", "a step that fails after the module is live rolls back to the previous version, or says what is live".
3. **Tail** used to hang when sproutd closed the admin connection and when sproutd never said `ok tailing`. Now the HTTP stream ends
   when the admin side closes, and `ok tailing` has a 10 s timeout (`SPROUTD_ADAPTER_TAIL_HANDSHAKE_MS`) answered `504`; both
   adapters also close the admin connection after a refused tail. Tests: "tail ends the HTTP stream when sproutd closes the admin connection", "tail answers 504 when sproutd never says ok tailing".
4. **Concurrent deploys** of one module to one app used to share `staging/<id>/<vid>.so`. Now each request stages a uniquely named file
   and removes only its own, and deploys apply one at a time under the app's lock (Deploy ordering). Test: "concurrent deploys of one module to one app each stage their own file and both succeed".

## 7. Known differences of the port

* Reason phrase of the oversize reply is `Payload Too Large` (hyper) vs `Request Entity Too Large` (Bun); the status, empty body and `Connection: close` match.
* A JSON number that overflows a double (`1e400`) is a parse error in Rust (`400 limits must be a JSON object`) and `Infinity` in JavaScript (`400 memoryMb must be ...`); both are refused before anything is deployed.
* Integer-like keys in a `limits` object are reordered first by JavaScript, so which invalid key is named first can differ.
* Response headers for a tail are sent as soon as sproutd accepts it (Bun sends them with the first event).
* The multipart parser is the adapter's own: it does what a `FormData` upload sends (quoted `name` and `filename`, `\r\n` framing); RFC 2231 `filename*=`, nested multipart and transfer encodings are not interpreted.
* The request target is normalised only for dot segments; other URL normalisation (backslashes aside) is not.
