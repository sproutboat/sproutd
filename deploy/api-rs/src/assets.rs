//! The host asset store (AGENT.md section 6): `blobs/<sha256>` and `manifests/<sha256>.json` under the assets directory,
//! content-addressed, written through a temp file and a rename, readable by the edge (another user): files 0644,
//! directories 0755. The manifest format is shared with the control plane's `parseManifest` (`src/assets.ts`), with the
//! same limits and the same error paths; the two are one rule set.

use crate::error::{Error, Result};
use crate::modules::valid_sha256;
use crate::split_route_key;
use crate::util::{js_len, njoin};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::time::{Duration, SystemTime};

pub const MAX_BLOB_BYTES: usize = crate::MAX_MODULE_BYTES;
pub const MAX_MANIFEST_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_FILES: usize = 20_000;
pub const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
/// `POST /v1/assets/missing` takes at most this many digests.
pub const MAX_MISSING_QUERY: usize = 60_000; // a 20,000-file manifest with br and gz variants names up to 60,000 blobs
/// A 409 `assets-missing` lists at most this many digests.
pub const MAX_MISSING_LISTED: usize = 100;
const MAX_RULES: usize = 2000;

/// Written when the edge routes file is derived from the default directory.
pub const ROUTES_FILE: &str = "routes.json";
/// The per-deployment views under the assets directory (AGENT.md section 6): `views/<app id>/{manifest.json, blobs/<sha256>}`.
pub const VIEWS_DIR: &str = "views";

/// What a valid manifest names.
#[derive(Debug)]
pub struct Parsed {
    /// Every blob hash: files plus their `br`/`gz` variants.
    pub hashes: BTreeSet<String>,
    /// The identity hash of every file (no variants): what a deployment's view links.
    pub identity: BTreeSet<String>,
    pub files: usize,
    /// Sum of the sizes of files and variants.
    pub bytes: u64,
}

/// A refused manifest: what is wrong and the path of the first offending field (the Cloud's wording).
#[derive(Debug)]
pub struct Invalid {
    pub message: String,
    pub path: String,
}

type Check<T> = std::result::Result<T, Invalid>;

fn bad<T>(path: &str, message: &str) -> Check<T> {
    Err(Invalid { message: message.into(), path: path.into() })
}

fn object<'a>(v: &'a Value, path: &str, allowed: &[&str]) -> Check<&'a serde_json::Map<String, Value>> {
    let Some(m) = v.as_object() else { return bad(path, &format!("{path} must be an object")) };
    let prefix = if path.is_empty() { String::new() } else { format!("{path}.") };
    if let Some(k) = m.keys().find(|k| !allowed.contains(&k.as_str())) {
        return bad(&format!("{prefix}{k}"), &format!("unknown key {prefix}{k}"));
    }
    Ok(m)
}

fn is_control(c: char) -> bool {
    c <= '\u{1f}' || c == '\u{7f}'
}

/// Absolute, POSIX, normalised: no empty, `.` or `..` segments, no trailing slash, no control characters or backslash.
fn check_key(key: &str) -> Check<()> {
    let ok = key.starts_with('/')
        && key.len() > 1
        && js_len(key) <= 1024
        && !key.ends_with('/')
        && !key.chars().any(|c| is_control(c) || c == '\\')
        && key[1..].split('/').all(|s| !s.is_empty() && s != "." && s != "..");
    if ok {
        Ok(())
    } else {
        bad(&format!("files.{key}"), "keys must be absolute normalised paths")
    }
}

fn check_hash(v: Option<&Value>, path: &str) -> Check<String> {
    match v.and_then(Value::as_str) {
        Some(s) if valid_sha256(s) => Ok(s.to_string()),
        _ => bad(path, &format!("{path} must be a lowercase sha256")),
    }
}

/// An integer in `0..=64 MiB` (`Number.isInteger`: `12.0` is one).
fn check_size(v: Option<&Value>, path: &str) -> Check<u64> {
    let n = v.and_then(Value::as_number);
    let size = n.and_then(|n| n.as_u64().or_else(|| n.as_f64().filter(|f| f.fract() == 0.0 && *f >= 0.0).map(|f| f as u64)));
    match size {
        Some(s) if s <= MAX_BLOB_BYTES as u64 => Ok(s),
        _ => bad(path, &format!("{path} must be an integer in 0..64 MiB")),
    }
}

fn check_variant(v: &Value, path: &str, hashes: &mut BTreeSet<String>) -> Check<u64> {
    let m = object(v, path, &["hash", "size"])?;
    hashes.insert(check_hash(m.get("hash"), &format!("{path}.hash"))?);
    check_size(m.get("size"), &format!("{path}.size"))
}

fn check_glob(v: &Value, path: &str) -> Check<()> {
    match v.as_str() {
        Some(g) if js_len(g) <= 1024 && (g.starts_with('/') || g.starts_with("!/")) => Ok(()),
        _ => bad(path, &format!("{path} must be a /-anchored glob")),
    }
}

