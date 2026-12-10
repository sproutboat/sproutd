//! The apply pipeline (AGENT.md section 3): make sproutd match one record, through the adapter's own admin sequences
//! (`activate`, `limit_args`/`apply_limits`, `apply_hosts`, `after_activation`, `prune_secrets`).

use super::error_text;
use crate::claims;
use crate::error::{Error, Result};
use crate::record::AppRecord;
use crate::store::Store;
use crate::util::njoin;
use crate::{active_of, app_hosts, rolled_back_at, same_secrets, secrets, split_running, str_of, Adapter};
use serde_json::{Map, Value};

pub(crate) struct Applied {
    /// The app did not exist in sproutd before this apply.
    pub created: bool,
    /// The record steps that sent something: `deploy`, `limits`, `rate`, `services`, `hosts`, `suspend`, `resume`.
    pub actions: Vec<&'static str>,
    /// The record's module was not deployed because sproutd rolled that same module back after it failed its probation (design 023):
    /// the app keeps running the version before it, and the rest of the record was applied.
    pub rolled_back: Option<u64>,
}

/// What step 1 learned about the app before anything changed.
struct Before {
    created: bool,
    /// `limits <id>` as reported; None for an app that did not exist (so every managed limit is sent).
    limits: Option<Vec<(String, f64)>>,
    hosts: Vec<String>,
    suspended: bool,
}

/// The `rate` arguments a record asks for: `N` or `N BURST`; None when the rate is not managed.
fn wanted_rate(record: &AppRecord) -> Option<String> {
    let rps = record.limits.rate_rps?;
    Some(match record.limits.rate_burst {
        Some(burst) => format!("{rps} {burst}"),
        None => rps.to_string(),
    })
}

/// The `services` argument a record asks for: `BINDING=APP,BINDING=APP` in name order, `-` for none. sproutd keeps the map
/// and looks the callee up when a call is made, so a callee that is not deployed yet is no reason to wait.
pub(crate) fn wanted_services(services: &std::collections::BTreeMap<String, String>) -> String {
    if services.is_empty() {
        return "-".into();
    }
    services.iter().map(|(binding, callee)| format!("{binding}={callee}")).collect::<Vec<_>>().join(",")
}

/// The `services` argument of the record this agent last applied; None when there is none (or it cannot be read).
fn applied_services(applied_record: Option<&str>) -> Option<String> {
    let value: Value = serde_json::from_str(applied_record?).ok()?;
    let map = value.get("services")?.as_object()?;
    let services = map.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect();
    Some(wanted_services(&services))
}

/// Whether two host lists hold the same set.
pub(crate) fn same_hosts(a: &[String], b: &[String]) -> bool {
    a.len() == b.len() && a.iter().all(|h| b.contains(h))
}

/// Whether the flag redeploy may run on these versions: the record's module (these secrets) is the one serving, sproutd has not marked it rolled back, and no
/// split runs.
fn may_redeploy_for_flag(versions: &[Value], vid: &str, secrets: &Option<String>) -> bool {
    active_of(versions).is_some_and(|a| str_of(a, "id") == Some(vid) && same_secrets(a, secrets))
        && rolled_back_at(versions, vid, secrets).is_none()
        && !split_running(versions)
}

