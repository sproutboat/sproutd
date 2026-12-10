use super::*;
use serde_json::json;
use std::path::Path;

/// `run` on a path: the database's directory is the descriptor, its name the file.
fn run(path: &Path, query: &Query, o: &Options) -> Result<Value, D1Error> {
    let dir = Dir::open_path(path.parent().unwrap()).unwrap();
    super::run(&dir, path.file_name().unwrap().to_str().unwrap(), query, o)
}

fn db() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    // The directory is opened by its path (the helper's root is), so a symlinked temp root (macOS /var) is canonicalised first.
    let path = dir.path().canonicalize().unwrap().join("DB.sqlite");
    let c = Connection::open(&path).unwrap();
    c.execute_batch(
        "PRAGMA journal_mode=WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('a'), ('b');
         CREATE TABLE p (id INTEGER PRIMARY KEY); CREATE TABLE c (pid INTEGER REFERENCES p(id));",
    )
    .unwrap();
    (dir, path)
}

fn q(sqls: &[&str], readonly: bool) -> Query {
    Query { statements: sqls.iter().map(|s| Statement { sql: s.to_string(), params: vec![] }).collect(), transaction: true, readonly }
}

fn go(path: &Path, sqls: &[&str], readonly: bool) -> Result<Value, D1Error> {
    run(path, &q(sqls, readonly), &Options::default())
}

fn count(path: &Path) -> i64 {
    Connection::open(path).unwrap().query_row("SELECT count(*) FROM t", [], |r| r.get(0)).unwrap()
}

#[test]
fn a_select_answers_in_the_d1_rest_shape() {
    let (_d, p) = db();
    let out = go(&p, &["SELECT id, v FROM t ORDER BY id"], true).unwrap();
    let e = &out["results"][0];
    assert_eq!(e["success"], true);
    assert_eq!(e["results"], json!([{"id": 1, "v": "a"}, {"id": 2, "v": "b"}]));
    for k in ["changes", "last_row_id", "rows_read", "rows_written", "duration", "changed_db", "size_after"] {
        assert!(e["meta"].get(k).is_some(), "meta.{k}");
    }
    assert_eq!(e["meta"]["changed_db"], false);
}

#[test]
fn writes_report_changes_and_params_bind() {
    let (_d, p) = db();
    let mut query = q(&["INSERT INTO t (v) VALUES (?)"], false);
    query.statements[0].params = vec![Sql::Text("c".into())];
    let out = run(&p, &query, &Options::default()).unwrap();
    assert_eq!(out["results"][0]["meta"]["changes"], 1);
    assert_eq!(out["results"][0]["meta"]["last_row_id"], 3);
    assert_eq!(count(&p), 3);
    // Several statements in one sql string: one entry each.
    let out = go(&p, &["INSERT INTO t (v) VALUES ('d'); SELECT count(*) AS n FROM t"], false).unwrap();
    assert_eq!(out["results"].as_array().unwrap().len(), 2);
    assert_eq!(out["results"][1]["results"][0]["n"], 4);
}

