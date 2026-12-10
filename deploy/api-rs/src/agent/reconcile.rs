//! The reconcile passes (AGENT.md section 4): make sproutd match `records.sqlite` again after a restart, a lost
//! state directory or a change made behind the agent's back, and retry failed applies with backoff.

use super::apply::same_hosts;
use super::{error_text, unavailable};
use crate::error::{Error, Result};
use crate::record::AppRecord;
use crate::store::{now, Row, Store};
use crate::util::njoin;
use crate::{active_of, app_hosts, parse_list, rolled_back_at, same_secrets, secrets, str_of, Adapter};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

/// The start pass retries this often while the admin socket is unavailable...
const START_RETRY: Duration = Duration::from_secs(2);
/// ...this many times at most.
const START_ATTEMPTS: u32 = 30;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Pass {
    /// The first pass after the listener is up.
    Start,
    /// `POST /v1/reconcile`.
    Requested,
    /// The timer: one `list`, no `versions`.
    Tick,
}

impl Pass {
    fn full(self) -> bool {
        self != Pass::Tick
    }
    fn label(self) -> &'static str {
        match self {
            Pass::Start => "start",
            Pass::Requested => "POST /v1/reconcile",
            Pass::Tick => "tick",
        }
    }
}

#[derive(Default)]
pub(crate) struct Report {
    checked: usize,
    applied: Vec<String>,
    failed: Vec<(String, String)>,
    removed: Vec<String>,
    orphans: Vec<String>,
}

impl Report {
    pub fn to_json(&self) -> Value {
        let failed: Vec<Value> = self.failed.iter().map(|(id, e)| json!({ "app_id": id, "error": e })).collect();
        json!({ "checked": self.checked, "applied": self.applied, "failed": failed, "removed": self.removed, "orphans": self.orphans })
    }

    fn start_line(&self) -> Value {
        json!({ "agent": "reconciled", "checked": self.checked, "applied": self.applied.len(), "failed": self.failed.len(),
                "orphans": self.orphans.len() })
    }
}

/// Whether sproutd's `list` line for an app differs from the record: missing, other hosts, or suspended when it should
/// run (or the reverse).
fn list_differs(record: &AppRecord, line: Option<&Value>) -> bool {
    let Some(line) = line else { return true };
    let suspended = str_of(line, "state") == Some("suspended");
    !same_hosts(&app_hosts(line), &record.hosts) || suspended == record.active
}

