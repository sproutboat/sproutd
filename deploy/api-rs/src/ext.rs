//! The surface a desired-state pull builds on from outside this crate (a control plane's own agent binary). It is narrow on
//! purpose: a record enters only through [`Adapter::apply_desired`], the raw value validated here the way `PUT /v1/apps/{id}`
//! validates it, then the same door as the PUT (fencing, the stored module and manifest, the sealed secrets, the admin
//! sequence and the host-claim check). It leaves only through [`Adapter::delete_desired`], which never purges. Bytes enter the
//! module and asset stores only with a matching digest. The admin socket is reachable only through [`ReadOnlyAdmin`], which
//! sends the two reads the telemetry needs and no mutating verb.

use crate::agent::Stored;
use crate::util::sha256_hex;
use crate::Adapter;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

pub use crate::error::{Error, Result};
pub use crate::store::{now, timestamp, Row};

/// The admin socket, read only: `list` and `stats`, the two commands an extension (the Cloud agent's telemetry) needs. The
/// mutating verbs (`deploy`, `host`, `delete`, `purge`) and the data plane (`data-exec`, which starts a helper without the
/// owner check) stay in the crate: reaching a record means [`Adapter::apply_desired`] / [`Adapter::delete_desired`].
pub struct ReadOnlyAdmin {
    client: crate::admin::AdminClient,
}

impl ReadOnlyAdmin {
    /// `admin_socket` is sproutd's admin socket; `tail_handshake` is how long the last line of a reply may take to arrive.
    pub fn new(admin_socket: &str, tail_handshake: Duration) -> Self {
        Self { client: crate::admin::AdminClient::new(admin_socket, tail_handshake) }
    }

    /// `list`: one line per app (`app ID STATE MODULE`).
    pub async fn list(&self) -> Result<Vec<String>> {
        self.client.command(&["list"]).await
    }

    /// `stats * SINCE`: the counters line (`ok {json}`).
    pub async fn stats(&self, since: u64) -> Result<Vec<String>> {
        self.client.command(&["stats", "*", &since.to_string()]).await
    }
}

/// The text an apply failure is stored with (what happened, not the generic 500 a caller sees).
pub fn error_text(error: &Error) -> String {
    crate::agent::error_text(error)
}

/// The reason an agent error carries (`conflict`, `stale`, `module-missing`...), if any.
pub fn reason(error: &Error) -> Option<&str> {
    match error {
        Error::Http { extra, .. } => extra.get("reason").and_then(Value::as_str),
        _ => None,
    }
}

/// `list` lines from sproutd, as `{ id, state, module, hosts }` objects.
pub fn parse_list(lines: &[String]) -> Vec<Value> {
    crate::parse_list(lines)
}

/// The `hosts` of a `parse_list` entry.
pub fn app_hosts(app: &Value) -> Vec<String> {
    crate::app_hosts(app)
}

/// What [`Adapter::apply_desired`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// The record was stored and applied.
    Applied,
    /// The same generation with the same bytes was already stored: nothing ran.
    Unchanged,
}

fn checked(sha256: &str, bytes: &[u8]) -> Result<()> {
    if sha256_hex(bytes) != sha256 {
        return Err(Error::Other(format!("{sha256}: the bytes do not have this digest")));
    }
    Ok(())
}

/// The meta keys the agent keeps for itself: the placement fence reads `host_id`, and `schema` is the store's own version.
const OWN_META_KEYS: &[&str] = &["host_id", "schema"];

fn ext_key(key: &str) -> Result<&str> {
    if OWN_META_KEYS.contains(&key) {
        return Err(Error::Other(format!("{key}: a key the agent keeps for itself")));
    }
    Ok(key)
}

impl Adapter {
    /// Apply one desired record, given as the control plane sent it. The value is validated here ([`crate::record::validate`],
    /// as the PUT does), so a caller cannot carry a forged owner or app id past the claim wall, and refused before anything is
    /// stored. The record's JSON and its SHA-256 are derived from the validated value, as the PUT does: the fence compares them.
    pub async fn apply_desired(self: &Arc<Self>, value: &Value) -> Result<Outcome> {
        let record = crate::record::validate(value).map_err(|e| Error::Other(format!("{}: {}", e.path, e.message)))?;
        let text = serde_json::to_string(&record)?;
        let sha = sha256_hex(text.as_bytes());
        match self.serialized(&record.app_id, self.store_and_apply(&record, &text, &sha, "PULL", "pull")).await? {
            Stored::Applied(_) => Ok(Outcome::Applied),
            Stored::Unchanged(_) => Ok(Outcome::Unchanged),
        }
    }

    /// Delete an app the control plane deleted, at or below `generation`, under the app's lock. Never purges its data:
    /// erasing data stays an operator's decision.
    pub async fn delete_desired(self: &Arc<Self>, id: &str, generation: u64) -> Result<Value> {
        self.serialized(id, self.delete_stored(id, generation, false)).await
    }

    /// Every row of `records.sqlite` (opening or creating it).
    pub fn record_rows(&self) -> Result<Vec<Row>> {
        self.agent.store()?.rows()
    }

    /// The rows, or none when `records.sqlite` does not exist yet (nothing is created).
    pub fn existing_record_rows(&self) -> Result<Vec<Row>> {
        self.agent.existing_store()?.map_or(Ok(Vec::new()), |s| s.rows())
    }

    /// A value an extension keeps in `records.sqlite` beside the records. The agent's own keys (`host_id`, which the
    /// placement fence compares) are refused.
    pub fn ext_meta(&self, key: &str) -> Result<Option<String>> {
        self.agent.store()?.meta(ext_key(key)?)
    }

    pub fn set_ext_meta(&self, key: &str, value: &str) -> Result<()> {
        self.agent.store()?.set_meta(ext_key(key)?, value)
    }

    /// sproutd's `list`, parsed (read only).
    pub async fn running_apps(&self) -> Result<Vec<Value>> {
        Ok(crate::parse_list(&self.admin.command(&["list"]).await?))
    }

    pub fn has_module(&self, sha256: &str) -> bool {
        self.agent.modules().exists(sha256)
    }

    /// Store a module; refused unless `bytes` has the digest `sha256`. Whether this call wrote it.
    pub fn store_module(&self, sha256: &str, bytes: &[u8]) -> Result<bool> {
        checked(sha256, bytes)?;
        self.agent.modules().put(sha256, bytes)
    }

    /// Whether the manifest is stored (refreshing its mtime, so a prune does not take it meanwhile).
    pub fn touch_manifest(&self, sha256: &str) -> bool {
        self.agent.assets().touch_manifest(sha256)
    }

    /// The blob digests in `wanted` the asset store lacks.
    pub fn missing_blobs<'a>(&self, wanted: impl IntoIterator<Item = &'a String>) -> Vec<String> {
        self.agent.assets().missing(wanted)
    }

    /// Store an asset blob; refused unless `bytes` has the digest `sha256` (the store checks it).
    pub fn store_blob(&self, sha256: &str, bytes: &[u8]) -> Result<bool> {
        self.agent.assets().put_blob(sha256, bytes)
    }

    /// Store an asset manifest; refused unless `bytes` has the digest `sha256` (the store checks it) and parses as a manifest.
    pub fn store_manifest(&self, sha256: &str, bytes: &[u8]) -> Result<bool> {
        crate::assets::parse_manifest(bytes).map_err(|e| Error::Other(format!("manifest {sha256}: {}: {}", e.path, e.message)))?;
        self.agent.assets().put_manifest(sha256, bytes)
    }
}
