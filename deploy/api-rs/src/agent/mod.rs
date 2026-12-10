//! The host agent (AGENT.md): desired-state records per app, applied to sproutd through the adapter's own admin
//! sequences and reconciled after a restart. Routes in `routes`, the apply pipeline in `apply`, the passes in `reconcile`.
//!
//! Nothing here exists on disk until the agent is used: an adapter that never receives a record verb creates no
//! `records.sqlite`, no key and no `modules/`, and its start pass and tick send nothing to sproutd, so the adapter-only
//! contract (`BEHAVIOUR.md`) holds byte for byte, files and admin lines included.

mod apply;
mod data;
mod edge;
mod reconcile;
mod routes;
mod stage;

use crate::assets::Assets;
use crate::error::{Error, Result};
use crate::modules::Modules;
use crate::store::Store;
use crate::util::njoin;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::sync::{Mutex, OnceLock};

pub(crate) use reconcile::Pass;
pub(crate) use routes::Stored;

pub struct Agent {
    state_dir: String,
    store: OnceLock<Store>,
    key: OnceLock<[u8; 32]>,
    /// Serialises opening the store and minting the key (both write files the first time).
    init: Mutex<()>,
    modules: Modules,
    assets: Assets,
    data: data::DataState,
    /// Serialises writes of the edge route snapshot: each reads the records inside the lock, so the last write is the newest.
    routes: Mutex<()>,
    /// One reconcile pass at a time; a second waits for the running one and then runs its own.
    pass: tokio::sync::Mutex<()>,
}

impl Agent {
    pub fn new(state_dir: &str) -> Self {
        Self {
            state_dir: state_dir.to_string(),
            store: OnceLock::new(),
            key: OnceLock::new(),
            init: Mutex::new(()),
            modules: Modules::new(state_dir),
            assets: Assets::new(&njoin(&[state_dir, "assets"]), None),
            data: data::DataState::new(Default::default()),
            routes: Mutex::new(()),
            pass: tokio::sync::Mutex::new(()),
        }
    }

    /// The asset store and edge snapshot at the configured places (`Config::assets_dir`, `Config::edge_routes`).
    pub fn with_assets(mut self, dir: Option<&str>, routes: Option<&str>) -> Self {
        let default = njoin(&[&self.state_dir, "assets"]);
        self.assets = Assets::new(dir.unwrap_or(&default), routes);
        self
    }

    /// The data routes' deadline and slots (`Config::data`).
    pub fn with_data(mut self, limits: crate::DataLimits) -> Self {
        self.data = data::DataState::new(limits);
        self
    }

    /// The module and asset stores, for a desired-state pull (`ext`), which fills them from the control plane instead of being pushed to.
    pub(crate) fn modules(&self) -> &Modules {
        &self.modules
    }

    pub(crate) fn assets(&self) -> &Assets {
        &self.assets
    }

    fn store_path(&self) -> String {
        njoin(&[&self.state_dir, "records.sqlite"])
    }

    fn init_guard(&self) -> std::sync::MutexGuard<'_, ()> {
        self.init.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The record store, created on first use.
    pub fn store(&self) -> Result<&Store> {
        if let Some(store) = self.store.get() {
            return Ok(store);
        }
        let _guard = self.init_guard();
        if self.store.get().is_none() {
            let _ = self.store.set(Store::open(&self.store_path())?);
        }
        Ok(self.store.get().expect("set above"))
    }

    /// The record store if this agent has ever had one; the passes never create it.
    pub fn existing_store(&self) -> Result<Option<&Store>> {
        if self.store.get().is_none() && !std::path::Path::new(&self.store_path()).exists() {
            return Ok(None);
        }
        self.store().map(Some)
    }

