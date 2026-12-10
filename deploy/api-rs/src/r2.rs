//! R2 objects of one app (AGENT.md section 7), stored exactly as the runtime's embedded transport stores them
//! (`inputs/transport.js.txt`, `sb_r2_put_c`), so the app's own `env.BUCKET.get()` reads what the helper wrote and the other
//! way round:
//!
//! * the row is in `STATE/<id>/store.sqlite`, table `r2 (bucket, key, size, etag, uploaded, http_json, custom_json, blob_id,
//!   md5)`, `etag` the SHA-256 of the bytes, `blob_id` the same (the blob's generation), `md5` the MD5 the app reports as
//!   the object's etag;
//! * the bytes are one file, `STATE/<id>/r2-blobs/<sha256(bucket 0x1e key 0x1e blob_id)>.blob`. A key never becomes part of
//!   a path: it is hashed, so unicode and `..` are non-issues here as they are in the runtime. A row with no `blob_id` is
//!   an older one whose file name has no generation.
//!
//! This runs in the data helper, as the app's uid, and everything is reached through the app directory's descriptor
//! (`safefs`, `vfs`): `store.sqlite` and its side files, `r2-blobs/`, each blob, each temp file.
//!
//! **A row never points at a missing blob.** Every change to blob files happens inside the write transaction that changes the
//! row (`BEGIN IMMEDIATE` is the lock the whole store takes): a put renames the new generation into place and moves the old
//! one aside, a delete moves the blob aside, and only after COMMIT are the moved-aside files unlinked; when the commit fails
//! they are moved back. Two concurrent requests for one key therefore never interleave a row change with another's unlink.
//!
//! Keys are validated all the same: the Cloud's guard is a first filter and this is the second.

use crate::fail::Fail;
use crate::safefs::{self, Dir};
use crate::vfs::DirVfs;
use md5::Md5;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Write;
use std::time::{Duration, Instant};

pub const MAX_KEY_BYTES: usize = 1024;
pub const MAX_OBJECT_BYTES: u64 = 64 * 1024 * 1024;
/// A temp or moved-aside file older than this is somebody's leftover (a helper killed at its deadline) and is swept.
pub const STALE_AFTER_SECS: i64 = 3600;

pub type Result<T> = std::result::Result<T, Fail>;

/// `^[A-Za-z_][A-Za-z0-9_]{0,63}$`: a binding name, which is a bucket's name and a database's file name.
pub fn valid_name(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 64 && !b[0].is_ascii_digit() && b.iter().all(|&c| c.is_ascii_alphanumeric() || c == b'_')
}

/// Why a key is refused, or Ok. 1 to 1024 bytes of UTF-8 (the type), no control character (C0, DEL, C1), no backslash, and no
/// empty, `.` or `..` segment.
pub fn check_key(key: &str) -> std::result::Result<(), &'static str> {
    if key.is_empty() || key.len() > MAX_KEY_BYTES {
        return Err("an object key is 1 to 1024 bytes");
    }
    if key.chars().any(char::is_control) {
        return Err("an object key has no control characters");
    }
    if key.contains('\\') {
        return Err("an object key has no backslash");
    }
    if key.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..") {
        return Err("an object key has no empty, . or .. segment");
    }
    Ok(())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The `key` parameter of a raw query string, strictly percent-decoded: `%XX` only (a `+` is a plus), a bad escape, invalid
/// UTF-8 or a second `key` is refused, never repaired.
pub fn key_from_query(query: &str) -> std::result::Result<String, &'static str> {
    let mut found: Option<&str> = None;
    for pair in query.split('&').filter(|p| !p.is_empty()) {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if name == "key" {
            if found.is_some() {
                return Err("key must be given once");
            }
            found = Some(value);
        }
    }
    let raw = found.ok_or("key is required")?;
    let b = raw.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let pair = raw.get(i + 1..i + 3).filter(|p| p.bytes().all(|c| c.is_ascii_hexdigit())).ok_or("key has a bad percent escape")?;
            out.push(u8::from_str_radix(pair, 16).unwrap_or(0));
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    let key = String::from_utf8(out).map_err(|_| "key is not valid UTF-8")?;
    check_key(&key)?;
    Ok(key)
}

