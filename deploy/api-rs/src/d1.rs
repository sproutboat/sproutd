//! SQL against one app's D1 database (AGENT.md section 7). This runs in the data helper, as the app's own uid, but everything
//! that keeps a query inside its own file is still enforced here:
//!
//! * the file is opened through the `d1/` directory's descriptor (`safefs`, `vfs`): never created (a missing database is
//!   `no-database`), never through a link, read-only when the request is (`SQLITE_OPEN_READONLY` and `query_only`), and its
//!   `-wal`, `-shm` and `-journal` are opened the same way;
//! * an authorizer denies ATTACH, DETACH, every PRAGMA outside an allow-list (the `pragma_*` table-valued functions
//!   prepare a PRAGMA, so they pass through it too), `load_extension`, `fts3_tokenizer` and transaction control (the
//!   helper runs the transaction itself);
//! * extension loading is off, the connection is defensive, `trusted_schema` is off, ATTACHED is 0, values are at most
//!   8 MiB and SQL at most 4 MiB, the page count is capped to the app's storage limit less what its other files use;
//! * a progress handler stops a query at the deadline, and the result is counted as it streams out: past the bound the
//!   request is aborted and rolled back;
//! * a database with backup capture CONFIGURED (the sproutd config, not the files) is never written here and this process never
//!   takes its capture lock (`<db>.ltx.lock`, which the capturing worker holds for its whole life): every write is refused with
//!   409 `capture-active`. Reads are served without a lock, for at most `CAPTURE_READ_MAX`, so a read snapshot cannot hold up
//!   the worker's TRUNCATE checkpoint (which waits for readers while it blocks writers).
//!
//! The query is blocking. The process-wide heap limit (`limit_heap`) is set by the helper, which exists for one request.

use crate::fail::Fail;
use crate::safefs::{self, Dir};
use crate::vfs::DirVfs;
use fallible_iterator::FallibleIterator;
use rusqlite::hooks::{AuthAction, Authorization};
use rusqlite::limits::Limit;
use rusqlite::types::{Value as Sql, ValueRef};
use rusqlite::{ffi, Batch, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::cell::Cell;
use std::os::fd::AsRawFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Once};
use std::time::{Duration, Instant};

pub const MAX_STATEMENTS: usize = 100;
pub const MAX_PARAMS: usize = 100;
pub const MAX_SQL_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_TIMEOUT: Duration = Duration::from_secs(25);
pub const MAX_RESULT_BYTES: usize = 8 * 1024 * 1024;
const MAX_VALUE_BYTES: i32 = 8 * 1024 * 1024;
/// SQLite's heap limits are per process, not per connection: in the helper, which runs one request, they are what bounds a
/// hostile query (sorts and temp tables are kept in memory: `temp_store=MEMORY`).
const SOFT_HEAP_BYTES: i64 = 192 * 1024 * 1024;
const HARD_HEAP_BYTES: i64 = 384 * 1024 * 1024;
/// A database is at most this big whatever the quota (D1's 10 GB).
pub const MAX_DB_BYTES: u64 = 10_000_000_000;
/// The WAL is checkpointed (not captured databases) when a write leaves it bigger than this.
pub const WAL_BOUND: u64 = 16 * 1024 * 1024;
/// What the WAL may add to the app's usage while a write runs, whatever its size now.
const WAL_RESERVE: u64 = 4 * 1024 * 1024;
/// The longest a read of a captured database may take: its snapshot makes the worker's `wal_checkpoint(TRUNCATE)` wait.
pub const CAPTURE_READ_MAX: Duration = Duration::from_secs(3);
/// How long COMMIT may wait for a lock once the helper has committed to it (the watchdog is disarmed for it).
const COMMIT_BUSY: Duration = Duration::from_millis(100);
/// The message of the refusal.
pub const CAPTURE_MESSAGE: &str = "remote writes are not available for a database with backup capture on; write through your app";

/// The PRAGMAs a query may run: introspection and the foreign-key switches.
const PRAGMAS: [&str; 13] = [
    "table_info",
    "table_xinfo",
    "table_list",
    "index_list",
    "index_info",
    "index_xinfo",
    "foreign_key_list",
    "foreign_key_check",
    "integrity_check",
    "quick_check",
    "optimize",
    "foreign_keys",
    "defer_foreign_keys",
];
const DENIED_FUNCTIONS: [&str; 2] = ["load_extension", "fts3_tokenizer"];