fn rules<'a>(v: &'a Value, key: &str) -> Check<&'a Vec<Value>> {
    match v.as_array() {
        Some(a) if a.len() <= MAX_RULES => Ok(a),
        _ => bad(key, &format!("{key} must be an array of at most {MAX_RULES} rules")),
    }
}

fn is_string_array(v: Option<&Value>) -> bool {
    v.and_then(Value::as_array).is_some_and(|a| a.iter().all(Value::is_string))
}

fn check_manifest(value: &Value) -> Check<Parsed> {
    let top = object(value, "", &["notFound", "runSproutFirst", "files", "headers", "redirects"]).map_err(|mut e| {
        if e.path.is_empty() {
            e.message = "the manifest must be a JSON object".into();
        }
        e
    })?;
    if !matches!(top.get("notFound").and_then(Value::as_str), Some("none" | "single-page-application" | "404-page")) {
        return bad("notFound", "notFound must be none, single-page-application or 404-page");
    }
    match top.get("runSproutFirst") {
        Some(Value::Array(globs)) => {
            for (i, g) in globs.iter().enumerate() {
                check_glob(g, &format!("runSproutFirst[{i}]"))?;
            }
        }
        Some(Value::Bool(_)) => {}
        _ => return bad("runSproutFirst", "runSproutFirst must be a boolean or an array of globs"),
    }
    let Some(files) = top.get("files").and_then(Value::as_object) else { return bad("files", "files must be an object") };
    if files.len() > MAX_FILES {
        return bad("files", &format!("at most {MAX_FILES} files"));
    }
    let mut hashes = BTreeSet::new();
    let mut identity = BTreeSet::new();
    let mut bytes = 0u64;
    for (key, f) in files {
        check_key(key)?;
        let p = format!("files.{key}");
        let m = object(f, &p, &["hash", "size", "type", "br", "gz"])?;
        let hash = check_hash(m.get("hash"), &format!("{p}.hash"))?;
        identity.insert(hash.clone());
        hashes.insert(hash);
        bytes += check_size(m.get("size"), &format!("{p}.size"))?;
        match m.get("type").and_then(Value::as_str) {
            Some(t) if (1..=255).contains(&js_len(t)) => {
                if t.chars().any(is_control) {
                    return bad(&format!("{p}.type"), &format!("{p}.type has control characters"));
                }
            }
            _ => return bad(&format!("{p}.type"), &format!("{p}.type must be 1 to 255 characters")),
        }
        for enc in ["br", "gz"] {
            if let Some(v) = m.get(enc) {
                bytes += check_variant(v, &format!("{p}.{enc}"), &mut hashes)?;
            }
        }
    }
    if bytes > MAX_TOTAL_BYTES {
        return bad("files", "the files exceed 512 MiB in total");
    }
    if let Some(h) = top.get("headers") {
        for (i, r) in rules(h, "headers")?.iter().enumerate() {
            let p = format!("headers[{i}]");
            let m = object(r, &p, &["pattern", "set", "unset"])?;
            if !m.get("pattern").and_then(Value::as_str).is_some_and(|s| (1..=1024).contains(&js_len(s))) {
                return bad(&format!("{p}.pattern"), &format!("{p}.pattern must be a string"));
            }
            let set_ok = m
                .get("set")
                .and_then(Value::as_array)
                .is_some_and(|a| a.iter().all(|e| e.as_array().is_some_and(|pair| pair.len() == 2 && pair.iter().all(Value::is_string))));
            if !set_ok {
                return bad(&format!("{p}.set"), &format!("{p}.set must be an array of [name, value] pairs"));
            }
            if !is_string_array(m.get("unset")) {
                return bad(&format!("{p}.unset"), &format!("{p}.unset must be an array of names"));
            }
        }
    }
    if let Some(r) = top.get("redirects") {
        for (i, x) in rules(r, "redirects")?.iter().enumerate() {
            let p = format!("redirects[{i}]");
            let m = object(x, &p, &["from", "to", "status"])?;
            for key in ["from", "to"] {
                if m.get(key).and_then(Value::as_str).is_none_or(|s| s.is_empty()) {
                    return bad(&format!("{p}.{key}"), &format!("{p}.{key} must be a string"));
                }
            }
            let status = m
                .get("status")
                .and_then(Value::as_number)
                .and_then(|n| n.as_i64().or_else(|| n.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)));
            if !status.is_some_and(|s| (300..=399).contains(&s)) {
                return bad(&format!("{p}.status"), &format!("{p}.status must be 300..399"));
            }
        }
    }
    Ok(Parsed { hashes, identity, files: files.len(), bytes })
}

/// Strict format check of the manifest bytes (design section 2).
pub fn parse_manifest(bytes: &[u8]) -> Check<Parsed> {
    if bytes.len() > MAX_MANIFEST_BYTES {
        return bad("", "manifest exceeds 4 MiB");
    }
    match serde_json::from_slice::<Value>(bytes) {
        Ok(value) => check_manifest(&value),
        Err(_) => bad("", "the manifest must be JSON"),
    }
}