/// `<sha256(bucket 0x1e key [0x1e generation])>.blob`, the file name in `r2-blobs/`, as `sb_r2_blob_path`.
pub fn blob_name(bucket: &str, key: &str, generation: &str) -> String {
    let mut h = Sha256::new();
    h.update(bucket.as_bytes());
    h.update([0x1e]);
    h.update(key.as_bytes());
    if !generation.is_empty() {
        h.update([0x1e]);
        h.update(generation.as_bytes());
    }
    format!("{}.blob", hex(&h.finalize()))
}

/// What the row says about an object.
#[derive(Debug, Clone)]
pub struct Object {
    pub size: u64,
    pub etag: String,
    pub md5: Option<String>,
    pub uploaded: String,
    pub http: Value,
    pub blob_id: String,
}

impl Object {
    /// What the app calls the object's etag: the MD5 when it has one.
    pub fn public_etag(&self) -> &str {
        self.md5.as_deref().filter(|m| !m.is_empty()).unwrap_or(&self.etag)
    }
    pub fn blob(&self, bucket: &str, key: &str) -> String {
        blob_name(bucket, key, &self.blob_id)
    }
}

/// An I/O failure on the app's storage as the answer it deserves.
pub fn io_fail(what: &str, e: &std::io::Error) -> Fail {
    if safefs::is_unsafe(e) {
        return Fail::unsafe_layout(format!("{what}: {e}"));
    }
    match e.raw_os_error() {
        Some(libc::ENOSPC | libc::EDQUOT | libc::EFBIG) => Fail::quota("the app's storage is full"),
        _ => Fail::internal(format!("{what}: {e}")),
    }
}

fn db_fail(what: &str, e: &rusqlite::Error, deadline: Instant) -> Fail {
    use rusqlite::ErrorCode as C;
    match e {
        rusqlite::Error::SqliteFailure(f, _) => match f.code {
            C::DatabaseBusy | C::DatabaseLocked if Instant::now() >= deadline => Fail::timeout(),
            C::DatabaseBusy | C::DatabaseLocked => Fail::busy("the object store is busy; try again"),
            C::OperationInterrupted => Fail::timeout(),
            C::DiskFull => Fail::quota("the app's storage is full"),
            C::OutOfMemory => Fail::new(422, "memory-limit", "the request used more memory than it may"),
            C::NotADatabase | C::DatabaseCorrupt => Fail::new(409, "bad-database", "the object store is not a usable database"),
            _ => Fail::internal(format!("{what}: {e}")),
        },
        other => Fail::internal(format!("{what}: {other}")),
    }
}

/// An app's object store: its directory, the `r2-blobs/` directory when there is one, and the request's deadline.
pub struct Store<'a> {
    pub app: &'a Dir,
    pub deadline: Instant,
}

/// `store.sqlite`, open through its VFS (dropped after the connection).
struct Db {
    conn: Connection,
    _vfs: DirVfs,
}