#[test]
fn a_missing_database_is_not_created() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().canonicalize().unwrap().join("NOPE.sqlite");
    for readonly in [true, false] {
        let e = go(&p, &["SELECT 1"], readonly).unwrap_err();
        assert_eq!((e.status, e.reason), (404, "no-database"));
    }
    assert!(!p.exists());
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn every_authorizer_denial() {
    let (_d, p) = db();
    let denied = [
        "ATTACH DATABASE ':memory:' AS x",
        "attach ':memory:' as x",
        "ATTACH DATABASE '/tmp/should-not-exist.sqlite' AS x",
        "DETACH DATABASE main",
        "PRAGMA database_list",
        "PRAGMA \"database_list\"",
        "pragma Database_List",
        "PRAGMA writable_schema=1",
        "PRAGMA query_only=0",
        "PRAGMA journal_mode=DELETE",
        "PRAGMA max_page_count=2147483646",
        "PRAGMA temp_store_directory='/tmp'",
        "PRAGMA trusted_schema=ON",
        "PRAGMA locking_mode=EXCLUSIVE",
        "SELECT * FROM pragma_database_list",
        "SELECT * FROM PRAGMA_Database_List()",
        "SELECT * FROM pragma_compile_options",
        "SELECT load_extension('x')",
        "SELECT \"load_extension\"('x')",
        "SELECT `load_extension`('x', 'y')",
        "SELECT [LOAD_EXTENSION]('x')",
        "SELECT Load_Extension('x')",
        "SELECT fts3_tokenizer('simple')",
        "SELECT \"fts3_tokenizer\"('simple', x'00')",
        "VACUUM INTO '/tmp/should-not-exist.sqlite'",
        "VACUUM",
        "BEGIN",
        "COMMIT",
        "ROLLBACK",
        "END",
        "SAVEPOINT a",
        "RELEASE a",
        "ROLLBACK TO a",
        "SELECT 1; COMMIT",
        "INSERT INTO t (v) VALUES ('x'); COMMIT; INSERT INTO t (v) VALUES ('y')",
    ];
    for sql in denied {
        let e = go(&p, &[sql], false).expect_err(sql);
        assert!(["refused", "sql-error"].contains(&e.reason), "{sql}: {e:?}");
        assert!(!e.message.contains(p.to_str().unwrap()), "{sql}: {}", e.message);
    }
    assert_eq!(count(&p), 2, "nothing a denied request began was committed");
    assert!(!Path::new("/tmp/should-not-exist.sqlite").exists());
    // The refusals are the authorizer's: the plain ones carry its code.
    let e = go(&p, &["ATTACH ':memory:' AS x"], false).unwrap_err();
    assert_eq!((e.status, e.reason), (400, "refused"));
    let e = go(&p, &["SELECT * FROM pragma_database_list"], true).unwrap_err();
    assert_eq!(e.reason, "refused", "{e:?}");
}

#[test]
fn the_allowed_pragmas_and_their_table_functions_run() {
    let (_d, p) = db();
    for sql in [
        "PRAGMA table_info(t)",
        "PRAGMA TABLE_INFO(\"t\")",
        "PRAGMA table_xinfo(t)",
        "PRAGMA table_list",
        "PRAGMA index_list(t)",
        "PRAGMA foreign_key_list(c)",
        "PRAGMA foreign_key_check",
        "PRAGMA quick_check",
        "PRAGMA integrity_check",
        "PRAGMA foreign_keys",
        "PRAGMA optimize",
        "SELECT name FROM pragma_table_info('t')",
        "SELECT * FROM pragma_table_xinfo('t')",
        "SELECT * FROM pragma_index_list('t')",
        "SELECT * FROM pragma_foreign_key_list('c')",
    ] {
        go(&p, &[sql], true).unwrap_or_else(|e| panic!("{sql}: {e:?}"));
    }
    let out = go(&p, &["SELECT name FROM pragma_table_info('t') ORDER BY cid"], true).unwrap();
    assert_eq!(out["results"][0]["results"], json!([{"name": "id"}, {"name": "v"}]));
}

#[test]
fn readonly_refuses_every_kind_of_write() {
    let (_d, p) = db();
    for sql in [
        "INSERT INTO t (v) VALUES ('x')",
        "INSERT INTO t (v) VALUES ('x') RETURNING id",
        "REPLACE INTO t (id, v) VALUES (1, 'z')",
        "INSERT OR REPLACE INTO t (id, v) VALUES (1, 'z') RETURNING *",
        "UPDATE t SET v = 'z' RETURNING v",
        "DELETE FROM t RETURNING id",
        "WITH n AS (SELECT 'q' AS v) INSERT INTO t (v) SELECT v FROM n",
        "WITH x(i) AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT i FROM x)",
        "CREATE TABLE z (a)",
        "DROP TABLE t",
        "PRAGMA foreign_keys=OFF; CREATE TABLE z (a)",
        "ALTER TABLE t ADD COLUMN w",
    ] {
        for transaction in [true, false] {
            let mut query = q(&[sql], true);
            query.transaction = transaction;
            let e = run(&p, &query, &Options::default()).expect_err(sql);
            assert_eq!((e.status, e.reason), (403, "readonly"), "{sql}: {e:?}");
        }
    }
    assert_eq!(count(&p), 2);
    let c = Connection::open(&p).unwrap();
    let tables: i64 = c.query_row("SELECT count(*) FROM sqlite_schema WHERE name IN ('z')", [], |r| r.get(0)).unwrap();
    assert_eq!(tables, 0);
}