/// Counts for `GET /v1/snapshot`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Stats {
    pub manifests: u64,
    pub blobs: u64,
    pub bytes: u64,
    /// Per-deployment view directories (not part of `bytes`: their blobs are hardlinks of the store's).
    pub views: u64,
}

/// What a prune removed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Pruned {
    pub manifests: Vec<String>,
    pub blobs: Vec<String>,
}

pub struct Assets {
    dir: String,
    /// `SPROUTD_AGENT_EDGE_ROUTES` when set.
    routes: Option<String>,
}

fn io_other(what: &str, e: impl std::fmt::Display) -> Error {
    Error::Other(format!("{what}: {e}"))
}

/// Create `dir` and any missing parents, each 0755 (the edge, another user, traverses them). A directory that already
/// exists is left exactly as it is: the operator may have set its mode (the Cloud install makes the root 2750 setgid).
fn create_dir(dir: &str) -> std::io::Result<()> {
    let path = Path::new(dir);
    if path.is_dir() {
        return Ok(());
    }
    if let Some(parent) = path.parent().and_then(Path::to_str).filter(|p| !p.is_empty()) {
        create_dir(parent)?;
    }
    match std::fs::DirBuilder::new().mode(0o755).create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(()),
        Err(e) => return Err(e),
    }
    // The mode of a new directory is masked by the umask.
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755))
}

/// Set the mtime of an existing file to now, so the prune sees it as young. False when it is not there.
fn touch(path: &str) -> bool {
    match std::fs::OpenOptions::new().write(true).open(path) {
        Ok(f) => {
            let _ = f.set_modified(SystemTime::now());
            true
        }
        Err(_) => false,
    }
}

/// Write `bytes` to `path` (0644) through a temp file of this call's own in the same directory and a rename.
fn write_atomic(path: &str, bytes: &[u8]) -> Result<()> {
    let dir = Path::new(path).parent().and_then(Path::to_str).unwrap_or(".").to_string();
    let mut suffix = [0u8; 8];
    getrandom::getrandom(&mut suffix).map_err(|e| io_other("random temp name", e))?;
    let tmp = njoin(&[&dir, &format!(".{}.{}.tmp", std::process::id(), suffix.iter().map(|b| format!("{b:02x}")).collect::<String>())]);
    let written = (|| -> std::io::Result<()> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644))?;
        std::fs::rename(&tmp, path)
    })();
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// `O_NOFOLLOW`: a symlink in the last component is an error, never followed.
fn open_nofollow_dir(path: &str) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_CLOEXEC).open(path)
}

/// The bytes of the regular file `path`, opened with `O_NOFOLLOW` (a symlink in the last component is an error, never followed) and
/// read from that descriptor, so what was checked is what is read.
fn read_nofollow(path: &str) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC).open(path)?;
    if !file.metadata()?.file_type().is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Remove `path` whatever it is, never following a symlink (one is unlinked, a directory is removed with what is in it).
fn remove_entry(path: &Path) -> std::io::Result<()> {
    let result = match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(e) => Err(e),
    };
    match result {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Make `path` a real directory, 0755. A directory that exists stays the very same inode (a worker's Landlock rule is on it);
/// anything else in its place (a symlink, a file) is unlinked first, never followed.
fn ensure_real_dir(path: &str) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => {
            if m.permissions().mode() & 0o777 != 0o755 {
                open_nofollow_dir(path)?.set_permissions(std::fs::Permissions::from_mode(0o755))?;
            }
            return Ok(());
        }
        Ok(_) => remove_entry(Path::new(path))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    match std::fs::DirBuilder::new().mode(0o755).create(path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    // The mode of a new directory is masked by the umask.
    open_nofollow_dir(path)?.set_permissions(std::fs::Permissions::from_mode(0o755))
}

/// Make the entry `dst` a regular file with the bytes of the regular file `src`: a hardlink, or (only when the two are on
/// different filesystems) a copy through a temp file and a rename. Neither side is followed if it is a symlink. Nothing to do when
/// `dst` already is a regular file.
fn link_blob(src: &str, dst: &str) -> std::io::Result<()> {
    match std::fs::symlink_metadata(dst) {
        Ok(m) if m.file_type().is_file() => return Ok(()),
        Ok(_) => remove_entry(Path::new(dst))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    if !std::fs::symlink_metadata(src).is_ok_and(|m| m.file_type().is_file()) {
        return Err(std::io::Error::other("the store has no such blob"));
    }
    // `hard_link` is `linkat` without AT_SYMLINK_FOLLOW: it links the entry itself.
    match std::fs::hard_link(src, dst) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) if e.raw_os_error() == Some(libc::EXDEV) => copy_atomic(src, dst),
        Err(e) => Err(e),
    }
}

fn copy_atomic(src: &str, dst: &str) -> std::io::Result<()> {
    let dir = Path::new(dst).parent().and_then(Path::to_str).unwrap_or(".").to_string();
    let mut suffix = [0u8; 8];
    getrandom::getrandom(&mut suffix).map_err(|e| std::io::Error::other(e.to_string()))?;
    let tmp = njoin(&[&dir, &format!(".{}.{}.tmp", std::process::id(), suffix.iter().map(|b| format!("{b:02x}")).collect::<String>())]);
    let copied = (|| -> std::io::Result<()> {
        let mut from = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC).open(src)?;
        let mut to = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&tmp)?;
        std::io::copy(&mut from, &mut to)?;
        to.sync_all()?;
        drop(to);
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644))?;
        std::fs::rename(&tmp, dst)
    })();
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// Remove every entry of `dir` that `keep` does not accept (by name). Entries that cannot be removed are reported at the end.
fn remove_entries_except(dir: &str, keep: impl Fn(&str) -> bool) -> std::io::Result<()> {
    let mut first = None;
    for entry in list(dir) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if keep(&name) {
            continue;
        }
        if let Err(e) = remove_entry(&entry.path()) {
            first.get_or_insert(e);
        }
    }
    first.map_or(Ok(()), Err)
}