impl Adapter {
    /// Apply `record` (already stored as desired) with its rendered secrets file text. Runs under the app's lock.
    /// A failure after step 2 activated a new version restores the previous one through `after_activation`.
    /// `sync` rewrites the edge snapshot at the end; a reconcile pass passes false and syncs once itself.
    /// `push`: this apply answers a record push (the PUT), the only apply that may redeploy the same module to set the copies flag; a reconcile pass passes false.
    pub(crate) async fn apply_record(
        &self,
        store: &Store,
        record: &AppRecord,
        secrets_text: Option<&str>,
        sync: bool,
        push: bool,
    ) -> Result<Applied> {
        let id = record.app_id.as_str();
        // The module this host runs (plan 002b): the record's variant for the ABI the daemon runs, else its primary. None: the record holds nothing
        // for this generation (the app waits for a rebuild): nothing is deployed, the rest of the record is still applied to an app that exists.
        let host_abi = self.host_abi().await?;
        let module = record.module_for(host_abi.as_deref());
        let (vid, module_sha) = match module {
            Some(m) => (m.vid.as_str(), Some(m.sha256.as_str())),
            None => ("", None),
        };

        // 1. Status.
        let app = self.app_line(id).await?;
        if module.is_none() && app.is_none() {
            return Err(Error::reason(
                409,
                &format!(
                    "the record has no module for this host's runtime generation ({}): the app waits for a rebuild",
                    host_abi.as_deref().unwrap_or("unknown")
                ),
                "module-abi",
            ));
        }
        let (versions, limits) = match app {
            Some(_) => (self.versions_of(id).await?, Some(self.current_limits(id).await?)),
            None => (Vec::new(), None),
        };
        let before = Before {
            created: app.is_none(),
            limits,
            hosts: app.as_ref().map(app_hosts).unwrap_or_default(),
            suspended: app.as_ref().and_then(|a| str_of(a, "state")) == Some("suspended"),
        };
        let previous: Option<Value> = active_of(&versions).cloned();

        // 2. Module and secrets.
        let wanted_secrets = secrets_text.map(|t| njoin(&[&self.secrets_dir(id), &secrets::file_name(t)]));
        let deploy = match (&previous, module_sha) {
            (_, None) => false,
            (None, _) => true,
            (Some(active), _) => str_of(active, "id") != Some(vid) || !same_secrets(active, &wanted_secrets),
        };
        // A module sproutd rolled back is not deployed again, whatever the record says: a reconcile pass that found the app on the
        // earlier version would otherwise put the failing one back. A new record generation with other secrets is another version.
        // Not when the module already serves and only the secrets differ: that is a secret set or deleted, and a mark on its entry is older than this record (a daemon from before
        // secrets-only deploys stopped being put on probation rolled such a version back to the OLD secrets, which brought a deleted secret back and kept it).
        let secrets_only = previous.as_ref().is_some_and(|active| str_of(active, "id") == Some(vid));
        let rolled_back =
            if deploy && !secrets_only { module_sha.and_then(|_| rolled_back_at(&versions, vid, &wanted_secrets)) } else { None };
        let deploy = deploy && rolled_back.is_none();
        let mut actions = Vec::new();
        // Design 048: the version this record deploys may have process copies unless it declares a Durable Object or the operator switched copies off.
        let copies = Self::wanted_copies(record);
        // The module and secrets are already the running ones (a same-commit Retry, a record change that did not touch the module) but the running version lacks the
        // flag the record wants: only a deploy sets it, so deploy the same module again, once (after it the flag reads yes and this is false). Not for an app that is
        // not on the record's module (a rollback, a probation rollback), and not for an app that is (or is being made) inactive. Not while a split runs: a
        // `deploy` ends the split before the new worker is accepted, and a refused one does not bring it back; the redeploy waits for a later apply.
        let unchanged = push
            && !deploy
            && module_sha.is_some()
            && record.active
            && !before.suspended
            && may_redeploy_for_flag(&versions, vid, &wanted_secrets);
        // The probe is a convenience: a failed read skips only this step (the flag is asked again at the next apply), the rest of the record still applies.
        let mut flag_missing = unchanged
            && copies
            && match self.copies_flag_missing(id).await {
                Ok(missing) => missing,
                Err(e) => {
                    eprintln!("adapter: apply {id}: copies probe: {}", error_text(&e));
                    false
                }
            };
        // The versions above were read before the probe: sproutd may have rolled the module back by itself since (its probation trip deploys the earlier version at no, which
        // is what made the probe say no) or an operator may have started a split. Read them again right before the deploy and go on only if the record's module is still the
        // unmarked one serving alone. What is left is the round trip of this one read; the daemon does not refuse a deploy of a marked module, so it cannot be closed here.
        if flag_missing {
            flag_missing = match self.versions_of(id).await {
                Ok(fresh) => may_redeploy_for_flag(&fresh, vid, &wanted_secrets),
                Err(e) => {
                    eprintln!("adapter: apply {id}: versions before the copies-on deploy: {}", error_text(&e));
                    false
                }
            };
        }
        let deploy = deploy || flag_missing;
        if deploy {
            let secrets_path = self.write_secrets(id, secrets_text)?;
            self.activate(id, &self.agent.modules.path(module_sha.expect("deploy implies a module")), vid, &secrets_path, copies).await?;
            actions.push(if flag_missing { "copies-on" } else { "deploy" });
        }

        // 3 to 6.
        let mut step = "limits";
        if let Err(error) = self.converge(store, record, &before, deploy, copies, &mut actions, &mut step).await {
            // The same module again with the flag (`copies-on`) leaves nothing to restore: the version is the one that ran before and the record wants the flag, so a
            // later failure is reported as itself (the flag stays on; the retry reads it and goes on to the failed step).
            if deploy && !flag_missing {
                return Err(self.after_activation(id, vid, &wanted_secrets, &previous, step, error).await);
            }
            return Err(error);
        }

        // 7. Commit, then the prunes (best effort: sproutd already matches, a leftover file goes next time).
        store.mark_applied(id, record.record_generation)?;
        if deploy {
            if let Err(e) = self.prune_secrets(id).await {
                eprintln!("adapter: apply {id}: prune secrets: {}", error_text(&e));
            }
        }
        self.prune_modules(store);
        // The modules for other generations ride the record: store them beside the live version for the daemon of that ABI (best effort).
        self.stage_after_apply(record, host_abi.as_deref()).await;
        if sync {
            self.sync_edge(store);
        }
        Ok(Applied { created: before.created, actions, rolled_back })
    }