impl Store<'_> {
    fn remaining(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    fn blobs(&self, create: bool) -> Result<Option<Dir>> {
        if create {
            return self.app.sub_or_create("r2-blobs").map(Some).map_err(|e| io_fail("r2-blobs", &e));
        }
        match self.app.sub("r2-blobs") {
            Ok(d) => Ok(Some(d)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(io_fail("r2-blobs", &e)),
        }
    }

    fn open_db(&self, write: bool, create: bool) -> Result<Option<Db>> {
        const NAME: &str = "store.sqlite";
        for suffix in ["-wal", "-shm", "-journal"] {
            self.app.exists(&format!("{NAME}{suffix}")).map_err(|e| io_fail(NAME, &e))?;
        }
        match self.app.open_at(NAME, libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOCTTY, 0) {
            Ok(fd) if safefs::is_regular(std::os::fd::AsRawFd::as_raw_fd(&fd)) => {}
            Ok(_) => return Err(Fail::unsafe_layout("store.sqlite is not a regular file")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                let fd = match self.app.open_at(NAME, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL, 0o600) {
                    Ok(fd) => fd,
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return self.open_db(write, false),
                    Err(e) => return Err(io_fail("create store", &e)),
                };
                let raw = std::os::fd::AsRawFd::as_raw_fd(&fd);
                let _ = safefs::fchmod(raw, 0o600);
                safefs::fchown_like(raw, self.app.raw());
            }
            Err(e) => return Err(io_fail(NAME, &e)),
        }
        let vfs = DirVfs::register(self.app, NAME).map_err(|e| Fail::internal(format!("vfs: {e}")))?;
        let access = if write { OpenFlags::SQLITE_OPEN_READ_WRITE } else { OpenFlags::SQLITE_OPEN_READ_ONLY };
        let conn = Connection::open_with_flags_and_vfs(
            NAME,
            access | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            vfs.name(),
        );
        let conn = match conn {
            Ok(c) => c,
            Err(e) if vfs.refused() => return Err(Fail::unsafe_layout(format!("open store: {e}"))),
            Err(e) => return Err(db_fail("open store", &e, self.deadline)),
        };
        conn.busy_timeout(self.remaining().min(Duration::from_millis(5000))).map_err(|e| db_fail("busy_timeout", &e, self.deadline))?;
        if write {
            // The worker's own settings. WAL lets the helper's short write and the worker's reads and writes overlap. Switching a
            // database to WAL does not wait on the busy handler, and a store created by two requests at once is switched by both:
            // try again for as long as the busy wait would have lasted.
            let give_up = Instant::now() + self.remaining().min(Duration::from_millis(5000));
            loop {
                match conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;") {
                    Ok(()) => break,
                    Err(rusqlite::Error::SqliteFailure(f, _))
                        if matches!(f.code, rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
                            && Instant::now() < give_up =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(e) => return Err(db_fail("pragma", &e, self.deadline)),
                }
            }
        }
        Ok(Some(Db { conn, _vfs: vfs }))
    }

    fn columns(&self, conn: &Connection) -> Result<Vec<String>> {
        let mut stmt = conn.prepare("SELECT name FROM pragma_table_info('r2')").map_err(|e| db_fail("table_info", &e, self.deadline))?;
        let names = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| db_fail("table_info", &e, self.deadline))?
            .collect::<std::result::Result<Vec<_>, _>>();
        names.map_err(|e| db_fail("table_info", &e, self.deadline))
    }

    /// `CREATE TABLE IF NOT EXISTS r2` and the columns added since, as the runtime's `__sbEnsureSchema` does it.
    fn ensure_schema(&self, conn: &Connection) -> Result<()> {
        let fail = |e: rusqlite::Error| db_fail("schema", &e, self.deadline);
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS r2 (bucket TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, \
             etag TEXT NOT NULL, uploaded TEXT NOT NULL, http_json TEXT NOT NULL DEFAULT '{}', custom_json TEXT NOT NULL DEFAULT '{}', \
             blob_id TEXT, PRIMARY KEY (bucket, key))",
        )
        .map_err(fail)?;
        let have = self.columns(conn)?;
        for column in ["blob_id", "md5"] {
            if !have.iter().any(|c| c == column) {
                conn.execute_batch(&format!("ALTER TABLE r2 ADD COLUMN {column} TEXT")).map_err(fail)?;
            }
        }
        Ok(())
    }

    fn read_object(&self, conn: &Connection, bucket: &str, key: &str) -> Result<Option<Object>> {
        let have = self.columns(conn)?;
        if have.is_empty() {
            return Ok(None);
        }
        let md5 = if have.iter().any(|c| c == "md5") { "md5" } else { "NULL" };
        let blob = if have.iter().any(|c| c == "blob_id") { "blob_id" } else { "NULL" };
        let sql = format!("SELECT size, etag, uploaded, http_json, {blob}, {md5} FROM r2 WHERE bucket = ?1 AND key = ?2");
        conn.query_row(&sql, params![bucket, key], |r| {
            Ok(Object {
                size: r.get::<_, i64>(0)?.max(0) as u64,
                etag: r.get(1)?,
                uploaded: r.get(2)?,
                http: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or(json!({})),
                blob_id: r.get::<_, Option<String>>(4)?.unwrap_or_default(),
                md5: r.get(5)?,
            })
        })
        .optional()
        .map_err(|e| db_fail("read r2", &e, self.deadline))
    }

    /// The object's row, or None (no store, no table or no row: all "no such object").
    pub fn head(&self, bucket: &str, key: &str) -> Result<Option<Object>> {
        match self.open_db(false, false)? {
            None => Ok(None),
            Some(db) => self.read_object(&db.conn, bucket, key),
        }
    }

    /// The object's row and an open file with its bytes; None when there is no row or the file is gone (a row with no file
    /// reads as not found, as in the runtime). A concurrent put or delete can move the file between the two reads, so a
    /// missing file is looked for once more through a fresh read of the row.
    pub fn open(&self, bucket: &str, key: &str) -> Result<Option<(Object, File)>> {
        for _ in 0..2 {
            let Some(object) = self.head(bucket, key)? else { return Ok(None) };
            let Some(blobs) = self.blobs(false)? else { return Ok(None) };
            match blobs.open_at(&object.blob(bucket, key), libc::O_RDONLY | libc::O_NOCTTY, 0) {
                Ok(fd) if safefs::is_regular(std::os::fd::AsRawFd::as_raw_fd(&fd)) => return Ok(Some((object, File::from(fd)))),
                Ok(_) => return Err(Fail::unsafe_layout("a blob is not a regular file")),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(io_fail("open blob", &e)),
            }
        }
        Ok(None)
    }

    /// Remove temp and moved-aside files an earlier helper left (killed at its deadline, say) that are over an hour old.
    pub fn sweep_stale(&self) {
        let Ok(Some(blobs)) = self.blobs(false) else { return };
        let Ok(files) = blobs.files() else { return };
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
        for (name, _, mtime) in files {
            if name.starts_with("agent-") && (name.ends_with(".tmp") || name.ends_with(".del")) && now - mtime > STALE_AFTER_SECS {
                let _ = blobs.unlink(&name);
            }
        }
    }

    /// Create the temp file a body is streamed into (in `r2-blobs/`, made if it is not there).
    pub fn sink(&self, name: &str) -> Result<Sink> {
        let blobs = self.blobs(true)?.ok_or_else(|| Fail::internal("r2-blobs missing after create"))?;
        let fd = blobs.open_at(name, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL, 0o600).map_err(|e| io_fail("temp file", &e))?;
        let raw = std::os::fd::AsRawFd::as_raw_fd(&fd);
        let _ = safefs::fchmod(raw, 0o600);
        safefs::fchown_like(raw, self.app.raw());
        Ok(Sink { file: Some(File::from(fd)), blobs, name: name.to_string(), sha: Sha256::new(), md5: Md5::new(), size: 0 })
    }

    /// Commit a streamed body as the object `key` of `bucket`: in one IMMEDIATE transaction the bytes are renamed to their
    /// generation's file, the previous generation's file is moved aside and the row is written; after COMMIT the old file is
    /// unlinked, and if the commit fails everything is put back. Returns the object's MD5.
    pub fn commit(&self, bucket: &str, key: &str, upload: &Upload, mut sink: Sink, http_json: &str) -> Result<String> {
        let fail = |what: &str, e: rusqlite::Error| db_fail(what, &e, self.deadline);
        let db = self.open_db(true, true)?.ok_or_else(|| Fail::internal("no store"))?;
        let conn = &db.conn;
        let blobs = &sink.blobs.try_clone().map_err(|e| io_fail("r2-blobs", &e))?;
        let new_name = blob_name(bucket, key, &upload.sha256);
        let uploaded = iso_now();
        conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| fail("begin", e))?;
        // The schema is made under the write lock: two first uploads of an app cannot both add the same column.
        if let Err(e) = self.ensure_schema(conn) {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(e);
        }
        let previous: Option<String> = match conn
            .query_row("SELECT blob_id FROM r2 WHERE bucket = ?1 AND key = ?2", params![bucket, key], |r| r.get::<_, Option<String>>(0))
            .optional()
        {
            Ok(v) => v.map(Option::unwrap_or_default),
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(fail("read previous", e));
            }
        };
        let old_name = previous.as_deref().filter(|p| *p != upload.sha256).map(|p| blob_name(bucket, key, p));
        let aside = format!("agent-{}.del", crate::random_suffix());
        let mut moved_aside = false;
        // The new generation's file goes in place; an identical earlier one (same bytes) is replaced by it atomically.
        let undo = |blob_placed: bool, moved: bool| {
            let _ = conn.execute_batch("ROLLBACK");
            if moved {
                if let Some(old) = &old_name {
                    let _ = blobs.rename(&aside, old);
                }
            }
            // The new generation's file is garbage unless the row already names those same bytes.
            if blob_placed && previous.as_deref() != Some(upload.sha256.as_str()) {
                let _ = blobs.unlink(&new_name);
            }
        };
        if let Err(e) = blobs.rename(&sink.name, &new_name) {
            undo(false, false);
            return Err(io_fail("place object", &e));
        }
        sink.placed();
        if let Some(old) = &old_name {
            match blobs.rename(old, &aside) {
                Ok(()) => moved_aside = true,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => {
                    undo(true, false);
                    return Err(io_fail("move the old object aside", &e));
                }
            }
        }
        let written = conn.execute(
            "INSERT INTO r2 (bucket, key, size, etag, uploaded, http_json, custom_json, blob_id, md5) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9) \
             ON CONFLICT (bucket, key) DO UPDATE SET size=?3, etag=?4, uploaded=?5, http_json=?6, custom_json=?7, blob_id=?8, md5=?9",
            params![bucket, key, upload.size as i64, upload.sha256, uploaded, http_json, "{}", upload.sha256, upload.md5],
        );
        if let Err(e) = written {
            undo(true, moved_aside);
            return Err(fail("write r2", e));
        }
        // Never succeed after the deadline: a late commit is rolled back.
        if Instant::now() >= self.deadline {
            undo(true, moved_aside);
            return Err(Fail::timeout());
        }
        if let Err(e) = conn.execute_batch("COMMIT") {
            undo(true, moved_aside);
            return Err(fail("commit", e));
        }
        if moved_aside {
            let _ = blobs.unlink(&aside);
        }
        Ok(upload.md5.clone())
    }

    /// Delete the object's row and file; whether there was a row. An absent object is not an error. The blob is moved aside
    /// inside the transaction and unlinked after COMMIT, so a put of the same key waits for this transaction and never has its
    /// new file removed by it.
    pub fn delete(&self, bucket: &str, key: &str) -> Result<bool> {
        let fail = |what: &str, e: rusqlite::Error| db_fail(what, &e, self.deadline);
        let Some(db) = self.open_db(true, false)? else { return Ok(false) };
        let conn = &db.conn;
        if self.columns(conn)?.is_empty() {
            return Ok(false);
        }
        let blobs = self.blobs(false)?;
        conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| fail("begin", e))?;
        let aside = format!("agent-{}.del", crate::random_suffix());
        let mut moved: Option<(String, &Dir)> = None;
        let step = (|| -> Result<Option<String>> {
            let blob_id = if self.columns(conn)?.iter().any(|c| c == "blob_id") { "blob_id" } else { "NULL" };
            let found = conn
                .query_row(&format!("SELECT {blob_id} FROM r2 WHERE bucket = ?1 AND key = ?2"), params![bucket, key], |r| {
                    r.get::<_, Option<String>>(0)
                })
                .optional()
                .map_err(|e| fail("read r2", e))?;
            conn.execute("DELETE FROM r2 WHERE bucket = ?1 AND key = ?2", params![bucket, key]).map_err(|e| fail("delete r2", e))?;
            let found = found.map(Option::unwrap_or_default);
            if let (Some(generation), Some(blobs)) = (&found, &blobs) {
                let name = blob_name(bucket, key, generation);
                match blobs.rename(&name, &aside) {
                    Ok(()) => moved = Some((name, blobs)),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(io_fail("move the object aside", &e)),
                }
            }
            if Instant::now() >= self.deadline {
                return Err(Fail::timeout());
            }
            Ok(found)
        })();
        let restore = |moved: &Option<(String, &Dir)>| {
            let _ = conn.execute_batch("ROLLBACK");
            if let Some((name, blobs)) = moved {
                let _ = blobs.rename(&aside, name);
            }
        };
        let existing = match step {
            Ok(v) => v,
            Err(e) => {
                restore(&moved);
                return Err(e);
            }
        };
        if let Err(e) = conn.execute_batch("COMMIT") {
            restore(&moved);
            return Err(fail("commit", e));
        }
        if let Some((_, blobs)) = &moved {
            let _ = blobs.unlink(&aside);
        }
        Ok(existing.is_some())
    }
}