fn list(dir: &str) -> Vec<std::fs::DirEntry> {
    std::fs::read_dir(dir).map(|r| r.filter_map(|e| e.ok()).collect()).unwrap_or_default()
}

fn age(entry: &std::fs::DirEntry) -> Duration {
    entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).unwrap_or_default()
}

/// Refuse bytes stored under a digest they do not have: the store is content-addressed, so a name that is not the content's hash
/// would hand an embedder a way to put bytes where another digest looks for them.
fn digest_matches(sha256: &str, bytes: &[u8]) -> Result<()> {
    if crate::util::sha256_hex(bytes) != sha256 {
        return Err(Error::Other(format!("{sha256}: the bytes do not have this digest")));
    }
    Ok(())
}

impl Assets {
    /// `dir` is `SPROUTD_AGENT_ASSETS_DIR` or the default; `routes` is `SPROUTD_AGENT_EDGE_ROUTES`.
    pub fn new(dir: &str, routes: Option<&str>) -> Self {
        Self { dir: dir.to_string(), routes: routes.map(String::from) }
    }

    fn blobs_dir(&self) -> String {
        njoin(&[&self.dir, "blobs"])
    }

    fn manifests_dir(&self) -> String {
        njoin(&[&self.dir, "manifests"])
    }

    pub fn blob_path(&self, sha256: &str) -> String {
        njoin(&[&self.blobs_dir(), sha256])
    }

    pub fn manifest_path(&self, sha256: &str) -> String {
        njoin(&[&self.manifests_dir(), &format!("{sha256}.json")])
    }

    pub fn has_blob(&self, sha256: &str) -> bool {
        Path::new(&self.blob_path(sha256)).is_file()
    }

    pub fn has_manifest(&self, sha256: &str) -> bool {
        Path::new(&self.manifest_path(sha256)).is_file()
    }