#[test]
fn a_failing_statement_rolls_the_request_back_and_says_which() {
    let (_d, p) = db();
    let e = go(&p, &["INSERT INTO t (v) VALUES ('x')", "SELEKT 1"], false).unwrap_err();
    assert_eq!((e.reason, e.statement), ("sql-error", Some(1)));
    assert_eq!(count(&p), 2, "the first insert was rolled back with it");
    // Without a transaction the first statement stays.
    let mut query = q(&["INSERT INTO t (v) VALUES ('x')", "SELEKT 1"], false);
    query.transaction = false;
    let e = run(&p, &query, &Options::default()).unwrap_err();
    assert_eq!((e.reason, e.statement), ("sql-error", Some(1)));
    assert_eq!(count(&p), 3);
    // Foreign keys are enforced.
    let e = go(&p, &["INSERT INTO c (pid) VALUES (99)"], false).unwrap_err();
    assert!(e.message.to_lowercase().contains("foreign key"), "{e:?}");
}

#[test]
fn a_huge_value_and_a_runaway_query_are_stopped_and_rolled_back() {
    let (_d, p) = db();
    let e = go(&p, &["INSERT INTO t (v) VALUES ('x')", "SELECT zeroblob(1000000000)"], false).unwrap_err();
    assert_eq!(e.reason, "result-too-large", "{e:?}");
    let e = go(&p, &["INSERT INTO t (v) VALUES (zeroblob(1000000000))"], false).unwrap_err();
    assert_eq!(e.reason, "result-too-large", "{e:?}");
    assert_eq!(count(&p), 2);
    // A recursive CTE that never ends and returns nothing: the deadline.
    let o = Options::until(Instant::now() + Duration::from_millis(300));
    let began = Instant::now();
    let e = run(
        &p,
        &q(
            &["INSERT INTO t (v) VALUES ('x')", "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r) SELECT count(*) FROM r"],
            false,
        ),
        &o,
    )
    .unwrap_err();
    assert_eq!((e.status, e.reason), (504, "timeout"), "{e:?}");
    assert!(began.elapsed() < Duration::from_secs(5));
    assert_eq!(count(&p), 2);
    // One that returns rows without end: the result bound.
    let o = Options { max_result_bytes: 100_000, ..Options::default() };
    let e = run(
        &p,
        &q(&["INSERT INTO t (v) VALUES ('x')", "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r) SELECT x FROM r"], false),
        &o,
    )
    .unwrap_err();
    assert_eq!((e.status, e.reason, e.statement), (413, "result-too-large", None), "the statement index goes with sql-error only");
    assert_eq!(count(&p), 2);
    // A write that returns too much is aborted with its writes.
    let e = run(&p, &q(&["INSERT INTO t (v) SELECT hex(zeroblob(1000)) FROM (WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 500) SELECT x FROM r) RETURNING v"], false), &o)
        .unwrap_err();
    assert_eq!(e.reason, "result-too-large", "{e:?}");
    assert_eq!(count(&p), 2);
}

#[test]
fn the_page_cap_stops_growth_and_a_pinned_database_still_deletes() {
    let (_d, p) = db();
    let pages: i64 = Connection::open(&p).unwrap().query_row("PRAGMA page_count", [], |r| r.get(0)).unwrap();
    let size = Connection::open(&p).unwrap().query_row::<i64, _, _>("PRAGMA page_size", [], |r| r.get(0)).unwrap();
    let o = Options { storage_limit: (pages as u64 + 2) * size as u64 + WAL_RESERVE, ..Options::default() };
    let e = run(&p, &q(&["CREATE TABLE big AS SELECT zeroblob(100000) AS b FROM (WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 50) SELECT x FROM r)"], false), &o)
        .unwrap_err();
    assert_eq!((e.status, e.reason), (507, "quota-exceeded"), "{e:?}");
    // Over its quota: the cap is the current size, so growth fails and deletes still run.
    let pinned = Options { storage_limit: 0, ..Options::default() };
    run(&p, &q(&["DELETE FROM t WHERE id = 1"], false), &pinned).unwrap();
    let e = run(&p, &q(&["CREATE TABLE y (a)"], false), &pinned).unwrap_err();
    assert_eq!(e.reason, "quota-exceeded", "{e:?}");
}