/// A failed query, as the answer (the error contract, `fail.rs`).
pub type D1Error = Fail;

#[derive(Debug, Clone, PartialEq)]
pub struct Statement {
    pub sql: String,
    pub params: Vec<Sql>,
}

#[derive(Debug)]
pub struct Query {
    pub statements: Vec<Statement>,
    pub transaction: bool,
    pub readonly: bool,
}

pub struct Options {
    /// When the request must be over: slot wait, busy wait and execution all count (the caller computed it at receipt).
    pub deadline: Instant,
    pub max_result_bytes: usize,
    /// The app's storage limit in bytes (10 GiB when the record has none), at most `MAX_DB_BYTES` for the file itself.
    pub storage_limit: u64,
    /// What the app's other files use (its whole directory less this database's own files). The page count of a writing
    /// connection is capped to `storage_limit - other_usage` less the WAL, and never below the current size, so a database
    /// over its quota is pinned: deletes still run, growth fails with `quota-exceeded`.
    pub other_usage: u64,
    /// Backup capture is configured for this database (the sproutd config says so, not the files): writes are refused and
    /// reads are bounded (see the module comment). No lock is ever taken.
    pub capture: bool,
}

impl Options {
    pub fn until(deadline: Instant) -> Self {
        Self { deadline, max_result_bytes: MAX_RESULT_BYTES, storage_limit: MAX_DB_BYTES, other_usage: 0, capture: false }
    }
}

impl Default for Options {
    fn default() -> Self {
        Self::until(Instant::now() + MAX_TIMEOUT)
    }
}

/// Parse and bound a request body (`{statements:[{sql, params?}], transaction?, readonly}`), at the same limits the Cloud
/// applies: it is not trusted to have.
pub fn parse(body: &Value) -> Result<Query, D1Error> {
    let bad = |m: String| D1Error::new(400, "invalid", m);
    let Some(obj) = body.as_object() else { return Err(bad("body must be a JSON object".into())) };
    for key in obj.keys() {
        if !["statements", "transaction", "readonly", "timeout_ms", "max_result_bytes"].contains(&key.as_str()) {
            return Err(bad(format!("unknown key {key}")));
        }
    }
    let Some(list) = obj.get("statements").and_then(Value::as_array).filter(|l| !l.is_empty()) else {
        return Err(bad("statements must be a non-empty array of { sql, params? }".into()));
    };
    if list.len() > MAX_STATEMENTS {
        return Err(bad(format!("at most {MAX_STATEMENTS} statements per request")));
    }
    let mut bytes = 0usize;
    let mut statements = Vec::with_capacity(list.len());
    for (i, entry) in list.iter().enumerate() {
        let Some(entry) = entry.as_object() else { return Err(bad(format!("statements[{i}] must be an object"))) };
        if let Some(k) = entry.keys().find(|k| *k != "sql" && *k != "params") {
            return Err(bad(format!("statements[{i}]: unknown key {k}")));
        }
        let Some(sql) = entry.get("sql").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) else {
            return Err(bad(format!("statements[{i}].sql must be a non-empty string")));
        };
        bytes += sql.len();
        let mut params = Vec::new();
        if let Some(raw) = entry.get("params").filter(|p| !p.is_null()) {
            let Some(raw) = raw.as_array().filter(|a| a.len() <= MAX_PARAMS) else {
                return Err(bad(format!("statements[{i}].params must be an array of at most {MAX_PARAMS} values")));
            };
            for p in raw {
                params.push(match p {
                    Value::Null => Sql::Null,
                    Value::Bool(b) => Sql::Integer(i64::from(*b)),
                    Value::Number(n) => n.as_i64().map(Sql::Integer).unwrap_or_else(|| Sql::Real(n.as_f64().unwrap_or(0.0))),
                    Value::String(s) => Sql::Text(s.clone()),
                    _ => return Err(bad(format!("statements[{i}].params: a parameter is a string, number, boolean or null"))),
                });
            }
        }
        statements.push(Statement { sql: sql.to_string(), params });
    }
    if bytes > MAX_SQL_BYTES {
        return Err(D1Error::new(413, "too-large", "the SQL exceeds 4 MiB"));
    }
    let flag = |key: &str, default: bool| match obj.get(key) {
        None => Ok(default),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(bad(format!("{key} must be true or false"))),
    };
    // `readonly` is how the caller says what it may do: absent is the safe reading.
    Ok(Query { statements, transaction: flag("transaction", true)?, readonly: flag("readonly", true)? })
}

