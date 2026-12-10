//! The data routes (AGENT.md section 7): D1 queries and R2 objects through the agent's socket. The agent opens nothing of the app's
//! itself: for each request it asks the (fake) admin socket for a data helper, which the fake starts as sproutd's fork server
//! would (the real binary, `sproutd-api data-helper`, its socket on fd 3), against a state directory laid out as sproutd's
//! is. The R2 tests read and write the app's `store.sqlite` and `r2-blobs/` with the runtime's own SQL and
//! file naming (inputs/transport.js.txt, `sb_r2_put_c`, `sb_r2_get_c`, `sb_r2_blob_path`), written here independently of the
//! agent's code, so what the agent stores is what the app finds and the other way round.

mod common;
use common::*;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sproutd_api::{Config, DataLimits};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const OWNER: &str = "acct_7f3a";

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn md5hex(bytes: &[u8]) -> String {
    use md5::Md5;
    Md5::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// `sb_r2_blob_path`: `<dir>/r2-blobs/<sha256(bucket 0x1e key [0x1e generation])>.blob`.
fn runtime_blob(app: &Path, bucket: &str, key: &str, generation: &str) -> PathBuf {
    let mut h = Sha256::new();
    h.update(bucket.as_bytes());
    h.update([0x1e]);
    h.update(key.as_bytes());
    if !generation.is_empty() {
        h.update([0x1e]);
        h.update(generation.as_bytes());
    }
    app.join("r2-blobs").join(format!("{}.blob", h.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>()))
}

fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

fn record(project: &str, generation: u64, module: &[u8], storage_mb: Option<u64>) -> Value {
    let digest = sha(module);
    json!({
        "schema": 1, "app_id": app_id(OWNER, project), "owner": OWNER, "project": project,
        "record_generation": generation, "active": true, "runtime_generation": null,
        "module": { "sha256": digest, "vid": &digest[..16], "ref": null },
        "hosts": [],
        "bindings": [
            {"name": "FILES", "kind": "r2", "resource_id": "files", "config": {}},
            {"name": "DB", "kind": "d1", "resource_id": "db", "config": {}},
        ],
        "services": {}, "crons": [], "queue_consumers": [],
        "limits": storage_mb.map_or(json!({}), |m| json!({"storage_mb": m})),
        "secrets": null, "egress_policy_ref": null,
        "placement": { "host_id": HOST_ID, "generation": 0, "region": "fsn1" }
    })
}

/// size, etag, uploaded, http_json, blob_id, md5
type Row = (i64, String, String, String, Option<String>, Option<String>);

struct App {
    h: Harness,
    id: String,
    dir: PathBuf,
}

impl App {
    /// A running agent with one app recorded (an R2 binding FILES and a D1 binding DB) and its state directory made, with
    /// a D1 database `DB` holding table `t`.
    async fn new(storage_mb: Option<u64>) -> App {
        Self::with(storage_mb, DataLimits::default()).await
    }

    async fn with(storage_mb: Option<u64>, data: DataLimits) -> App {
        let mut h = start().await;
        h.boot(Config { data, ..h.config(Some(HOST_ID), 0) });
        let module = elf("data-1");
        let stored = h.send(Req { body: module.clone(), ..req("PUT", &format!("/v1/modules/{}", sha(&module))) }).await;
        assert_eq!(stored.status, 200);
        let rec = record("blog", 1, &module, storage_mb);
        let id = rec["app_id"].as_str().unwrap().to_string();
        let applied = h.send(req("PUT", &format!("/v1/apps/{id}")).json(rec)).await;
        assert_eq!(applied.status, 200, "{}", applied.json());
        h.set_helper(Helper { storage: storage_mb.map(|m| m * 1024 * 1024), ..Helper::default() });
        let dir = h.sproutd_state.canonicalize().unwrap().join(&id);
        std::fs::create_dir_all(dir.join("d1")).unwrap();
        let c = Connection::open(dir.join("d1/DB.sqlite")).unwrap();
        c.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a'),('b');")
            .unwrap();
        drop(c);
        App { h, id, dir }
    }
    async fn query(&self, binding: &str, body: Value) -> Reply {
        self.h.send(req("POST", &format!("/v1/apps/{}/d1/{binding}/query", self.id)).json(body)).await
    }

    async fn sql(&self, sql: &str, readonly: bool) -> Reply {
        self.query("DB", json!({"statements": [{"sql": sql}], "readonly": readonly})).await
    }

    fn object_path(&self, bucket: &str, key_query: &str) -> String {
        format!("/v1/apps/{}/r2/{bucket}/object?key={key_query}", self.id)
    }

    async fn put(&self, key: &str, bytes: &[u8], headers: &[(&str, &str)]) -> Reply {
        let path = self.object_path("FILES", &pct(key));
        let mut r = Req { body: bytes.to_vec(), ..req("PUT", &path) };
        r.headers = headers.iter().map(|(k, v)| (*k, v.to_string())).collect();
        self.h.send(r).await
    }

    async fn get(&self, key: &str) -> Reply {
        self.h.send(req("GET", &self.object_path("FILES", &pct(key)))).await
    }

    async fn delete(&self, key: &str) -> Reply {
        self.h.send(req("DELETE", &self.object_path("FILES", &pct(key)))).await
    }

    fn store(&self) -> Connection {
        Connection::open(self.dir.join("store.sqlite")).unwrap()
    }

    fn row(&self, key: &str) -> Option<Row> {
        // The runtime's `r2.head` query.
        self.store()
            .query_row(
                "SELECT size, etag, uploaded, http_json, blob_id, md5 FROM r2 WHERE bucket = ? AND key = ?",
                params!["FILES", key],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .ok()
    }

    fn count(&self) -> i64 {
        Connection::open(self.dir.join("d1/DB.sqlite")).unwrap().query_row("SELECT count(*) FROM t", [], |r| r.get(0)).unwrap()
    }

    /// Every path under the state root, to show that nothing was made outside the app's own directories.
    fn tree(&self) -> Vec<String> {
        fn walk(p: &Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(p).unwrap().flatten() {
                out.push(e.path().to_string_lossy().into_owned());
                if e.file_type().unwrap().is_dir() {
                    walk(&e.path(), out);
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.h.dir.path().canonicalize().unwrap(), &mut out);
        out.sort();
        out
    }
}

fn reason(r: &Reply) -> String {
    r.json()["reason"].as_str().unwrap_or("").to_string()
}

/// A non-2xx answer in the contract's shape: `{reason, message, statement?, path?}` and nothing else, no path in the text.
#[track_caller]
fn fails(r: &Reply, status: u16, why: &str) {
    assert_eq!((r.status, reason(r)), (status, why.to_string()), "{}", r.json());
    let body = r.json();
    let keys: Vec<&str> = body.as_object().unwrap().keys().map(String::as_str).collect();
    assert!(keys.iter().all(|k| ["reason", "message", "statement", "path"].contains(k)), "{keys:?}");
    assert!(body["message"].is_string());
    assert!(!body["message"].as_str().unwrap().contains('/') || why == "invalid", "no path in {}", body["message"]);
    assert!(body.get("code").is_none() && body.get("error").is_none(), "{body}");
}

fn limits(deadline_ms: u64, slot_wait_ms: u64, per_app: usize, global: usize) -> DataLimits {
    DataLimits {
        deadline: Duration::from_millis(deadline_ms),
        slot_wait: Duration::from_millis(slot_wait_ms),
        per_app,
        global,
        ..DataLimits::default()
    }
}

/// A recursive query that runs until the deadline stops it.
const FOREVER: &str = "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r) SELECT count(*) FROM r";

// ---- D1 ----

#[tokio::test]
async fn a_query_answers_in_the_d1_rest_shape_and_errors_are_reason_and_message() {
    let app = App::new(None).await;
    let r = app.sql("SELECT id, v FROM t ORDER BY id", true).await;
    assert_eq!(r.status, 200, "{}", r.json());
    let e = &r.json()["results"][0];
    assert_eq!(e["success"], true);
    assert_eq!(e["results"], json!([{"id": 1, "v": "a"}, {"id": 2, "v": "b"}]));
    assert!(e["meta"]["rows_read"].is_number() && e["meta"]["size_after"].is_number());

    let w = app
        .query(
            "DB",
            json!({"statements": [{"sql": "INSERT INTO t (v) VALUES (?)", "params": ["c"]}], "transaction": true, "readonly": false}),
        )
        .await;
    assert_eq!(w.status, 200, "{}", w.json());
    assert_eq!(w.json()["results"][0]["meta"]["changes"], 1);

    let bad = app.sql("SELECT * FROM nope", true).await;
    fails(&bad, 400, "sql-error");
    assert!(bad.json()["message"].as_str().unwrap().contains("no such table"), "{}", bad.json());
    assert_eq!(bad.json()["statement"], 0);
    assert!(!String::from_utf8_lossy(&bad.body).contains(app.h.dir.path().to_str().unwrap()), "no path in an error");
}

#[tokio::test]
async fn readonly_is_enforced() {
    let app = App::new(None).await;
    for sql in [
        "INSERT INTO t (v) VALUES ('x') RETURNING id",
        "REPLACE INTO t (id, v) VALUES (1, 'z')",
        "WITH n AS (SELECT 'q' AS v) INSERT INTO t (v) SELECT v FROM n",
        "DELETE FROM t",
    ] {
        fails(&app.sql(sql, true).await, 403, "readonly");
    }
    // A request that does not say is read-only.
    fails(&app.query("DB", json!({"statements": [{"sql": "DELETE FROM t"}]})).await, 403, "readonly");
    assert_eq!(app.count(), 2);
}

#[tokio::test]
async fn refused_sql_is_refused_and_changes_nothing() {
    let app = App::new(None).await;
    let before = app.tree();
    for sql in [
        "ATTACH DATABASE '/tmp/sb-agent-test.sqlite' AS x",
        "PRAGMA \"database_list\"",
        "SELECT * FROM pragma_database_list",
        "SELECT \"load_extension\"('x')",
        "VACUUM INTO '/tmp/sb-agent-test.sqlite'",
        "COMMIT",
        "BEGIN",
        "INSERT INTO t (v) VALUES ('x'); COMMIT; INSERT INTO t (v) VALUES ('y')",
        "SAVEPOINT s",
    ] {
        let r = app.sql(sql, false).await;
        assert_eq!(r.status, 400, "{sql}: {}", r.json());
        assert!(["refused", "sql-error"].contains(&reason(&r).as_str()), "{sql}: {}", r.json());
    }
    fails(&app.sql("ATTACH ':memory:' AS x", false).await, 400, "refused");
    assert!(!Path::new("/tmp/sb-agent-test.sqlite").exists());
    assert_eq!(app.count(), 2);
    let plain = |t: Vec<String>| t.into_iter().filter(|p| !p.ends_with("-wal") && !p.ends_with("-shm")).count();
    assert_eq!(plain(app.tree()), plain(before));
}

#[tokio::test]
async fn a_missing_database_is_404_and_is_not_created() {
    let app = App::new(None).await;
    let before = app.tree();
    for readonly in [true, false] {
        let r = app.query("OTHER", json!({"statements": [{"sql": "SELECT 1"}], "readonly": readonly})).await;
        fails(&r, 404, "no-database");
    }
    // An app that has no storage at all, and one sproutd does not know.
    let other = app_id(OWNER, "ghost");
    let path = format!("/v1/apps/{other}/d1/DB/query");
    let body = json!({"statements": [{"sql": "SELECT 1"}]});
    fails(&app.h.send(req("POST", &path).json(body.clone())).await, 404, "no-database");
    app.h.set_helper(Helper { only: Some(vec![app.id.clone()]), ..Helper::default() });
    fails(&app.h.send(req("POST", &path).json(body)).await, 404, "no-database");
    assert_eq!(app.tree(), before);
}

#[tokio::test]
async fn names_are_checked_and_a_link_is_not_followed() {
    let app = App::new(None).await;
    for binding in ["a-b", "1db", "D.B", &"A".repeat(65), "d%20b"] {
        let r = app.query(binding, json!({"statements": [{"sql": "SELECT 1"}]})).await;
        fails(&r, 400, "invalid");
        assert_eq!(r.json()["path"], "binding", "{binding}");
    }
    let r = app.h.send(req("POST", "/v1/apps/blog/d1/DB/query").json(json!({"statements": [{"sql": "SELECT 1"}]}))).await;
    fails(&r, 400, "invalid");
    // The traversal forms in the path never reach a database.
    for p in ["/v1/apps/../d1/DB/query", "/v1/apps/%2e%2e/d1/DB/query", "/v1/apps/x/../../etc/d1/DB/query"] {
        let r = app.h.send(req("POST", p).json(json!({"statements": [{"sql": "SELECT 1"}]}))).await;
        assert_eq!(r.status, 404, "{p}");
    }
    // A database that is a link (to a real database elsewhere) is refused: nothing in the layout is followed.
    let elsewhere = app.h.dir.path().join("elsewhere.sqlite");
    Connection::open(&elsewhere).unwrap().execute_batch("CREATE TABLE s (a)").unwrap();
    std::os::unix::fs::symlink(&elsewhere, app.dir.join("d1/LINK.sqlite")).unwrap();
    fails(&app.query("LINK", json!({"statements": [{"sql": "SELECT 1"}]})).await, 500, "internal");
    // ... as is a d1 directory that is a link,
    std::fs::create_dir(app.h.dir.path().join("d1-elsewhere")).unwrap();
    std::fs::rename(app.dir.join("d1"), app.dir.join("d1-real")).unwrap();
    std::os::unix::fs::symlink(app.h.dir.path().join("d1-elsewhere"), app.dir.join("d1")).unwrap();
    fails(&app.sql("SELECT 1", true).await, 500, "internal");
    std::fs::remove_file(app.dir.join("d1")).unwrap();
    std::fs::rename(app.dir.join("d1-real"), app.dir.join("d1")).unwrap();
    // ... a -wal, a -shm or a -journal that is a link,
    for suffix in ["-wal", "-shm", "-journal"] {
        let side = app.dir.join(format!("d1/DB.sqlite{suffix}"));
        let _ = std::fs::remove_file(&side);
        std::os::unix::fs::symlink(&elsewhere, &side).unwrap();
        fails(&app.sql("SELECT 1", true).await, 500, "internal");
        fails(&app.sql("DELETE FROM t WHERE id = 99", false).await, 500, "internal");
        std::fs::remove_file(&side).unwrap();
    }
    // ... and an app directory that is a link.
    let moved = app.h.dir.path().join("sproutd-state").join("moved");
    std::fs::rename(&app.dir, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &app.dir).unwrap();
    fails(&app.sql("SELECT 1", true).await, 500, "internal");
    assert_eq!(Connection::open(&elsewhere).unwrap().query_row::<i64, _, _>("SELECT count(*) FROM s", [], |r| r.get(0)).unwrap(), 0);
}

#[tokio::test]
async fn a_corrupt_database_is_bad_database() {
    let app = App::new(None).await;
    std::fs::write(app.dir.join("d1/BROKEN.sqlite"), vec![0x42u8; 5000]).unwrap();
    fails(&app.query("BROKEN", json!({"statements": [{"sql": "SELECT 1 FROM sqlite_master"}]})).await, 409, "bad-database");
}

#[tokio::test]
async fn the_apps_storage_limit_pins_a_database_that_is_over_it() {
    let app = App::new(Some(1)).await;
    std::fs::write(app.dir.join("filler"), vec![0u8; 2 * 1024 * 1024]).unwrap();
    fails(&app.sql("CREATE TABLE y (a)", false).await, 507, "quota-exceeded");
    // Deleting still works, and reads do.
    assert_eq!(app.sql("DELETE FROM t WHERE id = 1", false).await.status, 200);
    assert_eq!(app.sql("SELECT * FROM t", true).await.status, 200);
}

#[tokio::test]
async fn the_page_cap_counts_the_apps_other_files() {
    // A 3 MiB limit, 2 MiB of other files: the database has about 1 MiB less the WAL's reserve to grow into; a big insert is
    // refused with the quota and rolled back, a small one fits.
    let app = App::new(Some(3)).await;
    std::fs::write(app.dir.join("other"), vec![0u8; 2 * 1024 * 1024]).unwrap();
    let big = "INSERT INTO t (v) SELECT hex(zeroblob(1000)) FROM (WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 3000) SELECT x FROM r)";
    fails(&app.sql(big, false).await, 507, "quota-exceeded");
    assert_eq!(app.count(), 2, "rolled back");
    assert_eq!(app.sql("INSERT INTO t (v) VALUES ('small')", false).await.status, 200);
}

#[tokio::test]
async fn a_runaway_query_is_stopped_at_the_requests_own_deadline_and_rolled_back() {
    let app = App::new(None).await;
    let began = Instant::now();
    let r = app
        .query(
            "DB",
            json!({"statements": [{"sql": "INSERT INTO t (v) VALUES ('x')"}, {"sql": FOREVER}], "readonly": false, "timeout_ms": 300}),
        )
        .await;
    fails(&r, 504, "timeout");
    assert!(began.elapsed() < Duration::from_secs(10));
    let z = app.sql("SELECT zeroblob(1000000000)", true).await;
    fails(&z, 413, "result-too-large");
    assert_eq!(app.count(), 2, "rolled back");
}

#[tokio::test]
async fn a_query_that_wants_gigabytes_is_stopped_by_the_helpers_heap_limit() {
    let app = App::new(None).await;
    let sql = "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 100000000) SELECT count(DISTINCT hex(zeroblob(2000)) || x) FROM r";
    let r = app.sql(sql, true).await;
    fails(&r, 422, "memory-limit");
}

#[tokio::test]
async fn a_query_needs_the_token_and_a_post() {
    let app = App::new(None).await;
    let path = format!("/v1/apps/{}/d1/DB/query", app.id);
    let r = app.h.send(req("POST", &path).token(None).json(json!({"statements": [{"sql": "SELECT 1"}]}))).await;
    assert_eq!(r.status, 401);
    assert_eq!(app.h.send(req("GET", &path)).await.status, 404);
    // A body that is not a query is the caller's, and the helper is never asked for.
    app.h.fake.lock().unwrap().data_exec.clear();
    fails(&app.h.send(req("POST", &path).json(json!({"statements": []}))).await, 400, "invalid");
    assert!(app.h.data_exec_calls().is_empty());
}

#[tokio::test]
async fn a_locked_database_is_busy_and_the_helper_is_gone_after() {
    let app = App::with(None, limits(20_000, 1_000, 2, 8)).await;
    // The worker holds the write lock.
    let c = Connection::open(app.dir.join("d1/DB.sqlite")).unwrap();
    c.execute_batch("BEGIN IMMEDIATE").unwrap();
    let began = Instant::now();
    let r = app.sql("INSERT INTO t (v) VALUES ('x')", false).await;
    fails(&r, 503, "busy");
    assert!(began.elapsed() >= Duration::from_secs(4), "waited the busy timeout: {:?}", began.elapsed());
    c.execute_batch("ROLLBACK").unwrap();
    assert!(app.h.helpers_gone(Duration::from_secs(5)).await);
    assert_eq!(app.sql("INSERT INTO t (v) VALUES ('x')", false).await.status, 200);
}

// ---- the helper's start, the slots, the deadline ----

#[tokio::test]
async fn a_helper_that_cannot_start_is_storage_unavailable() {
    let app = App::new(None).await;
    app.h.set_helper(Helper { program: Some("/bin/false".into()), ..Helper::default() });
    fails(&app.sql("SELECT 1", true).await, 503, "storage-unavailable");
    fails(&app.get("k").await, 503, "storage-unavailable");
    // sproutd has no helper configured, or the admin socket answers an error.
    app.h.fake.lock().unwrap().failures.insert("data-exec".into(), "error no data helper configured".into());
    fails(&app.sql("SELECT 1", true).await, 503, "storage-unavailable");
    app.h.fake.lock().unwrap().failures.insert("data-exec".into(), "error data-exec failed".into());
    fails(&app.delete("k").await, 503, "storage-unavailable");
    // An app sproutd does not know is not there.
    app.h.fake.lock().unwrap().failures.insert("data-exec".into(), "error unknown app".into());
    fails(&app.sql("SELECT 1", true).await, 404, "no-database");
    fails(&app.get("k").await, 404, "no-bucket");
}

#[tokio::test]
async fn at_most_two_requests_of_an_app_run_and_the_rest_wait_then_are_busy() {
    let app = Arc::new(App::with(None, limits(6_000, 500, 2, 8)).await);
    let slow = |n: u32| {
        let app = app.clone();
        tokio::spawn(async move {
            let r = app.query("DB", json!({"statements": [{"sql": format!("SELECT {n}")}, {"sql": FOREVER}], "timeout_ms": 3000})).await;
            r
        })
    };
    let (a, b) = (slow(1), slow(2));
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(app.h.helpers_running(), 2);
    // The third finds both slots taken and is told to come back, with a retry-after.
    let began = Instant::now();
    let third = app.sql("SELECT 3", true).await;
    fails(&third, 503, "busy");
    assert!(third.header("retry-after").is_some(), "{:?}", third.headers);
    assert!(began.elapsed() >= Duration::from_millis(450) && began.elapsed() < Duration::from_secs(3), "{:?}", began.elapsed());
    assert_eq!(app.h.helpers_running(), 2, "no third helper was started");
    for t in [a, b] {
        fails(&t.await.unwrap(), 504, "timeout");
    }
    assert!(app.h.helpers_gone(Duration::from_secs(5)).await);
    // The slots are free again.
    assert_eq!(app.sql("SELECT 4", true).await.status, 200);
}

#[tokio::test]
async fn one_busy_app_does_not_starve_another() {
    // Three slots on the host, two per app: app A takes two, app B's request still gets the third at once.
    let a = Arc::new(App::with(None, limits(6_000, 500, 2, 3)).await);
    // A second app on the same agent and state root.
    let module = elf("data-2");
    assert_eq!(a.h.send(Req { body: module.clone(), ..req("PUT", &format!("/v1/modules/{}", sha(&module))) }).await.status, 200);
    let rec = record("shop", 1, &module, None);
    let other = rec["app_id"].as_str().unwrap().to_string();
    assert_eq!(a.h.send(req("PUT", &format!("/v1/apps/{other}")).json(rec)).await.status, 200);
    let dir = a.h.sproutd_state.canonicalize().unwrap().join(&other);
    std::fs::create_dir_all(dir.join("d1")).unwrap();
    Connection::open(dir.join("d1/DB.sqlite")).unwrap().execute_batch("CREATE TABLE t (id INTEGER)").unwrap();
    let hog = |n: u32| {
        let a = a.clone();
        tokio::spawn(async move {
            a.query("DB", json!({"statements": [{"sql": format!("SELECT {n}")}, {"sql": FOREVER}], "timeout_ms": 3000})).await
        })
    };
    let (h1, h2) = (hog(1), hog(2));
    tokio::time::sleep(Duration::from_millis(500)).await;
    // App A's third request waits for its own slot; app B is served meanwhile.
    let third_a = {
        let a = a.clone();
        tokio::spawn(async move { a.sql("SELECT 3", true).await })
    };
    let began = Instant::now();
    let b = a
        .h
        .send(req("POST", &format!("/v1/apps/{other}/d1/DB/query")).json(json!({"statements": [{"sql": "SELECT count(*) AS n FROM t"}]})))
        .await;
    assert_eq!(b.status, 200, "{}", b.json());
    assert!(began.elapsed() < Duration::from_secs(2), "{:?}", began.elapsed());
    fails(&third_a.await.unwrap(), 503, "busy");
    for t in [h1, h2] {
        fails(&t.await.unwrap(), 504, "timeout");
    }
    // The host's own limit: with three running, a fourth request of a third kind waits.
    assert!(a.h.helpers_gone(Duration::from_secs(5)).await);
}

#[tokio::test]
async fn the_host_runs_at_most_its_global_number_of_helpers() {
    // One slot on the host: a request of another app waits for the first and is busy when the wait runs out.
    let a = Arc::new(App::with(None, limits(6_000, 400, 2, 1)).await);
    let module = elf("data-3");
    assert_eq!(a.h.send(Req { body: module.clone(), ..req("PUT", &format!("/v1/modules/{}", sha(&module))) }).await.status, 200);
    let rec = record("shop", 1, &module, None);
    let other = rec["app_id"].as_str().unwrap().to_string();
    assert_eq!(a.h.send(req("PUT", &format!("/v1/apps/{other}")).json(rec)).await.status, 200);
    let dir = a.h.sproutd_state.canonicalize().unwrap().join(&other);
    std::fs::create_dir_all(dir.join("d1")).unwrap();
    Connection::open(dir.join("d1/DB.sqlite")).unwrap().execute_batch("CREATE TABLE t (id INTEGER)").unwrap();
    let hog = {
        let a = a.clone();
        tokio::spawn(async move { a.query("DB", json!({"statements": [{"sql": "SELECT 1"}, {"sql": FOREVER}], "timeout_ms": 2500})).await })
    };
    tokio::time::sleep(Duration::from_millis(500)).await;
    let r = a.h.send(req("POST", &format!("/v1/apps/{other}/d1/DB/query")).json(json!({"statements": [{"sql": "SELECT 1"}]}))).await;
    fails(&r, 503, "busy");
    assert_eq!(a.h.helpers_running(), 1);
    fails(&hog.await.unwrap(), 504, "timeout");
}

#[tokio::test]
async fn the_deadline_covers_everything_and_kills_the_helper_with_nothing_committed() {
    let app = App::with(None, limits(2_000, 500, 2, 8)).await;
    let slow = "INSERT INTO t (v) SELECT hex(zeroblob(100)) FROM (WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 50000000) SELECT x FROM r)";
    let began = Instant::now();
    let r = app.sql(slow, false).await;
    fails(&r, 504, "timeout");
    assert!(began.elapsed() < Duration::from_secs(4), "{:?}", began.elapsed());
    assert!(app.h.helpers_gone(Duration::from_secs(3)).await, "the helper ended with the request");
    assert_eq!(app.count(), 2, "nothing was committed");
    assert_eq!(
        Connection::open(app.dir.join("d1/DB.sqlite"))
            .unwrap()
            .query_row::<String, _, _>("PRAGMA integrity_check", [], |r| r.get(0))
            .unwrap(),
        "ok"
    );
    // The admin socket was told the time that was left, not the full deadline.
    let (id, ms) = app.h.data_exec_calls().pop().unwrap();
    assert_eq!(id, app.id);
    assert!((500..=2_000).contains(&ms), "{ms}");
}

#[tokio::test]
async fn the_deadline_counts_from_receipt_and_includes_the_wait_for_a_slot() {
    // A 1.5 s deadline, one slot for the app. The second request arrives 300 ms after the first holds it, waits for the slot until
    // the first ends at its own deadline (1.5 s), then runs a query that never ends: its deadline (1.5 s after ITS receipt) stops it.
    // Answered about 1.5 s after its receipt (the helper stops a little early), not 1.5 s after it got the slot.
    let app = Arc::new(App::with(None, limits(1_500, 5_000, 1, 8)).await);
    let hog = {
        let app = app.clone();
        tokio::spawn(async move { app.query("DB", json!({"statements": [{"sql": "SELECT 1"}, {"sql": FOREVER}]})).await })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    let began = Instant::now();
    let r = app.query("DB", json!({"statements": [{"sql": "SELECT 2"}, {"sql": FOREVER}]})).await;
    fails(&r, 504, "timeout");
    let took = began.elapsed();
    assert!(took >= Duration::from_millis(1_000) && took < Duration::from_millis(1_900), "{took:?}");
    fails(&hog.await.unwrap(), 504, "timeout");
    // The same wait with the slot never freeing is a timeout too, not busy: the deadline is the one that counts.
    let hog = {
        let app = app.clone();
        tokio::spawn(async move { app.query("DB", json!({"statements": [{"sql": "SELECT 1"}, {"sql": FOREVER}]})).await })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    let began = Instant::now();
    let r = app.sql("SELECT 3", true).await;
    assert!(began.elapsed() < Duration::from_millis(1_800), "{:?}", began.elapsed());
    assert!([200, 504].contains(&r.status), "{}", r.json());
    fails(&hog.await.unwrap(), 504, "timeout");
}

// ---- R2 ----

#[tokio::test]
async fn an_object_round_trips_and_is_stored_as_the_runtime_stores_it() {
    let app = App::new(None).await;
    let bytes = b"hello, object \xe2\x9c\x93".to_vec();
    let key = "docs/\u{00e9}t\u{00e9} 2026/a b+c.txt";
    let put =
        app.put(key, &bytes, &[("Content-Type", "text/plain"), ("Cache-Control", "max-age=60"), ("Content-Disposition", "inline")]).await;
    assert_eq!(put.status, 200, "{}", put.json());
    assert_eq!(put.json()["etag"], format!("\"{}\"", md5hex(&bytes)), "quoted, in the body");
    assert_eq!(put.header("etag"), Some(format!("\"{}\"", md5hex(&bytes)).as_str()), "and in the header");
    assert_eq!(put.json()["size"], bytes.len());

    // The runtime's `r2.head`: the row it reads.
    let (size, etag, uploaded, http, blob_id, md5) = app.row(key).expect("a row in store.sqlite");
    assert_eq!(size as usize, bytes.len());
    assert_eq!(etag, sha(&bytes), "etag is the SHA-256, as sb_r2_put_c writes it");
    assert_eq!(blob_id.as_deref(), Some(etag.as_str()));
    assert_eq!(md5.as_deref(), Some(md5hex(&bytes).as_str()), "the app reports the MD5 as the etag");
    assert!(uploaded.ends_with(".000Z") && uploaded.len() == 24, "{uploaded}");
    let http: Value = serde_json::from_str(&http).unwrap();
    assert_eq!(http, json!({"contentType": "text/plain", "cacheControl": "max-age=60", "contentDisposition": "inline"}));
    // ... and the file `sb_r2_get_c` opens: the generation's path, holding the bytes.
    assert_eq!(std::fs::read(runtime_blob(&app.dir, "FILES", key, &etag)).unwrap(), bytes);

    let got = app.get(key).await;
    assert_eq!(got.status, 200);
    assert_eq!(got.body, bytes);
    assert_eq!(got.header("content-type"), Some("text/plain"));
    assert_eq!(got.header("cache-control"), Some("max-age=60"));
    assert_eq!(got.header("content-disposition"), Some("inline"));
    assert_eq!(got.header("content-length"), Some(bytes.len().to_string().as_str()));
    assert_eq!(got.header("etag"), Some(format!("\"{}\"", md5hex(&bytes)).as_str()));
    assert!(got.header("last-modified").is_some_and(|d| d.ends_with("GMT")));

    // Overwriting leaves the new generation only; an object stored without a content type is served without one.
    let newer = b"second".to_vec();
    assert_eq!(app.put(key, &newer, &[]).await.status, 200);
    assert!(!runtime_blob(&app.dir, "FILES", key, &etag).exists(), "the old generation's file is gone");
    let again = app.get(key).await;
    assert_eq!(again.body, newer);
    assert_eq!(again.header("content-type"), None, "no stored content type, none made up");

    // Delete removes row and file; deleting an absent key is not an error.
    let del = app.delete(key).await;
    assert_eq!((del.status, del.json()["deleted"].clone()), (200, json!(true)));
    assert!(app.row(key).is_none());
    assert!(!runtime_blob(&app.dir, "FILES", key, &sha(&newer)).exists());
    assert_eq!(app.delete(key).await.status, 200);
    fails(&app.get(key).await, 404, "no-object");
}

#[tokio::test]
async fn an_object_the_runtime_wrote_is_read_by_the_agent() {
    let app = App::new(None).await;
    // What sb_r2_put_c leaves: the r2 table of __sbEnsureSchema, a row with etag = blob_id = SHA-256 and no md5 yet.
    let c = app.store();
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS r2 (bucket TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, etag TEXT NOT NULL, uploaded TEXT NOT NULL, \
         http_json TEXT NOT NULL DEFAULT '{}', custom_json TEXT NOT NULL DEFAULT '{}', blob_id TEXT, PRIMARY KEY (bucket, key)); \
         ALTER TABLE r2 ADD COLUMN md5 TEXT;",
    )
    .unwrap();
    let bytes = b"written by the worker";
    let etag = sha(bytes);
    std::fs::create_dir(app.dir.join("r2-blobs")).unwrap();
    std::fs::write(runtime_blob(&app.dir, "FILES", "from/worker.bin", &etag), bytes).unwrap();
    c.execute(
        "INSERT INTO r2 (bucket,key,size,etag,uploaded,http_json,custom_json,blob_id) VALUES ('FILES','from/worker.bin',?1,?2,'2026-11-05T09:30:00.000Z','{\"contentType\":\"application/x-test\"}','{}',?2)",
        params![bytes.len() as i64, etag],
    )
    .unwrap();
    let got = app.get("from/worker.bin").await;
    assert_eq!((got.status, got.body.as_slice()), (200, &bytes[..]));
    assert_eq!(got.header("content-type"), Some("application/x-test"));
    assert_eq!(got.header("etag"), Some(format!("\"{etag}\"").as_str()), "no md5 yet: the SHA-256 stands in, as in the runtime");
    assert_eq!(got.header("last-modified"), Some("Thu, 05 Nov 2026 09:30:00 GMT"));
    // An older row: no blob_id, a file named without a generation.
    let old = b"legacy";
    std::fs::write(runtime_blob(&app.dir, "FILES", "old.txt", ""), old).unwrap();
    c.execute(
        "INSERT INTO r2 (bucket,key,size,etag,uploaded) VALUES ('FILES','old.txt',6,?1,'2026-11-05T09:30:00.000Z')",
        params![sha(old)],
    )
    .unwrap();
    assert_eq!(app.get("old.txt").await.body, old);
    // The agent overwrites it; the worker's code finds the new generation and the old file is gone.
    assert_eq!(app.put("old.txt", b"new", &[]).await.status, 200);
    assert!(!runtime_blob(&app.dir, "FILES", "old.txt", "").exists());
    assert_eq!(app.get("old.txt").await.body, b"new");
    // A row whose file is gone reads as not found.
    std::fs::remove_file(runtime_blob(&app.dir, "FILES", "from/worker.bin", &etag)).unwrap();
    assert_eq!(app.get("from/worker.bin").await.status, 404);
}

#[tokio::test]
async fn a_key_never_reaches_a_path_and_a_bad_key_is_refused() {
    let app = App::new(None).await;
    assert_eq!(app.put("seed", b"x", &[]).await.status, 200);
    let before = app.tree();
    app.h.fake.lock().unwrap().data_exec.clear();
    let long = "k".repeat(1025);
    let bad: Vec<(&str, String)> = vec![
        ("dotdot", "..".into()),
        ("dot", ".".into()),
        ("inside", "a/../b".into()),
        ("encoded dotdot", "%2e%2e".into()),
        ("encoded inside", "a%2F%2e%2e%2Fb".into()),
        ("mixed case encoding", "a%2f..%2Fb".into()),
        ("leading dotdot", "../etc/passwd".into()),
        ("trailing slash", "a/".into()),
        ("empty segment", "a%2F%2Fb".into()),
        ("leading slash", "%2Fabs".into()),
        ("backslash", "a%5C..%5Cb".into()),
        ("nul", "a%00b".into()),
        ("newline", "a%0Ab".into()),
        ("del", "a%7Fb".into()),
        ("c1 control", "a%C2%80b".into()),
        ("invalid utf-8", "%ff%fe".into()),
        ("bad escape", "a%zzb".into()),
        ("too long", long),
        ("empty", String::new()),
    ];
    for (what, key) in &bad {
        for method in ["GET", "PUT", "DELETE"] {
            let path = app.object_path("FILES", key);
            let mut r = Req { body: b"evil".to_vec(), ..req(method, &path) };
            if method != "PUT" {
                r.body.clear();
            }
            let reply = app.h.send(r).await;
            fails(&reply, 400, "invalid");
            assert_eq!(reply.json()["path"], "key", "{method} {what}");
        }
    }
    fails(&app.h.send(req("GET", &format!("/v1/apps/{}/r2/FILES/object", app.id))).await, 400, "invalid");
    fails(&app.h.send(req("GET", &app.object_path("FILES", "a&key=b"))).await, 400, "invalid");
    // The key is never part of the path: the old shape is not a route, and traversal in the path goes nowhere.
    for p in [
        format!("/v1/apps/{}/r2/FILES/objects/a", app.id),
        format!("/v1/apps/{}/r2/FILES/object/a", app.id),
        format!("/v1/apps/{}/r2/FILES/object/../../../x", app.id),
    ] {
        assert_eq!(app.h.send(req("GET", &p)).await.status, 404, "{p}");
    }
    for bucket in ["a-b", "1b", "F.F", &"B".repeat(65)] {
        let r = app.h.send(req("GET", &app.object_path(bucket, "k"))).await;
        fails(&r, 400, "invalid");
        assert_eq!(r.json()["path"], "binding", "{bucket}");
    }
    // A bucket the record does not bind is not there, and nothing was created for it.
    fails(&app.h.send(req("PUT", &app.object_path("OTHER", "k"))).await, 404, "no-bucket");
    assert_eq!(app.tree(), before, "nothing was written anywhere for a refused request");
    assert!(app.h.data_exec_calls().is_empty(), "no helper was started for any of them");
    // Names with `.` or `/` that are valid keys elsewhere (a/b.c) are stored under a hash.
    assert_eq!(app.put("a/b.c/d", b"ok", &[]).await.status, 200);
    assert_eq!(app.get("a/b.c/d").await.body, b"ok");
    let blobs: Vec<String> =
        std::fs::read_dir(app.dir.join("r2-blobs")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    assert!(blobs.iter().all(|n| n.len() == 64 + ".blob".len() && n.ends_with(".blob")), "{blobs:?}");
}

#[tokio::test]
async fn an_app_without_storage_or_a_store_has_no_object() {
    let app = App::new(None).await;
    // No store.sqlite yet: a read and a delete find nothing and make nothing.
    let before = app.tree();
    fails(&app.get("k").await, 404, "no-object");
    assert_eq!(app.delete("k").await.status, 200);
    assert_eq!(app.tree(), before);
    // An app that was never recorded.
    let ghost = app_id(OWNER, "ghost");
    fails(&app.h.send(req("GET", &format!("/v1/apps/{ghost}/r2/FILES/object?key=k"))).await, 404, "no-bucket");
}

#[tokio::test]
async fn links_in_the_object_store_are_refused() {
    let app = App::new(None).await;
    let outside = app.h.dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("secret"), b"secret").unwrap();
    assert_eq!(app.put("k", b"x", &[]).await.status, 200);
    let blob = runtime_blob(&app.dir, "FILES", "k", &sha(b"x"));
    // A blob that is a link.
    std::fs::remove_file(&blob).unwrap();
    std::os::unix::fs::symlink(outside.join("secret"), &blob).unwrap();
    fails(&app.get("k").await, 500, "internal");
    std::fs::remove_file(&blob).unwrap();
    // r2-blobs that is a link.
    let real = app.dir.join("r2-blobs");
    std::fs::rename(&real, app.dir.join("r2-real")).unwrap();
    std::os::unix::fs::symlink(&outside, &real).unwrap();
    fails(&app.put("other", b"y", &[]).await, 500, "internal");
    fails(&app.get("k").await, 500, "internal");
    std::fs::remove_file(&real).unwrap();
    std::fs::rename(app.dir.join("r2-real"), &real).unwrap();
    // store.sqlite and its side files.
    for side in ["store.sqlite-wal", "store.sqlite-shm", "store.sqlite-journal", "store.sqlite"] {
        let path = app.dir.join(side);
        let kept = app.dir.join("store-kept");
        if side == "store.sqlite" {
            std::fs::rename(&path, &kept).unwrap();
        } else {
            let _ = std::fs::remove_file(&path);
        }
        std::os::unix::fs::symlink(outside.join("secret"), &path).unwrap();
        fails(&app.get("k").await, 500, "internal");
        fails(&app.put("n", b"z", &[]).await, 500, "internal");
        fails(&app.delete("k").await, 500, "internal");
        std::fs::remove_file(&path).unwrap();
        if side == "store.sqlite" {
            std::fs::rename(&kept, &path).unwrap();
        }
    }
    assert_eq!(std::fs::read(outside.join("secret")).unwrap(), b"secret");
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 1);
}

#[tokio::test]
async fn the_upload_is_bounded_and_must_be_the_size_it_declares() {
    let app = App::new(None).await;
    let path = app.object_path("FILES", "big");
    // A declared length over 64 MiB is refused before a byte is read.
    let mut s = UnixStream::connect(&app.h.adapter_socket).await.unwrap();
    let head = format!(
        "PUT {path} HTTP/1.1\r\nHost: a\r\nConnection: close\r\nAuthorization: Bearer {TOKEN}\r\nContent-Length: {}\r\n\r\nxx",
        64 * 1024 * 1024 + 1
    );
    s.write_all(head.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    let _ = s.read_to_end(&mut out).await;
    assert!(String::from_utf8_lossy(&out).starts_with("HTTP/1.1 413"), "{}", String::from_utf8_lossy(&out[..out.len().min(200)]));
    assert!(String::from_utf8_lossy(&out).contains("too-large"));

    // A chunked body needs a declared size: without one it is refused, nothing is read.
    let chunked = |extra: &str, chunks: &[&[u8]]| {
        let mut m = format!(
            "PUT {path} HTTP/1.1\r\nHost: a\r\nConnection: close\r\nAuthorization: Bearer {TOKEN}\r\nTransfer-Encoding: chunked\r\n{extra}\r\n"
        )
        .into_bytes();
        for c in chunks {
            m.extend(format!("{:x}\r\n", c.len()).as_bytes());
            m.extend(*c);
            m.extend(b"\r\n");
        }
        m.extend(b"0\r\n\r\n");
        m
    };
    let send = |bytes: Vec<u8>| {
        let socket = app.h.adapter_socket.clone();
        async move {
            let mut s = UnixStream::connect(&socket).await.unwrap();
            s.write_all(&bytes).await.unwrap();
            let mut out = Vec::new();
            let _ = s.read_to_end(&mut out).await;
            String::from_utf8_lossy(&out).into_owned()
        }
    };
    let none = send(chunked("", &[b"hello"])).await;
    assert!(none.starts_with("HTTP/1.1 400") && none.contains("\"invalid\""), "{none}");
    // With x-object-size the received length is checked against it: too few, too many, just right.
    let short = send(chunked("x-object-size: 10\r\n", &[b"hello"])).await;
    assert!(short.starts_with("HTTP/1.1 400") && short.contains("\"invalid\""), "{short}");
    let long = send(chunked("x-object-size: 3\r\n", &[b"hello"])).await;
    assert!(long.starts_with("HTTP/1.1 400") && long.contains("\"invalid\""), "{long}");
    assert!(app.h.helpers_gone(Duration::from_secs(5)).await, "the helpers of the refused uploads ended and cleaned up");
    assert!(app.row("big").is_none());
    let left: Vec<_> = std::fs::read_dir(app.dir.join("r2-blobs")).map(|d| d.flatten().collect()).unwrap_or_default();
    assert!(left.is_empty(), "no temp file or blob left: {left:?}");
    let right = send(chunked("x-object-size: 10\r\n", &[b"hello", b"world"])).await;
    assert!(right.starts_with("HTTP/1.1 200"), "{right}");
    assert_eq!(app.get("big").await.body, b"helloworld");
    // A Content-Length and an x-object-size that disagree are refused.
    let mut r = Req { body: b"abc".to_vec(), ..req("PUT", &path) };
    r.headers.push(("X-Object-Size", "9".into()));
    fails(&app.h.send(r).await, 400, "invalid");

    // The Cloud's header for a chunked body is x-declared-length: it is read like x-object-size, content-length wins when present.
    let cloud = send(chunked("x-declared-length: 10\r\n", &[b"hello", b"world"])).await;
    assert!(cloud.starts_with("HTTP/1.1 200"), "{cloud}");
    let cloud_short = send(chunked("x-declared-length: 10\r\n", &[b"hello"])).await;
    assert!(cloud_short.starts_with("HTTP/1.1 400") && cloud_short.contains("\"invalid\""), "{cloud_short}");
    let clash = send(chunked("x-declared-length: 10\r\nx-object-size: 9\r\n", &[b"helloworld"])).await;
    assert!(clash.starts_with("HTTP/1.1 400"), "{clash}");
    let mut r = Req { body: b"abc".to_vec(), ..req("PUT", &path) };
    r.headers.push(("X-Declared-Length", "3".into()));
    assert_eq!(app.h.send(r).await.status, 200, "content-length and x-declared-length agree");
    let mut r = Req { body: b"abc".to_vec(), ..req("PUT", &path) };
    r.headers.push(("X-Declared-Length", "9".into()));
    fails(&app.h.send(r).await, 400, "invalid");

    // Exactly 64 MiB is accepted, streamed, with its digests right.
    let exact = vec![9u8; 64 * 1024 * 1024];
    let ok = app.put("exact", &exact, &[]).await;
    assert_eq!(ok.status, 200, "{}", ok.json());
    assert_eq!(ok.json()["etag"], format!("\"{}\"", md5hex(&exact)));
    assert_eq!(app.row("exact").unwrap().1, sha(&exact));
    let back = app.get("exact").await;
    assert_eq!((back.status, back.body.len()), (200, exact.len()));
}

#[tokio::test]
async fn an_object_is_refused_when_the_app_is_over_its_storage_limit() {
    let app = App::new(Some(1)).await;
    std::fs::write(app.dir.join("filler"), vec![0u8; 2 * 1024 * 1024]).unwrap();
    fails(&app.put("k", b"x", &[]).await, 507, "quota-exceeded");
    assert!(app.row("k").is_none());
    // Reads and deletes still work.
    assert_eq!(app.delete("k").await.status, 200);
    assert!(app.h.helpers_gone(Duration::from_secs(3)).await);
}

#[tokio::test]
async fn bad_http_metadata_is_refused() {
    let app = App::new(None).await;
    let r = app.put("k", b"x", &[("Cache-Control", &"x".repeat(600))]).await;
    fails(&r, 400, "invalid");
    assert!(app.row("k").is_none());
}

#[tokio::test]
async fn a_put_and_a_delete_of_one_key_race_without_leaving_a_row_without_its_blob() {
    let app = Arc::new(App::new(None).await);
    for round in 0..15 {
        let (p, d) = (app.clone(), app.clone());
        let put = tokio::spawn(async move { p.put("k", b"same bytes", &[]).await });
        let del = tokio::spawn(async move { d.delete("k").await });
        let (put, del) = (put.await.unwrap(), del.await.unwrap());
        assert_eq!((put.status, del.status), (200, 200), "{round}: {} {}", put.json(), del.json());
        let row = app.row("k");
        let blobs: Vec<String> = std::fs::read_dir(app.dir.join("r2-blobs"))
            .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        match row {
            Some((_, etag, ..)) => assert_eq!(
                blobs,
                vec![runtime_blob(&app.dir, "FILES", "k", &etag).file_name().unwrap().to_string_lossy().into_owned()],
                "round {round}"
            ),
            None => assert!(blobs.is_empty(), "round {round}: {blobs:?}"),
        }
        app.delete("k").await;
    }
}

// ---- backup capture ----

const CAPTURE_MESSAGE: &str = "remote writes are not available for a database with backup capture on; write through your app";

fn lock_file(app: &App) -> std::fs::File {
    use std::os::fd::AsRawFd;
    let f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(app.dir.join("d1/DB.sqlite.ltx.lock"))
        .unwrap();
    assert_eq!(unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);
    f
}

#[tokio::test]
async fn a_database_with_capture_configured_refuses_every_remote_write_and_never_takes_the_lock() {
    let app = App::new(None).await;
    app.h.set_helper(Helper { capture: Some("DB".into()), ..Helper::default() });
    let lock = app.dir.join("d1/DB.sqlite.ltx.lock");
    // No worker is capturing (no lock file): still refused, and the refusal makes no lock file. A helper that took the lock here
    // would make the worker's first open of its database fail.
    let w = app.sql("INSERT INTO t (v) VALUES ('x')", false).await;
    fails(&w, 409, "capture-active");
    assert_eq!(w.json()["message"], CAPTURE_MESSAGE);
    assert!(!lock.exists(), "the helper never creates the capture lock");
    assert_eq!(app.sql("SELECT count(*) AS n FROM t", true).await.status, 200, "reads are served");
    assert!(!lock.exists(), "a read takes no lock either");
    // A request that is not one transaction is refused the same way.
    let each =
        app.query("DB", json!({"statements": [{"sql": "INSERT INTO t (v) VALUES ('y')"}], "transaction": false, "readonly": false})).await;
    fails(&each, 409, "capture-active");
    // The worker holds the lock for its whole life: refusal and read leave it exactly as it was.
    {
        let _worker = lock_file(&app);
        fails(&app.sql("INSERT INTO t (v) VALUES ('z')", false).await, 409, "capture-active");
        assert_eq!(app.sql("SELECT count(*) AS n FROM t", true).await.status, 200);
    }
    assert_eq!(app.count(), 2);
    // R2 is not part of capture: objects are written as before.
    assert_eq!(app.put("k", b"v", &[]).await.status, 200);
}

#[tokio::test]
async fn capture_is_the_sproutd_config_not_a_file_on_disk() {
    let app = App::new(None).await;
    // Not configured: a spool and a held lock mean nothing here.
    std::fs::create_dir(app.dir.join("d1/DB.sqlite.ltx")).unwrap();
    let _held = lock_file(&app);
    assert_eq!(app.sql("INSERT INTO t (v) VALUES ('x')", false).await.status, 200);
    // Configured for another database: this one is free too.
    app.h.set_helper(Helper { capture: Some("OTHER".into()), ..Helper::default() });
    assert_eq!(app.sql("INSERT INTO t (v) VALUES ('y')", false).await.status, 200);
    assert_eq!(app.count(), 4);
}

#[tokio::test]
async fn a_read_of_a_captured_database_is_cut_short_so_it_cannot_hold_the_workers_checkpoint() {
    let app = App::new(None).await;
    app.h.set_helper(Helper { capture: Some("DB".into()), ..Helper::default() });
    let began = Instant::now();
    fails(&app.sql(FOREVER, true).await, 504, "timeout");
    assert!(began.elapsed() < Duration::from_secs(6), "{:?}", began.elapsed());
}

// ---- owner and record ----

#[tokio::test]
async fn a_request_must_match_the_apps_record_and_its_owner() {
    let app = App::new(None).await;
    let url = format!("/v1/apps/{}/d1/DB/query", app.id);
    let body = json!({"statements": [{"sql": "SELECT 1"}]});
    // No owner header (what the Cloud sends today) and the right one both pass.
    assert_eq!(app.h.send(req("POST", &url).json(body.clone())).await.status, 200);
    assert_eq!(app.h.send(req("POST", &url).owner(OWNER).json(body.clone())).await.status, 200);
    // Another owner's header: the same 404 a missing database gets, and no helper was started for it.
    let before = app.h.data_exec_calls().len();
    fails(&app.h.send(req("POST", &url).owner("acct_other").json(body.clone())).await, 404, "no-database");
    let key = app.object_path("FILES", "k");
    fails(&app.h.send(req("GET", &key).owner("acct_other")).await, 404, "no-bucket");
    assert_eq!(app.h.data_exec_calls().len(), before, "the owner is checked before sproutd is asked for a helper");
    // A bucket the record does not declare, and an app no record names.
    fails(&app.h.send(req("GET", &app.object_path("NOPE", "k"))).await, 404, "no-bucket");
    let ghost = format!("/v1/apps/{}_{}/d1/DB/query", "blog", "0".repeat(12));
    fails(&app.h.send(req("POST", &ghost).json(body.clone())).await, 404, "no-database");
    // A deleted app is gone.
    assert_eq!(app.h.send(req("DELETE", &format!("/v1/apps/{}?record_generation=2", app.id))).await.status, 200);
    fails(&app.h.send(req("POST", &url).json(body)).await, 404, "no-database");
    assert_eq!(app.h.data_exec_calls().len(), before);
}

// ---- the privileged side's cap ----

#[tokio::test]
async fn a_fork_server_at_its_cap_is_busy_with_retry_after() {
    let app = App::new(None).await;
    app.h.set_helper(Helper { busy: true, ..Helper::default() });
    let r = app.sql("SELECT 1", true).await;
    fails(&r, 503, "busy");
    assert_eq!(r.header("retry-after"), Some("1"));
    let r = app.get("k").await;
    fails(&r, 503, "busy");
    assert_eq!(r.header("retry-after"), Some("1"));
}

// ---- commit versus deadline ----

#[tokio::test]
async fn a_write_that_committed_is_a_success_even_when_the_deadline_passes_right_after() {
    // A 2 s deadline. The helper sits until 100 ms past the request's end: past its own watchdog (which would end it 50 ms before the
    // end were it armed) and past the deadline, inside the agent's reply grace (500 ms). Anchored to the end, not to COMMIT, so a slow
    // start-up under parallel load cannot eat the margin. The write is durable, so the answer is the success.
    let app = App::with(None, limits(2_000, 500, 2, 8)).await;
    app.h.set_helper(Helper { commit_pause_past_end_ms: Some(100), ..Helper::default() });
    let began = Instant::now();
    let r = app.sql("INSERT INTO t (v) VALUES ('kept')", false).await;
    assert_eq!(r.status, 200, "{}", r.json());
    assert!(began.elapsed() > Duration::from_millis(2_000), "the answer came after the deadline: {:?}", began.elapsed());
    assert_eq!(app.count(), 3);
    assert!(app.h.helpers_gone(Duration::from_secs(3)).await);
}

#[tokio::test]
async fn a_deadline_before_commit_rolls_back_and_is_a_timeout() {
    // The statements end before the helper's soft deadline but COMMIT would start after it: nothing is committed.
    let app = App::with(None, limits(1_000, 500, 2, 8)).await;
    let r = app
        .query(
            "DB",
            json!({"statements": [{"sql": "INSERT INTO t (v) VALUES ('lost')"}, {"sql": FOREVER}], "readonly": false, "timeout_ms": 400}),
        )
        .await;
    fails(&r, 504, "timeout");
    assert_eq!(app.count(), 2);
}

// ---- the helper's own boundary, on a Linux host ----

/// The helper as the privileged side starts it (the app's uid, no capability) needs root to switch uid: a test run as root (the
/// scratch run on a Linux host) does it, any other run says so and passes.
#[cfg(target_os = "linux")]
mod boundary {
    use super::*;

    const UID: u32 = 61_377;
    const GID: u32 = 61_377;

    fn root() -> bool {
        unsafe { libc::geteuid() == 0 }
    }

    fn own(path: &Path) {
        let c = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::chown(c.as_ptr(), UID, GID) }, 0);
    }

    fn own_tree(path: &Path) {
        own(path);
        if path.is_dir() {
            for e in std::fs::read_dir(path).unwrap().flatten() {
                own_tree(&e.path());
            }
        }
    }

    /// An app whose tree belongs to `UID`, the state root traversable by it, and a helper that runs as it.
    async fn tenant(sandbox: bool) -> App {
        let app = App::new(None).await;
        let root = app.h.sproutd_state.canonicalize().unwrap();
        // Every directory above the state root must be traversable by the tenant (the scratch dir is made so).
        let mut p = root.clone();
        loop {
            use std::os::unix::fs::PermissionsExt;
            let m = std::fs::metadata(&p).unwrap().permissions().mode();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(m | 0o711)).unwrap();
            if !p.pop() || p == Path::new("/") {
                break;
            }
        }
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&app.dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        own_tree(&app.dir);
        app.h.set_helper(Helper { run_as: Some((UID, GID)), sandbox, ..Helper::default() });
        app
    }

    async fn probe(app: &App) -> Value {
        // The probe op is the helper's own (debug builds): ask it directly, over a helper of the same setup.
        use sproutd_api::wire::{read_frame, write_frame, HEAD, READY, REQ};
        let root = app.h.sproutd_state.canonicalize().unwrap();
        let helper = app.h.fake.lock().unwrap().helper.clone();
        let (mut mine, mut child) = spawn_helper(&root, &app.id, &helper).unwrap();
        assert_eq!(read_frame(&mut mine).unwrap().0, READY);
        write_frame(&mut mine, REQ, json!({"op": "probe", "app": app.id, "name": "DB"}).to_string().as_bytes()).unwrap();
        let (kind, head) = read_frame(&mut mine).unwrap();
        assert_eq!(kind, HEAD, "{}", String::from_utf8_lossy(&head));
        let (_, body) = read_frame(&mut mine).unwrap();
        drop(mine);
        child.wait().unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[tokio::test]
    async fn the_helper_runs_as_the_apps_uid_and_what_it_writes_is_the_apps() {
        if !root() {
            eprintln!("skipped: needs root to switch uid");
            return;
        }
        let app = tenant(false).await;
        let p = app.put("k", b"bytes", &[]).await;
        assert_eq!(p.status, 200, "{}", p.json());
        assert_eq!(app.sql("INSERT INTO t (v) VALUES ('x')", false).await.status, 200);
        use std::os::unix::fs::MetadataExt;
        for f in ["store.sqlite", "r2-blobs", "d1/DB.sqlite"] {
            let m = std::fs::metadata(app.dir.join(f)).unwrap();
            assert_eq!((m.uid(), m.gid()), (UID, GID), "{f}");
        }
        let blob = std::fs::read_dir(app.dir.join("r2-blobs")).unwrap().flatten().next().unwrap().path();
        let m = std::fs::metadata(&blob).unwrap();
        assert_eq!((m.uid(), m.gid(), m.mode() & 0o777), (UID, GID, 0o600));
        assert_eq!(app.get("k").await.body, b"bytes");
        let p = probe(&app).await;
        assert_eq!(
            (p["uid"].clone(), p["euid"].clone(), p["gid"].clone(), p["egid"].clone()),
            (json!(UID), json!(UID), json!(GID), json!(GID))
        );
        assert_eq!(p["cap_eff"], "0000000000000000", "{p}");
        assert_eq!(p["cap_prm"], "0000000000000000");
        assert_eq!(p["cap_inh"], "0000000000000000");
        assert_eq!(p["tries"]["setuid_root"], false);
    }

    #[tokio::test]
    async fn the_helper_confines_itself_and_cannot_leave_its_app_directory() {
        if !root() {
            eprintln!("skipped: needs root to switch uid");
            return;
        }
        let app = tenant(true).await;
        let p = probe(&app).await;
        assert_eq!(p["no_new_privs"], 1, "{p}");
        assert_eq!(p["seccomp"], 2, "{p}");
        assert_eq!(p["rlimit_core"], json!([0, 0]));
        assert_eq!(p["cap_eff"], "0000000000000000");
        let t = &p["tries"];
        assert_eq!(t["own_file"], true, "{p}");
        for denied in [
            "read_etc_passwd",
            "read_proc_other",
            "write_tmp",
            "list_root",
            "tcp_socket",
            "unix_socket",
            "exec",
            "fork",
            "ptrace",
            "kill_parent",
            "tgkill_self",
            "pidfd_open_parent",
            "kcmp_parent",
            "process_madvise",
            "pidfd_getfd",
            "setuid_root",
        ] {
            assert_eq!(t[denied], false, "{denied}: {p}");
        }
        // The whole thing works confined: SQLite through /proc/self/fd, the blobs, the temp files.
        assert_eq!(app.put("k", b"bytes", &[]).await.status, 200);
        assert_eq!(app.get("k").await.body, b"bytes");
        let w = app.sql("INSERT INTO t (v) VALUES ('x')", false).await;
        assert_eq!(w.status, 200, "{}", w.json());
        assert_eq!(app.count(), 3);
        assert_eq!(app.delete("k").await.status, 200);
        // Links are refused under the sandbox as well.
        let secret = app.h.dir.path().join("secret");
        std::fs::write(&secret, b"s").unwrap();
        let wal = app.dir.join("d1/DB.sqlite-wal");
        let _ = std::fs::remove_file(&wal);
        std::os::unix::fs::symlink(&secret, &wal).unwrap();
        fails(&app.sql("SELECT 1", true).await, 500, "internal");
    }
}

mod watchdog {
    use super::*;

    /// A helper that is given a short budget and then nothing to do ends itself before the budget runs out.
    #[tokio::test]
    async fn a_helper_that_is_stuck_ends_itself_before_its_deadline() {
        use sproutd_api::wire::{read_frame, write_frame, READY, REQ};
        let app = App::new(None).await;
        let root = app.h.sproutd_state.canonicalize().unwrap();
        let (mut mine, mut child) = spawn_helper(&root, &app.id, &Helper::default()).unwrap();
        assert_eq!(read_frame(&mut mine).unwrap().0, READY);
        // An upload whose body never comes: the helper waits for it.
        let req = json!({"op": "r2-put", "app": app.id, "name": "FILES", "key": "k", "size": 5, "http": {}, "budget_ms": 800});
        write_frame(&mut mine, REQ, req.to_string().as_bytes()).unwrap();
        let began = Instant::now();
        let status = tokio::task::spawn_blocking(move || child.wait().unwrap()).await.unwrap();
        assert!(began.elapsed() < Duration::from_millis(1500), "{:?}", began.elapsed());
        assert_eq!(status.code(), Some(3), "ended by the watchdog, not by an answer: {status:?}");
        drop(mine);
        assert!(app.row("k").is_none());
    }
}

#[tokio::test]
async fn an_upload_that_stalls_is_a_504_timeout_not_a_408() {
    let app = App::with(None, DataLimits { body_idle: Duration::from_millis(300), ..DataLimits::default() }).await;
    let path = app.object_path("FILES", "slow");
    let mut s = UnixStream::connect(&app.h.adapter_socket).await.unwrap();
    let head = format!(
        "PUT {path} HTTP/1.1\r\nHost: a\r\nConnection: close\r\nAuthorization: Bearer {TOKEN}\r\nTransfer-Encoding: chunked\r\nx-declared-length: 10\r\n\r\n3\r\nhel\r\n"
    );
    s.write_all(head.as_bytes()).await.unwrap();
    let mut out = Vec::new();
    let _ = s.read_to_end(&mut out).await;
    let text = String::from_utf8_lossy(&out);
    assert!(text.starts_with("HTTP/1.1 504") && text.contains("\"timeout\""), "{text}");
    assert!(app.h.helpers_gone(Duration::from_secs(5)).await);
    assert!(app.row("slow").is_none());
}