    /// Steps 3 to 6: limits, rate, services, hosts, active. `step` is left at the one that was running when it returns.
    #[allow(clippy::too_many_arguments)]
    async fn converge(
        &self,
        store: &Store,
        record: &AppRecord,
        before: &Before,
        deployed: bool,
        copies: bool,
        actions: &mut Vec<&'static str>,
        step: &mut &'static str,
    ) -> Result<()> {
        let id = record.app_id.as_str();
        let l = &record.limits;

        // `step` names the step that is running, for `after_activation`.
        // 3. Limits: the managed keys sproutd does not already report, as one line (validated by the adapter's own rules).
        let managed = [
            ("memoryMb", "memory-mb", l.memory_mb),
            ("cpuMs", "cpu-ms", l.cpu_ms),
            ("wallMs", "wall-ms", l.wall_ms),
            ("storageMb", "storage-mb", l.storage_mb),
        ];
        let mut want = Map::new();
        for (key, name, value) in managed {
            let Some(value) = value else { continue };
            let have = before.limits.as_ref().and_then(|ls| ls.iter().find(|(n, _)| n == name)).map(|(_, v)| *v);
            if have != Some(value as f64) {
                want.insert(key.into(), value.into());
            }
        }
        if !want.is_empty() {
            self.apply_limits(id, &Self::limit_args(&Value::Object(want))?).await?;
            actions.push("limits");
            // As the adapter's deploy does: a new app's first worker started with the defaults; restart it.
            if before.created {
                self.admin.ok(&["suspend", id]).await?;
                self.admin.ok(&["resume", id]).await?;
            }
        }

        // 3b. Copies (design 048): a record that says no (a Durable Object binding, or the operator's `limits.copies = 0`) switches off what the running version may
        // still have. A deploy in this apply already started at no, and a new app has no earlier version, so only an app that kept its module is asked.
        *step = "copies";
        if !copies && !deployed && !before.created && self.copies_off(id).await? {
            actions.push("copies");
        }

        *step = "rate";
        // 4. Rate: sproutd cannot report it, so the last one this agent sent decides.
        let wanted = wanted_rate(record);
        let sent = store.get(id)?.and_then(|r| r.applied_rate);
        let line = match &wanted {
            Some(rate) if before.created || sent.as_deref() != Some(rate) => Some(rate.clone()),
            None if sent.is_some() && !before.created => Some("0".to_string()),
            _ => None,
        };
        if let Some(rate) = line {
            let mut args = vec!["rate", id];
            args.extend(rate.split(' '));
            self.admin.ok(&args).await?;
            actions.push("rate");
        }
        if sent != wanted {
            store.set_applied_rate(id, wanted.as_deref())?;
        }

        // 4b. Services: sproutd can report them, but a `services` read on every apply would be traffic for nothing, so the
        // record this agent last applied stands in (like `applied_rate`). A new app has none; sproutd keeps what it was
        // sent, so only a change is sent.
        *step = "services";
        let want = wanted_services(&record.services);
        let have = if before.created {
            "-".to_string()
        } else {
            applied_services(store.get(id)?.and_then(|r| r.applied_record).as_deref()).unwrap_or_else(|| "-".to_string())
        };
        if want != have {
            self.admin.ok(&["services", id, &want]).await?;
            actions.push("services");
        }

        // 5. Hosts. A key this app adds is refused when another owner's app already routes the bare host or a prefix of it
        // (sproutd's own check is for the identical key only, and its lookup takes the longest prefix).
        *step = "hosts";
        if !same_hosts(&before.hosts, &record.hosts) {
            let added: Vec<String> = record.hosts.iter().filter(|h| !before.hosts.contains(h)).cloned().collect();
            if let Some(key) = claims::foreign_cover(&store.rows()?, id, &record.owner, &added) {
                return Err(Error::http(409, format!("{key}: host owned by another account")));
            }
            self.apply_hosts(id, &before.hosts, &record.hosts).await?;
            actions.push("hosts");
        }

        // 6. Active.
        *step = "active";
        if !record.active && !before.suspended {
            self.admin.ok(&["suspend", id]).await?;
            actions.push("suspend");
        } else if record.active && before.suspended {
            self.admin.ok(&["resume", id]).await?;
            actions.push("resume");
        }
        Ok(())
    }
}