    /// The digests in `wanted` the store lacks, in order, each once.
    pub fn missing<'a>(&self, wanted: impl IntoIterator<Item = &'a String>) -> Vec<String> {
        let mut seen = HashSet::new();
        // A blob reported present is touched: the caller is about to rely on it (a manifest write, a record), and a prune in
        // between must not take it.
        wanted.into_iter().filter(|h| seen.insert(h.as_str()) && !touch(&self.blob_path(h))).cloned().collect()
    }

    /// Whether the manifest is stored; if it is, its mtime is refreshed (see [`touch`]).
    pub fn touch_manifest(&self, sha256: &str) -> bool {
        touch(&self.manifest_path(sha256))
    }

    fn put(&self, sub: &str, path: &str, bytes: &[u8]) -> Result<bool> {
        create_dir(&self.dir)?;
        create_dir(sub)?;
        if Path::new(path).is_file() {
            // A re-upload of an old file must not look old to the prune.
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(path) {
                let _ = f.set_modified(SystemTime::now());
            }
            return Ok(false);
        }
        write_atomic(path, bytes)?;
        Ok(true)
    }

    /// Store a blob; false when it was already there. Refused unless `bytes` has the digest `sha256`.
    pub fn put_blob(&self, sha256: &str, bytes: &[u8]) -> Result<bool> {
        digest_matches(sha256, bytes)?;
        self.put(&self.blobs_dir(), &self.blob_path(sha256), bytes)
    }

    /// Store a manifest; false when it was already there. Refused unless `bytes` has the digest `sha256` (whether the text is
    /// a manifest is the caller's check: `parse_manifest`).
    pub fn put_manifest(&self, sha256: &str, bytes: &[u8]) -> Result<bool> {
        digest_matches(sha256, bytes)?;
        self.put(&self.manifests_dir(), &self.manifest_path(sha256), bytes)
    }

    /// Manifest and blob counts and bytes, for `GET /v1/snapshot`. Nothing exists before the first upload: all zero.
    pub fn stats(&self) -> Stats {
        let mut s = Stats::default();
        for entry in list(&self.manifests_dir()) {
            if entry.file_name().to_string_lossy().strip_suffix(".json").is_some_and(valid_sha256) {
                s.manifests += 1;
                s.bytes += entry.metadata().map_or(0, |m| m.len());
            }
        }
        for entry in list(&self.blobs_dir()) {
            if valid_sha256(&entry.file_name().to_string_lossy()) {
                s.blobs += 1;
                s.bytes += entry.metadata().map_or(0, |m| m.len());
            }
        }
        s.views = list(&self.views_dir())
            .iter()
            .filter(|e| crate::agent::valid_app_id(&e.file_name().to_string_lossy()) && e.file_type().is_ok_and(|t| t.is_dir()))
            .count() as u64;
        s
    }

    /// Whether the store directory exists: a host with none has no assets and gets no views.
    pub fn exists(&self) -> bool {
        Path::new(&self.dir).is_dir()
    }

    fn views_dir(&self) -> String {
        njoin(&[&self.dir, VIEWS_DIR])
    }

    /// `views/<app id>`, the directory the host confines that app's worker to.
    pub fn view_path(&self, app_id: &str) -> String {
        njoin(&[&self.views_dir(), app_id])
    }

    /// Bring the view of `app_id` in line with the manifest of its last applied record (`manifest`: its sha256, None when the
    /// record has no assets). The directory is created if it is absent (0755) and, once it exists, never replaced: a running worker
    /// holds a Landlock rule on that very inode. With a manifest: every identity blob is linked first, then `manifest.json` is swapped
    /// in (a copy of the stored manifest; its mtime is the apply time), then, only when that mtime is `grace` old, whatever the
    /// manifest does not name is removed (a retiring worker keeps its files meanwhile). Without one the view is emptied at once.
    /// Fails, leaving the old manifest in place, when a blob cannot be linked or the stored manifest is missing or invalid.
    pub fn sync_view(&self, app_id: &str, manifest: Option<&str>, grace: Duration) -> Result<()> {
        if !crate::agent::valid_app_id(app_id) {
            return Err(Error::Other(format!("{app_id:?} is not an app id")));
        }
        let root = self.views_dir();
        match std::fs::symlink_metadata(&root) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err(Error::Other(format!("{root} is not a directory"))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                create_dir(&root)?;
            }
            Err(e) => return Err(e.into()),
        }
        let view = self.view_path(app_id);
        ensure_real_dir(&view)?;
        let manifest_file = njoin(&[&view, "manifest.json"]);
        let blobs = njoin(&[&view, "blobs"]);
        let Some(sha) = manifest else {
            remove_entries_except(&view, |_| false)?;
            return Ok(());
        };
        if !valid_sha256(sha) {
            return Err(Error::Other(format!("{sha:?} is not a manifest digest")));
        }
        let bytes = read_nofollow(&self.manifest_path(sha)).map_err(|e| io_other(&format!("manifest {sha} is not readable"), e))?;
        let parsed = parse_manifest(&bytes).map_err(|e| io_other(&format!("manifest {sha} is invalid ({})", e.path), e.message))?;

        ensure_real_dir(&blobs)?;
        let mut failed = Vec::new();
        for hash in &parsed.identity {
            if let Err(e) = link_blob(&self.blob_path(hash), &njoin(&[&blobs, hash])) {
                failed.push(format!("{hash}: {e}"));
            }
        }
        if !failed.is_empty() {
            return Err(Error::Other(format!("{} of {} blobs not linked ({})", failed.len(), parsed.identity.len(), failed[0])));
        }
        let have_manifest = std::fs::symlink_metadata(&manifest_file)
            .is_ok_and(|m| m.file_type().is_file() && m.len() == bytes.len() as u64)
            && std::fs::read(&manifest_file).is_ok_and(|have| have == bytes);
        if !have_manifest {
            write_atomic(&manifest_file, &bytes)?;
        }

        // Stray top-level entries (a failed copy's temp file) go at once; blobs the manifest does not name wait for the grace.
        remove_entries_except(&view, |n| n == "manifest.json" || n == "blobs")?;
        let old_enough = std::fs::symlink_metadata(&manifest_file)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= grace);
        if old_enough {
            remove_entries_except(&blobs, |n| parsed.identity.contains(n))?;
        }
        Ok(())
    }

    /// Remove the view of every app that is not in `keep` (the apps with a live row: what is left is deleted, tombstoned or unknown).
    /// Only entries named like an app id are touched; a symlink there is unlinked, never followed. Returns the app ids removed.
    pub fn remove_stray_views(&self, keep: &HashSet<String>) -> Result<Vec<String>> {
        let mut removed = Vec::new();
        let mut first = None;
        // The root itself is not followed if it is a link: nothing behind it is ours to remove.
        if !std::fs::symlink_metadata(self.views_dir()).is_ok_and(|m| m.is_dir()) {
            return Ok(removed);
        }
        for entry in list(&self.views_dir()) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !crate::agent::valid_app_id(&name) || keep.contains(&name) {
                continue;
            }
            match remove_entry(&entry.path()) {
                Ok(()) => removed.push(name),
                Err(e) => {
                    first.get_or_insert(io_other(&format!("view {name} not removed"), e));
                }
            }
        }
        removed.sort();
        first.map_or(Ok(removed), Err)
    }

    /// Remove unreferenced manifests and blobs older than `grace`. A manifest is kept when `referenced` names it or it is
    /// younger than `grace` (an upload in flight); a blob is kept when a kept manifest names it or it is younger than
    /// `grace`. A kept manifest that cannot be read or parsed aborts the pass before any blob goes. Stale temp files go too.
    pub fn prune(&self, referenced: &HashSet<String>, grace: Duration) -> Result<Pruned> {
        let mut out = Pruned::default();
        let mut stale = Vec::new();
        let mut kept = BTreeSet::new();
        let mut drop_manifests = Vec::new();
        for entry in list(&self.manifests_dir()) {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(sha) = name.strip_suffix(".json").filter(|s| valid_sha256(s)) else {
                if name.ends_with(".tmp") && age(&entry) >= grace {
                    stale.push(entry.path());
                }
                continue;
            };
            if referenced.contains(sha) || age(&entry) < grace {
                let bytes = std::fs::read(entry.path())?;
                let parsed = parse_manifest(&bytes)
                    .map_err(|e| io_other(&format!("manifest {sha} is unreadable ({}); prune aborted", e.path), e.message))?;
                kept.extend(parsed.hashes);
            } else {
                drop_manifests.push((sha.to_string(), entry.path()));
            }
        }
        let mut drop_blobs = Vec::new();
        for entry in list(&self.blobs_dir()) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !valid_sha256(&name) {
                if name.ends_with(".tmp") && age(&entry) >= grace {
                    stale.push(entry.path());
                }
                continue;
            }
            if !kept.contains(&name) && age(&entry) >= grace {
                drop_blobs.push((name, entry.path()));
            }
        }
        let remove = |path: &Path| match std::fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(Error::from(e)),
            _ => Ok(()),
        };
        for (sha, path) in drop_manifests {
            remove(&path)?;
            out.manifests.push(sha);
        }
        for (sha, path) in drop_blobs {
            remove(&path)?;
            out.blobs.push(sha);
        }
        for path in stale {
            let _ = std::fs::remove_file(path);
        }
        out.manifests.sort();
        out.blobs.sort();
        Ok(out)
    }

    /// Where the edge route snapshot goes: the configured path, else `routes.json` in the assets directory when that
    /// exists. None: this host serves no assets and writes nothing.
    pub fn routes_path(&self) -> Option<String> {
        match &self.routes {
            Some(p) => Some(p.clone()),
            None => Path::new(&self.dir).is_dir().then(|| njoin(&[&self.dir, ROUTES_FILE])),
        }
    }

    /// The snapshot text for `entries` (route key, app id, manifest sha256): one entry per route key, sorted by hostname
    /// and then path, absolute paths, a newline at the end. A route key is `hostname` or `hostname/prefix`; the entry
    /// carries `hostname` and, for a prefix, `path`. The same state always gives the same bytes.
    pub fn routes_text(&self, entries: &BTreeMap<String, (String, String)>) -> Result<Vec<u8>> {
        let dir = std::path::absolute(&self.dir)?;
        let dir = dir.to_string_lossy().into_owned();
        let blobs = njoin(&[&dir, "blobs"]);
        // Sorted on the split key: sorting the whole key would put `a.com-b` between `a.com` and `a.com/x`.
        let mut sorted: Vec<(&str, &str, &(String, String))> =
            entries.iter().map(|(key, v)| (split_route_key(key).0, split_route_key(key).1, v)).collect();
        sorted.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
        let apps: Vec<Value> = sorted
            .into_iter()
            .map(|(host, path, (app_id, sha))| {
                let mut entry = json!({ "hostname": host });
                if !path.is_empty() {
                    entry["path"] = json!(path);
                }
                entry["app_id"] = json!(app_id);
                entry["manifest"] = json!(njoin(&[&dir, "manifests", &format!("{sha}.json")]));
                entry["blobs"] = json!(blobs);
                entry
            })
            .collect();
        let mut text = serde_json::to_string(&json!({ "version": 1, "apps": apps }))?;
        text.push('\n');
        Ok(text.into_bytes())
    }

    /// Write the snapshot atomically (0644), and not at all when the file already holds exactly these bytes.
    /// Returns whether it wrote.
    pub fn write_routes(&self, path: &str, text: &[u8]) -> Result<bool> {
        if std::fs::read(path).is_ok_and(|have| have == text) {
            return Ok(false);
        }
        if let Some(parent) = Path::new(path).parent().and_then(Path::to_str).filter(|p| !p.is_empty()) {
            create_dir(parent)?;
        }
        // A fixed sibling name, truncated each time: a write that fails half way leaves one file, not one per attempt.
        let tmp = format!("{path}.tmp");
        let written = (|| -> std::io::Result<()> {
            let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o644).open(&tmp)?;
            file.write_all(text)?;
            file.sync_all()?;
            drop(file);
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644))?;
            std::fs::rename(&tmp, path)
        })();
        if let Err(e) = written {
            let _ = std::fs::remove_file(&tmp);
            return Err(e.into());
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(c: char) -> String {
        c.to_string().repeat(64)
    }

    fn manifest(files: Value) -> Vec<u8> {
        json!({ "notFound": "404-page", "runSproutFirst": ["/", "!/a/**"], "files": files }).to_string().into_bytes()
    }

    #[test]
    fn a_valid_manifest_names_files_and_variants() {
        let m = manifest(json!({
            "/a/index.html": { "hash": h('a'), "size": 3000, "type": "text/html", "br": { "hash": h('b'), "size": 100 }, "gz": { "hash": h('c'), "size": 200 } },
            "/404.html": { "hash": h('a'), "size": 3000, "type": "text/html" },
        }));
        let p = parse_manifest(&m).unwrap();
        assert_eq!((p.files, p.bytes), (2, 6300));
        assert_eq!(p.hashes.len(), 3);
    }

    #[test]
    fn a_bad_manifest_is_refused_at_its_path() {
        let ok = |k: &str| (k.to_string(), json!({ "hash": h('a'), "size": 1, "type": "text/plain" }));
        let cases: Vec<(Vec<u8>, &str)> = vec![
            (b"[]".to_vec(), ""),
            (b"nope".to_vec(), ""),
            (br#"{"notFound":"none","runSproutFirst":false,"files":{},"extra":1}"#.to_vec(), "extra"),
            (br#"{"notFound":"x","runSproutFirst":false,"files":{}}"#.to_vec(), "notFound"),
            (br#"{"notFound":"none","runSproutFirst":["a"],"files":{}}"#.to_vec(), "runSproutFirst[0]"),
            (br#"{"notFound":"none","runSproutFirst":false,"files":[]}"#.to_vec(), "files"),
            (manifest(json!({ "a": ok("a").1 })), "files.a"),
            (manifest(json!({ "/a/../b": ok("a").1 })), "files./a/../b"),
            (manifest(json!({ "/a/": ok("a").1 })), "files./a/"),
            (manifest(json!({ "/a": { "hash": "AB", "size": 1, "type": "t" } })), "files./a.hash"),
            (manifest(json!({ "/a": { "hash": h('a'), "size": -1, "type": "t" } })), "files./a.size"),
            (manifest(json!({ "/a": { "hash": h('a'), "size": 1, "type": "" } })), "files./a.type"),
            (manifest(json!({ "/a": { "hash": h('a'), "size": 1, "type": "t", "zz": 1 } })), "files./a.zz"),
            (manifest(json!({ "/a": { "hash": h('a'), "size": 1, "type": "t", "br": { "hash": h('b') } } })), "files./a.br.size"),
        ];
        for (bytes, path) in cases {
            let e = parse_manifest(&bytes).unwrap_err();
            assert_eq!(e.path, path, "{}: {}", String::from_utf8_lossy(&bytes), e.message);
        }
        let with = |extra: Value| {
            let mut v: Value = serde_json::from_slice(&manifest(json!({}))).unwrap();
            v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            serde_json::to_vec(&v).unwrap()
        };
        let e = parse_manifest(&with(json!({ "headers": [{ "pattern": "/a", "set": [["x"]], "unset": [] }] }))).unwrap_err();
        assert_eq!(e.path, "headers[0].set");
        let e = parse_manifest(&with(json!({ "redirects": [{ "from": "/a", "to": "/b", "status": 200 }] }))).unwrap_err();
        assert_eq!(e.path, "redirects[0].status");
        assert!(parse_manifest(&with(json!({ "headers": [{ "pattern": "/a", "set": [["x", "y"]], "unset": ["z"] }], "redirects": [{ "from": "/a", "to": "/b", "status": 301 }] }))).is_ok());
    }

    #[test]
    fn the_routes_text_is_sorted_absolute_and_stable() {
        let a = Assets::new("/srv/assets", None);
        let entries: BTreeMap<String, (String, String)> = [
            ("b.example.com".to_string(), ("b_000000000000".to_string(), h('b'))),
            ("a.example.com".to_string(), ("a_000000000000".to_string(), h('a'))),
        ]
        .into();
        let text = String::from_utf8(a.routes_text(&entries).unwrap()).unwrap();
        assert!(text.starts_with(
            r#"{"version":1,"apps":[{"hostname":"a.example.com","app_id":"a_000000000000","manifest":"/srv/assets/manifests/aaa"#
        ));
        assert!(text.ends_with("\"blobs\":\"/srv/assets/blobs\"}]}\n"));
        assert_eq!(a.routes_text(&entries).unwrap(), text.as_bytes());
    }

    #[test]
    fn route_keys_become_hostname_and_path_sorted_by_hostname_then_path() {
        let a = Assets::new("/srv/assets", None);
        let entries: BTreeMap<String, (String, String)> = [
            ("a.com/x".to_string(), ("x_000000000000".to_string(), h('x'))),
            ("a.com".to_string(), ("r_000000000000".to_string(), h('r'))),
            ("a.com-b.com".to_string(), ("b_000000000000".to_string(), h('b'))),
            ("a.com/x/y".to_string(), ("y_000000000000".to_string(), h('y'))),
        ]
        .into();
        let text = a.routes_text(&entries).unwrap();
        let v: Value = serde_json::from_slice(&text).unwrap();
        let got: Vec<(&str, Option<&str>)> =
            v["apps"].as_array().unwrap().iter().map(|e| (e["hostname"].as_str().unwrap(), e["path"].as_str())).collect();
        assert_eq!(got, [("a.com", None), ("a.com", Some("/x")), ("a.com", Some("/x/y")), ("a.com-b.com", None)]);
        let text = String::from_utf8(text).unwrap();
        assert!(text.starts_with(r#"{"version":1,"apps":[{"hostname":"a.com","app_id":"r_000000000000","manifest":"#));
    }

    #[test]
    fn manifests_list_identity_hashes_apart_from_variants() {
        let m = manifest(json!({
            "/a": { "hash": h('a'), "size": 1, "type": "text/plain", "br": { "hash": h('b'), "size": 1 }, "gz": { "hash": h('c'), "size": 1 } },
        }));
        let p = parse_manifest(&m).unwrap();
        assert_eq!(p.identity.iter().collect::<Vec<_>>(), [&h('a')]);
        assert_eq!(p.hashes.len(), 3);
    }

    #[test]
    fn a_blob_is_copied_not_linked_when_it_must_be_and_links_are_never_followed() {
        let dir = std::env::temp_dir().join(format!("sbassets-{}-{}", std::process::id(), line!()));
        std::fs::create_dir_all(&dir).unwrap();
        let (src, copy, link) = (dir.join("src"), dir.join("copy"), dir.join("link"));
        std::fs::write(&src, b"bytes").unwrap();
        // The cross-device path: a copy through a temp file, 0644, a regular file of its own.
        copy_atomic(src.to_str().unwrap(), copy.to_str().unwrap()).unwrap();
        assert_eq!(std::fs::read(&copy).unwrap(), b"bytes");
        assert_eq!(std::fs::metadata(&copy).unwrap().permissions().mode() & 0o777, 0o644);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no temp file left");
        // A symlink as the source is refused; as the destination it is replaced, and its target stays untouched.
        let target = dir.join("target");
        std::fs::write(&target, b"other").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(link_blob(link.to_str().unwrap(), dir.join("x").to_str().unwrap()).is_err());
        let dst = dir.join("dst");
        std::os::unix::fs::symlink(&target, &dst).unwrap();
        link_blob(src.to_str().unwrap(), dst.to_str().unwrap()).unwrap();
        assert!(std::fs::symlink_metadata(&dst).unwrap().file_type().is_file());
        assert_eq!(std::fs::read(&dst).unwrap(), b"bytes");
        assert_eq!(std::fs::read(&target).unwrap(), b"other");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn route_keys_are_validated() {
        use crate::valid_route_key as ok;
        for good in ["a.com", "sproutboat.com/docs", "a.example/v1/api", "a.com/a%2Fb", "a.com/a%2fb", "a.com/.x/..y/~_-"] {
            assert!(ok(good), "{good}");
        }
        let eight = format!("a.com{}", "/s".repeat(8));
        let nine = format!("a.com{}", "/s".repeat(9));
        let long = format!("a.com/{}", "x".repeat(200));
        let max = format!("a.com/{}", "x".repeat(199));
        assert!(ok(&eight) && ok(&max));
        for bad in [
            "",
            "a.com/",
            "a.com/docs/",
            "a.com//x",
            "a.com/./x",
            "a.com/../x",
            "a.com/a b",
            "A.com/docs",
            "a.com/a%zz",
            "a.com/a%2",
            "a.com/a%",
            "a.com/a?b",
            "a.com/a#b",
            "a.com/\u{e9}",
            "/docs",
            "a.com:80/x",
            &nine,
            &long,
        ] {
            assert!(!ok(bad), "{bad:?}");
        }
    }
}

#[cfg(test)]
mod status_tests {
    use super::*;

    #[test]
    fn a_whole_float_redirect_status_is_an_integer() {
        let text = br#"{"notFound":"none","runSproutFirst":false,"files":{},"redirects":[{"from":"/a","to":"/b","status":301.0}]}"#;
        assert!(parse_manifest(text).is_ok());
        let text = br#"{"notFound":"none","runSproutFirst":false,"files":{},"redirects":[{"from":"/a","to":"/b","status":301.5}]}"#;
        assert_eq!(parse_manifest(text).unwrap_err().path, "redirects[0].status");
    }
}
