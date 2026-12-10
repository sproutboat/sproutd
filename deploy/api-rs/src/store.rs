//! `records.sqlite`: the desired state the agent was handed, per app, and what it last applied (AGENT.md section 1).
//!
//! One connection behind a mutex. Every call takes the lock, does its statements and lets go: no await ever runs while
//! the connection is held, and every record change is one transaction. SQLite's default journal mode and synchronous
//! setting are kept on purpose (a rollback journal with full syncs is the durable choice for a file this small).

use crate::error::{Error, Result};
use crate::record::AppRecord;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS records (
  app_id TEXT PRIMARY KEY, owner TEXT, project TEXT,
  record_generation INTEGER NOT NULL, placement_generation INTEGER NOT NULL,
  record TEXT, record_sha256 TEXT,
  received_at TEXT NOT NULL,
  applied_generation INTEGER, applied_at TEXT,
  state TEXT NOT NULL,
  error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  applied_rate TEXT,
  applied_record TEXT );
CREATE TABLE IF NOT EXISTS owners (owner TEXT PRIMARY KEY, placement_generation INTEGER NOT NULL);
INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', '1');
";

const COLUMNS: &str = "app_id, owner, project, record_generation, placement_generation, record, record_sha256, received_at, \
                       applied_generation, applied_at, state, error, attempts, next_attempt_at, deleted, applied_rate, applied_record";

/// Retries back off from 30 s, doubling, to at most 10 minutes.
const BACKOFF_FIRST: Duration = Duration::from_secs(30);
const BACKOFF_MAX: Duration = Duration::from_secs(600);

/// One row of `records`. A tombstone is a row too (`deleted`); one written by a `DELETE` of an app never recorded has
/// no owner, project or record.
#[derive(Debug, Clone)]
pub struct Row {
    pub app_id: String,
    pub owner: Option<String>,
    pub project: Option<String>,
    pub record_generation: u64,
    pub placement_generation: u64,
    pub record: Option<String>,
    pub record_sha256: Option<String>,
    pub received_at: String,
    pub applied_generation: Option<u64>,
    pub applied_at: Option<String>,
    pub state: String,
    pub error: Option<String>,
    pub attempts: u64,
    pub next_attempt_at: Option<String>,
    pub deleted: bool,
    /// The `rate` arguments last sent to sproutd (`"50 100"`, `"0"`), None when the rate is not managed: sproutd has no
    /// verb that reports a rate back, so this is how the next apply knows whether to send one.
    pub applied_rate: Option<String>,
    /// The record text as of the last successful apply: what sproutd runs, whatever newer generation is pending or
    /// failed. None before the first apply (and for rows applied before this column existed).
    pub applied_record: Option<String>,
}

impl Row {
    /// The stored desired record, typed. None for a tombstone of an app never recorded.
    pub fn app_record(&self) -> Result<Option<AppRecord>> {
        let Some(text) = &self.record else { return Ok(None) };
        let value: Value = serde_json::from_str(text)?;
        crate::record::validate(&value).map(Some).map_err(|e| Error::Other(format!("stored record for {}: {e}", self.app_id)))
    }

    /// Applied, at the generation it holds.
    pub fn is_applied(&self) -> bool {
        self.state == "applied" && self.applied_generation == Some(self.record_generation)
    }

    /// Whether a retry is due at `now` (no backoff pending).
    pub fn retry_due(&self, now: &str) -> bool {
        self.next_attempt_at.as_deref().is_none_or(|at| at <= now)
    }
}

/// The outcome of the fencing checks (AGENT.md section 2, step 2) for a record that may be stored.
pub enum Fence {
    Accept,
    /// Same generation, same bytes: report the stored state, run nothing.
    Unchanged(Box<Row>),
}

pub struct Store {
    conn: Mutex<Connection>,
}

