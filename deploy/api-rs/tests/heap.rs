//! The heap limit of a D1 query. SQLite's heap limits are per process, so this runs alone in its own test binary: a
//! memory-hungry query here must not make a neighbour's allocation fail.

use rusqlite::Connection;
use sproutd_api::d1::{limit_heap, run, Options, Query, Statement};
use sproutd_api::safefs::Dir;
use std::time::Instant;

#[test]
fn a_query_that_wants_gigabytes_is_stopped_by_the_heap_limit() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("DB.sqlite");
    Connection::open(&path).unwrap().execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE t (a)").unwrap();
    let sql = "WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM r WHERE x < 100000000) SELECT count(DISTINCT hex(zeroblob(2000)) || x) FROM r";
    let query = Query { statements: vec![Statement { sql: sql.into(), params: vec![] }], transaction: true, readonly: true };
    let began = Instant::now();
    limit_heap();
    let dir = Dir::open_path(path.parent().unwrap()).unwrap();
    let e = run(&dir, "DB.sqlite", &query, &Options::default()).unwrap_err();
    println!("{e:?} after {:?}", began.elapsed());
    assert_eq!((e.status, e.reason), (422, "memory-limit"), "{e:?}");
}