impl Adapter {
    /// The start pass, then the tick on its own task. Returns the line `main` prints when the start pass is done.
    /// The tick holds only a weak reference, so it ends with the adapter.
    pub async fn start_reconciler(self: &Arc<Self>) -> Value {
        let mut attempts = 0;
        let outcome = loop {
            attempts += 1;
            match self.reconcile(Pass::Start).await {
                Err(e) if unavailable(&e) && attempts < START_ATTEMPTS => tokio::time::sleep(START_RETRY).await,
                other => break other,
            }
        };
        self.prune_all_secrets().await;
        if self.config.reconcile_ms > 0 {
            let weak = Arc::downgrade(self);
            let every = Duration::from_millis(self.config.reconcile_ms);
            tokio::spawn(async move {
                let mut timer = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
                timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    timer.tick().await;
                    let Some(adapter) = weak.upgrade() else { return };
                    if let Err(e) = adapter.reconcile(Pass::Tick).await {
                        if !unavailable(&e) {
                            eprintln!("adapter: reconcile tick: {}", error_text(&e));
                        }
                    }
                }
            });
        }
        match outcome {
            Ok(report) => report.start_line(),
            Err(e) => {
                eprintln!("adapter: reconcile start: {}", error_text(&e));
                json!({ "agent": "reconciled", "checked": 0, "applied": 0, "failed": 0, "orphans": 0, "error": error_text(&e) })
            }
        }
    }

    /// One pass. An agent that has never stored a record has nothing to reconcile and sends nothing.
    pub(crate) async fn reconcile(&self, pass: Pass) -> Result<Report> {
        let _one_at_a_time = self.agent.pass.lock().await;
        let Some(store) = self.agent.existing_store()? else { return Ok(Report::default()) };
        // The snapshot first: it comes from the records alone, so it is right even while sproutd is unreachable.
        self.sync_edge(store);
        let rows = store.rows()?;
        let apps = parse_list(&self.admin.command(&["list"]).await?);
        let lines: HashMap<&str, &Value> = apps.iter().filter_map(|a| str_of(a, "id").map(|id| (id, a))).collect();
        let known: HashSet<&str> = rows.iter().map(|r| r.app_id.as_str()).collect();
        let mut report =
            Report { orphans: lines.keys().filter(|id| !known.contains(*id)).map(|id| id.to_string()).collect(), ..Report::default() };
        report.orphans.sort();
        let time = now();
        for row in &rows {
            let id = row.app_id.as_str();
            if row.deleted {
                if pass.full() && lines.contains_key(id) {
                    match self.remove_tombstoned(store, id).await {
                        Ok(true) => report.removed.push(id.to_string()),
                        Ok(false) => {}
                        Err(e) => report.failed.push((id.to_string(), self.pass_failure(pass, id, &e))),
                    }
                }
                continue;
            }
            report.checked += 1;
            let due = match self.due(pass, row, lines.get(id).copied(), &time).await {
                Ok(due) => due,
                Err(e) => {
                    report.failed.push((id.to_string(), self.pass_failure(pass, id, &e)));
                    continue;
                }
            };
            if !due {
                continue;
            }
            match self.apply_stored(store, row).await {
                Ok(true) => report.applied.push(id.to_string()),
                Ok(false) => {}
                Err(e) => report.failed.push((id.to_string(), self.pass_failure(pass, id, &e))),
            }
        }
        self.sync_edge(store);
        self.prune_assets(store);
        Ok(report)
    }

    fn pass_failure(&self, pass: Pass, id: &str, error: &Error) -> String {
        let text = error_text(error);
        eprintln!("adapter: reconcile {} {id}: {text}", pass.label());
        text
    }

    /// Whether a live row needs an apply. Not applied yet, or failed: the tick waits for the backoff, a full pass (start,
    /// POST) does not. Applied: when sproutd's `list` line differs, or (full pass only) its active version does.
    async fn due(&self, pass: Pass, row: &Row, line: Option<&Value>, time: &str) -> Result<bool> {
        let Some(record) = row.app_record()? else { return Ok(false) };
        if !row.is_applied() {
            return Ok(pass.full() || row.retry_due(time));
        }
        if list_differs(&record, line) {
            return Ok(true);
        }
        if !pass.full() {
            return Ok(false);
        }
        let versions = self.versions_of(&row.app_id).await?;
        // The module this host runs is the variant for its ABI when the record has one (plan 002b), so a swap does not make every app due.
        let host_abi = self.host_abi().await?;
        let want = record.module_for(host_abi.as_deref()).map(|m| m.vid.as_str());
        let Some(vid) = want else { return Ok(false) };
        let secrets_path = self.open_secrets(&record)?.map(|t| njoin(&[&self.secrets_dir(&row.app_id), &secrets::file_name(&t)]));
        // The record's module serves, but with other secrets than the record's (a secret set or deleted, the old ones brought back by a rollback or a failed
        // apply): the secrets file is part of the version, so the app is behind. Compared the way `apply_record` compares, by the content-addressed path.
        if let Some(active) = active_of(&versions).filter(|v| str_of(v, "id") == Some(vid)) {
            return Ok(!same_secrets(active, &secrets_path));
        }
        // sproutd rolled this module back after it failed its probation (design 023): the app stays on the version before it. Without
        // this a full pass would find the app "behind" and deploy the failing module again.
        if let Some(at) = rolled_back_at(&versions, vid, &secrets_path) {
            eprintln!("adapter: reconcile {}: module {vid} was rolled back by sproutd (at {at}); not applied again", row.app_id);
            return Ok(false);
        }
        Ok(true)
    }

    /// Apply a stored row under the app's lock. A `PUT` that landed since the pass read the row has already applied it,
    /// so a row that changed and is now applied is left alone. Returns whether an apply ran and succeeded.
    async fn apply_stored(&self, store: &Store, seen: &Row) -> Result<bool> {
        let id = seen.app_id.as_str();
        self.serialized(id, async {
            let Some(row) = store.get(id)? else { return Ok(false) };
            let moved = row.record_generation != seen.record_generation || row.applied_at != seen.applied_at || row.state != seen.state;
            if row.deleted || (moved && row.is_applied()) {
                return Ok(false);
            }
            let Some(record) = row.app_record()? else { return Ok(false) };
            let applied = match self.open_secrets(&record) {
                Ok(secrets) => self.apply_record(store, &record, secrets.as_deref(), false, false).await,
                Err(e) => Err(e),
            };
            match applied {
                Ok(_) => Ok(true),
                Err(error) => {
                    store.mark_failed(id, &error_text(&error))?;
                    Err(error)
                }
            }
        })
        .await
    }

    /// `remove` an app whose row is a tombstone but which sproutd still has.
    async fn remove_tombstoned(&self, store: &Store, id: &str) -> Result<bool> {
        self.serialized(id, async {
            if !store.get(id)?.is_some_and(|r| r.deleted) || self.app_line(id).await?.is_none() {
                return Ok(false);
            }
            self.admin.ok(&["remove", id]).await?;
            self.remove_app_files(id)?;
            Ok(true)
        })
        .await
    }
}