/// What a finished upload came to.
pub struct Upload {
    pub size: u64,
    pub sha256: String,
    pub md5: String,
}

/// A temp file the body is streamed into, hashing as it goes. Dropped without being committed, it removes the file.
pub struct Sink {
    file: Option<File>,
    blobs: Dir,
    name: String,
    sha: Sha256,
    md5: Md5,
    size: u64,
}

impl Sink {
    pub fn write(&mut self, bytes: &[u8]) -> Result<()> {
        let file = self.file.as_mut().ok_or_else(|| Fail::internal("sink closed"))?;
        file.write_all(bytes).map_err(|e| io_fail("write object", &e))?;
        self.sha.update(bytes);
        self.md5.update(bytes);
        self.size += bytes.len() as u64;
        Ok(())
    }

    /// Sync and close the file; the caller commits it or drops the sink.
    pub fn finish(&mut self) -> Result<Upload> {
        let file = self.file.take().ok_or_else(|| Fail::internal("sink closed"))?;
        file.sync_all().map_err(|e| io_fail("sync object", &e))?;
        drop(file);
        Ok(Upload { size: self.size, sha256: hex(&self.sha.clone().finalize()), md5: hex(&self.md5.clone().finalize()) })
    }

    /// The file was renamed into place: dropping the sink must not remove it by its old name.
    fn placed(&mut self) {
        self.name.clear();
    }
}