#[test]
fn errors_never_carry_an_absolute_path() {
    assert_eq!(scrub("unable to open /var/lib/sproutd/app_1/d1/DB.sqlite now", &[]), "unable to open <path> now");
    assert_eq!(scrub("cannot open '/etc/passwd/x'", &[]), "cannot open '<path>'");
    assert_eq!(scrub("no such table: main.t (path /a)", &[]), "no such table: main.t (path /a)");
    assert_eq!(scrub("at /tmp/abc failed", &["/tmp/abc".into()]), "at <path> failed");
}

#[test]
fn limits_are_set_on_the_connection() {
    let (_d, p) = db();
    let internal = Arc::new(AtomicBool::new(false));
    let dir = Dir::open_path(p.parent().unwrap()).unwrap();
    let vfs = DirVfs::register(&dir, "DB.sqlite").unwrap();
    let c = open(&dir, "DB.sqlite", &vfs, false, &internal, &Options::default()).unwrap();
    assert_eq!(c.limit(Limit::SQLITE_LIMIT_ATTACHED).unwrap(), 0);
    assert_eq!(c.limit(Limit::SQLITE_LIMIT_LENGTH).unwrap(), MAX_VALUE_BYTES);
    assert_eq!(c.limit(Limit::SQLITE_LIMIT_SQL_LENGTH).unwrap(), MAX_SQL_BYTES as i32);
    use rusqlite::config::DbConfig;
    assert!(!c.db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA).unwrap());
    assert!(c.db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE).unwrap());
    let ro = open(&dir, "DB.sqlite", &vfs, true, &internal, &Options::default()).unwrap();
    assert!(ro.execute_batch("INSERT INTO t (v) VALUES ('x')").is_err());
    assert!(Connection::open_with_flags(&p, OpenFlags::SQLITE_OPEN_READ_WRITE).is_ok());
    // Declared before the VFS, so dropped before it: the connection goes first.
    drop((ro, c));
}

#[test]
fn a_symlinked_database_is_not_followed() {
    let (d, p) = db();
    let link = p.parent().unwrap().join("LINK.sqlite");
    let _ = &d;
    std::os::unix::fs::symlink(&p, &link).unwrap();
    assert!(go(&link, &["SELECT 1"], true).is_err());
}

#[test]
fn the_request_is_bounded_and_checked() {
    let ok = parse(&json!({"statements": [{"sql": "SELECT ?", "params": [1, "a", null, true, 1.5]}], "readonly": false})).unwrap();
    assert_eq!(ok.statements[0].params.len(), 5);
    assert!(ok.transaction && !ok.readonly);
    // Without `readonly` the request is read-only.
    assert!(parse(&json!({"statements": [{"sql": "SELECT 1"}]})).unwrap().readonly);
    for bad in [
        json!({}),
        json!({"statements": []}),
        json!({"statements": [{"sql": ""}]}),
        json!({"statements": [{"sql": "SELECT 1", "x": 1}]}),
        json!({"statements": [{"sql": "SELECT 1", "params": [[1]]}]}),
        json!({"statements": [{"sql": "SELECT 1", "params": vec![1; 101]}]}),
        json!({"statements": vec![json!({"sql": "SELECT 1"}); 101]}),
        json!({"statements": [{"sql": "SELECT 1"}], "readonly": "no"}),
        json!({"statements": [{"sql": "SELECT 1"}], "nope": 1}),
    ] {
        assert_eq!(parse(&bad).unwrap_err().status, 400, "{bad}");
    }
    let big = "x".repeat(MAX_SQL_BYTES + 1);
    assert_eq!(parse(&json!({"statements": [{"sql": big}]})).unwrap_err().status, 413);
}

fn outside_file(bytes: &[u8]) -> (tempfile::TempDir, std::path::PathBuf) {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().canonicalize().unwrap().join("secret");
    std::fs::write(&p, bytes).unwrap();
    (d, p)
}