fn row_of(r: &rusqlite::Row) -> rusqlite::Result<Row> {
    Ok(Row {
        app_id: r.get(0)?,
        owner: r.get(1)?,
        project: r.get(2)?,
        record_generation: r.get::<_, i64>(3)? as u64,
        placement_generation: r.get::<_, i64>(4)? as u64,
        record: r.get(5)?,
        record_sha256: r.get(6)?,
        received_at: r.get(7)?,
        applied_generation: r.get::<_, Option<i64>>(8)?.map(|g| g as u64),
        applied_at: r.get(9)?,
        state: r.get(10)?,
        error: r.get(11)?,
        attempts: r.get::<_, i64>(12)? as u64,
        next_attempt_at: r.get(13)?,
        deleted: r.get::<_, i64>(14)? != 0,
        applied_rate: r.get(15)?,
        applied_record: r.get(16)?,
    })
}

fn get_row(conn: &Connection, app_id: &str) -> Result<Option<Row>> {
    Ok(conn.query_row(&format!("SELECT {COLUMNS} FROM records WHERE app_id = ?1"), [app_id], row_of).optional()?)
}

/// Fencing in AGENT.md's order: generation (stale, unchanged, conflict) against the row, deleted or not; then placement
/// (misplaced, fenced) against this host and the owner's newest placement generation.
fn fence(conn: &Connection, record: &AppRecord, shas: &[&str], host_id: &str) -> Result<Fence> {
    if let Some(row) = get_row(conn, &record.app_id)? {
        if record.record_generation < row.record_generation {
            return Err(Error::http_with(409, "stale record", "reason", "stale".into())
                .with_extra(extra("current_generation", row.record_generation.into())));
        }
        if record.record_generation == row.record_generation {
            if row.record_sha256.as_deref().is_some_and(|have| shas.contains(&have)) {
                return Ok(Fence::Unchanged(Box::new(row)));
            }
            return Err(Error::reason(409, "record differs for the same generation", "conflict"));
        }
    }
    if record.placement.host_id != host_id {
        return Err(Error::reason(409, "record is placed on another host", "misplaced").with_extra(extra("host_id", host_id.into())));
    }
    let current: Option<i64> =
        conn.query_row("SELECT placement_generation FROM owners WHERE owner = ?1", [&record.owner], |r| r.get(0)).optional()?;
    if let Some(current) = current.map(|c| c as u64).filter(|c| record.placement.generation < *c) {
        return Err(Error::reason(409, "placement generation is stale", "fenced").with_extra(extra("current_generation", current.into())));
    }
    Ok(Fence::Accept)
}

fn extra(key: &str, value: Value) -> serde_json::Map<String, Value> {
    let mut m = serde_json::Map::new();
    m.insert(key.into(), value);
    m
}

