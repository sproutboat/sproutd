//! The content-addressed module store: `modules/<sha256>.so`. The Cloud uploads a module once (`PUT /v1/modules/<sha>`)
//! and then names it from records; sproutd copies it into its own versions directory at `deploy`, so this copy exists
//! for the next apply (a reconcile after sproutd lost its state) and is pruned once no live record names it.

use crate::error::Result;
use crate::util::njoin;
use std::collections::HashSet;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::time::Duration;

/// A module younger than this is never pruned: the Cloud uploads it before the record that names it, and a prune run
/// by another app's apply in between must not take it away.
pub const PRUNE_GRACE: Duration = Duration::from_secs(600);

pub struct Modules {
    dir: String,
}

/// 64 lowercase hex digits.
pub fn valid_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Modules {
    pub fn new(state_dir: &str) -> Self {
        Self { dir: njoin(&[state_dir, "modules"]) }
    }

    pub fn path(&self, sha256: &str) -> String {
        njoin(&[&self.dir, &format!("{sha256}.so")])
    }

    pub fn exists(&self, sha256: &str) -> bool {
        Path::new(&self.path(sha256)).is_file()
    }

    /// Store `bytes` as `<sha256>.so` (0644) through a temp file of this call's own and a rename, so a reader never
    /// sees half a module and two uploads of one module never share a temp file. A module already stored is left
    /// alone. Returns whether this call wrote it. The caller has checked the digest.
    pub fn put(&self, sha256: &str, bytes: &[u8]) -> Result<bool> {
        let path = self.path(sha256);
        if Path::new(&path).is_file() {
            return Ok(false);
        }
        std::fs::DirBuilder::new().recursive(true).mode(0o750).create(&self.dir)?;
        let mut suffix = [0u8; 8];
        getrandom::getrandom(&mut suffix).map_err(|e| crate::error::Error::Other(format!("random temp name: {e}")))?;
        let tmp = format!("{path}.{}.tmp", suffix.iter().map(|b| format!("{b:02x}")).collect::<String>());
        let written = (|| -> std::io::Result<()> {
            let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&tmp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644))?;
            std::fs::rename(&tmp, &path)
        })();
        if let Err(e) = written {
            let _ = std::fs::remove_file(&tmp);
            return Err(e.into());
        }
        Ok(true)
    }

    /// Remove every `*.so` whose digest is not in `keep` and that is older than `grace`. Returns the digests removed.
    pub fn prune(&self, keep: &HashSet<String>, grace: Duration) -> Result<Vec<String>> {
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let mut removed = Vec::new();
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(sha) = name.strip_suffix(".so").filter(|s| valid_sha256(s)) else { continue };
            if keep.contains(sha) {
                continue;
            }
            let age = entry.metadata()?.modified()?.elapsed().unwrap_or_default();
            if age < grace {
                continue;
            }
            match std::fs::remove_file(entry.path()) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => removed.push(sha.to_string()),
            }
        }
        removed.sort();
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn put_is_atomic_idempotent_and_prune_keeps_what_is_named() {
        let dir = tempfile::tempdir().unwrap();
        let store = Modules::new(dir.path().to_str().unwrap());
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        assert!(store.put(&a, b"\x7fELFa").unwrap());
        assert!(!store.put(&a, b"\x7fELFother").unwrap(), "a stored module is left alone");
        assert_eq!(std::fs::read(store.path(&a)).unwrap(), b"\x7fELFa");
        assert_eq!(std::fs::metadata(store.path(&a)).unwrap().permissions().mode() & 0o777, 0o644);
        assert!(store.put(&b, b"\x7fELFb").unwrap());
        let keep: HashSet<String> = [a.clone()].into();
        assert!(store.prune(&keep, PRUNE_GRACE).unwrap().is_empty(), "young modules stay");
        assert_eq!(store.prune(&keep, Duration::ZERO).unwrap(), std::slice::from_ref(&b));
        assert!(store.exists(&a) && !store.exists(&b));
        let names: Vec<_> = std::fs::read_dir(dir.path().join("modules")).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names.len(), 1, "no temp files left: {names:?}");
    }
}
