//! The edge route snapshot, the per-deployment asset views and the asset prune (AGENT.md section 6): after every apply, delete and
//! reconcile pass the agent tells the edge which hostnames have asset manifests, gives each worker's directory its files, and drops
//! stored assets no live record needs.

use super::{error_text, valid_app_id};
use crate::claims::{self, Claim};
use crate::modules::PRUNE_GRACE;
use crate::store::Store;
use crate::Adapter;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

impl Adapter {
    /// Write `routes.json` and rebuild the asset views (best effort, like the module prune: a failure is logged and the next event
    /// retries, and none of it fails the apply that called it).
    pub(crate) fn sync_edge(&self, store: &Store) {
        if let Err(e) = self.write_edge_routes(store) {
            eprintln!("adapter: edge routes: {}", error_text(&e));
        }
        if let Err(e) = self.sync_views(store) {
            eprintln!("adapter: asset views: {}", error_text(&e));
        }
    }

    /// Bring `<assets dir>/views/<app id>` in line with the last applied record of every live row, and drop the views of apps with no
    /// live row. A view that cannot be built is logged by app id and retried on the next event; the others still go. A host
    /// with no assets directory gets no views (and nothing is created).
    ///
    /// A view directory is never removed while its app has a live (non-deleted) row, applied or not: a first deployment is a row from the
    /// moment it is accepted, and its worker can start (and be granted that directory by inode) before `mark_applied`; removing the
    /// directory then and rebuilding it later would leave the worker with a grant on a directory that is gone.
    fn sync_views(&self, store: &Store) -> crate::error::Result<()> {
        let assets = &self.agent.assets;
        if !assets.exists() {
            return Ok(());
        }
        let _one_writer = self.agent.routes.lock().unwrap_or_else(|p| p.into_inner());
        let mut keep: HashSet<String> = HashSet::new();
        for row in store.rows()?.iter() {
            if !row.deleted && valid_app_id(&row.app_id) {
                keep.insert(row.app_id.clone());
            }
            let Some(record) = claims::applied_value(row) else { continue };
            if !valid_app_id(&row.app_id) {
                continue;
            }
            // The applied record's manifest, whether or not the record is active: sproutd runs it either way.
            let sha = record.get("assets_manifest_ref").and_then(Value::as_str).and_then(|r| r.strip_prefix("assets/"));
            if let Err(e) = assets.sync_view(&row.app_id, sha, PRUNE_GRACE) {
                eprintln!("adapter: asset view {}: {}", row.app_id, error_text(&e));
            }
        }
        assets.remove_stray_views(&keep)?;
        Ok(())
    }

    fn write_edge_routes(&self, store: &Store) -> crate::error::Result<()> {
        let assets = &self.agent.assets;
        let Some(path) = assets.routes_path() else { return Ok(()) };
        let _one_writer = self.agent.routes.lock().unwrap_or_else(|p| p.into_inner());
        // What sproutd runs: the last applied record of every live row, whatever newer generation is pending or failed.
        // Active ones with a manifest, one entry per route key (`host` or `host/prefix`). Host claims: a key listed by more than one
        // app (whoever sproutd gave it to), or under a prefix another owner lists, is served for nobody: the edge must never pick
        // a different app than sproutd, nor hand one account's assets to another's route. Every live applied record counts as a
        // claimant, with or without assets and active or not, because sproutd routes it either way.
        let mut claimed: Vec<Claim> = Vec::new();
        let mut offers: Vec<Option<String>> = Vec::new(); // per claim: the manifest sha it would serve, when it would serve one
        for row in store.rows()?.iter() {
            let Some(record) = claims::applied_value(row) else { continue };
            let owner = record.get("owner").and_then(Value::as_str).map(String::from).or_else(|| row.owner.clone()).unwrap_or_default();
            let sha = Some(&record)
                .filter(|r| r.get("active").and_then(Value::as_bool) == Some(true))
                .and_then(|r| r.get("assets_manifest_ref").and_then(Value::as_str))
                .and_then(|r| r.strip_prefix("assets/"))
                .map(String::from);
            for host in record.get("hosts").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                claimed.push(Claim { key: host.to_string(), app_id: row.app_id.clone(), owner: owner.clone() });
                offers.push(sha.clone());
            }
        }
        let dropped: std::collections::HashMap<usize, &str> = claims::contested(&claimed).into_iter().collect();
        let mut entries: BTreeMap<String, (String, String)> = BTreeMap::new();
        for (i, claim) in claimed.iter().enumerate() {
            if let Some(why) = dropped.get(&i) {
                eprintln!("adapter: edge routes: {} ({}) is not served: {why}", claim.key, claim.app_id);
            } else if let Some(sha) = &offers[i] {
                entries.insert(claim.key.clone(), (claim.app_id.clone(), sha.clone()));
            }
        }
        assets.write_routes(&path, &assets.routes_text(&entries)?)?;
        Ok(())
    }

    /// Drop manifests no live record names and the blobs only they named, once older than the grace.
    pub(crate) fn prune_assets(&self, store: &Store) {
        let pruned = store.referenced_manifests().and_then(|keep| self.agent.assets.prune(&keep, PRUNE_GRACE));
        if let Err(e) = pruned {
            eprintln!("adapter: prune assets: {}", error_text(&e));
        }
    }
}