/// `2026-11-05T09:30:00.000Z`: fixed width, so text order is time order (`next_attempt_at <= now` compares as strings).
pub fn timestamp(t: SystemTime) -> String {
    let d = t.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let (days, sod) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since the epoch (H. Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", sod / 3600, sod % 3600 / 60, sod % 60, d.subsec_millis())
}

pub fn now() -> String {
    timestamp(SystemTime::now())
}

/// `min(30 s * 2^(attempts-1), 10 min)` for the attempt count after this failure.
pub fn backoff(attempts: u64) -> Duration {
    let shift = attempts.saturating_sub(1).min(16) as u32;
    BACKOFF_FIRST.saturating_mul(1 << shift).min(BACKOFF_MAX)
}

impl Store {
    pub fn open(path: &str) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch(SCHEMA)?;
        // A database made before `applied_record` existed: CREATE IF NOT EXISTS left its table alone.
        let has: bool = conn
            .query_row("SELECT COUNT(*) FROM pragma_table_info('records') WHERE name = 'applied_record'", [], |r| r.get::<_, i64>(0))?
            > 0;
        if !has {
            conn.execute_batch("ALTER TABLE records ADD COLUMN applied_record TEXT")?;
        }
        Ok(Self { conn: Mutex::new(conn) })
    }

    fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The host id kept in `meta`, minted (`host-<12 hex>`) the first time one is asked for.
    pub fn host_id(&self) -> Result<String> {
        let conn = self.conn();
        let kept: Option<String> = conn.query_row("SELECT value FROM meta WHERE key = 'host_id'", [], |r| r.get(0)).optional()?;
        if let Some(id) = kept {
            return Ok(id);
        }
        let mut bytes = [0u8; 6];
        getrandom::getrandom(&mut bytes).map_err(|e| Error::Other(format!("random host id: {e}")))?;
        let id = format!("host-{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>());
        conn.execute("INSERT INTO meta (key, value) VALUES ('host_id', ?1)", [&id])?;
        Ok(id)
    }

    /// A value kept in `meta` (the record pull keeps the revision it has processed there).
    pub fn meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self.conn().query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0)).optional()?)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        self.conn().execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn get(&self, app_id: &str) -> Result<Option<Row>> {
        get_row(&self.conn(), app_id)
    }

    /// Every row, tombstones included, by app id.
    pub fn rows(&self) -> Result<Vec<Row>> {
        let conn = self.conn();
        let mut stmt = conn.prepare(&format!("SELECT {COLUMNS} FROM records ORDER BY app_id"))?;
        let rows = stmt.query_map([], row_of)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// The fencing checks alone, writing nothing.
    pub fn fence(&self, record: &AppRecord, shas: &[&str], host_id: &str) -> Result<Fence> {
        fence(&self.conn(), record, shas, host_id)
    }

    /// Store a record as desired (`pending`, attempts reset) and raise the owner's placement generation, in one
    /// transaction that repeats the fencing checks, so nothing that changed since [`Store::fence`] slips through.
    pub fn accept(&self, record: &AppRecord, text: &str, sha: &str, host_id: &str) -> Result<Fence> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        if let Fence::Unchanged(row) = fence(&tx, record, &[sha], host_id)? {
            return Ok(Fence::Unchanged(row));
        }
        tx.execute(
            "INSERT INTO records (app_id, owner, project, record_generation, placement_generation, record, record_sha256,
                                  received_at, state, attempts, deleted)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'pending', 0, 0)
             ON CONFLICT (app_id) DO UPDATE SET owner = excluded.owner, project = excluded.project,
               record_generation = excluded.record_generation, placement_generation = excluded.placement_generation,
               record = excluded.record, record_sha256 = excluded.record_sha256, received_at = excluded.received_at,
               state = 'pending', error = NULL, attempts = 0, next_attempt_at = NULL, deleted = 0",
            params![
                record.app_id,
                record.owner,
                record.project,
                record.record_generation as i64,
                record.placement.generation as i64,
                text,
                sha,
                now()
            ],
        )?;
        tx.execute(
            "INSERT INTO owners (owner, placement_generation) VALUES (?1, ?2)
             ON CONFLICT (owner) DO UPDATE SET placement_generation = max(placement_generation, excluded.placement_generation)",
            params![record.owner, record.placement.generation as i64],
        )?;
        tx.commit()?;
        Ok(Fence::Accept)
    }

    /// The apply of `generation` finished: sproutd matches the record.
    pub fn mark_applied(&self, app_id: &str, generation: u64) -> Result<()> {
        self.conn().execute(
            "UPDATE records SET applied_generation = ?2, applied_at = ?3, state = 'applied', error = NULL, attempts = 0,
                                next_attempt_at = NULL,
                                applied_record = record
             WHERE app_id = ?1 AND record_generation = ?2 AND deleted = 0",
            params![app_id, generation as i64, now()],
        )?;
        Ok(())
    }

    /// The apply failed: `state = failed`, the error, one more attempt and when the next one is due. Returns the attempts.
    pub fn mark_failed(&self, app_id: &str, error: &str) -> Result<u64> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let attempts: i64 = tx.query_row("SELECT attempts FROM records WHERE app_id = ?1", [app_id], |r| r.get(0))?;
        let attempts = attempts as u64 + 1;
        let next = timestamp(SystemTime::now() + backoff(attempts));
        tx.execute(
            "UPDATE records SET state = 'failed', error = ?2, attempts = ?3, next_attempt_at = ?4 WHERE app_id = ?1",
            params![app_id, error, attempts as i64, next],
        )?;
        tx.commit()?;
        Ok(attempts)
    }

    /// What sproutd's rate limit now is, as far as this agent set it.
    pub fn set_applied_rate(&self, app_id: &str, rate: Option<&str>) -> Result<()> {
        self.conn().execute("UPDATE records SET applied_rate = ?2 WHERE app_id = ?1", params![app_id, rate])?;
        Ok(())
    }

    /// Turn the row into a tombstone at `generation` (or write one for an app never recorded). The record is kept for
    /// `GET`; the tombstone holds no module.
    pub fn tombstone(&self, app_id: &str, generation: u64) -> Result<()> {
        self.conn().execute(
            "INSERT INTO records (app_id, record_generation, placement_generation, received_at, state, deleted)
             VALUES (?1, ?2, 0, ?3, 'removed', 1)
             ON CONFLICT (app_id) DO UPDATE SET record_generation = excluded.record_generation, received_at = excluded.received_at,
               state = 'removed', error = NULL, attempts = 0, next_attempt_at = NULL, deleted = 1, applied_rate = NULL,
               applied_record = NULL",
            params![app_id, generation as i64, now()],
        )?;
        Ok(())
    }

    /// The asset manifest digests live records name, the newest record's and the applied one's (`assets_manifest_ref`
    /// without its `assets/`): what the asset store keeps.
    pub fn referenced_manifests(&self) -> Result<HashSet<String>> {
        let mut out = HashSet::new();
        for row in self.rows()?.iter().filter(|r| !r.deleted) {
            for text in [&row.record, &row.applied_record].into_iter().flatten() {
                let value: Value = serde_json::from_str(text)?;
                if let Some(sha) = value.get("assets_manifest_ref").and_then(Value::as_str).and_then(|r| r.strip_prefix("assets/")) {
                    out.insert(sha.to_string());
                }
            }
        }
        Ok(out)
    }

    /// The module digests live records name: what the module store keeps. Tombstones name none.
    pub fn referenced_modules(&self) -> Result<HashSet<String>> {
        let mut out = HashSet::new();
        for row in self.rows()?.iter().filter(|r| !r.deleted) {
            let Some(text) = &row.record else { continue };
            let value: Value = serde_json::from_str(text)?;
            if let Some(sha) = value.pointer("/module/sha256").and_then(Value::as_str) {
                out.insert(sha.to_string());
            }
            // The modules the record carries for other runtime generations are staged from this store (plan 002b): they are kept too.
            if let Some(variants) = value.get("module_variants").and_then(Value::as_object) {
                out.extend(variants.values().filter_map(|m| m.get("sha256").and_then(Value::as_str)).map(String::from));
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timestamps_are_fixed_width_utc() {
        assert_eq!(timestamp(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        assert_eq!(timestamp(UNIX_EPOCH + Duration::from_millis(1_793_871_000_123)), "2026-11-05T09:30:00.123Z");
        assert_eq!(timestamp(UNIX_EPOCH + Duration::from_secs(951_782_400)), "2000-02-29T00:00:00.000Z");
    }

    #[test]
    fn backoff_doubles_from_thirty_seconds_to_ten_minutes() {
        let secs: Vec<u64> = (1..=7).map(|a| backoff(a).as_secs()).collect();
        assert_eq!(secs, [30, 60, 120, 240, 480, 600, 600]);
        assert_eq!(backoff(1000).as_secs(), 600);
    }

    #[test]
    fn the_host_id_is_minted_once_and_valid_for_placement() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("records.sqlite");
        let first = Store::open(path.to_str().unwrap()).unwrap().host_id().unwrap();
        assert!(first.starts_with("host-") && first.len() == 17, "{first}");
        assert!(first.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'));
        assert_eq!(Store::open(path.to_str().unwrap()).unwrap().host_id().unwrap(), first);
    }
}