/// The deadline and result bound a request asks for, lowered (never raised) to what the request already has left.
pub fn options_from(body: &Value, deadline: Instant) -> Options {
    let mut o = Options::until(deadline);
    if let Some(ms) = body.get("timeout_ms").and_then(Value::as_u64).filter(|n| *n > 0) {
        o.deadline = o.deadline.min(Instant::now() + Duration::from_millis(ms));
    }
    if let Some(n) = body.get("max_result_bytes").and_then(Value::as_u64).filter(|n| *n > 0) {
        o.max_result_bytes = o.max_result_bytes.min(usize::try_from(n).unwrap_or(usize::MAX));
    }
    o
}

/// The process-wide heap limits. The helper calls this once before it runs a query: its allocations are the query's.
pub fn limit_heap() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| unsafe {
        ffi::sqlite3_soft_heap_limit64(SOFT_HEAP_BYTES);
        ffi::sqlite3_hard_heap_limit64(HARD_HEAP_BYTES);
    });
}

/// What the authorizer says to one action; `internal` is set while the agent runs its own BEGIN, COMMIT and ROLLBACK.
fn authorize(action: AuthAction<'_>, internal: bool) -> Authorization {
    match action {
        AuthAction::Attach { .. } | AuthAction::Detach { .. } => Authorization::Deny,
        AuthAction::Pragma { pragma_name, .. } => {
            // The helper's own housekeeping (`wal_checkpoint`) runs with `internal` set; a request's SQL never does.
            if internal || PRAGMAS.iter().any(|p| p.eq_ignore_ascii_case(pragma_name)) {
                Authorization::Allow
            } else {
                Authorization::Deny
            }
        }
        AuthAction::Function { function_name } => {
            if DENIED_FUNCTIONS.iter().any(|f| f.eq_ignore_ascii_case(function_name)) {
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }
        AuthAction::Transaction { .. } | AuthAction::Savepoint { .. } => {
            if internal {
                Authorization::Allow
            } else {
                Authorization::Deny
            }
        }
        // A virtual table needs a module the agent did not register: only the built-in ones exist, and CREATE VIRTUAL TABLE
        // on them (fts5, rtree) is what a migration does.
        _ => Authorization::Allow,
    }
}

fn config_error(e: rusqlite::Error) -> D1Error {
    D1Error::internal(format!("open the database: {}", short(&e)))
}

fn short(e: &rusqlite::Error) -> String {
    match e {
        rusqlite::Error::SqliteFailure(f, _) => f.to_string(),
        other => other.to_string(),
    }
}

/// The refusal of a write to a database with backup capture on.
pub fn capture_refusal() -> D1Error {
    D1Error::new(409, "capture-active", CAPTURE_MESSAGE)
}

/// What the connection and its files need before SQLite touches them: the three side files are not links, the database is a
/// regular file.
fn preflight(dir: &Dir, db: &str) -> Result<(), D1Error> {
    for suffix in ["-wal", "-shm", "-journal"] {
        dir.exists(&format!("{db}{suffix}")).map_err(|e| D1Error::unsafe_layout(format!("{db}{suffix}: {e}")))?;
    }
    match dir.open_at(db, libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOCTTY, 0) {
        Ok(fd) if safefs::is_regular(fd.as_raw_fd()) => Ok(()),
        Ok(_) => Err(D1Error::unsafe_layout(format!("{db} is not a regular file"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(D1Error::no_database()),
        Err(e) if safefs::is_unsafe(&e) => Err(D1Error::unsafe_layout(format!("{db}: {e}"))),
        Err(e) => Err(D1Error::internal(format!("{db}: {e}"))),
    }
}

/// The page cap of a writing connection, in pages: the app's storage limit less its other files and the WAL, never below the
/// database's current size (so a database over its quota is pinned at that size), at most `MAX_DB_BYTES`.
fn page_cap(page_size: i64, page_count: i64, wal_bytes: u64, o: &Options) -> i64 {
    let page = page_size.max(1) as u64;
    let current = page * page_count.max(0) as u64;
    let room = o.storage_limit.saturating_sub(o.other_usage).saturating_sub(wal_bytes.max(WAL_RESERVE));
    let bytes = room.min(MAX_DB_BYTES).max(current);
    ((bytes / page) as i64).max(page_count.max(1))
}

/// Open `db` in `dir` as a query connection: never creating it, nothing the request can do reaches past it.
fn open(dir: &Dir, db: &str, vfs: &DirVfs, readonly: bool, internal: &Arc<AtomicBool>, o: &Options) -> Result<Connection, D1Error> {
    let access = if readonly { OpenFlags::SQLITE_OPEN_READ_ONLY } else { OpenFlags::SQLITE_OPEN_READ_WRITE };
    // No CREATE, no URI (a path is a path), no SQLite-level mutex (one thread uses it); NOFOLLOW is added by the VFS for every file.
    let flags = access | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    let conn = Connection::open_with_flags_and_vfs(db, flags, vfs.name());
    let mut conn = match conn {
        Ok(c) => c,
        Err(e) if vfs.refused() => return Err(D1Error::unsafe_layout(format!("open: {}", short(&e)))),
        Err(rusqlite::Error::SqliteFailure(f, _)) if f.code == rusqlite::ErrorCode::CannotOpen => match dir.exists(db) {
            Ok(false) => return Err(D1Error::no_database()),
            _ => return Err(D1Error::unavailable()),
        },
        Err(e) => return Err(config_error(e)),
    };
    let remaining = o.deadline.saturating_duration_since(Instant::now());
    conn.busy_timeout(remaining.min(Duration::from_millis(5000))).map_err(config_error)?;
    // Extension loading off, defensive (no writable_schema, no shadow-table writes), no trust in the schema's functions.
    unsafe {
        let mut out = 0;
        ffi::sqlite3_db_config(conn.handle(), ffi::SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION, 0, &mut out);
    }
    conn.set_db_config(rusqlite::config::DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true).map_err(config_error)?;
    conn.set_db_config(rusqlite::config::DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false).map_err(config_error)?;
    conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0).map_err(config_error)?;
    conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, MAX_VALUE_BYTES).map_err(config_error)?;
    conn.set_limit(Limit::SQLITE_LIMIT_SQL_LENGTH, MAX_SQL_BYTES as i32).map_err(config_error)?;
    // The settings the worker's own connection has (WAL is the database's, set by the worker; it is not changed here),
    // and D1's: foreign keys are enforced.
    let pragmas = if readonly {
        "PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-2000; PRAGMA query_only=1;"
    } else {
        "PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-2000; PRAGMA synchronous=NORMAL; \
         PRAGMA journal_size_limit=16777216; PRAGMA trusted_schema=OFF;"
    };
    conn.execute_batch(pragmas).map_err(|e| map_error(&e, None, o))?;
    if !readonly {
        let page_size: i64 = conn.query_row("PRAGMA page_size", [], |r| r.get(0)).map_err(|e| map_error(&e, None, o))?;
        let page_count: i64 = conn.query_row("PRAGMA page_count", [], |r| r.get(0)).map_err(|e| map_error(&e, None, o))?;
        let wal = dir.file_size(&format!("{db}-wal")).ok().flatten().unwrap_or(0);
        conn.execute_batch(&format!("PRAGMA max_page_count={}", page_cap(page_size, page_count, wal, o)))
            .map_err(|e| map_error(&e, None, o))?;
    }
    let flag = internal.clone();
    conn.authorizer(Some(move |ctx: rusqlite::hooks::AuthContext<'_>| authorize(ctx.action, flag.load(Ordering::Relaxed))))
        .map_err(config_error)?;
    Ok(conn)
}

/// A text with every absolute path in it hidden: an error never tells where the database is.
pub fn scrub(message: &str, known: &[String]) -> String {
    let mut text = message.to_string();
    for k in known.iter().filter(|k| !k.is_empty()) {
        text = text.replace(k.as_str(), "<path>");
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut prev = ' ';
    while let Some(c) = chars.next() {
        // A path starts at a "/" after a space, quote or colon and has another "/" in it.
        if c == '/' && matches!(prev, ' ' | '\'' | '"' | '(' | ':' | '=') {
            let mut token = String::from(c);
            while let Some(&n) = chars.peek() {
                if n.is_whitespace() || matches!(n, '\'' | '"' | ')' | ',' | ';') {
                    break;
                }
                token.push(n);
                chars.next();
            }
            if token[1..].contains('/') {
                out.push_str("<path>");
            } else {
                out.push_str(&token);
            }
            prev = 'x';
            continue;
        }
        out.push(c);
        prev = c;
    }
    out
}

fn map_error(e: &rusqlite::Error, statement: Option<usize>, o: &Options) -> D1Error {
    use rusqlite::ErrorCode as C;
    let late = Instant::now() >= o.deadline;
    let timeout = || D1Error::timeout();
    let mut err = match e {
        rusqlite::Error::SqliteFailure(f, msg) => {
            let message = msg.clone().unwrap_or_else(|| f.to_string());
            match f.code {
                C::OperationInterrupted => timeout(),
                C::ReadOnly => D1Error::new(403, "readonly", "attempt to write a readonly database"),
                C::AuthorizationForStatementDenied => D1Error::new(400, "refused", "this statement is not allowed on a database here"),
                C::TooBig => D1Error::new(413, "result-too-large", "string or blob too big"),
                C::OutOfMemory => D1Error::new(422, "memory-limit", "the query used more memory than a request may"),
                C::DiskFull => D1Error::quota("database or disk is full: the app is at its storage limit"),
                C::DatabaseBusy | C::DatabaseLocked if late => timeout(),
                C::DatabaseBusy | C::DatabaseLocked => D1Error::busy("the database is busy; try again"),
                C::NotADatabase | C::DatabaseCorrupt => D1Error::new(409, "bad-database", "the file is not a usable database"),
                _ => D1Error::new(400, "sql-error", message),
            }
        }
        other => D1Error::new(400, "sql-error", other.to_string()),
    };
    err.message = scrub(&err.message, &[]);
    // The statement's index goes with `sql-error` only (the Cloud reads it nowhere else).
    match statement {
        Some(i) if err.reason == "sql-error" => err.at(i),
        _ => err,
    }
}

/// `serde_json::Value` bytes, counted as they would be written.
struct Counter(usize);
impl std::io::Write for Counter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
fn json_len(v: &Value) -> usize {
    let mut c = Counter(0);
    let _ = serde_json::to_writer(&mut c, v);
    c.0
}

fn cell(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        // D1 answers a BLOB as an array of byte values.
        ValueRef::Blob(b) => Value::Array(b.iter().map(|x| Value::from(*x)).collect()),
    }
}

fn exec(conn: &Connection, sql: &str) -> rusqlite::Result<()> {
    conn.execute_batch(sql)
}

/// Run a request against the database `db` in `dir` (the app's `d1/` directory). The answer is `{results: [<one entry per
/// statement>]}` where an entry is `{success: true, results: [{column: value}], meta: {...}}`, the shape of Cloudflare's D1 REST API.
pub fn run(dir: &Dir, db: &str, query: &Query, o: &Options) -> Result<Value, D1Error> {
    let internal = Arc::new(AtomicBool::new(false));
    // A captured database is not written from here, whatever else is true: no lock is taken, no file is touched.
    if o.capture && !query.readonly {
        return Err(capture_refusal());
    }
    preflight(dir, db)?;
    let vfs = DirVfs::register(dir, db).map_err(D1Error::internal)?;
    let mut conn = open(dir, db, &vfs, query.readonly, &internal, o)?;
    // A read of a captured database is short: see CAPTURE_READ_MAX.
    let deadline = if o.capture { o.deadline.min(Instant::now() + CAPTURE_READ_MAX) } else { o.deadline };
    // Switched off around COMMIT (`Gate`): the deadline must not interrupt the one step that decides whether a write exists.
    let gate = Gate { committed: Cell::new(false), interrupt: Arc::new(AtomicBool::new(true)) };
    let interrupt = gate.interrupt.clone();
    conn.progress_handler(1000, Some(move || interrupt.load(Ordering::Relaxed) && Instant::now() >= deadline)).map_err(config_error)?;

    let control = |conn: &Connection, sql: &str| -> rusqlite::Result<()> {
        internal.store(true, Ordering::Relaxed);
        let r = exec(conn, sql);
        internal.store(false, Ordering::Relaxed);
        r
    };
    let result = execute(&conn, query, o, deadline, &control, &gate);
    if result.is_err() && !conn.is_autocommit() {
        // The deadline must not stop the rollback.
        let _ = conn.progress_handler(0, None::<fn() -> bool>);
        let _ = control(&conn, "ROLLBACK");
    }
    // A write that left a big WAL gives it back (a captured database is never written here).
    if result.is_ok()
        && !query.readonly
        && Instant::now() < deadline
        && dir.file_size(&format!("{db}-wal")).ok().flatten().unwrap_or(0) > WAL_BOUND
    {
        // Not for long: a reader that holds the WAL (the worker) makes this wait, and it is only housekeeping.
        let _ = conn.progress_handler(0, None::<fn() -> bool>);
        let _ = conn.busy_timeout(Duration::from_millis(100));
        let _ = control(&conn, "PRAGMA wal_checkpoint(TRUNCATE)");
    }
    drop(conn);
    // A read that ends past the deadline is a timeout; a write that COMMIT has accepted is a success whatever the clock says.
    match result {
        Ok(_) if !gate.committed.get() && Instant::now() >= deadline => Err(D1Error::timeout()),
        other => other,
    }
}

/// COMMIT, the one step that must not be cut off half way. Before it: the deadline is checked (past it, the caller rolls back and
/// the answer is a timeout). From here on the process watchdog is disarmed (`helper::disarm_watchdog`, which keeps only a hard stop
/// further out) and the progress handler is gone, and COMMIT may wait `COMMIT_BUSY` for a lock and no more. Once it returns Ok the
/// write is durable and `committed` says so: the answer is a success from then on.
fn commit(
    conn: &Connection,
    o: &Options,
    deadline: Instant,
    control: &dyn Fn(&Connection, &str) -> rusqlite::Result<()>,
    gate: &Gate,
    writes: bool,
    statement: Option<usize>,
) -> Result<(), D1Error> {
    if Instant::now() >= deadline {
        return Err(D1Error::timeout());
    }
    if writes && !crate::helper::disarm_watchdog() {
        // The watchdog has fired: the process is ending and nothing is committed.
        return Err(D1Error::timeout());
    }
    gate.interrupt.store(false, Ordering::Relaxed);
    let _ = conn.busy_timeout(COMMIT_BUSY);
    let done = control(conn, "COMMIT").map_err(|e| map_error(&e, statement, o));
    if done.is_ok() && writes {
        gate.committed.set(true);
        pause_after_commit(deadline);
    }
    // A statement after this (each is its own transaction without `transaction`) has the deadline back in force.
    gate.interrupt.store(true, Ordering::Relaxed);
    done
}

/// Tests only (a debug build): hold the process right after a COMMIT succeeded, to show that nothing that ends the request at its
/// deadline (the watchdog, the agent's clock) turns a committed write into a failure.
///
/// `SPROUTD_DATA_HELPER_COMMIT_PAUSE_PAST_END_MS` sleeps until that many ms past the request's own end (`deadline` is the soft
/// deadline, `helper::MARGIN` before it), whatever time start-up took: the test is about the end, not about the start. It must stay
/// under the agent's `REPLY_GRACE`, the window past the deadline in which a committed write's answer still counts.
#[cfg(debug_assertions)]
fn pause_after_commit(deadline: Instant) {
    if let Some(ms) = std::env::var("SPROUTD_DATA_HELPER_COMMIT_PAUSE_PAST_END_MS").ok().and_then(|v| v.parse::<u64>().ok()) {
        let end = deadline + crate::helper::MARGIN;
        std::thread::sleep((end + Duration::from_millis(ms)).saturating_duration_since(Instant::now()));
    }
}
#[cfg(not(debug_assertions))]
fn pause_after_commit(_deadline: Instant) {}

/// What `commit` and the end of `run` share: whether a write has been committed, and whether the progress handler may interrupt.
struct Gate {
    committed: Cell<bool>,
    interrupt: Arc<AtomicBool>,
}

fn execute(
    conn: &Connection,
    query: &Query,
    o: &Options,
    deadline: Instant,
    control: &dyn Fn(&Connection, &str) -> rusqlite::Result<()>,
    gate: &Gate,
) -> Result<Value, D1Error> {
    let mut entries: Vec<Value> = Vec::new();
    let mut size = 2usize;
    if query.transaction {
        // A read-only request still gets one snapshot; a write takes the write lock up front, so it fails (or waits) now.
        control(conn, if query.readonly { "BEGIN" } else { "BEGIN IMMEDIATE" }).map_err(|e| map_error(&e, None, o))?;
    }
    for (index, statement) in query.statements.iter().enumerate() {
        let mut batch = Batch::new(conn, &statement.sql);
        let mut seen = 0usize;
        loop {
            let prepared = batch.next().map_err(|e| map_error(&e, Some(index), o))?;
            let Some(mut stmt) = prepared else { break };
            seen += 1;
            if seen > 1 && !statement.params.is_empty() {
                return Err(D1Error::new(400, "sql-error", "parameters go with a single statement").at(index));
            }
            if Instant::now() >= deadline {
                return Err(map_error(&rusqlite::Error::SqliteFailure(ffi::Error::new(ffi::SQLITE_INTERRUPT), None), Some(index), o));
            }
            let writes = !stmt.readonly();
            // Without a request-wide transaction each writing statement is its own, short one.
            let own_tx = !query.transaction && writes;
            if own_tx {
                control(conn, "BEGIN IMMEDIATE").map_err(|e| map_error(&e, Some(index), o))?;
            }
            let started = Instant::now();
            let before = conn.total_changes();
            let names: Vec<String> = stmt.column_names().map(|s| s.to_string()).collect();
            let mut rows_out: Vec<Value> = Vec::new();
            let mut counted = 0usize;
            {
                let mut rows =
                    stmt.query(rusqlite::params_from_iter(statement.params.iter())).map_err(|e| map_error(&e, Some(index), o))?;
                while let Some(row) = rows.next().map_err(|e| map_error(&e, Some(index), o))? {
                    let mut map = Map::with_capacity(names.len());
                    for (i, name) in names.iter().enumerate() {
                        map.insert(name.clone(), cell(row.get_ref(i).map_err(|e| map_error(&e, Some(index), o))?));
                    }
                    let value = Value::Object(map);
                    counted += json_len(&value) + 1;
                    if size + counted > o.max_result_bytes {
                        return Err(D1Error::new(
                            413,
                            "result-too-large",
                            format!("the result exceeds {} bytes; nothing was committed", o.max_result_bytes),
                        ));
                    }
                    rows_out.push(value);
                }
            }
            let written = conn.total_changes().saturating_sub(before);
            let changes = if writes && written > 0 { conn.changes() } else { 0 };
            let rows_read = rows_out.len() as u64 + written;
            let page_size: i64 = conn.query_row("PRAGMA page_size", [], |r| r.get(0)).unwrap_or(0);
            let page_count: i64 = conn.query_row("PRAGMA page_count", [], |r| r.get(0)).unwrap_or(0);
            let entry = json!({
                "success": true,
                "results": rows_out,
                "meta": {
                    "duration": started.elapsed().as_secs_f64() * 1000.0,
                    "changes": changes,
                    "last_row_id": conn.last_insert_rowid(),
                    "changed_db": written > 0,
                    "size_after": page_size * page_count,
                    "rows_read": rows_read,
                    "rows_written": written,
                },
            });
            drop(stmt);
            if own_tx {
                commit(conn, o, deadline, control, gate, true, Some(index))?;
                let _ = conn.busy_timeout(Duration::from_millis(5000).min(deadline.saturating_duration_since(Instant::now())));
            }
            size += counted + json_len(&entry["meta"]) + 32;
            if size > o.max_result_bytes {
                return Err(D1Error::new(
                    413,
                    "result-too-large",
                    format!("the result exceeds {} bytes; nothing was committed", o.max_result_bytes),
                ));
            }
            entries.push(entry);
        }
        if seen == 0 {
            return Err(D1Error::new(400, "sql-error", "the statement is empty").at(index));
        }
    }
    if query.transaction {
        commit(conn, o, deadline, control, gate, !query.readonly, None)?;
    } else if Instant::now() >= deadline && !gate.committed.get() {
        return Err(D1Error::timeout());
    }
    Ok(json!({ "results": entries }))
}

#[cfg(test)]
mod tests;
