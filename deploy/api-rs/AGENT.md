# sproutd host agent: the record verbs

The adapter (`BEHAVIOUR.md`) is the door a control plane uses to reach sproutd's admin socket, one verb at a time. The
agent is the same binary and the same listener with one more verb family: a **desired-state record** per app
(`AppRecord`, schema 1, `src/record.rs`; the rules are pinned by the fixtures under `fixtures/app-record/`).
A control plane's reconciler ships records; the agent applies them to sproutd, keeps them in
`records.sqlite`, and makes sproutd match them again after a restart. Everything in `BEHAVIOUR.md` still holds; this
document only adds. The code is `src/agent/` (routes, apply, reconcile), `src/store.rs`, `src/modules.rs` and `src/assets.rs` (the edge asset tier, section 6); the tests
are `tests/agent.rs` and `tests/assets.rs`. Section 7 (the D1 and R2 data routes) adds a helper process that sproutd starts as the app's own uid. A control plane's own binary can add more routes and background work through the crate's extension points (`src/ext.rs`).

## 1. Process additions

| | |
|---|---|
| Host id | `SPROUTD_AGENT_HOST_ID` (a control plane's own binary may supply one), else minted on first use as `host-<12 hex>` and kept in `records.sqlite` (`meta`). A dash, not an underscore: `placement.host_id` is `^[a-z0-9][a-z0-9-]{0,62}$`, so an id with `_` could never be placed on. Reported by `/v1/snapshot`. |
| Reconcile tick | `SPROUTD_AGENT_RECONCILE_MS` (default `60000`, also for an unparsable value; `0` disables the timer, the start pass still runs). |
| Assets | `SPROUTD_AGENT_ASSETS_DIR` (default `<SPROUTD_ADAPTER_STATE>/assets`): the host asset store, section 6. `SPROUTD_AGENT_EDGE_ROUTES` (default `<assets dir>/routes.json`): where the edge route snapshot is written; unset, the file is written only while the assets directory exists. Empty values count as unset. |
| State | under `SPROUTD_ADAPTER_STATE`: `modules/<sha256>.so` (0644, directory 0750), `records.sqlite`, `agent/secrets.key` (0600, directory 0700, 32 raw bytes, X25519), and from sealed secrets v2 `agent/secrets.kek` (0600, one `sbkek1.<epoch>.<key>` line per KEK epoch, installed by the operator, never created by the agent). `staging/` and `secrets/` as before. |
| Created lazily | none of the three exists until the agent is used: the first record verb creates `records.sqlite` (and mints the host id), the first module upload `modules/`, the first `GET /v1/snapshot` or record with secrets `agent/secrets.key`. A key file of the wrong size is an error, never replaced. |
| Startup | the start pass runs after the listening line is printed, retried every 2 s while the admin socket is unavailable, 30 attempts at most. One more stdout line when it finishes: `{"agent":"reconciled","checked":N,"applied":N,"failed":N,"orphans":N}` (with an `"error"` key, and zeros, if it gave up). Without a `records.sqlite` there is nothing to reconcile: the pass sends no admin line and reports zeros, and neither does the tick, so an adapter that is never used as an agent looks exactly as `BEHAVIOUR.md` describes (files and admin lines included; `differential.test.ts` checks this). |
| SQLite | rusqlite with SQLite compiled in (`bundled`), default journal and synchronous settings. One connection behind a mutex, never held across an await; every record change is one transaction. |

`records.sqlite`:

```sql
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);           -- schema = 1, host_id
CREATE TABLE IF NOT EXISTS records (
  app_id TEXT PRIMARY KEY, owner TEXT, project TEXT,  -- NULL only in a tombstone for an app never recorded
  record_generation INTEGER NOT NULL, placement_generation INTEGER NOT NULL,
  record TEXT,                               -- the accepted record in canonical form (below); NULL as owner
  record_sha256 TEXT,                        -- sha256 of the canonical bytes; NULL as owner
  received_at TEXT NOT NULL,
  applied_generation INTEGER, applied_at TEXT,
  state TEXT NOT NULL,                       -- pending | applied | failed | removed
  error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  applied_rate TEXT,                         -- the `rate` arguments last sent ("50 100", "0"), NULL when unmanaged
  applied_record TEXT );                     -- the record text of the last successful apply (what sproutd runs); NULL until then
                                             -- (added with ALTER TABLE ... ADD COLUMN to a database that lacks it)
CREATE TABLE IF NOT EXISTS owners (owner TEXT PRIMARY KEY, placement_generation INTEGER NOT NULL);
```

**Canonical form**: `serde_json::to_vec` of the validated, typed `AppRecord`: compact, keys in the struct's fixed order
(not as received), unmanaged (`null`) limits left out, `assets_manifest_ref` always present (`null` when the record has none or lacks the key); `bindings[].config` keeps the order it arrived in. Two records
that differ only in key order, in `null` versus absent limits or in `null` versus an absent `assets_manifest_ref` are the same record.
A row stored before `assets_manifest_ref` existed holds text without the key; a `PUT` of the same record with no manifest
matches its digest too (the key removed), so an upgrade does not turn a retried `PUT` into a `conflict`.

Times are UTC text of fixed width, `2026-11-05T09:30:00.000Z`, so text order is time order.

## 2. Routes

All need the token (unix socket) or, on a control plane's own listener, a client certificate. None takes `X-Sb-Owner`:
the record names its owner and the app id is checked against it. A path id that is not shaped like an app id
(`<project>_<12 lowercase hex>`), a module digest that is not 64 lowercase hex, or a method not listed here is
`404 {"error":"not found"}`.

### `PUT /v1/apps/<app_id>`

Body: an AppRecord (JSON object, at most 1 MiB, else `413 {"error":"record must be at most 1048576 bytes"}`). Checks,
in order, before anything is written or sent to sproutd:

1. Body is JSON and validates (`record::validate`): else `400 {"error": <message>, "reason": "invalid", "path": <field>}`
   (`"error":"body is not JSON","path":""` when it does not parse). `app_id` in the path must equal the record's
   (`400 {"error":"does not match the path","reason":"invalid","path":"app_id"}`).
2. Fencing against `records.sqlite` (the row, deleted or not):
   - `record_generation` lower than the stored one: `409 {"error":"stale record","reason":"stale","current_generation":N}`.
   - equal and the canonical bytes equal: `200 {"id","record_generation","state","unchanged":true}` (the stored state is
     reported; nothing runs, even if that state is `failed` or `removed`: the reconcile loop owns retries).
   - equal and the bytes differ: `409 {"error":"record differs for the same generation","reason":"conflict"}`.
   - `placement.host_id` is not this host: `409 {"error":"record is placed on another host","reason":"misplaced","host_id":<this host>}`.
   - `placement.generation` lower than `owners.placement_generation`: `409 {"error":"placement generation is stale","reason":"fenced","current_generation":N}`.
3. The module is in the store: else `409 {"error":"module is not stored","reason":"module-missing","sha256":<sha>}`.
3a. If the record has `assets_manifest_ref` (`assets/<64 hex>`, else `400 invalid` at that path), the manifest is in the asset
   store (section 6): else `409 {"error":"asset manifest is not stored","reason":"assets-missing","manifest":<sha256>}`. After
   the module check, so a record missing both reports the module.
4. Secrets: `secrets.sealed` is a box of version 1 or 2 (the first byte). A v1 box opens with the host's X25519 key for this app id; a v2 box opens with the KEK of its epoch from `agent/secrets.kek`, bound to this host id, the app id, the key name `secrets` and the record's `record_generation` (`src/seal.rs`; the format is described in that file's header). A box that does not open is `422 {"error":"secrets cannot be decrypted","reason":"secrets"}`; a v2 box for an epoch the host holds no key for is `422 {"error":"secrets are sealed under a host key that is not installed on this host","reason":"secrets"}`. The key file is read when a box is opened, so installing a key needs no restart. The opened text
   is a JSON object (else `422 {"error":"secrets are not a JSON object","reason":"secrets"}`), and renders as a v2
   secrets file (else `422 {"error":"secrets cannot be represented by sproutd","problems":[...]}` as `BEHAVIOUR.md`
   section 5; a value that is not a string is one of those problems). An empty object means no secrets file.

Checks 2 to 4 (3a included) run under the app's lock (`serialized`), so two `PUT`s of one app cannot both pass fencing and then
apply out of order; storing the record repeats the fencing checks in the same transaction that writes the row and raises
`owners.placement_generation`. Then, still under the lock, the apply of section 3. Replies:

- `200 {"id","record_generation","state":"applied","vid","created":<bool>,"actions":[...]}`: `actions` lists the record
  steps that sent something (`deploy`, `limits`, `rate`, `hosts`, `suspend`, `resume`), empty when sproutd already
  matched. The worker restart of a new app with limits (section 3, step 3) is part of `limits`, not listed separately.
- Apply failure: the adapter's own error status and body (`409` for a refused admin line, `503` admin socket missing,
  `500` otherwise) plus `"reason":"apply-failed"`, `"state":"failed"`, `"record_generation"`, and after an activation
  the keys `BEHAVIOUR.md` describes for deploy, with its `state` renamed `activation` (`state` is the record's here):
  `"activation":"rolled-back"|"deployed","activeVersion":<vid>` and `"rollback":"failed"` when the restore failed.
  The record stays stored as desired with `state = failed`.

### `GET /v1/apps/<app_id>`

`200 {"id","owner","project","record_generation","placement_generation","applied_generation","state","error","attempts","next_attempt_at","received_at","applied_at","deleted","record":<the stored JSON>}`;
`404 {"error":"unknown app","reason":"unknown-app"}` when no row exists. A tombstone is a row (`deleted:true`,
`state:"removed"`); it keeps the last record, so `record` is null only for the tombstone of an app never recorded.

### `DELETE /v1/apps/<app_id>?record_generation=N[&purge=1]`

`record_generation` is required and a non-negative integer (`400 {"error":"record_generation is required"}` for a
missing or unparsable value); lower than the stored one is `409 stale` (`current_generation`). Under the app's lock:
unknown app (no row): a tombstone is written with generation N (so a late `PUT` below N is stale) and `200 {"id","removed":false}`;
with `purge=1` the app's secrets and staging files are deleted and sproutd's `purge <id>` runs first (unless sproutd has an app of
that id, which is not the agent's to remove), and the answer adds `"purged":<bool>`. Else: `remove <id>` if sproutd has the app,
delete `secrets/<id>/` and `staging/<id>/`, then with `purge=1` `purge <id>` whether or not sproutd still had the app (the app is
removed by now, which is what the verb requires; sproutd's purge deletes the state directory, spool, logs and stored versions and is a
no-op for an id it never saw), so a delete that was plain the first time, or whose purge failed, is erased by a retry with
`purge=1`. sproutd answering `error no state directory` (a host with no app data) is not a failure: `purged:false`. Any other refusal
is `409` and the delete is retried. The row then becomes a tombstone at generation N (`deleted = 1`, `state = removed`, `record` kept
for `GET`), and modules no live record references are pruned (section 3, step 7). `200 {"id","removed":<bool>,"purged":<bool>}`. A
later `PUT` above N brings the app back. The edge route snapshot is rewritten (section 6). A control plane sends `purge=1` only when it is set to purge on delete (off by default), and for a sweep of old tombstones.
**What a purge erases today:** everything of the app in `STATE/<app>/`, because a binding's data is not separate yet: `store.sqlite` (Durable
Object storage, and the KV, queue, R2-metadata and cache data of the app's bindings), `d1/*.sqlite` (D1 databases) and `r2-blobs/` (R2 object
bytes), plus the user D1 backups, the spool, the logs and the stored versions. Team-level resources (KV, D1, R2 and queues in
their own storage units, `STATE/<unit>/`, outliving an app) are the future design: a purge would not reach them, but they do not exist yet, so
today nothing survives it. Backups keep their copies for their retention.

### `PUT /v1/modules/<sha256>`

Body: the raw bytes (`application/octet-stream` or anything; 1 byte to 64 MiB, else
`413 {"error":"module must be 1 byte to 67108864 bytes"}`, and the bare `413` past the body bound, as for deploy).
`400 {"error":"module is not an ELF shared object"}` unless it starts `7f 45 4c 46`;
`400 {"error":"module is <actual>, caller named <path sha256>","reason":"digest-mismatch"}` when the digest differs.
Written to `modules/<sha256>.so` (0644) through a temp file of the request's own and a rename; a file already there is
left alone. `200 {"sha256","vid","stored":<bool: written now>}`.

### `HEAD /v1/modules/<sha256>`

`200` (empty) when stored, `404` otherwise. `GET` is `404 not found` (nothing reads modules back).

### `GET /v1/snapshot`

```
{"host_id","secrets_public_key":<64 hex>,"records":[{"app_id","owner","record_generation","applied_generation","state","deleted"}],
 "orphans":[<sproutd app ids with no row>],"sproutd":{"apps":N} | {"error":"sproutd admin socket unavailable"},
 "assets":{"manifests":N,"blobs":N,"bytes":N,"views":N},
 "seal":{"versions":[1] | [1,2],"kek_fps":{"<epoch>":"<16 hex>"},"stored":{"v1":N,"v2":N},"kek_error"?:true}}
```

`seal` says what the host opens and holds: `versions` gains 2 when a KEK is installed, `kek_fps` is the fingerprint of each installed KEK by epoch (a hash, never the key; the Cloud sends v2 to this host only once it reports the fingerprint the Cloud derives for it), and `stored` counts the live records whose sealed box is a v1 and a v2 one (the check that a regeneration is complete). A key file that cannot be read is reported as no keys and `kek_error`, and never fails the snapshot.

`assets` counts the files in the asset store (`bytes`: manifests plus blobs; all zero before the first upload) and `views` the per-deployment view directories (see "Views" in section 6; their blobs are hardlinks, not counted in `bytes`). Records sorted by `app_id`. The snapshot never fails because sproutd is down: the `sproutd` key says so (and `orphans`
is then empty).

### `POST /v1/reconcile`

Runs a full pass now (one at a time; a second call waits for the running pass and then runs its own) and answers
`200 {"checked","applied":[app ids],"failed":[{"app_id","error"}],"removed":[app ids],"orphans":[...]}`. `checked`
counts the rows that are not tombstones. A pass that cannot `list` answers that error (`503` when sproutd is down).

## 3. Apply

Under the app's lock, with the record already stored as desired (by a `PUT`: `state = pending`, `attempts` reset; a
retry from a pass keeps the count):

1. `list` (exists, hosts, state word), and for an existing app `versions <id>` (active version, its secrets path) and
   `limits <id>`.
2. Module and secrets. Wanted: `module.vid` active with the rendered secrets file (none when `secrets` is null). If the
   app is missing, or the active vid differs, or the active version's `secrets` path differs from the wanted path: write
   the secrets file (content-addressed, as the adapter does), `deploy <id> <modules>/<sha256>.so [<secrets path>] [copies=1]`, then
   `versions` must say `module.vid` is active (else `500 sproutd is serving a different version than the one deployed`).
   Remember the previous active version for the rollback below.
   **Copies.** Whether a version may have process copies of itself is said by its deploy and never inherited (every deploy starts at no),
   so the word `copies=1` rides **every** `deploy` line this agent sends for a record: unless the record has a binding of kind `do` (two workers of one
   Durable Object would overlap) or `limits.copies = 0` (the operator's off switch: an operator writes it, never a user's spec;
   no other value is valid). Storage capture is not in the record: it is host configuration, and the host refuses copies for a captured app at every
   spawn. A daemon from before process copies answers the word with a usage error: the agent sends the same line without it, and if that is accepted it
   remembers (per admin socket file, like the ABI) not to send the word again. The restore of the same module after a failed step keeps the word; a
   rollback to another version (`rollback`, or the legacy HTTP routes) starts at no, so does a generation swap's activation: an eligible app waits for
   its next deploy to have copies again.
   **Copies on, for the same module (2026-11-30).** When the record wants copies (the answer above is yes) and the running version already is the record's module with the
   same secrets (no deploy needed: a same-commit Retry, or any record change that left the module alone), the agent reads `copies <id>`; if it says `eligible=0`
   (the running version was deployed without the word) it deploys the SAME module again with `copies=1`, once: the flag then reads yes and the next push sends
   nothing. Not for an inactive app, a version sproutd rolled back, a record that says no, or a daemon without `copies`. Action name `copies-on`. This runs only in an
   apply (a record push or a retried apply), never in a reconcile pass (the reconcile apply passes `push = false`, also for a row that failed and is retried by a pass), so an install or restart does not redeploy every app.
   Not while a split (canary) runs, because the `deploy` would end the split and a refused one does not bring it back: it waits for a later apply. If a later step of the
   same apply fails, nothing is rolled back (the same module runs, the flag is what the record wants) and the error carries no `activation`; the retry reads the flag
   and goes on to the failed step. A failed `copies <id>` read skips this step only (logged), the rest of the record applies.
   Nor for a module sproutd marked rolled back (`rolledBackAt`), also when the mark is set after the first `versions` read: the versions are read again after the probe and right
   before the deploy, and the redeploy runs only if the record's module still serves alone, unmarked. What stays open is the round trip between that read and the
   `deploy`: the daemon does not refuse a deploy of a marked module or a deploy over a split started by hand, so that window is bounded, not closed (a probation trip or a
   hand-started split inside it is undone once and the probation trips again).
3. Limits: the managed keys (`memory_mb`, `cpu_ms`, `wall_ms`, `storage_mb`) whose value differs from what `limits <id>`
   reported (all managed keys for an app that did not exist before step 2), as one `limits <id> ...` line in that key
   order; for an app that did not exist before step 2 and has any limits, `suspend` then `resume` afterwards (as the
   adapter does on deploy).
3b. Copies off: when the record says no (a `do` binding, or `limits.copies = 0`) and the app kept its module (no deploy in this apply), `copies <id>`
   is read and, if it says `eligible=1`, `limits <id> copies 0` switches the running version off. Nothing is sent to a daemon that answers `copies` with
   `unknown command` (remembered per socket), and the read is skipped for a new app and after a deploy (which started at no).
4. Rate: sproutd has no verb that reports a rate, so `applied_rate` (the arguments this agent last sent) stands in for
   it. When `rate_rps` is managed, `rate <id> N [BURST]` if that differs or the app is new. When it is not managed and a
   rate was sent before, `rate <id> 0` (nothing for a new app). `applied_rate` is updated as soon as the line succeeds.
4b. Services: the record's `services` (binding to callee app id) as `services <id> BINDING=APP,...` (name order, `-` for none) when it differs from the
   `services` of the record this agent last applied (`applied_record`; none for a new app, so a new app with services sends it once). sproutd keeps the
   map and resolves a callee when a call is made, so a callee that is not deployed yet is no reason to wait or to fail. Skipped, with no extra
   admin line, for a record that has none and never had.
5. Hosts: `unhost <h>` for hosts the app has and the record lacks; `host <id> <h>` for the missing ones; a reply other
   than `ok` is `409 {"error":"<h>: <text>"}` (the adapter's `PUT hosts` diff).
   Host claims: before any `unhost`/`host` line, a key the record ADDS (not one the app already has in sproutd) is refused with
   `409 {"error":"<h>: host owned by another account"}` when another owner's app (a live row's applied record; tombstones count
   for nothing; an app with no known owner counts as another's) already routes the same key, the bare host, or a path prefix of it
   on a whole segment (sproutd's own check is for an identical key only, and its lookup takes the longest prefix). Same-owner apps
   may split their own host.
6. Active: `suspend <id>` when `active` is false and the state word is not `suspended`; `resume <id>` when `active` is
   true and it is `suspended`.
7. Commit: `applied_generation = record_generation`, `applied_at`, `state = applied`, `error = NULL`, `attempts = 0`,
   `next_attempt_at = NULL`. Then, best effort (a failure is logged on stderr and the next apply prunes again): after a
   deploy, wipe the secrets files the running app does not need (one more `versions <id>`: only the active version's file, a running split's, and, when it is another module, the one a probation rollback would go back to; a deleted secret must not stay on disk in the files of versions sproutd keeps; the same wipe runs at startup for every app sproutd has); prune `modules/*.so` no live record names.
   Then the edge route snapshot is rewritten (section 6). Tombstones hold no module, and a module younger than 10 minutes is never pruned (the Cloud uploads a module before
   the record that names it, and another app's prune in between must not take it).

A failure in steps 3 to 6 after step 2 activated a new version restores the previous one exactly as the adapter's deploy
does (`after_activation`: `rollback`; when only the secrets changed there is nothing to restore: the new secrets stay, so a deleted secret does not come back, and the reply says `"failedStep"` with the step that failed, the retry then runs that step alone) and the reply carries `activation` and `activeVersion`. Any failure writes `state = failed`, `error` (the
underlying message, not the generic `adapter failure`), `attempts + 1` and
`next_attempt_at = now + min(30 s * 2^(attempts-1), 10 min)`.

Secrets are decrypted only inside the apply and never logged; the rendered file goes where the adapter puts it.

## 4. Reconcile

- **Full pass** (start, `POST /v1/reconcile`): one `list`, then every row that is not deleted: apply when
  `state != applied` or `applied_generation != record_generation` (without waiting for `next_attempt_at`: a restart or
  an operator asking is a reason to try now); otherwise compare sproutd's view (`list`: exists, hosts as a set,
  `suspended` against `active`; then `versions <id>`: the active vid and its secrets path against the record's) and apply on any difference. To compare the secrets path, `due()` opens the record's sealed secrets and renders them for every applied row on every full pass (the path is the hash of the rendered text), so a row whose secrets cannot be decrypted shows up in `failed` (`422 secrets cannot be decrypted`) on each full pass until the record is replaced; the tick does not do this. A record whose module serves with other secrets (a secret deleted or set, the old ones back after a rollback) is a difference; sproutd's `rolledBackAt` mark does not hold back a secrets-only change (the same module already serves), only a module that is not serving. Every deleted row:
  `remove <id>` (and its `secrets/` and `staging/` directories) when `list` still shows the app. sproutd apps with no row
  are orphans: reported, never removed.
- **Tick**: one `list`; rows not applied are retried once their `next_attempt_at` has passed (whatever their `list` line
  says, so a failing app keeps its backoff); applied rows are applied again when their `list` line differs (missing,
  hosts, suspended). No `versions` calls and no tombstone removals on the tick.
- One pass at a time. Apply inside a pass takes the app's lock like a `PUT`, so a `PUT` and the loop never interleave
  admin lines for one app; a `PUT` that lands during a pass is applied by the `PUT`, and the pass, which re-reads the
  row under the lock, leaves a row that changed and is now applied alone.
- Failures inside a pass are reported (`failed`), stored on the row, and logged on stderr as
  `adapter: reconcile <start|tick|POST /v1/reconcile> <id>: <error>`.

- Every pass (start, POST, tick) rewrites the edge route snapshot first (from the records alone, so also while sproutd is
  unreachable) and again at its end, and prunes the asset store (section 6).

## 5. What is unchanged

Every route in `BEHAVIOUR.md`, its auth, errors and files, and the first stdout line. The adapter's per-verb routes and
the record verbs can be mixed (the Cloud uses only the record verbs; `sbctl`-style tooling may use either), with the one
consequence that a per-verb change (say `PUT hosts`) is undone by the next reconcile pass if a record exists for the app.
`GET /v1/apps` (the operator list) is unchanged; `/v1/apps/<id>` is a different path. Until a record verb is used the
agent leaves no trace (section 1, "Created lazily"), which keeps the contract's "no files until used" rule true.

## 6. The edge asset tier

Static files of a Cloud app are served by edge-rs beside the app, not by the sproutd module. The Cloud pushes them to the
agent the way it pushes modules; the agent keeps a host copy and tells the edge, through a snapshot file, which route keys
(a hostname, or a hostname and a path prefix) have which manifest. The agent stays the only door of the host; the edge never talks to the Cloud.

**Store.** `SPROUTD_AGENT_ASSETS_DIR`: `blobs/<sha256>` (the file bytes) and `manifests/<sha256>.json` (the manifest JSON
exactly as uploaded), files 0644, each written through a temp file
of the request's own and a rename. Created on the first upload. A file already there is left alone but its mtime is
refreshed, so a re-upload of an old file is young for the prune.

Directories: `blobs/` and `manifests/` are created 0755, as is any missing parent. An existing directory is never chmod-ed:
the operator's mode stays (the Cloud install makes the root 2750 setgid). The assets directory and all its parents must be
traversable by the edge's user. The default `<state>/assets` under a 0750 state directory is not, so the Cloud install points
`SPROUTD_AGENT_ASSETS_DIR` at a directory it prepares. A blob reported present by `POST /v1/assets/missing` or checked by a
manifest `PUT`, and a manifest checked by `HEAD` or by a record `PUT`, has its mtime refreshed so a prune between the check and
its use cannot take it.

**Manifest** (one rule set, shared with the control plane's `parseManifest` in its `src/assets.ts`; this crate's
`src/assets.rs`): top-level keys `notFound` (`none`, `single-page-application`, `404-page`) and `runSproutFirst`
(bool, or an array of `/`-anchored globs, optionally `!`-negated) and `files` are required; `headers` and `redirects` are optional
and unknown keys are refused. `files` maps absolute normalised POSIX paths (no empty, `.` or `..` segment, no trailing slash,
no control character or backslash) to `{hash, size, type}` plus optional `br` and `gz` `{hash, size}`; hashes are 64 lowercase
hex, sizes integers in 0..64 MiB, `type` 1 to 255 characters. `headers[]` are `{pattern, set:[[name,value]...], unset:[name...]}`,
`redirects[]` `{from, to, status 300..399}`, at most 2000 of each. Limits: 20,000 files, 4 MiB of JSON, 512 MiB of files and
variants together.

| Route | Answer |
|---|---|
| `HEAD /v1/assets/blobs/<sha256>` | `200` (empty) when stored, `404` otherwise |
| `PUT /v1/assets/blobs/<sha256>` | raw bytes, 0 to 64 MiB (an empty body is stored as an empty file; `413 {"error":"blob must be at most 67108864 bytes"}`); `400 {"error":"digest mismatch","reason":"digest-mismatch","actual":<sha>}`; `200 {"sha256","size","stored":<bool>}` |
| `HEAD /v1/assets/manifests/<sha256>` | `200` when stored, `404` otherwise |
| `PUT /v1/assets/manifests/<sha256>` | the manifest JSON, at most 4 MiB (else `413`); digest of the exact bytes (`400 digest-mismatch`); format (`400 {"error":<message>,"reason":"invalid","path":<field>}`); every blob it names stored, else `409 {"error":"blobs missing","reason":"assets-missing","missing":[<up to 100 sha256>],"missing_count":N}`; `200 {"sha256","ref":"assets/<sha256>","files","bytes","stored"}` |
| `POST /v1/assets/missing` | `{"sha256":[...]}` (at most 60,000, else `413`; a non-digest is `400`) answers `200 {"missing":[...]}`: the blobs the store lacks, in request order, each once |

Same auth as the module routes on both listeners; a digest that is not 64 lowercase hex, an unlisted method, and `GET` are
`404 {"error":"not found"}`. The body bound is the adapter's 65 MiB.

**Edge route snapshot, host claims.** The entries are the keys of live applied records that are active and name a manifest, minus every
key that is contested: claimed by more than one app (counting records without assets and inactive ones, which sproutd routes too), or
under a prefix another owner claims. Each dropped key is logged to stderr (`adapter: edge routes: <key> (<app>) is not served: <why>`).
A shared key is served for no one rather than for the smallest app id, because sproutd gave it to the first claimer.

**Edge route snapshot.** After every successful or failed `PUT /v1/apps`, every delete and every reconcile pass (once at its end and once at its start; the applies inside a pass do not each write) the agent writes
`SPROUTD_AGENT_EDGE_ROUTES` (default `<assets dir>/routes.json`) through the fixed sibling `routes.json.tmp` (truncated on each write, so a failed write leaves one file) and a rename, 0644 (missing parent
directories are created 0755):

```json
{"version":1,"apps":[{"hostname":"example.com","path":"/app","app_id":"shop_ab12cd34ef56","manifest":"/var/lib/sproutd/edge-assets/manifests/<sha256>.json","blobs":"/var/lib/sproutd/edge-assets/blobs"}]}
```

(compact, one line and a newline). One entry per **route key** (a `hosts` entry: `hostname` or `hostname/prefix`, see BEHAVIOUR.md "Route keys") of every live row whose **last applied record** (`applied_record`, what sproutd runs) is
active and has `assets_manifest_ref`, whatever state a newer generation is in: a pending or failed redeploy keeps the
hosts and manifest of the generation still running. Records without a manifest, inactive ones, tombstones and rows never
applied have no entry, so the edge forwards their hosts to sproutd. A row applied before the column existed counts through its
stored record while it is applied. An entry has `hostname` and, for a prefixed key, `path` (the prefix, e.g. `/docs`; absent for a bare host, so a reader that predates
path routes still understands the bare entries). Sorted by hostname, then path (a route key two records share goes to the first app
id; a bare host and a path on the same hostname do not conflict); `version` stays 1; paths absolute. The same state always gives the same bytes and the file is not rewritten when it already holds them,
so the edge's mtime poll does not churn. Nothing is written unless `SPROUTD_AGENT_EDGE_ROUTES` is set or the assets directory
exists, so a host that never uploads assets is unaffected. A failed write is logged on stderr
(`adapter: edge routes: <error>`) and the next event retries.

**Views.** The host confines each worker to one directory of the asset store, `<assets dir>/views/<app id>/` (sproutd's `assets-views DIR` directive; the app id is the one the row is stored under, so it is always a valid app id), so the kernel, not a path check, keeps one tenant's files from another. The agent keeps it in line with the **last applied record** of every live row, whether that record is active or not (the same `applied_record` rule as the edge snapshot), at the same moments as the snapshot (after every `PUT /v1/apps`, every delete, once at the start and once at the end of every reconcile pass, so the startup pass and the tick repair it too), under the same lock:

- `manifest.json`: a **copy** of the stored manifest named by `assets_manifest_ref` (not a link), written through a temp file and a rename, 0644; its mtime is the time of the swap, and it is left alone while it already holds exactly those bytes.
- `blobs/<sha256>`: a **hardlink** of `<assets dir>/blobs/<sha256>` for the identity `hash` of every file the manifest names (the `br`/`gz` variants are not linked). A copy only when the link fails with EXDEV (the store and the views on different filesystems). All blobs are linked first, then `manifest.json` is swapped in, so a worker never sees a manifest naming a file the view lacks; if any blob cannot be linked the old `manifest.json` stays and the next event retries.
- A record with no `assets_manifest_ref` gets an empty view directory (the host needs it to exist); an app that loses its assets is emptied at once.
- Pruning: a blob in a view that the current manifest does not name is removed once `manifest.json` is at least 10 minutes old, so a retiring worker keeps serving its old files for that long. Stray entries of the view other than `manifest.json` and `blobs/` go at once.
- A view directory of an app with no live row (deleted, tombstoned, unknown) is removed. An app with a live row keeps its directory whatever the row's state, **applied or not**: a first deployment is a row from the moment it is accepted, and its worker can be granted the directory (by inode) before the record is marked applied. Only entries named like an app id are touched; other names are left alone.
- A view directory, once it exists, is never replaced (a worker's Landlock rule is on that inode). **Deleting a view directory by hand (`rm -r views/<app id>` to clear derived files) needs a worker restart**: the agent rebuilds the path as a new directory with a new inode, and the running worker's grant is still on the old one, so it cannot read the rebuilt view until sproutd restarts that app's worker (a deploy does it). To clear derived files without a restart, empty the directory and leave the directory itself. Nothing is ever followed through a symlink: a link where a view, a blob or `manifest.json` should be is unlinked and replaced, a linked `views` directory is refused, a stored manifest that is a symlink (or not a regular file) is refused and the view keeps its old `manifest.json`, and a symlink in the store is never linked. Directories are 0755, files 0644.
- Nothing is built unless the assets directory exists, so a host that never uploads assets is unaffected; `views/` is created on first use. A view that cannot be built never fails an apply: it is logged on stderr (`adapter: asset view <app id>: <error>`, `adapter: asset views: <error>`) and retried on the next event. `GET /v1/snapshot` reports the number of view directories as `assets.views`. The views are derived from the store and the records: they can be deleted and are rebuilt, and need no backup.

**Prune.** On every reconcile pass (start, POST, tick), best effort: a manifest no live row names (as its newest or its applied record) is removed when older than
10 minutes; a blob is removed when no kept manifest (named by a live record, or younger than 10 minutes) lists it and it is
older than 10 minutes; temp files older than 10 minutes go too. A kept manifest that cannot be parsed aborts the pass before
any blob is removed (`adapter: prune assets: ...`). Tombstones name nothing.

## 7. Data routes (D1 queries and R2 objects)

SQL against an app's D1 and objects in its R2, for a control plane's `d1 execute` and `r2 object` routes.
Same auth as the record routes. Code: `src/agent/data.rs` (the routes and the relay),
`src/helper.rs` and `src/sandbox.rs` (the helper), `src/d1.rs` and `src/r2.rs` (the query engine and the object store),
`src/safefs.rs` and `src/vfs.rs` (files through a directory descriptor), `src/wire.rs` (the frames between the two), `src/fail.rs`
(the error contract); tests `tests/data.rs`, `tests/heap.rs`, `src/d1/tests.rs`, `src/r2/tests.rs`, `src/safefs/tests.rs`.
Nothing here creates a file unless an object is stored: an unused agent still leaves no trace (section 5).

### Who touches the app's files

**The agent never does.** It runs as the unprivileged `sproutd` user (no capability, `/var/lib/sproutd` read-only, mTLS-facing), and an
app's tree is 0700 and belongs to the app's own uid. For each data request the agent asks sproutd, over the admin socket it already
uses, for a short-lived **helper**: `data-exec <app id> <deadline ms>`. sproutd's privileged side (the fork server, which already
holds `CAP_SETUID`, `CAP_SETGID` and `CAP_CHOWN` to start workers) forks a **supervisor**. The supervisor closes every descriptor but the
request socket (fd 3), becomes the app's uid and gid itself (re-owning a tree left by an earlier uid: `become_tenant`, as for a worker),
drops every capability and sets `no_new_privs`; then it forks the helper and waits for it. Both are forked **into the app's cgroup**
(`clone3` with `CLONE_INTO_CGROUP`, as a worker is, with `cgroup on`): the newest cgroup of the app's worker, so the supervisor and the
helper count against the app's memory and pids limits (`pids.max` is 15: the worker's 9 and room for two helpers of 3 processes and
threads each); when no worker is running, a cgroup of its own with the same limits, removed once the supervisor is reaped. Without
`cgroup on` there is no cgroup to join. **Caps:** the fork server has at most **8** live supervisors, **2** per app uid; above that
`data-exec` answers `error busy` and the agent answers `503 busy` with `retry-after: 1`. It reaps them as they end (every pass of its
loop, which also wakes once a second: a SIGCHLD that lands between two waits cannot leave a zombie behind). The supervisor itself is
confined once it has forked: a seccomp **allowlist** of wait, poll, a `SIGKILL` to its own child (the pid is compared in the filter, no
other `kill` goes through), clock and sleep calls, futex, the allocator's memory calls, signal masks and exit; every other call is
`EPERM`. The helper:

- runs **as the app's own uid and gid** (the one its worker runs as), with **no capability** in any set, `no_new_privs`, an empty environment (but `SB_STORAGE_MAX_BYTES`, the app's storage limit,
  and `SB_LTX_DATABASE`, the database sproutd's config captures) and `RLIMIT_AS` 1 GiB, `RLIMIT_CPU` the deadline plus 2 s,
  `RLIMIT_FSIZE` the storage limit plus 128 MiB, `RLIMIT_NOFILE` 64, `RLIMIT_CORE` 0;
- is the agent's own binary in another mode, `sproutd-api data-helper <STATE> <app id>` (sproutd.conf `data-helper PATH`, the same
  file the agent unit runs), with the request socket on fd 3;
- confines itself before it reads anything (`src/sandbox.rs`, the boundary `restrict_worker` and `restrict_syscalls` give a worker):
  Landlock reaches only the app's directory (everything but execute) and `/dev/urandom`, no TCP bind or connect, and on ABI 6 (Linux
  6.12) signals and abstract unix sockets scoped; a seccomp **denylist** denies new sockets, new processes (threads only), `execve`, every
  way to reach another process (`ptrace`, `process_vm_readv`/`writev`, `process_madvise`, `pidfd_open`, `pidfd_getfd`,
  `pidfd_send_signal`, `kcmp`, `kill`, `tkill`, `tgkill`, `rt_sigqueueinfo`, `rt_tgsigqueueinfo`) and the kernel surface a helper never
  needs (`io_uring`, `bpf`, `perf_event_open`, `userfaultfd`, `keyctl`, `add_key`, `request_key`, `mount` and the new-mount calls,
  `unshare`, `setns`...). A kernel without Landlock ABI 4 means no helper, never an unconfined one. It is a denylist, not an allowlist:
  an allowlist for Rust's runtime and SQLite on two architectures needs a traced call set per architecture that has not been collected, and a
  missed call would be a helper that dies. **Residual risk below Landlock ABI 6** (kernels 6.7 to 6.11 and any older one with ABI 4 or 5):
  Landlock cannot scope signals or abstract sockets there; the seccomp list carries both (no `socket`, no signal-sending or pidfd call), so
  what remains is a kernel call that does the same under another name, and the list is where it is added;
- opens the app's directory **once** by its name under STATE (`openat` of the id, never through a link) and everything else relative to
  that descriptor (`src/safefs.rs`): each path is opened with `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)`,
  so a link swapped in for the app directory, `d1/`, the database, its `-wal`, `-shm` or `-journal`, `store.sqlite`, `r2-blobs/`, a blob
  or a temp file is refused (`ELOOP`) and nothing resolves above the descriptor (`EXDEV`). Files it creates get `fchmod` (0600, 0700) and
  `fchown` on the descriptor, never `chmod` or `chown` by path;
- hands SQLite a **VFS of its own** (`src/vfs.rs`) that can open one database's files and no others: the database's name becomes
  `/proc/self/fd/<descriptor of its directory>/<name>`, so SQLite derives the `-wal`, `-shm` and `-journal` names inside that directory
  and there is no path left to resolve through a link; its `xOpen`, `xAccess` and `xDelete` check the name with `openat2` first, and
  open with `SQLITE_OPEN_NOFOLLOW` (the shared-memory file is opened by SQLite with `O_NOFOLLOW` too);
- does the SQLite or R2 work with all the hardening below, and streams the answer back over its socket;
- ends itself shortly before the deadline (a watchdog thread, `_exit`: a statement SQLite cannot interrupt, `PRAGMA integrity_check` and
  `optimize` say, is stopped too, and whatever was not committed rolls back with the process). **Not between a COMMIT and the reply:**
  a write checks the deadline, then disarms the watchdog (one compare-and-swap decides between the two), removes its progress handler and
  runs COMMIT with a busy wait of at most 100 ms. Once COMMIT has returned OK the answer is a success whatever the clock says (the agent
  waits 500 ms past the deadline for it); the process then ends at a hard stop 1.5 s after the request's end at the latest. A deadline
  that passes before COMMIT starts rolls back and is `504 timeout`.

The supervisor kills the helper at the deadline plus 2 s whatever it is doing (`pidfd`, `SIGKILL`), so a stuck process cannot outlive the request.
That is why the supervisor is the app's uid: a process may signal another only as the same uid or with `CAP_KILL`, which sproutd's fork
server does not have. (A supervisor orphaned by a daemon crash does the same; a parent-death signal cannot reach a process of another uid.)
The agent unit gets **no new capability and no write access to STATE**; the process-wide SQLite heap limit lives only in the helper, so
the agent's own `records.sqlite` is untouched by it.

The admin reply is `ok data-exec` with one end of the helper's socket attached (SCM_RIGHTS, as `handover` passes listeners). Errors:
`error unknown app` (the agent answers 404 `no-database` or `no-bucket`), `error no data helper configured`, `error draining`,
`error data-exec failed`, `error usage: ...` (the agent answers 503 `storage-unavailable`; so it does when the helper dies before it says
READY).

**The frames** (`src/wire.rs`): a kind byte, a big-endian `u32` length, the bytes. Agent to helper: `REQ` (JSON `{op, app, name, key?,
body?, size?, http?, budget_ms}`), then for an upload `BODY` frames of at most 64 KiB and `END` (or `ABORT`). Helper to agent: `READY`
(it has confined itself; it is sent before the request is read), then `HEAD` (JSON `{status, headers, stream}`), `DATA` frames and `END`,
or `ABORT`. A JSON answer is one `DATA`, up to 16 MiB; an object read is `stream: true`.

### Names, keys and bodies

`<app_id>` is shaped like an app id; `<BINDING>` and `<BUCKET>` match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`: else `400 invalid` (`path:"binding"`
for a name). The key rules are the Cloud's and the helper's both: 1 to 1024 bytes of UTF-8, no C0 or C1 control character or DEL, no empty,
`.` or `..` segment, no backslash (`400 invalid`, `path:"key"`). The agent checks all of this, a query's body and an upload's size
and headers **before** it asks for a helper; the helper checks it again.

### Errors, deadline, slots

Every non-2xx answer is `{reason, message, statement?, path?}` and nothing else (`src/fail.rs`). `message` never holds a path.

| Situation | Status, `reason` |
|---|---|
| bad request (a key or name problem adds `path`: `"key"` or `"binding"`) | 400 `invalid` |
| SQL refused by the authorizer | 400 `refused` |
| SQL error (the only reason with `statement`, the index of the statement) | 400 `sql-error` |
| a write on a readonly request | 403 `readonly` |
| missing | 404 `no-database`, `no-bucket`, `no-object` |
| a write to a database with backup capture on | 409 `capture-active` |
| the file is not a usable database | 409 `bad-database` |
| result too large | 413 `result-too-large` |
| object too large (over 64 MiB) | 413 `too-large` |
| the query used more memory than a request may | 422 `memory-limit` |
| the app is at its storage limit | 507 `quota-exceeded` |
| slots full, or the database or store locked | 503 `busy`, with `retry-after` |
| the helper cannot start | 503 `storage-unavailable` |
| the deadline, an upload that stalls for 60 s | 504 `timeout` (never 408) |
| the host's data helpers are at their cap (sproutd's fork server: 8, 2 per app) | 503 `busy`, with `retry-after` |
| anything else (a link where the layout allows none, an I/O error, a helper that died) | 500 `internal` (the Cloud maps it) |

**Deadline.** One deadline of **25 s** from the request's receipt (`DataLimits::deadline`) covers the wait for a slot, the busy wait and the
execution; a request may lower it (`timeout_ms` on a query) and never raise it. At the deadline the helper is cut off (its socket closes,
the privileged side kills it) and everything it had not committed rolls back; the answer is `504 timeout`. **A write that COMMIT has accepted is a success, never a 504** (see the helper's watchdog, above): the
deadline is checked before COMMIT, and a read that finishes past it is the timeout. An upload or a download that cannot finish in the
time is cut off too.

**Slots.** At most **2** data requests per app and **8** on the host run at once (`DataLimits`). A request takes its app's slot first and
then the host's, both first in, first out, so one busy app cannot take the host's slots from the others. It waits at most 5 s for them,
then `503 busy` with `retry-after: 1` (or `504` if its own deadline came first). The SQLite busy wait is at most 5 s and ends at the deadline.

### `POST /v1/apps/<id>/d1/<BINDING>/query`

Body `{statements: [{sql, params?}], transaction?: true, readonly: bool}`, at most 100 statements, 4 MiB of SQL, 100 parameters each
(string, number, boolean or null; a boolean binds 1 or 0), 6 MiB of body (`413 too-large`). `readonly` absent means true. `timeout_ms`
and `max_result_bytes` may be given to **lower** the limits, never to raise them. One `sql` string may hold several statements
(parameters go with a single statement); each adds one entry to the answer.

`200 {results: [{success: true, results: [{column: value}], meta: {duration, changes, last_row_id, changed_db, size_after, rows_read,
rows_written}}]}`, one entry per statement executed: Cloudflare's D1 REST shape. A BLOB is an array of byte values, `duration` is in
milliseconds, `rows_read` is the rows returned plus the rows written (SQLite does not report rows scanned) and `rows_written` is the
change count including triggers.

**What it refuses.** The file is opened through the `d1/` descriptor and never created (`no-database`), `SQLITE_OPEN_READONLY` and
`query_only=1` for a readonly request (the authorizer denies turning it off; `INSERT ... RETURNING`, a CTE write and `REPLACE` are `403
readonly`). `sqlite3_set_authorizer` denies ATTACH and DETACH; every PRAGMA except `table_info`, `table_xinfo`, `table_list`, `index_list`,
`index_info`, `index_xinfo`, `foreign_key_list`, `foreign_key_check`, `integrity_check`, `quick_check`, `optimize`, `foreign_keys`,
`defer_foreign_keys`; the functions `load_extension` and `fts3_tokenizer`; and TRANSACTION and SAVEPOINT (the helper runs the
transaction itself, so `BEGIN` or `COMMIT` inside a request is refused). SQLite hands the authorizer the canonical name, and the
`pragma_*` table-valued functions prepare a PRAGMA, so they pass through it too: `pragma_table_info` runs, `pragma_database_list` is
refused. `VACUUM` and `VACUUM INTO` prepare an ATTACH and are refused through it. The connection also has extension loading off,
`SQLITE_DBCONFIG_DEFENSIVE` on, `trusted_schema=OFF`, `SQLITE_LIMIT_ATTACHED=0`, `SQLITE_LIMIT_LENGTH` 8 MiB, `SQLITE_LIMIT_SQL_LENGTH`
4 MiB, `foreign_keys=ON` (as D1), `temp_store=MEMORY`, `cache_size` 2 MB.

**Transactions.** `transaction: true` (the default) is one `BEGIN IMMEDIATE` (`BEGIN` for a read-only request) to `COMMIT`, rolled back on
the first error, the deadline or the result bound. With `transaction: false` each writing statement is its own short transaction (a failure
after the first statement leaves the first committed; each statement alone is still atomic). The result is counted as JSON while rows
stream out; past 8 MiB the statement is abandoned and the request rolled back (`413 result-too-large`, with `statement`). A progress
handler (every 1,000 VM steps) stops a query at the deadline; the rollback runs with it removed; a commit is never attempted after the
deadline.

**Memory.** SQLite's heap limits are per process: the helper sets a soft limit of 192 MiB and a hard limit of 384 MiB before it runs a
query (`sqlite3_soft_heap_limit64`, `sqlite3_hard_heap_limit64`), and the privileged side caps its address space at 1 GiB. A query that
reaches the limit fails with `422 memory-limit`. The agent process has no such limit.

**Disk.** The app's limit is the one sproutd already has (`SB_STORAGE_MAX_BYTES`, the record's `limits.storage_mb`; 10 GiB when unset).
A writing connection gets `max_page_count` = (the limit, less what the app's **other** files use, less the WAL's size or 4 MiB, whichever
is more, at most 10 GB) / the page size, and never below the current size: the helper walks the app's directory through its descriptor
(`SB_STORAGE_MAX_BYTES` minus everything that is not this database's `-wal`, `-shm` or main file), so an app over its limit has its database
**pinned** at the current page count (deletes still run; growth is `507 quota-exceeded`). After a write that left the WAL over 16 MiB, the helper
checkpoints it (`TRUNCATE`, with a 100 ms busy wait) unless the database is captured.

**Backup capture.** Whether a database has backup capture is decided by sproutd's config (`capture <app> <db>`, which passes
`SB_LTX_DATABASE` to the helper), **not by which files exist**. For a database with capture on, **every remote write is refused** with `409
capture-active` and the message "remote writes are not available for a database with backup capture on; write through your app". The
capturing worker holds the owner lock (`<db>.ltx.lock`, a non-blocking exclusive `flock`) for its whole life, and a helper that took it
could make the worker's first open of its database fail (`inputs/transport.js.txt`, `flock(lock, LOCK_EX | LOCK_NB)`), so **the helper never
takes that lock and never creates its file**; it never checkpoints either (it never writes). **Reads stay allowed** and take no lock. A
read of a captured database is also bounded to 3 s: its snapshot makes a `wal_checkpoint(TRUNCATE)` of the worker wait for it (the worker
runs one, `sb_ltx` and `PRAGMA wal_checkpoint(TRUNCATE)`, and that checkpoint holds off other writers while it waits), so a long read
must not be able to stall the worker; a query that needs longer is `504 timeout`. Another database of the same app has no capture and is
written freely. To change a captured database, write through the app.

### Who the request is for

Before it asks sproutd for anything, the agent looks the app up in its records. The record must be live and name an owner and a project
the path's id derives from (`app_id(owner, project)`); an R2 route also needs the bucket among the record's bindings. When the request
carries `X-Sb-Owner`, the id derived from that owner and the record's project must be the path's id, so another owner's header is the same
`404` (`no-database` or `no-bucket`) as a missing one, answered before any helper starts. The Cloud sends no `X-Sb-Owner` on these
routes today (the record routes take none either: the id it derives from the caller's owner and project is what scopes a request), so the
header is checked when present and the id and the record are what decide otherwise.

### `GET|PUT|DELETE /v1/apps/<id>/r2/<BUCKET>/object?key=<percent-encoded key>`

The key is **never part of the path**: `/object/<key>` and `/objects/<key>` are not routes. It is the `key` query parameter, decoded
strictly (`%XX` only, a `+` is a plus; a bad escape, invalid UTF-8 or a second `key` is `400 invalid`, `path:"key"`) and then checked as
above. The bucket must be an `r2` binding of the app's record, else `404 no-bucket`; an app sproutd does not know, or one with no
directory, is `no-bucket` too.

**Storage is the runtime's, byte for byte** (`inputs/transport.js.txt`, `sb_r2_put_c`), so the app's `env.BUCKET` sees the same
objects: the row is in `STATE/<id>/store.sqlite`, table `r2 (bucket, key, size, etag, uploaded, http_json, custom_json, blob_id,
md5)` with `etag` the SHA-256 of the bytes, `blob_id` the same, `md5` the MD5 the app reports as the object's etag, `http_json`
`{contentType, cacheControl, contentDisposition, contentEncoding, contentLanguage, cacheExpiry}`; the bytes are one file
`r2-blobs/<sha256(bucket 0x1e key 0x1e blob_id)>.blob`. A key is hashed, never a path. A row with no `blob_id` (older) has a file named
without a generation; an overwrite replaces it. The helper creates `store.sqlite` (with the `r2` table only, made under the write lock; the
runtime adds the rest idempotently) and `r2-blobs/` if they are missing, owned by the app's uid because it is that uid.

**A row never points at a missing blob.** Every change to blob files happens inside the `BEGIN IMMEDIATE` transaction that changes the
row (the store's one write lock, in WAL, `busy_timeout` up to 5 s): a put renames the new generation's file into place and moves the old
one aside, a delete moves the blob aside, and only after COMMIT are the moved-aside files unlinked; when the commit fails (or the
deadline has passed) they are moved back. Two requests for one key, a put and a delete say, cannot interleave a row change with the
other's unlink. Temp files (`agent-*.upload.tmp`) and moved-aside files (`agent-*.del`) left by a helper that was killed are removed on the
start of the next write, when over an hour old.

- `GET`: `200` with the bytes streamed from the file (64 KiB at a time), `content-length`, **`content-type` only if one was stored** (none is
  made up: the Cloud decides what an object without one is served as), `cache-control`, `content-disposition`, `content-encoding`,
  `content-language`, `expires` as stored, a **quoted `etag`** (`"<md5>"`, the SHA-256 for a row with no md5 yet, as the runtime's
  `meta.md5 || meta.etag`) and `last-modified`. `404 no-object` for no row, no table, no store or no file. A stream that ends short, runs
  long or past the deadline is cut (the client sees a connection error, never a short object that looks whole).
- `PUT`: the body is streamed to a temp file in `r2-blobs/` (hashing SHA-256 and MD5 as it goes), never buffered; at most 64 MiB
  (`413 too-large` from the declared length, or as the stream passes it); a body that stalls for 60 s is cut off. **The size must be
  declared**: `Content-Length`, or for a chunked body the `x-declared-length` header the Cloud sets (`x-object-size`, the name this document
  first used, is read too); `Content-Length` wins when present, those given must agree, and
  the bytes received must be exactly that many (`400 invalid` otherwise: a short or long body never becomes an object). The six HTTP
  metadata headers are stored (each 1 to 512 printable characters). Refused with `507 quota-exceeded` when the app already holds its
  storage limit (the write that crosses it is accepted, as in the runtime), before any byte is read. `200 {key, size, etag, sha256}` with
  `etag` the **quoted MD5** in the body and in the `etag` header.
- `DELETE`: `200 {key, deleted: true, existed}`; an absent key is not an error.

Not stored by this route: custom metadata (`custom_json` is `{}`).

### Deployment

`sproutd.conf` names the helper: `data-helper /opt/sproutd/bin/sproutd-api`. Unset, `data-exec` answers `error no data helper
configured` and every data route answers `503 storage-unavailable`. The binary (and its directories) must be executable and readable by
the app uids; a static musl build needs nothing else. The unit of the agent (`deploy/systemd/sproutd-api.service`) needs no
capability, STATE read-only, and only the admin socket it already has. This is a change to sproutd's `native-host` (the verb and
the helper start are in its fork server), so it is a new generation of the host binary. A control plane's side of the contract: the error body above, `x-declared-length` for a chunked upload, and
no `x-object-content-type` for an object that has no stored content type.