#[test]
fn a_side_file_that_is_a_link_is_refused_and_not_written_through() {
    for suffix in ["-wal", "-shm", "-journal"] {
        let (_d, p) = db();
        let (_o, secret) = outside_file(b"do not touch");
        let link = std::path::PathBuf::from(format!("{}{suffix}", p.display()));
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        for readonly in [true, false] {
            let e = go(&p, &["SELECT count(*) FROM t"], readonly).unwrap_err();
            assert_eq!((e.status, e.reason), (500, "internal"), "{suffix}: {e:?}");
            assert!(!e.message.contains(p.to_str().unwrap()));
        }
        assert_eq!(std::fs::read(&secret).unwrap(), b"do not touch", "{suffix}");
    }
}

#[test]
fn a_link_swapped_in_after_the_open_is_refused_when_sqlite_gets_to_the_wal() {
    let (_d, p) = db();
    let (_o, secret) = outside_file(b"do not touch");
    let dir = Dir::open_path(p.parent().unwrap()).unwrap();
    let vfs = DirVfs::register(&dir, "DB.sqlite").unwrap();
    // Opened, and nothing read yet: SQLite has not opened the WAL.
    let conn =
        Connection::open_with_flags_and_vfs("DB.sqlite", OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX, vfs.name())
            .unwrap();
    let wal = std::path::PathBuf::from(format!("{}-wal", p.display()));
    let _ = std::fs::remove_file(&wal);
    std::os::unix::fs::symlink(&secret, &wal).unwrap();
    assert!(conn.execute_batch("INSERT INTO t (v) VALUES ('x')").is_err());
    assert!(vfs.refused(), "the VFS saw the link and said so");
    assert_eq!(std::fs::read(&secret).unwrap(), b"do not touch");
    drop(conn);
}

fn hold_capture_lock(p: &Path) -> std::fs::File {
    use std::os::fd::AsRawFd;
    let f =
        std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(format!("{}.ltx.lock", p.display())).unwrap();
    assert_eq!(unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0);
    f
}

fn lock_path(p: &Path) -> String {
    format!("{}.ltx.lock", p.display())
}