impl Drop for Sink {
    fn drop(&mut self) {
        if !self.name.is_empty() {
            let _ = self.blobs.unlink(&self.name);
        }
    }
}

/// `2026-11-05T09:30:00.000Z`, as the runtime writes `uploaded`.
pub fn iso_now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    let (y, mo, d, h, mi, s) = civil(secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.000Z")
}

fn civil(secs: i64) -> (i64, i64, i64, i64, i64, i64) {
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d, rem / 3600, rem % 3600 / 60, rem % 60)
}

/// An ISO time as an HTTP date (`Last-Modified`); None for anything that is not one.
pub fn http_date(iso: &str) -> Option<String> {
    let b = iso.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let n = |r: std::ops::Range<usize>| iso.get(r)?.parse::<i64>().ok();
    let (y, m, d, h, mi, s) = (n(0..4)?, n(5..7)?, n(8..10)?, n(11..13)?, n(14..16)?, n(17..19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let (yy, mm) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy.rem_euclid(400);
    let doy = (153 * mm + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let weekday = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"][days.rem_euclid(7) as usize];
    let month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][(m - 1) as usize];
    Some(format!("{weekday}, {d:02} {month} {y:04} {h:02}:{mi:02}:{s:02} GMT"))
}

#[cfg(test)]
mod tests;