    /// The host's X25519 secret key, `agent/secrets.key` (32 raw bytes, 0600, directory 0700), minted on first use.
    /// A file of the wrong size is an error, never replaced: replacing it would orphan every sealed box already shipped.
    pub fn key(&self) -> Result<&[u8; 32]> {
        if let Some(key) = self.key.get() {
            return Ok(key);
        }
        let _guard = self.init_guard();
        if self.key.get().is_none() {
            let _ = self.key.set(self.load_or_mint_key()?);
        }
        Ok(self.key.get().expect("set above"))
    }

    /// The host's v2 keys (`agent/secrets.kek`, kek.rs), read each time: an operator installs one without restarting the agent. None installed is an empty set.
    pub fn keks(&self) -> Result<crate::seal::Keks> {
        crate::kek::load(std::path::Path::new(&self.state_dir)).map_err(Error::Other)
    }

    fn load_or_mint_key(&self) -> Result<[u8; 32]> {
        let dir = njoin(&[&self.state_dir, "agent"]);
        let path = njoin(&[&dir, "secrets.key"]);
        match std::fs::File::open(&path) {
            Ok(mut file) => {
                let mut bytes = Vec::with_capacity(32);
                file.read_to_end(&mut bytes)?;
                return bytes.as_slice().try_into().map_err(|_| Error::Other(format!("{path} is not a 32-byte key")));
            }
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            Err(_) => {}
        }
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
        let mut key = [0u8; 32];
        getrandom::getrandom(&mut key).map_err(|e| Error::Other(format!("random host key: {e}")))?;
        let tmp = format!("{path}.{}.tmp", std::process::id());
        let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
        file.write_all(&key)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, &path)?;
        Ok(key)
    }
}

/// A sproutd app id as the adapter derives them: `<project>_<12 lowercase hex>`.
pub(crate) fn valid_app_id(s: &str) -> bool {
    s.rsplit_once('_').is_some_and(|(project, suffix)| {
        crate::valid_project(project) && suffix.len() == 12 && suffix.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// The text an apply failure is stored with: what happened, not the generic 500 a caller sees.
pub(crate) fn error_text(error: &Error) -> String {
    match error {
        Error::Http { message, .. } => message.clone(),
        Error::Io(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused) => {
            "sproutd admin socket unavailable".into()
        }
        Error::Io(e) => e.to_string(),
        Error::Other(m) => m.clone(),
        Error::TooLarge => "too large".into(),
    }
}

fn unavailable(error: &Error) -> bool {
    matches!(error, Error::Io(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_ids_are_checked_for_shape() {
        assert!(valid_app_id("blog_8a2621b70c5a"));
        assert!(valid_app_id("a_000000000000"));
        for bad in ["blog", "blog_8A2621B70C5A", "blog_8a2621b70c5", "Blog_8a2621b70c5a", "ab_8a2621b70c5a", "x y_8a2621b70c5a"] {
            assert!(!valid_app_id(bad), "{bad}");
        }
    }

    #[test]
    fn the_key_is_minted_once_with_tight_modes_and_a_bad_file_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().to_str().unwrap();
        let key = *Agent::new(state).key().unwrap();
        assert_eq!(*Agent::new(state).key().unwrap(), key, "read back, not minted again");
        let mode = |p: &str| std::fs::metadata(dir.path().join(p)).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode("agent"), mode("agent/secrets.key")), (0o700, 0o600));
        std::fs::write(dir.path().join("agent/secrets.key"), b"short").unwrap();
        assert!(Agent::new(state).key().is_err());
        assert_eq!(std::fs::read(dir.path().join("agent/secrets.key")).unwrap(), b"short");
    }

    #[test]
    fn nothing_is_created_until_the_agent_is_used() {
        let dir = tempfile::tempdir().unwrap();
        let agent = Agent::new(dir.path().to_str().unwrap());
        assert!(agent.existing_store().unwrap().is_none());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        agent.store().unwrap();
        assert!(Agent::new(dir.path().to_str().unwrap()).existing_store().unwrap().is_some());
    }
}