#[test]
fn a_database_with_capture_on_is_never_written_and_its_lock_is_never_taken() {
    let (_d, p) = db();
    let captured = Options { capture: true, ..Options::default() };
    let write = q(&["INSERT INTO t (v) VALUES ('x')"], false);
    // No worker yet, so no lock file: the refusal must not make one, nor take anything.
    let e = run(&p, &write, &captured).unwrap_err();
    assert_eq!((e.status, e.reason, e.message.as_str()), (409, "capture-active", CAPTURE_MESSAGE), "{e:?}");
    assert!(e.message.contains("write through your app"));
    assert!(!Path::new(&lock_path(&p)).exists(), "no lock file was created");
    assert_eq!(count(&p), 2);
    // A read is served and still makes no lock file.
    run(&p, &q(&["SELECT count(*) FROM t"], true), &captured).unwrap();
    assert!(!Path::new(&lock_path(&p)).exists());
    // The worker holds the lock for its whole life: the refusal and the read leave it held, and the worker is not disturbed.
    let _worker = hold_capture_lock(&p);
    let e = run(&p, &write, &captured).unwrap_err();
    assert_eq!((e.status, e.reason), (409, "capture-active"));
    run(&p, &q(&["SELECT count(*) FROM t"], true), &captured).unwrap();
    use std::os::fd::AsRawFd;
    let other = std::fs::OpenOptions::new().read(true).write(true).open(lock_path(&p)).unwrap();
    assert_ne!(unsafe { libc::flock(other.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }, 0, "still held by the worker alone");
    assert_eq!(count(&p), 2);
    // A write the caller calls readonly:false in a non-transaction request is refused the same way.
    let mut each = q(&["INSERT INTO t (v) VALUES ('y')"], false);
    each.transaction = false;
    assert_eq!(run(&p, &each, &captured).unwrap_err().reason, "capture-active");
    assert_eq!(count(&p), 2);
}

#[test]
fn a_read_of_a_captured_database_cannot_hold_the_workers_checkpoint_for_long() {
    let (_d, p) = db();
    let captured = Options { capture: true, ..Options::default() };
    let began = Instant::now();
    let e = run(&p, &q(&["WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r) SELECT count(*) FROM r"], true), &captured)
        .unwrap_err();
    assert_eq!((e.status, e.reason), (504, "timeout"), "{e:?}");
    assert!(began.elapsed() < CAPTURE_READ_MAX + Duration::from_secs(2), "{:?}", began.elapsed());
    // A plain database's read is bounded only by the request's own deadline.
    assert!(Options::default().deadline > Instant::now() + CAPTURE_READ_MAX);
}

#[test]
fn capture_is_decided_by_the_config_not_by_files() {
    let (_d, p) = db();
    // Capture files lying around do not make a database captured when it is not configured so...
    std::fs::create_dir(format!("{}.ltx", p.display())).unwrap();
    let _worker = hold_capture_lock(&p);
    run(&p, &q(&["INSERT INTO t (v) VALUES ('x')"], false), &Options::default()).unwrap();
    assert_eq!(count(&p), 3);
}

fn wal_len(p: &Path) -> u64 {
    std::fs::metadata(format!("{}-wal", p.display())).map_or(0, |m| m.len())
}

#[test]
fn a_write_that_leaves_a_big_wal_gives_it_back() {
    let big = "INSERT INTO t (v) SELECT hex(zeroblob(2000)) FROM (WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 6000) SELECT x FROM r)";
    // Another connection stays open (the worker's): without it the last connection's close would checkpoint anyway.
    let (_d2, p2) = db();
    let other = Connection::open(&p2).unwrap();
    other.execute_batch("PRAGMA journal_mode=WAL").unwrap();
    run(&p2, &q(&[big], false), &Options::default()).unwrap();
    assert!(wal_len(&p2) <= WAL_BOUND, "a plain database's WAL is checkpointed past the bound: {}", wal_len(&p2));
    drop(other);
}

#[test]
fn the_page_cap_is_the_limit_less_the_other_files_and_the_wal_never_below_the_size() {
    let o = |limit: u64, other: u64| Options { storage_limit: limit, other_usage: other, ..Options::default() };
    let mib = 1024 * 1024u64;
    // 100 MiB limit, 40 MiB used by others, an idle WAL (the 4 MiB reserve): 56 MiB of pages.
    assert_eq!(page_cap(4096, 10, 0, &o(100 * mib, 40 * mib)), (56 * mib / 4096) as i64);
    // A WAL bigger than the reserve counts as it is.
    assert_eq!(page_cap(4096, 10, 10 * mib, &o(100 * mib, 40 * mib)), (50 * mib / 4096) as i64);
    // Over the limit already: pinned at the current size.
    assert_eq!(page_cap(4096, 5000, 0, &o(10 * mib, 40 * mib)), 5000);
    assert_eq!(page_cap(4096, 5000, 0, &o(0, 0)), 5000);
    // Never more than 10 GB for the file whatever the limit.
    assert_eq!(page_cap(4096, 10, 0, &o(u64::MAX, 0)), (MAX_DB_BYTES / 4096) as i64);
}

#[test]
fn a_deadline_that_has_passed_commits_nothing_and_is_a_timeout() {
    let (_d, p) = db();
    // Already late when the work starts: nothing runs, nothing is committed.
    let o = Options::until(Instant::now());
    let e = run(&p, &q(&["INSERT INTO t (v) VALUES ('x')"], false), &o).unwrap_err();
    assert_eq!((e.status, e.reason), (504, "timeout"), "{e:?}");
    assert_eq!(count(&p), 2);
    // A write that is still running when it passes is rolled back, and a success is never reported late.
    let o = Options::until(Instant::now() + Duration::from_millis(150));
    let slow = "INSERT INTO t (v) SELECT hex(zeroblob(100)) FROM (WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 5000000) SELECT x FROM r)";
    let e = run(&p, &q(&[slow], false), &o).unwrap_err();
    assert_eq!((e.status, e.reason), (504, "timeout"), "{e:?}");
    assert_eq!(count(&p), 2);
}
