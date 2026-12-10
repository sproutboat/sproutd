//! The host agent's record verbs (AGENT.md) against the fake admin socket: apply order, fencing, failure and rollback,
//! tombstones, the snapshot, and the reconcile passes (start, POST, tick) across an adapter restart.

mod common;
use common::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sproutd_api::seal;
use std::time::Duration;

const OWNER: &str = "acct_7f3a";

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// A minimal valid record for `owner/project` at `generation`, placed on this host, running `module`.
fn record(owner: &str, project: &str, generation: u64, module: &[u8]) -> Value {
    let digest = sha(module);
    json!({
        "schema": 1, "app_id": app_id(owner, project), "owner": owner, "project": project,
        "record_generation": generation, "active": true, "runtime_generation": null,
        "module": { "sha256": digest, "vid": &digest[..16], "ref": null },
        "hosts": [], "bindings": [], "services": {}, "crons": [], "queue_consumers": [], "limits": {},
        "secrets": null, "egress_policy_ref": null,
        "placement": { "host_id": HOST_ID, "generation": 0, "region": "fsn1" }
    })
}

impl Harness {
    async fn put_module(&self, module: &[u8]) -> Reply {
        let path = format!("/v1/modules/{}", sha(module));
        self.send(Req { body: module.to_vec(), ..req("PUT", &path) }).await
    }

    async fn put_record(&self, record: &Value) -> Reply {
        let path = format!("/v1/apps/{}", record["app_id"].as_str().unwrap());
        self.send(req("PUT", &path).json(record.clone())).await
    }

    async fn get_app(&self, id: &str) -> Reply {
        self.send(req("GET", &format!("/v1/apps/{id}"))).await
    }

    async fn public_key(&self) -> [u8; 32] {
        let snapshot = self.send(req("GET", "/v1/snapshot")).await.json();
        let hex = snapshot["secrets_public_key"].as_str().unwrap().to_string();
        let bytes: Vec<u8> = (0..32).map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap()).collect();
        bytes.try_into().unwrap()
    }

    fn app<T>(&self, id: &str, f: impl FnOnce(&FakeApp) -> T) -> T {
        f(&self.fake.lock().unwrap().apps[id])
    }
}

fn limit(app: &FakeApp, key: &str) -> Option<i64> {
    app.limits.iter().find(|(k, _)| k == key).map(|(_, v)| *v)
}

#[tokio::test]
async fn a_record_creates_the_app_end_to_end_and_the_same_record_again_sends_nothing() {
    let (h, line) = start_agent(0).await;
    assert_eq!(line, json!({"agent":"reconciled","checked":0,"applied":0,"failed":0,"orphans":0}));
    assert!(h.seen().is_empty(), "an unused agent sends nothing at start");
    assert!(!h.path("adapter/records.sqlite").exists() && !h.path("adapter/agent").exists() && !h.path("adapter/modules").exists());

    let module = elf("blog-1");
    let stored = h.put_module(&module).await;
    assert_eq!((stored.status, stored.json()), (200, json!({"sha256": sha(&module), "vid": sha16(&module), "stored": true})));
    assert_eq!(h.put_module(&module).await.json()["stored"], false);

    let id = app_id(OWNER, "blog");
    let mut r = record(OWNER, "blog", 1, &module);
    r["limits"] = json!({"memory_mb": 128, "wall_ms": 30000, "cpu_ms": null, "rate_rps": 50, "rate_burst": 100});
    r["hosts"] = json!(["blog.example.com", "www.blog.example.com"]);
    r["secrets"] = json!({"sealed": seal::seal(&h.public_key().await, &id, br#"{"TOKEN":"s3cret","A":"b"}"#)});
    h.clear_seen();
    let res = h.put_record(&r).await;
    assert_eq!(res.status, 200, "{}", res.json());
    assert_eq!(
        String::from_utf8(res.body).unwrap(),
        format!(
            r#"{{"id":"{id}","record_generation":1,"state":"applied","vid":"{}","created":true,"actions":["deploy","limits","rate","hosts"]}}"#,
            sha16(&module)
        )
    );

    let secrets = h.app(&id, |a| a.active.1.clone()).expect("deployed with a secrets file");
    assert_eq!(std::fs::read_to_string(&secrets).unwrap(), "#sproutd-secrets-v2\nA=b\nTOKEN=s3cret\n");
    let module_path = h.path(&format!("adapter/modules/{}.so", sha(&module))).to_string_lossy().into_owned();
    assert_eq!(
        h.seen(),
        [
            "list".to_string(),
            format!("deploy {id} {module_path} {secrets} copies=1"),
            format!("versions {id}"),
            format!("limits {id} memory-mb 128 wall-ms 30000"),
            format!("suspend {id}"),
            format!("resume {id}"),
            format!("rate {id} 50 100"),
            format!("host {id} blog.example.com"),
            format!("host {id} www.blog.example.com"),
            format!("versions {id}"),
        ]
    );
    h.app(&id, |a| {
        assert_eq!(a.active.0, sha16(&module));
        assert_eq!((limit(a, "memory-mb"), limit(a, "wall-ms")), (Some(128), Some(30000)));
        assert_eq!(a.rate, Some((50, 100)));
        assert_eq!(a.hosts, ["blog.example.com", "www.blog.example.com"]);
        assert!(!a.suspended);
    });

    let got = h.get_app(&id).await.json();
    assert_eq!((got["state"].clone(), got["applied_generation"].clone(), got["attempts"].clone()), (json!("applied"), json!(1), json!(0)));
    assert_eq!((got["owner"].clone(), got["project"].clone(), got["deleted"].clone()), (json!(OWNER), json!("blog"), json!(false)));
    let mut canonical = r.clone();
    canonical["limits"].as_object_mut().unwrap().remove("cpu_ms");
    canonical["assets_manifest_ref"] = Value::Null;
    canonical["module_variants"] = json!({});
    assert_eq!(
        got["record"], canonical,
        "stored in canonical form: unmanaged limits dropped, the assets key written as null, no variants as an empty object"
    );

    h.clear_seen();
    let again = h.put_record(&canonical).await;
    assert_eq!(again.json(), json!({"id": id, "record_generation": 1, "state": "applied", "unchanged": true}));
    assert!(h.seen().is_empty());
}

#[tokio::test]
async fn generations_and_placement_fence_what_may_be_applied() {
    let (h, _) = start_agent(0).await;
    let module = elf("m");
    h.put_module(&module).await;
    let id = app_id(OWNER, "blog");
    assert_eq!(h.put_record(&record(OWNER, "blog", 2, &module)).await.status, 200);
    h.clear_seen();

    let stale = h.put_record(&record(OWNER, "blog", 1, &module)).await;
    assert_eq!((stale.status, stale.json()), (409, json!({"error":"stale record","reason":"stale","current_generation":2})));
    let mut differs = record(OWNER, "blog", 2, &module);
    differs["hosts"] = json!(["x.example.com"]);
    let conflict = h.put_record(&differs).await;
    assert_eq!((conflict.status, conflict.json()), (409, json!({"error":"record differs for the same generation","reason":"conflict"})));
    let mut elsewhere = record(OWNER, "blog", 3, &module);
    elsewhere["placement"]["host_id"] = json!("app-02");
    let misplaced = h.put_record(&elsewhere).await;
    assert_eq!(
        (misplaced.status, misplaced.json()),
        (409, json!({"error":"record is placed on another host","reason":"misplaced","host_id":HOST_ID}))
    );
    assert!(h.seen().is_empty(), "a refused record sends nothing");

    // The owner moves to placement generation 5; a record still carrying 4 (from before the move) is fenced.
    let mut moved = record(OWNER, "blog", 3, &module);
    moved["placement"]["generation"] = json!(5);
    assert_eq!(h.put_record(&moved).await.status, 200);
    h.clear_seen();
    let mut old = record(OWNER, "wiki", 1, &module);
    old["placement"]["generation"] = json!(4);
    let fenced = h.put_record(&old).await;
    assert_eq!(
        (fenced.status, fenced.json()),
        (409, json!({"error":"placement generation is stale","reason":"fenced","current_generation":5}))
    );
    assert!(h.seen().is_empty());
    assert_eq!(h.get_app(&app_id(OWNER, "wiki")).await.status, 404, "nothing stored for a fenced record");
    assert_eq!(h.get_app(&id).await.json()["placement_generation"], 5);
}

#[tokio::test]
async fn invalid_records_missing_modules_and_unopenable_secrets_are_refused_before_anything_runs() {
    let (h, _) = start_agent(0).await;
    let module = elf("m");
    let id = app_id(OWNER, "blog");

    let missing = h.put_record(&record(OWNER, "blog", 1, &module)).await;
    assert_eq!(
        (missing.status, missing.json()),
        (409, json!({"error":"module is not stored","reason":"module-missing","sha256":sha(&module)}))
    );
    let mut bad = record(OWNER, "blog", 1, &module);
    bad["hosts"] = json!("blog.example.com");
    assert_eq!(h.put_record(&bad).await.json(), json!({"error":"must be an array","reason":"invalid","path":"hosts"}));
    let wrong_path = h.send(req("PUT", &format!("/v1/apps/{}", app_id(OWNER, "wiki"))).json(record(OWNER, "blog", 1, &module))).await;
    assert_eq!(wrong_path.json(), json!({"error":"does not match the path","reason":"invalid","path":"app_id"}));
    let not_json = h.send(Req { body: b"{".to_vec(), ..req("PUT", &format!("/v1/apps/{id}")) }).await;
    assert_eq!((not_json.status, not_json.json()["reason"].clone()), (400, json!("invalid")));
    assert_eq!(h.send(req("GET", "/v1/apps/not-an-app-id")).await.json(), json!({"error":"not found"}));
    assert_eq!(h.send(req("POST", &format!("/v1/apps/{id}"))).await.status, 404);

    assert!(h.seen().is_empty(), "nothing reached sproutd");
    h.put_module(&module).await;
    let key = h.public_key().await;
    h.clear_seen(); // the snapshot sends `list`
    let mut sealed_elsewhere = record(OWNER, "blog", 1, &module);
    sealed_elsewhere["secrets"] = json!({"sealed": seal::seal(&seal::public_key(&[1; 32]), &id, b"{}")});
    let undecryptable = h.put_record(&sealed_elsewhere).await;
    assert_eq!((undecryptable.status, undecryptable.json()), (422, json!({"error":"secrets cannot be decrypted","reason":"secrets"})));
    let mut other_app = record(OWNER, "blog", 1, &module);
    other_app["secrets"] = json!({"sealed": seal::seal(&key, &app_id(OWNER, "wiki"), b"{}")});
    assert_eq!(h.put_record(&other_app).await.status, 422, "a box is bound to its app id");
    let mut reserved = record(OWNER, "blog", 1, &module);
    reserved["secrets"] = json!({"sealed": seal::seal(&key, &id, br#"{"SB_X":"1"}"#)});
    let problems = h.put_record(&reserved).await;
    assert_eq!(problems.status, 422);
    assert_eq!(problems.json()["problems"][0]["name"], "SB_X");

    assert!(h.seen().is_empty(), "nothing reached sproutd");
    assert_eq!(h.get_app(&id).await.status, 404, "nothing was stored");
}

#[tokio::test]
async fn modules_are_content_addressed_and_checked() {
    let (h, _) = start_agent(0).await;
    let module = elf("m");
    let head_path = format!("/v1/modules/{}", sha(&module));
    assert_eq!(h.send(req("HEAD", &head_path)).await.status, 404);
    let not_elf = h.send(Req { body: b"#!/bin/sh".to_vec(), ..req("PUT", &format!("/v1/modules/{}", sha(b"#!/bin/sh"))) }).await;
    assert_eq!((not_elf.status, not_elf.json()), (400, json!({"error":"module is not an ELF shared object"})));
    let named = "0".repeat(64);
    let mismatch = h.send(Req { body: module.clone(), ..req("PUT", &format!("/v1/modules/{named}")) }).await;
    assert_eq!(
        (mismatch.status, mismatch.json()),
        (400, json!({"error": format!("module is {}, caller named {named}", sha(&module)), "reason": "digest-mismatch"}))
    );
    assert_eq!(h.send(req("PUT", "/v1/modules/ABC")).await.status, 404);
    h.put_module(&module).await;
    let found = h.send(req("HEAD", &head_path)).await;
    assert_eq!((found.status, found.body.len()), (200, 0));
    assert_eq!(h.send(req("GET", &format!("/v1/modules/{}", sha(&module)))).await.status, 404, "nothing reads modules back");
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::metadata(h.path(&format!("adapter/modules/{}.so", sha(&module)))).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o644);
}

#[tokio::test]
async fn active_false_suspends_and_active_true_resumes() {
    let (h, _) = start_agent(0).await;
    let module = elf("m");
    h.put_module(&module).await;
    let id = app_id(OWNER, "blog");
    h.put_record(&record(OWNER, "blog", 1, &module)).await;
    let mut off = record(OWNER, "blog", 2, &module);
    off["active"] = json!(false);
    h.clear_seen();
    assert_eq!(h.put_record(&off).await.json()["actions"], json!(["suspend"]));
    assert_eq!(h.seen(), ["list".to_string(), format!("versions {id}"), format!("limits {id}"), format!("suspend {id}")]);
    assert!(h.app(&id, |a| a.suspended));
    let mut on = record(OWNER, "blog", 3, &module);
    on["active"] = json!(true);
    h.clear_seen();
    assert_eq!(h.put_record(&on).await.json()["actions"], json!(["resume"]));
    assert_eq!(h.seen().last().unwrap(), &format!("resume {id}"));
    assert!(!h.app(&id, |a| a.suspended));
}

#[tokio::test]
async fn services_are_sent_when_they_change_and_cleared_when_dropped() {
    let (h, _) = start_agent(0).await;
    let module = elf("svc");
    h.put_module(&module).await;
    let id = app_id(OWNER, "blog");
    let quote = app_id(OWNER, "quote-service");
    let with_peer = |generation: u64, services: Value| {
        let mut r = record(OWNER, "blog", generation, &module);
        r["bindings"] = json!([{"name": "PEER", "kind": "service", "resource_id": null, "config": {}}]);
        r["services"] = services;
        r
    };

    // A new app: the map goes out once the app exists, before hosts, and the callee need not exist yet.
    h.clear_seen();
    let first = h.put_record(&with_peer(1, json!({"PEER": &quote}))).await;
    assert_eq!(first.json()["actions"], json!(["deploy", "services"]));
    assert!(h.seen().contains(&format!("services {id} PEER={quote}")));
    assert_eq!(h.app(&id, |a| a.services.clone()), format!("PEER={quote}"));

    // The same map again, in a newer generation: nothing is sent.
    h.clear_seen();
    let same = h.put_record(&with_peer(2, json!({"PEER": &quote}))).await;
    assert_eq!(same.json()["actions"], json!([]));
    assert!(!h.seen().iter().any(|l| l.starts_with("services")));

    // Another callee replaces it; dropping the binding clears it.
    let other = app_id(OWNER, "other");
    h.clear_seen();
    assert_eq!(h.put_record(&with_peer(3, json!({"PEER": &other}))).await.json()["actions"], json!(["services"]));
    assert_eq!(h.app(&id, |a| a.services.clone()), format!("PEER={other}"));
    let mut bare = record(OWNER, "blog", 4, &module);
    bare["services"] = json!({});
    h.clear_seen();
    assert_eq!(h.put_record(&bare).await.json()["actions"], json!(["services"]));
    assert_eq!(h.seen().last().unwrap(), &format!("services {id} -"));
    assert_eq!(h.app(&id, |a| a.services.clone()), "-");
}

#[tokio::test]
async fn a_hosts_failure_after_a_new_deploy_rolls_back_and_stores_the_failure() {
    let (h, _) = start_agent(0).await;
    let (a, b) = (elf("a"), elf("b"));
    h.put_module(&a).await;
    h.put_module(&b).await;
    let id = app_id(OWNER, "blog");
    assert_eq!(h.put_record(&record(OWNER, "blog", 1, &a)).await.status, 200);
    h.fake.lock().unwrap().failures.insert("host".into(), "error boom".into());
    let mut next = record(OWNER, "blog", 2, &b);
    next["hosts"] = json!(["new.example.com"]);
    h.clear_seen();
    let res = h.put_record(&next).await;
    assert_eq!(res.status, 409);
    assert_eq!(
        res.json(),
        json!({"error":"new.example.com: boom","reason":"apply-failed","state":"failed","record_generation":2,
               "activation":"rolled-back","activeVersion":sha16(&a)})
    );
    assert_eq!(h.seen().last().unwrap(), &format!("rollback {id} {}", sha16(&a)));
    assert_eq!(h.app(&id, |a| a.active.0.clone()), sha16(&a));

    let got = h.get_app(&id).await.json();
    assert_eq!(got["state"], "failed");
    assert_eq!(got["attempts"], 1);
    assert_eq!(got["error"], "new.example.com: boom");
    assert_eq!((got["record_generation"].clone(), got["applied_generation"].clone()), (json!(2), json!(1)));
    assert!(got["next_attempt_at"].is_string());
    // The same record again is reported as it stands; retries belong to the reconcile loop.
    h.clear_seen();
    assert_eq!(h.put_record(&next).await.json()["state"], "failed");
    assert!(h.seen().is_empty());
}

#[tokio::test]
async fn delete_removes_the_app_and_leaves_a_tombstone_that_fences_late_records() {
    let (h, _) = start_agent(0).await;
    let module = elf("m");
    h.put_module(&module).await;
    let id = app_id(OWNER, "blog");
    h.put_record(&record(OWNER, "blog", 3, &module)).await;
    let path = format!("/v1/apps/{id}");
    assert_eq!(h.send(req("DELETE", &path)).await.json(), json!({"error":"record_generation is required"}));
    assert_eq!(h.send(req("DELETE", &format!("{path}?record_generation=x"))).await.status, 400);
    let stale = h.send(req("DELETE", &format!("{path}?record_generation=2"))).await;
    assert_eq!((stale.status, stale.json()["reason"].clone()), (409, json!("stale")));
    let gone = h.send(req("DELETE", &format!("{path}?record_generation=4&purge=1"))).await;
    assert_eq!(gone.json(), json!({"id": id, "removed": true, "purged": true}));
    assert!(h.app_ids().is_empty());
    assert!(h.seen().contains(&format!("purge {id}")));
    let got = h.get_app(&id).await.json();
    assert_eq!((got["deleted"].clone(), got["state"].clone(), got["record_generation"].clone()), (json!(true), json!("removed"), json!(4)));
    let late = h.put_record(&record(OWNER, "blog", 3, &module)).await;
    assert_eq!((late.status, late.json()["current_generation"].clone()), (409, json!(4)));
    // A newer record brings it back.
    assert_eq!(h.put_record(&record(OWNER, "blog", 5, &module)).await.json()["created"], true);

    // An app never recorded: nothing to remove, but the tombstone still fences what is in flight.
    let wiki = app_id(OWNER, "wiki");
    let unknown = h.send(req("DELETE", &format!("/v1/apps/{wiki}?record_generation=7"))).await;
    assert_eq!(unknown.json(), json!({"id": wiki, "removed": false}));
    assert_eq!(h.get_app(&wiki).await.json()["record"], Value::Null);
    assert_eq!(h.put_record(&record(OWNER, "wiki", 6, &module)).await.json()["reason"], "stale");
}

#[tokio::test]
async fn the_snapshot_lists_records_orphans_and_the_public_key_even_with_sproutd_down() {
    let (h, _) = start_agent(0).await;
    let module = elf("m");
    h.put_module(&module).await;
    h.put_record(&record(OWNER, "blog", 1, &module)).await;
    h.deploy("bob", "wiki", &elf("w"), &[]).await;
    let snap = h.send(req("GET", "/v1/snapshot")).await.json();
    assert_eq!(snap["host_id"], HOST_ID);
    let key = snap["secrets_public_key"].as_str().unwrap();
    assert!(key.len() == 64 && key.bytes().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(
        snap["records"],
        json!([{"app_id": app_id(OWNER, "blog"), "owner": OWNER, "record_generation": 1, "applied_generation": 1, "state": "applied", "deleted": false}])
    );
    assert_eq!(snap["orphans"], json!([app_id("bob", "wiki")]));
    assert_eq!(snap["sproutd"], json!({"apps": 2}));

    std::fs::remove_file(&h.admin_socket).unwrap();
    let down = h.send(req("GET", "/v1/snapshot")).await;
    assert_eq!(down.status, 200);
    assert_eq!(down.json()["sproutd"], json!({"error": "sproutd admin socket unavailable"}));
    assert_eq!(down.json()["secrets_public_key"], key, "the key is kept");
}

#[tokio::test]
async fn a_restart_against_an_empty_sproutd_recreates_every_app_and_a_second_pass_is_a_no_op() {
    let (mut h, _) = start_agent(0).await;
    let (a, b) = (elf("a"), elf("b"));
    h.put_module(&a).await;
    h.put_module(&b).await;
    let (blog, wiki) = (app_id(OWNER, "blog"), app_id("bob", "wiki"));
    let mut r1 = record(OWNER, "blog", 1, &a);
    r1["limits"] = json!({"memory_mb": 256, "rate_rps": 10});
    r1["hosts"] = json!(["blog.example.com"]);
    r1["secrets"] = json!({"sealed": seal::seal(&h.public_key().await, &blog, br#"{"K":"v"}"#)});
    let mut r2 = record("bob", "wiki", 4, &b);
    r2["active"] = json!(false);
    r2["limits"] = json!({"cpu_ms": 5000});
    r2["hosts"] = json!(["wiki.example.com", "docs.example.com"]);
    assert_eq!(h.put_record(&r1).await.status, 200);
    assert_eq!(h.put_record(&r2).await.status, 200);

    h.wipe_sproutd();
    let line = h.restart_agent(0).await;
    assert_eq!(line, json!({"agent":"reconciled","checked":2,"applied":2,"failed":0,"orphans":0}));
    h.app(&blog, |app| {
        assert_eq!(app.active.0, sha16(&a));
        let secrets = app.active.1.clone().expect("redeployed with its secrets");
        assert_eq!(std::fs::read_to_string(secrets).unwrap(), "#sproutd-secrets-v2\nK=v\n");
        assert_eq!(limit(app, "memory-mb"), Some(256));
        assert_eq!(app.rate, Some((10, 10)));
        assert_eq!(app.hosts, ["blog.example.com"]);
        assert!(!app.suspended);
    });
    h.app(&wiki, |app| {
        assert_eq!(app.active.0, sha16(&b));
        assert_eq!(limit(app, "cpu-ms"), Some(5000));
        assert_eq!(app.hosts, ["wiki.example.com", "docs.example.com"]);
        assert!(app.suspended);
    });

    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass, json!({"checked": 2, "applied": [], "failed": [], "removed": [], "orphans": []}));
    let mut ids = [blog.clone(), wiki.clone()];
    ids.sort();
    assert_eq!(h.seen(), ["list".to_string(), format!("versions {}", ids[0]), format!("versions {}", ids[1])]);
}

#[tokio::test]
async fn the_tick_puts_back_a_host_removed_behind_the_agents_back() {
    let (h, _) = start_agent(200).await;
    let module = elf("m");
    h.put_module(&module).await;
    let id = app_id(OWNER, "blog");
    let mut r = record(OWNER, "blog", 1, &module);
    r["hosts"] = json!(["blog.example.com"]);
    h.put_record(&r).await;
    h.fake.lock().unwrap().apps.get_mut(&id).unwrap().hosts.clear();
    h.clear_seen();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while h.app(&id, |a| a.hosts.is_empty()) {
        assert!(tokio::time::Instant::now() < deadline, "the tick did not re-add the host");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let seen = h.seen();
    assert!(seen.contains(&format!("host {id} blog.example.com")), "{seen:?}");
    assert!(!seen.iter().any(|l| l.starts_with("deploy")), "only the difference is applied: {seen:?}");
}

#[tokio::test]
async fn a_restart_retries_a_record_that_failed() {
    let (mut h, _) = start_agent(0).await;
    let module = elf("m");
    h.put_module(&module).await;
    let id = app_id(OWNER, "blog");
    let mut r = record(OWNER, "blog", 1, &module);
    r["hosts"] = json!(["blog.example.com"]);
    h.fake.lock().unwrap().failures.insert("host".into(), "error boom".into());
    assert_eq!(h.put_record(&r).await.status, 409);
    assert_eq!(h.get_app(&id).await.json()["state"], "failed");
    h.fake.lock().unwrap().failures.clear();

    let line = h.restart_agent(0).await;
    assert_eq!(line, json!({"agent":"reconciled","checked":1,"applied":1,"failed":0,"orphans":0}));
    let got = h.get_app(&id).await.json();
    assert_eq!((got["state"].clone(), got["attempts"].clone(), got["error"].clone()), (json!("applied"), json!(0), Value::Null));
    assert_eq!(h.app(&id, |a| a.hosts.clone()), ["blog.example.com"]);
}

// ---- plan 002b: one module per runtime generation

const ABI_A: &str = "3b9a2392";
const ABI_B: &str = "12eb3d78";

/// A record running `old` (built for ABI_A) with `next` (built for ABI_B) beside it.
fn two_generations(old: &[u8], next: &[u8]) -> Value {
    let mut r = record(OWNER, "blog", 1, old);
    r["runtime_generation"] = json!(ABI_A);
    r["module_variants"] = json!({ ABI_B: { "sha256": sha(next), "vid": sha16(next), "ref": null } });
    r
}

#[tokio::test]
async fn a_tagged_daemon_runs_its_own_module_stages_the_next_and_a_swap_makes_no_app_due() {
    let (h, _) = start_agent(0).await;
    h.fake.lock().unwrap().abi = Some(ABI_A.into());
    let (old, next) = (elf("old-generation"), elf("next-generation"));
    h.put_module(&old).await;
    h.put_module(&next).await;
    let id = app_id(OWNER, "blog");
    let res = h.put_record(&two_generations(&old, &next)).await;
    assert_eq!(res.status, 200, "{}", res.json());
    // The live module is the primary (its ABI is the daemon's); the variant is stored beside it, tagged, and no worker runs it.
    h.app(&id, |a| {
        assert_eq!(a.active.0, sha16(&old));
        let staged = a.versions.iter().find(|v| v.id == sha16(&next)).expect("the next module is staged");
        assert_eq!(staged.abi.as_deref(), Some(ABI_B));
    });
    let dry = h.send(req("POST", "/v1/stage").json(json!({ "abi": ABI_B, "dry_run": true }))).await.json();
    assert_eq!(
        (dry["host_abi"].clone(), dry["results"].clone()),
        (json!(ABI_A), json!([{ "app_id": id, "status": "already", "module_sha256": sha(&next) }]))
    );
    let other = h.send(req("POST", "/v1/stage").json(json!({ "abi": "aaaaaaaa", "dry_run": true }))).await.json();
    assert_eq!(other["results"][0]["status"], "missing");
    assert_eq!(h.send(req("POST", "/v1/stage").json(json!({ "abi": "xyz" }))).await.status, 400);

    // The swap: another daemon, running ABI_B, activated the staged version at boot. The record is the same: nothing is due, nothing is deployed.
    h.swap_daemon(Some(ABI_B));
    h.fake.lock().unwrap().apps.get_mut(&id).unwrap().active = (sha16(&next), None);
    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([]), "{pass}");
    assert!(!h.seen().iter().any(|l| l.starts_with("deploy ")), "{:?}", h.seen());
    // And after the swap the old module is the one that is staged (the way back), once the Cloud promotes: the same record still resolves to the variant.
    let snap = h.send(req("GET", "/v1/snapshot")).await.json();
    assert_eq!(snap["sproutd"]["abi"], ABI_B);
}

#[tokio::test]
async fn a_daemon_from_before_tags_cannot_stage_and_the_agent_says_so() {
    let (h, _) = start_agent(0).await; // the fake has no abi: a daemon from before plan 002
    let (old, next) = (elf("old-generation"), elf("next-generation"));
    h.put_module(&old).await;
    h.put_module(&next).await;
    let res = h.put_record(&two_generations(&old, &next)).await;
    assert_eq!(res.status, 200, "{}", res.json());
    // It runs the primary (an unknown daemon ABI always does), and nothing was sent that it would refuse.
    assert!(!h.seen().iter().any(|l| l.contains("abi=")), "{:?}", h.seen());
    let out = h.send(req("POST", "/v1/stage").json(json!({ "abi": ABI_B, "dry_run": false }))).await.json();
    assert_eq!(out["host_abi"], Value::Null);
    assert_eq!(out["results"][0]["status"], "missing");
    assert!(out["results"][0]["detail"].as_str().unwrap().contains("native-host stage"));
    assert_eq!(out["results"][0]["module_sha256"], sha(&next), "the Cloud's host tool needs the module to stage it offline");
}

#[tokio::test]
async fn a_record_with_nothing_for_this_generation_waits_instead_of_deploying_the_wrong_module() {
    let (h, _) = start_agent(0).await;
    h.fake.lock().unwrap().abi = Some(ABI_B.into());
    let old = elf("old-generation");
    h.put_module(&old).await;
    let mut r = record(OWNER, "blog", 1, &old);
    r["runtime_generation"] = json!(ABI_A); // built for the previous generation, no variant (a waived app)
    let res = h.put_record(&r).await;
    assert_eq!(res.status, 409, "{}", res.json());
    assert!(res.json().to_string().contains("module-abi") || res.json().to_string().contains("waits for a rebuild"), "{}", res.json());
    assert!(!h.seen().iter().any(|l| l.starts_with("deploy ")), "{:?}", h.seen());
}

// Design 023: sproutd rolls a version back by itself when it fails its first requests and marks it in `versions`. The agent must not put the
// same module back: not on a PUT of a later generation of the record, and not on a full reconcile pass that finds the app "behind".
#[tokio::test]
async fn a_module_sproutd_rolled_back_is_not_deployed_again() {
    let (h, _) = start_agent(0).await;
    let (good, bad) = (elf("good"), elf("bad"));
    h.put_module(&good).await;
    h.put_module(&bad).await;
    let id = app_id(OWNER, "blog");
    assert_eq!(h.put_record(&record(OWNER, "blog", 1, &good)).await.status, 200);
    assert_eq!(h.put_record(&record(OWNER, "blog", 2, &bad)).await.status, 200);
    h.app(&id, |a| assert_eq!(a.active.0, sha16(&bad)));
    // What sproutd does after the probation trips: the earlier version serves again and the bad one is marked.
    {
        let mut fake = h.fake.lock().unwrap();
        let app = fake.apps.get_mut(&id).unwrap();
        app.active = (sha16(&good), None);
        app.versions.iter_mut().find(|v| v.id == sha16(&bad)).unwrap().rolled_back_at = Some(1_700_000_000_000);
    }
    // A later generation of the record that still names the bad module: its other changes apply, the module does not.
    h.clear_seen();
    let mut r3 = record(OWNER, "blog", 3, &bad);
    r3["limits"] = json!({"memory_mb": 128});
    r3["hosts"] = json!(["blog.example.com"]);
    let put = h.put_record(&r3).await;
    assert_eq!(put.status, 200, "{:?}", put.json());
    assert_eq!(put.json()["rolled_back"], json!({"vid": sha16(&bad), "at": 1_700_000_000_000u64}));
    let seen = h.seen();
    assert!(!seen.iter().any(|l| l.starts_with("deploy")), "the rolled-back module is not deployed: {seen:?}");
    h.app(&id, |a| {
        assert_eq!(a.active.0, sha16(&good));
        assert_eq!(a.hosts, ["blog.example.com"]);
        assert_eq!(limit(a, "memory-mb"), Some(128));
    });
    // A full pass (POST) sees the app on another version than the record's and leaves it.
    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([]), "{pass}");
    assert!(!h.seen().iter().any(|l| l.starts_with("deploy")), "{:?}", h.seen());
    h.app(&id, |a| assert_eq!(a.active.0, sha16(&good)));
    // Once the mark is gone (the module was deployed by hand, which clears it) the same pass puts the record's module back.
    h.fake.lock().unwrap().apps.get_mut(&id).unwrap().versions.iter_mut().find(|v| v.id == sha16(&bad)).unwrap().rolled_back_at = None;
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([id.clone()]), "{pass}");
    h.app(&id, |a| assert_eq!(a.active.0, sha16(&bad)));
}

// A secret deleted through the Cloud is a record with other secrets and the same module. Before this fix the failing probation of the secret-less version rolled
// the app back to the old secrets (the deleted value served again) and the mark kept the agent from ever deploying the secret-less version. The daemon no longer
// puts a secrets-only deploy on probation, but a mark it wrote before still stands, and the agent must see a secrets-only mismatch as work to do.
async fn with_secret(h: &Harness, mut r: Value, text: &str) -> Value {
    let id = r["app_id"].as_str().unwrap().to_string();
    r["secrets"] = json!({ "sealed": seal::seal(&h.public_key().await, &id, text.as_bytes()) });
    r
}

/// The state the old behaviour left behind: the module serves with the OLD secrets and its secret-less entry is marked rolled back.
async fn stuck_on_old_secrets(h: &Harness, id: &str, module: &[u8]) -> Option<String> {
    let mut fake = h.fake.lock().unwrap();
    let app = fake.apps.get_mut(id).unwrap();
    let old = app.versions.iter().find(|v| v.id == sha16(module) && v.secrets.is_some()).and_then(|v| v.secrets.clone());
    app.active = (sha16(module), old.clone());
    app.versions.iter_mut().find(|v| v.id == sha16(module) && v.secrets.is_none()).unwrap().rolled_back_at = Some(1_700_000_000_000);
    old
}

#[tokio::test]
async fn a_secrets_only_record_replaces_the_old_secrets_even_when_the_daemon_marked_the_secretless_version_rolled_back() {
    let (h, _) = start_agent(0).await;
    let id = app_id(OWNER, "blog");
    let m1 = elf("blog-1");
    h.put_module(&m1).await;
    let r1 = with_secret(&h, record(OWNER, "blog", 1, &m1), r#"{"A":"b"}"#).await;
    assert_eq!(h.put_record(&r1).await.status, 200);
    // The secret is deleted: the same module, no secrets.
    let r2 = record(OWNER, "blog", 2, &m1);
    assert_eq!(h.put_record(&r2).await.status, 200);
    h.app(&id, |a| assert_eq!(a.active.1, None, "the secret-less version serves"));
    // What the daemon used to do when the app threw on the missing secret: back to the old secrets, the secret-less entry marked.
    let old = stuck_on_old_secrets(&h, &id, &m1).await;
    assert!(old.is_some());
    // The next record generation (or a retry) must not leave the deleted secret serving.
    h.clear_seen();
    let put = h.put_record(&record(OWNER, "blog", 3, &m1)).await;
    assert_eq!(put.status, 200, "{:?}", put.json());
    assert!(put.json().get("rolled_back").is_none_or(|v| v.is_null()), "a secrets-only change is no rolled-back module: {}", put.json());
    assert!(deploy_lines(&h).len() == 1, "{:?}", deploy_lines(&h));
    h.app(&id, |a| assert_eq!(a.active.1, None, "the deleted secret is not served"));
}

#[tokio::test]
async fn a_full_reconcile_pass_notices_that_the_serving_version_has_other_secrets_than_the_record() {
    let (h, _) = start_agent(0).await;
    let id = app_id(OWNER, "blog");
    let m1 = elf("blog-1");
    h.put_module(&m1).await;
    let r1 = with_secret(&h, record(OWNER, "blog", 1, &m1), r#"{"A":"b"}"#).await;
    assert_eq!(h.put_record(&r1).await.status, 200);
    assert_eq!(h.put_record(&record(OWNER, "blog", 2, &m1)).await.status, 200);
    // The record says no secrets but the daemon serves the old ones (a rollback by hand, or a daemon from before this fix).
    let old = {
        let mut fake = h.fake.lock().unwrap();
        let app = fake.apps.get_mut(&id).unwrap();
        let old = app.versions.iter().find(|v| v.secrets.is_some()).and_then(|v| v.secrets.clone());
        app.active = (sha16(&m1), old.clone());
        old
    };
    assert!(old.is_some());
    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([id.clone()]), "{pass}");
    h.app(&id, |a| assert_eq!(a.active.1, None));
    // Settled: another pass has nothing to do (no deploy loop).
    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([]), "{pass}");
    assert!(deploy_lines(&h).is_empty(), "{:?}", deploy_lines(&h));
}

// The same pass-settles check with secrets on both sides (Some == Some): the record's secrets differ from the serving ones, one full pass deploys them, and the next
// has nothing to do. (The test above is the Some -> None case, a deleted secret.)
#[tokio::test]
async fn a_full_reconcile_pass_settles_when_the_record_and_the_serving_version_both_have_secrets() {
    let (h, _) = start_agent(0).await;
    let id = app_id(OWNER, "blog");
    let m1 = elf("blog-1");
    h.put_module(&m1).await;
    assert_eq!(h.put_record(&with_secret(&h, record(OWNER, "blog", 1, &m1), r#"{"A":"one"}"#).await).await.status, 200);
    assert_eq!(h.put_record(&with_secret(&h, record(OWNER, "blog", 2, &m1), r#"{"A":"two"}"#).await).await.status, 200);
    let new = h.app(&id, |a| a.active.1.clone());
    assert!(new.is_some());
    // The daemon serves the first secrets again (a rollback by hand): both the record and the serving version have secrets, and they differ.
    let old = {
        let mut fake = h.fake.lock().unwrap();
        let app = fake.apps.get_mut(&id).unwrap();
        let old = app.versions.iter().find(|v| v.secrets.is_some() && v.secrets != new).and_then(|v| v.secrets.clone());
        app.active = (sha16(&m1), old.clone());
        old
    };
    assert!(old.is_some() && old != new);
    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([id.clone()]), "{pass}");
    h.app(&id, |a| assert_eq!(a.active.1, new, "the record's secrets serve"));
    assert_eq!(deploy_lines(&h).len(), 1, "{:?}", deploy_lines(&h));
    // Settled: a second full pass is a no-op, however many secrets the record has.
    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([]), "{pass}");
    assert!(deploy_lines(&h).is_empty(), "{:?}", deploy_lines(&h));
    assert!(!h.seen().iter().any(|l| l.starts_with("rollback")), "{:?}", h.seen());
}

fn secret_files(h: &Harness, id: &str) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(h.path("adapter/secrets").join(id))
        .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    names.sort();
    names
}

fn secrets_file_of(h: &Harness, id: &str) -> String {
    h.app(id, |a| a.active.1.clone()).and_then(|p| p.rsplit('/').next().map(String::from)).unwrap()
}

// A secrets-only change whose later step fails: the new secrets stay. Restoring the old ones would bring a deleted secret back on every attempt, and the retry would
// deploy the secret-less version again.
#[tokio::test]
async fn a_secrets_only_change_whose_later_step_fails_keeps_the_new_secrets_and_the_retry_only_repeats_the_step() {
    let (h, _) = start_agent(0).await;
    let id = app_id(OWNER, "blog");
    let m1 = elf("blog-1");
    h.put_module(&m1).await;
    assert_eq!(h.put_record(&with_secret(&h, record(OWNER, "blog", 1, &m1), r#"{"A":"b"}"#).await).await.status, 200);
    // The secret is deleted in the same record that adds a host, and the hosts step fails (a `limits` failure would also fail the status read before the deploy).
    let mut r2 = record(OWNER, "blog", 2, &m1);
    r2["hosts"] = json!(["blog.example.com"]);
    h.fake.lock().unwrap().failures.insert("host".into(), "error boom".into());
    h.clear_seen();
    let put = h.put_record(&r2).await;
    assert_eq!(put.status, 409, "{:?}", put.json());
    assert_eq!(put.json()["activation"], "deployed", "{}", put.json());
    assert_eq!(put.json()["failedStep"], "hosts", "{}", put.json());
    assert_eq!(put.json()["activeVersion"], sha16(&m1));
    assert!(put.json().get("rollback").is_none(), "{}", put.json());
    h.app(&id, |a| assert_eq!(a.active.1, None, "the deleted secret does not come back"));
    assert_eq!(deploy_lines(&h).len(), 1, "no restore deploy: {:?}", deploy_lines(&h));
    assert!(!h.seen().iter().any(|l| l.starts_with("rollback")), "{:?}", h.seen());
    assert!(secret_files(&h, &id).is_empty(), "the old secrets file is wiped even though the apply failed: {:?}", secret_files(&h, &id));
    // The retry (a full pass) finds the secrets already served: no deploy, only the failed step again.
    h.fake.lock().unwrap().failures.clear();
    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([id.clone()]), "{pass}");
    assert!(deploy_lines(&h).is_empty(), "the retry does not deploy again: {:?}", h.seen());
    assert!(h.seen().iter().any(|l| l.starts_with("host ")), "{:?}", h.seen());
    h.app(&id, |a| assert_eq!(a.active.1, None));
}

// The wipe: a deleted secret must not stay on disk in the files of the versions sproutd keeps.
#[tokio::test]
async fn secrets_files_of_replaced_versions_are_wiped_but_a_probation_rollback_still_has_its_secrets() {
    let (mut h, _) = start_agent(0).await;
    let id = app_id(OWNER, "blog");
    let (m1, m2) = (elf("blog-1"), elf("blog-2"));
    h.put_module(&m1).await;
    h.put_module(&m2).await;
    assert_eq!(
        h.put_record(&with_secret(&h, record(OWNER, "blog", 1, &m1), r#"{"A":"one","KEY":"deleted-later"}"#).await).await.status,
        200
    );
    let first = secrets_file_of(&h, &id);
    assert_eq!(secret_files(&h, &id), std::slice::from_ref(&first));
    // A secret is deleted: the same module with other secrets is not on probation, so nothing needs the old file.
    assert_eq!(h.put_record(&with_secret(&h, record(OWNER, "blog", 2, &m1), r#"{"A":"one"}"#).await).await.status, 200);
    let second = secrets_file_of(&h, &id);
    assert_ne!(first, second);
    assert_eq!(secret_files(&h, &id), std::slice::from_ref(&second), "the deleted secret's file is gone");
    // A new module with changed secrets is watched: the version before it is what the daemon rolls back to, so its file stays.
    assert_eq!(h.put_record(&with_secret(&h, record(OWNER, "blog", 3, &m2), r#"{"A":"three"}"#).await).await.status, 200);
    let third = secrets_file_of(&h, &id);
    let mut both = vec![second.clone(), third.clone()];
    both.sort();
    assert_eq!(secret_files(&h, &id), both, "the rollback target keeps its secrets");
    // The next deploy of the same module with other secrets is not watched, and the old target is no longer one: only the active file is left.
    assert_eq!(h.put_record(&with_secret(&h, record(OWNER, "blog", 4, &m2), r#"{"A":"four"}"#).await).await.status, 200);
    assert_eq!(secret_files(&h, &id), [secrets_file_of(&h, &id)]);
    // A stale file an older adapter left (or a crash between a deploy and its prune) is wiped at startup, for an app sproutd has; other files are left alone.
    let dir = h.path("adapter/secrets").join(&id);
    std::fs::write(dir.join("0123456789abcdef.env"), "#sproutd-secrets-v2\nKEY=deleted-later\n").unwrap();
    let other = h.path("adapter/secrets").join("not-an-app");
    std::fs::create_dir_all(&other).unwrap();
    std::fs::write(other.join("0123456789abcdef.env"), "A=b\n").unwrap();
    h.restart_agent(0).await;
    assert_eq!(secret_files(&h, &id), [secrets_file_of(&h, &id)], "wiped at startup");
    assert!(other.join("0123456789abcdef.env").exists(), "an app sproutd does not have is not touched");
}

// A restart while a probation target is kept: the startup prune keeps the target's file (a code deploy that also changed the secrets is watched, and the rollback
// would otherwise find its secrets gone), and wipes only what is not kept, the temp file a crash left behind included.
#[tokio::test]
async fn a_restart_keeps_the_secrets_of_a_probation_target_and_wipes_a_crashed_temp_file() {
    let (mut h, _) = start_agent(0).await;
    let id = app_id(OWNER, "blog");
    let (m1, m2) = (elf("blog-1"), elf("blog-2"));
    h.put_module(&m1).await;
    h.put_module(&m2).await;
    assert_eq!(h.put_record(&with_secret(&h, record(OWNER, "blog", 1, &m1), r#"{"A":"one"}"#).await).await.status, 200);
    let first = secrets_file_of(&h, &id);
    assert_eq!(h.put_record(&with_secret(&h, record(OWNER, "blog", 2, &m2), r#"{"A":"two"}"#).await).await.status, 200);
    let second = secrets_file_of(&h, &id);
    let mut both = vec![first.clone(), second.clone()];
    both.sort();
    assert_eq!(secret_files(&h, &id), both, "the version before a code deploy is its rollback target");
    let leftover = format!("{first}.4242.tmp");
    std::fs::write(h.path("adapter/secrets").join(&id).join(&leftover), "A=half-written\n").unwrap();
    h.restart_agent(0).await;
    assert_eq!(secret_files(&h, &id), both, "the target's file survives the startup prune, the crashed temp file does not");
}

// ---- design 048: process copies are a property of the deployed version, said by its deploy ------------------------------------------------------------------------------

fn do_binding() -> Value {
    json!({ "name": "ROOMS", "kind": "do", "resource_id": null, "config": { "class_name": "Room" } })
}

fn deploy_lines(h: &Harness) -> Vec<String> {
    h.seen().into_iter().filter(|l| l.starts_with("deploy ")).collect()
}

fn eligible(h: &Harness, id: &str) -> bool {
    h.app(id, |a| a.copies_eligible)
}

#[tokio::test]
async fn a_version_without_durable_objects_is_deployed_with_the_copies_flag_and_one_with_them_is_not() {
    let (h, _) = start_agent(0).await;
    let (plain, with_do) = (elf("plain-1"), elf("do-1"));
    h.put_module(&plain).await;
    h.put_module(&with_do).await;
    let (plain_id, do_id) = (app_id(OWNER, "plain"), app_id(OWNER, "rooms"));
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "plain", 1, &plain)).await.status, 200);
    let mut r = record(OWNER, "rooms", 1, &with_do);
    r["bindings"] = json!([do_binding()]);
    assert_eq!(h.put_record(&r).await.status, 200);
    let lines = deploy_lines(&h);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines[0].ends_with(" copies=1") && lines[0].contains(&plain_id), "{lines:?}");
    assert!(!lines[1].contains("copies") && lines[1].contains(&do_id), "a Durable Object version is deployed without the word: {lines:?}");
    assert!(eligible(&h, &plain_id) && !eligible(&h, &do_id));
    // Other bindings do not matter: KV, D1, R2 and queues are shared through the files, as the design allows.
    let kv = elf("kv-1");
    h.put_module(&kv).await;
    let mut r = record(OWNER, "kvapp", 1, &kv);
    r["bindings"] = json!([{ "name": "CACHE", "kind": "kv", "resource_id": "cache", "config": {} }, { "name": "DB", "kind": "d1", "resource_id": "db", "config": {} }]);
    assert_eq!(h.put_record(&r).await.status, 200);
    assert!(eligible(&h, &app_id(OWNER, "kvapp")));
}

#[tokio::test]
async fn a_secrets_change_is_a_new_deploy_and_keeps_the_flag_and_a_new_module_gets_it_too() {
    let (h, _) = start_agent(0).await;
    let id = app_id(OWNER, "blog");
    let (m1, m2) = (elf("blog-1"), elf("blog-2"));
    h.put_module(&m1).await;
    h.put_module(&m2).await;
    assert_eq!(h.put_record(&record(OWNER, "blog", 1, &m1)).await.status, 200);
    assert!(eligible(&h, &id));
    let mut r = record(OWNER, "blog", 2, &m1);
    r["secrets"] = json!({ "sealed": seal::seal(&h.public_key().await, &id, br#"{"A":"b"}"#) });
    h.clear_seen();
    assert_eq!(h.put_record(&r).await.status, 200);
    assert!(deploy_lines(&h)[0].ends_with(" copies=1"), "the redeploy for new secrets says yes again: {:?}", deploy_lines(&h));
    assert!(eligible(&h, &id), "a redeploy starts at no, so the word has to ride every deploy");
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "blog", 3, &m2)).await.status, 200);
    assert!(deploy_lines(&h)[0].ends_with(" copies=1") && eligible(&h, &id));
    // A step after the deploy fails: the module was already serving, only its secrets changed, so the new secrets stay (nothing is restored, no second deploy) and the
    // flag the deploy set stays with them.
    let mut r4 = record(OWNER, "blog", 4, &m2);
    r4["secrets"] = json!({ "sealed": seal::seal(&h.public_key().await, &id, br#"{"A":"c"}"#) });
    r4["hosts"] = json!(["blog.example.com"]);
    h.fake.lock().unwrap().failures.insert("host".into(), "error boom".into());
    assert_ne!(h.put_record(&r4).await.status, 200);
    h.fake.lock().unwrap().failures.clear();
    assert!(eligible(&h, &id), "the new secrets are the same module's version with the flag");
}

#[tokio::test]
async fn a_host_from_before_copies_refuses_the_word_once_and_is_not_asked_again_until_its_socket_changes() {
    let (h, _) = start_agent(0).await;
    h.fake.lock().unwrap().no_copies = true;
    let (a, b) = (elf("a-1"), elf("b-1"));
    h.put_module(&a).await;
    h.put_module(&b).await;
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "alpha", 1, &a)).await.status, 200);
    let first = deploy_lines(&h);
    assert_eq!(first.len(), 2, "the flagged line, refused with a usage error, then the same line without the word: {first:?}");
    assert!(first[0].ends_with(" copies=1") && !first[1].contains("copies"), "{first:?}");
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "beta", 1, &b)).await.status, 200);
    let second = deploy_lines(&h);
    assert_eq!(second.len(), 1, "the refusal was remembered for this socket: {second:?}");
    assert!(!second[0].contains("copies"));
    // The daemon is replaced by one that takes the word (a host upgrade takes the admin path over: a new socket file): it is asked again.
    h.swap_daemon(None);
    h.fake.lock().unwrap().no_copies = false;
    let c = elf("c-1");
    h.put_module(&c).await;
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "gamma", 1, &c)).await.status, 200);
    let third = deploy_lines(&h);
    assert_eq!(third.len(), 1, "{third:?}");
    assert!(third[0].ends_with(" copies=1") && eligible(&h, &app_id(OWNER, "gamma")));
}

#[tokio::test]
async fn a_binding_or_an_operator_override_that_arrives_without_a_new_module_switches_the_running_version_off() {
    let (h, _) = start_agent(0).await;
    let (id, m) = (app_id(OWNER, "blog"), elf("blog-1"));
    h.put_module(&m).await;
    assert_eq!(h.put_record(&record(OWNER, "blog", 1, &m)).await.status, 200);
    assert!(eligible(&h, &id));
    // The module is the same; the record now declares a Durable Object: no new deploy, so the flag is switched off by `limits ID copies 0`.
    let mut r2 = record(OWNER, "blog", 2, &m);
    r2["bindings"] = json!([do_binding()]);
    h.clear_seen();
    let put = h.put_record(&r2).await;
    assert_eq!(put.status, 200, "{:?}", put.json());
    assert!(deploy_lines(&h).is_empty(), "{:?}", h.seen());
    assert!(h.seen().contains(&format!("copies {id}")) && h.seen().contains(&format!("limits {id} copies 0")), "{:?}", h.seen());
    assert!(put.json()["actions"].as_array().unwrap().iter().any(|a| a == "copies"), "{}", put.json());
    assert!(!eligible(&h, &id));
    // Nothing is sent again once it is off (a later generation asks and finds eligible=0).
    h.clear_seen();
    let mut r3 = record(OWNER, "blog", 3, &m);
    r3["bindings"] = json!([do_binding()]);
    r3["hosts"] = json!(["blog.example.com"]);
    assert_eq!(h.put_record(&r3).await.status, 200);
    assert!(!h.seen().contains(&format!("limits {id} copies 0")), "{:?}", h.seen());
    // The operator's override: the record carries limits.copies = 0, and the next version is deployed without the word.
    let m2 = elf("blog-2");
    h.put_module(&m2).await;
    let mut r4 = record(OWNER, "blog", 4, &m2);
    r4["limits"] = json!({ "copies": 0 });
    h.clear_seen();
    assert_eq!(h.put_record(&r4).await.status, 200);
    assert!(!deploy_lines(&h)[0].contains("copies"), "{:?}", deploy_lines(&h));
    assert!(!eligible(&h, &id));
    // Back to normal (the override removed, a version without Durable Objects): the next deploy says yes again.
    let m3 = elf("blog-3");
    h.put_module(&m3).await;
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "blog", 5, &m3)).await.status, 200);
    assert!(deploy_lines(&h)[0].ends_with(" copies=1") && eligible(&h, &id));
}

#[tokio::test]
async fn an_old_host_is_never_sent_limits_copies_and_a_record_cannot_ask_for_copies_on() {
    let (h, _) = start_agent(0).await;
    h.fake.lock().unwrap().no_copies = true;
    let (id, m) = (app_id(OWNER, "blog"), elf("blog-1"));
    h.put_module(&m).await;
    assert_eq!(h.put_record(&record(OWNER, "blog", 1, &m)).await.status, 200);
    let mut r2 = record(OWNER, "blog", 2, &m);
    r2["bindings"] = json!([do_binding()]);
    h.clear_seen();
    assert_eq!(h.put_record(&r2).await.status, 200);
    assert!(
        !h.seen().iter().any(|l| l.starts_with("copies ")),
        "the refused flagged deploy already told this socket's daemon has no copies: {:?}",
        h.seen()
    );
    // The same, with nothing learned yet (a new socket file): `copies ID` answers unknown command, so there is nothing to switch off and no `limits ... copies 0`.
    h.swap_daemon(None);
    let mut r3 = record(OWNER, "blog", 3, &m);
    r3["bindings"] = json!([do_binding()]);
    r3["hosts"] = json!(["blog.example.com"]);
    h.clear_seen();
    assert_eq!(h.put_record(&r3).await.status, 200);
    assert!(h.seen().contains(&format!("copies {id}")), "{:?}", h.seen());
    assert!(!h.seen().contains(&format!("limits {id} copies 0")), "unknown command on `copies ID`: nothing to switch off: {:?}", h.seen());
    // Only 0 is a valid value of limits.copies: copies are never switched on from a record.
    for bad in [json!(1), json!(2), json!(-1), json!("0"), json!(true)] {
        let mut r = record(OWNER, "blog", 4, &m);
        r["limits"] = json!({ "copies": bad.clone() });
        let res = h.put_record(&r).await;
        assert_eq!(res.status, 400, "{bad}: {:?}", res.json());
        assert_eq!(res.json()["path"], "limits.copies", "{bad}");
    }
}

#[tokio::test]
async fn a_push_of_the_same_module_sets_the_copies_flag_once_when_the_running_version_lacks_it() {
    let (h, _) = start_agent(0).await;
    let (id, m) = (app_id(OWNER, "retry"), elf("retry-1"));
    h.put_module(&m).await;
    // The version starts without the flag (the operator's override says no), as an app deployed before copies were on does.
    let mut r1 = record(OWNER, "retry", 1, &m);
    r1["limits"] = json!({ "copies": 0 });
    assert_eq!(h.put_record(&r1).await.status, 200);
    assert!(!eligible(&h, &id));
    // The same module again, the override gone (a Retry of the same commit writes the record again): one deploy of the same module with the word.
    h.clear_seen();
    let put = h.put_record(&record(OWNER, "retry", 2, &m)).await;
    assert_eq!(put.status, 200, "{:?}", put.json());
    assert_eq!(deploy_lines(&h).len(), 1, "{:?}", h.seen());
    assert!(deploy_lines(&h)[0].ends_with(" copies=1"), "{:?}", h.seen());
    assert!(put.json()["actions"].as_array().unwrap().iter().any(|a| a == "copies-on"), "{}", put.json());
    assert!(eligible(&h, &id));
    // Once: the next push of the same module finds the flag and deploys nothing.
    h.clear_seen();
    let mut r3 = record(OWNER, "retry", 3, &m);
    r3["hosts"] = json!(["retry.example.com"]);
    assert_eq!(h.put_record(&r3).await.status, 200);
    assert!(deploy_lines(&h).is_empty(), "{:?}", h.seen());
    assert!(h.seen().contains(&format!("copies {id}")), "{:?}", h.seen());
}

#[tokio::test]
async fn the_same_module_is_not_redeployed_for_the_flag_when_the_record_says_no_or_the_host_cannot() {
    let (h, _) = start_agent(0).await;
    // A Durable Object version never gets the flag, however often it is pushed.
    let (id, m) = (app_id(OWNER, "room"), elf("room-1"));
    h.put_module(&m).await;
    let mut r1 = record(OWNER, "room", 1, &m);
    r1["bindings"] = json!([do_binding()]);
    assert_eq!(h.put_record(&r1).await.status, 200);
    h.clear_seen();
    let mut r2 = record(OWNER, "room", 2, &m);
    r2["bindings"] = json!([do_binding()]);
    assert_eq!(h.put_record(&r2).await.status, 200);
    assert!(deploy_lines(&h).is_empty() && !eligible(&h, &id), "{:?}", h.seen());
    // A host from before process copies: the first flagged deploy is refused once; a same-module push then asks `copies ID`, finds no such command, and does nothing.
    h.fake.lock().unwrap().no_copies = true;
    let (id2, m2) = (app_id(OWNER, "old"), elf("old-1"));
    h.put_module(&m2).await;
    assert_eq!(h.put_record(&record(OWNER, "old", 1, &m2)).await.status, 200);
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "old", 2, &m2)).await.status, 200);
    assert!(deploy_lines(&h).is_empty(), "{:?}", h.seen());
    assert!(!eligible(&h, &id2));
}

#[tokio::test]
async fn the_flag_redeploy_waits_while_a_split_runs_and_happens_on_a_later_apply() {
    let (h, _) = start_agent(0).await;
    let (id, m, canary) = (app_id(OWNER, "split"), elf("split-1"), elf("split-2"));
    h.put_module(&m).await;
    h.put_module(&canary).await;
    let mut r1 = record(OWNER, "split", 1, &m);
    r1["limits"] = json!({ "copies": 0 });
    assert_eq!(h.put_record(&r1).await.status, 200);
    assert!(!eligible(&h, &id));
    // A canary takes 20% of the traffic: the same module is pushed again, but the deploy would end the split, so nothing is deployed.
    {
        let mut fake = h.fake.lock().unwrap();
        let app = fake.apps.get_mut(&id).unwrap();
        app.versions.push(Version { id: sha16(&canary), uploaded_at: 2, secrets: None, abi: None, rolled_back_at: None });
        app.split = Some((sha16(&canary), 20));
    }
    h.clear_seen();
    let put = h.put_record(&record(OWNER, "split", 2, &m)).await;
    assert_eq!(put.status, 200, "{:?}", put.json());
    assert!(deploy_lines(&h).is_empty(), "{:?}", h.seen());
    assert!(!h.seen().iter().any(|l| l == &format!("copies {id}")), "no probe while a split runs: {:?}", h.seen());
    h.app(&id, |a| assert_eq!(a.split.as_ref().map(|s| s.1), Some(20)));
    assert!(!eligible(&h, &id));
    // The split is gone (ended by hand): the next apply of the same module sets the flag.
    h.fake.lock().unwrap().apps.get_mut(&id).unwrap().split = None;
    h.clear_seen();
    let put = h.put_record(&record(OWNER, "split", 3, &m)).await;
    assert_eq!(put.status, 200, "{:?}", put.json());
    assert!(put.json()["actions"].as_array().unwrap().iter().any(|a| a == "copies-on"), "{}", put.json());
    assert!(eligible(&h, &id));
}

#[tokio::test]
async fn a_failure_after_the_flag_redeploy_is_not_a_rollback_failure_and_the_retry_finishes() {
    let (h, _) = start_agent(0).await;
    let (id, m) = (app_id(OWNER, "late"), elf("late-1"));
    h.put_module(&m).await;
    let mut r1 = record(OWNER, "late", 1, &m);
    r1["limits"] = json!({ "copies": 0 });
    assert_eq!(h.put_record(&r1).await.status, 200);
    assert!(!eligible(&h, &id));
    // The same module again, with a host change that the daemon refuses: the redeploy happened, the later step failed.
    h.fake.lock().unwrap().failures.insert("host".into(), "error boom".into());
    let mut r2 = record(OWNER, "late", 2, &m);
    r2["hosts"] = json!(["late.example.com"]);
    let put = h.put_record(&r2).await;
    assert_eq!(put.status, 409, "{:?}", put.json());
    assert!(put.json().get("activation").is_none(), "nothing to roll back: the same module runs, flag on: {}", put.json());
    assert!(eligible(&h, &id), "the flag stays on: the record wants it");
    assert_eq!(deploy_lines(&h).iter().filter(|l| l.ends_with(" copies=1")).count(), 1, "{:?}", h.seen());
    // The retry reads the flag, skips the redeploy and applies the step that failed.
    h.fake.lock().unwrap().failures.clear();
    h.clear_seen();
    let mut r3 = record(OWNER, "late", 3, &m);
    r3["hosts"] = json!(["late.example.com"]);
    let put = h.put_record(&r3).await;
    assert_eq!(put.status, 200, "{:?}", put.json());
    assert!(deploy_lines(&h).is_empty(), "{:?}", h.seen());
    h.app(&id, |a| assert_eq!(a.hosts, ["late.example.com"]));
}

#[tokio::test]
async fn the_flag_redeploy_never_puts_back_a_module_sproutd_marked_rolled_back() {
    let (h, _) = start_agent(0).await;
    let (good, bad) = (elf("mark-1"), elf("mark-2"));
    h.put_module(&good).await;
    h.put_module(&bad).await;
    let id = app_id(OWNER, "mark");
    let mut r1 = record(OWNER, "mark", 1, &good);
    r1["limits"] = json!({ "copies": 0 });
    assert_eq!(h.put_record(&r1).await.status, 200);
    let mut r2 = record(OWNER, "mark", 2, &bad);
    r2["limits"] = json!({ "copies": 0 });
    assert_eq!(h.put_record(&r2).await.status, 200);
    assert!(!eligible(&h, &id));
    // The module is still active but already marked (the host's rollback did not replace it): the snapshot says so, nothing is deployed.
    h.fake.lock().unwrap().apps.get_mut(&id).unwrap().versions.iter_mut().find(|v| v.id == sha16(&bad)).unwrap().rolled_back_at =
        Some(1_700_000_000_000);
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "mark", 3, &bad)).await.status, 200);
    assert!(deploy_lines(&h).is_empty(), "{:?}", h.seen());
    assert!(!eligible(&h, &id));
    // Not marked at the snapshot, rolled back while the adapter probes: the versions are read again before the deploy and nothing is put back.
    h.fake.lock().unwrap().apps.get_mut(&id).unwrap().versions.iter_mut().find(|v| v.id == sha16(&bad)).unwrap().rolled_back_at = None;
    h.fake.lock().unwrap().rollback_during_copies = Some(sha16(&good));
    h.clear_seen();
    assert_eq!(h.put_record(&record(OWNER, "mark", 4, &bad)).await.status, 200);
    assert!(deploy_lines(&h).is_empty(), "{:?}", h.seen());
    h.app(&id, |a| assert_eq!(a.active.0, sha16(&good)));
}

#[tokio::test]
async fn a_reconcile_pass_never_redeploys_for_the_flag_only_a_push_does() {
    let (h, _) = start_agent(0).await;
    // The version starts without the flag (a host from before copies), then the daemon is replaced by one that takes the word.
    h.fake.lock().unwrap().no_copies = true;
    let (id, m) = (app_id(OWNER, "recon"), elf("recon-1"));
    h.put_module(&m).await;
    assert_eq!(h.put_record(&record(OWNER, "recon", 1, &m)).await.status, 200);
    h.swap_daemon(None);
    h.fake.lock().unwrap().no_copies = false;
    assert!(!eligible(&h, &id));
    // sproutd's view drifts (a host the record does not have): the pass applies the record again but deploys nothing.
    h.fake.lock().unwrap().apps.get_mut(&id).unwrap().hosts = vec!["drift.example.com".into()];
    h.clear_seen();
    let pass = h.send(req("POST", "/v1/reconcile")).await.json();
    assert_eq!(pass["applied"], json!([id.clone()]), "{pass}");
    assert!(deploy_lines(&h).is_empty(), "{:?}", h.seen());
    assert!(!h.seen().iter().any(|l| l == &format!("copies {id}")), "{:?}", h.seen());
    assert!(!eligible(&h, &id));
    h.app(&id, |a| assert!(a.hosts.is_empty()));
    // The next push of the record sets the flag.
    h.clear_seen();
    let put = h.put_record(&record(OWNER, "recon", 2, &m)).await;
    assert_eq!(put.status, 200, "{:?}", put.json());
    assert_eq!(deploy_lines(&h).len(), 1, "{:?}", h.seen());
    assert!(eligible(&h, &id));
}

#[tokio::test]
async fn a_delete_with_purge_erases_even_when_the_app_is_already_removed_or_was_never_recorded() {
    let (h, _) = start_agent(0).await;
    let module = elf("m");
    h.put_module(&module).await;
    let id = app_id(OWNER, "blog");
    h.put_record(&record(OWNER, "blog", 3, &module)).await;
    let path = format!("/v1/apps/{id}");

    // The old behaviour: a plain delete removes the app and keeps its data on the host.
    let plain = h.send(req("DELETE", &format!("{path}?record_generation=3"))).await.json();
    assert_eq!(plain, json!({"id": id, "removed": true, "purged": false}));
    assert!(!h.seen().iter().any(|l| l.starts_with("purge ")));

    // The later delete with purge=1 finds the app gone from sproutd and still has the data erased.
    h.clear_seen();
    let again = h.send(req("DELETE", &format!("{path}?record_generation=3&purge=1"))).await.json();
    assert_eq!(again, json!({"id": id, "removed": false, "purged": true}));
    assert_eq!(purges(&h), vec![format!("purge {id}")]);
    let got = h.get_app(&id).await.json();
    assert_eq!((got["deleted"].clone(), got["record_generation"].clone()), (json!(true), json!(3)));

    // The same again is a no-op for sproutd and a success for the caller: a retry never fails.
    assert_eq!(h.send(req("DELETE", &format!("{path}?record_generation=3&purge=1"))).await.json()["purged"], true);

    // An app the agent never recorded: the tombstone is written and the purge runs, so leftovers of a row that is gone are erased too.
    let wiki = app_id(OWNER, "wiki");
    h.clear_seen();
    let unknown = h.send(req("DELETE", &format!("/v1/apps/{wiki}?record_generation=7&purge=1"))).await.json();
    assert_eq!(unknown, json!({"id": wiki, "removed": false, "purged": true}));
    assert_eq!(purges(&h), vec![format!("purge {wiki}")]);
    assert_eq!(h.get_app(&wiki).await.json()["deleted"], true);
}

fn purges(h: &Harness) -> Vec<String> {
    h.seen().into_iter().filter(|l| l.starts_with("purge ")).collect()
}

#[tokio::test]
async fn a_purge_never_touches_an_app_sproutd_still_runs_and_a_host_without_state_is_not_a_failure() {
    let (h, _) = start_agent(0).await;
    // Deployed by hand, with no record: not the agent's to remove, so the purge is skipped (and reported as such).
    h.deploy("bob", "wiki", &elf("w"), &[]).await;
    let orphan = h.app_ids().into_iter().next().unwrap();
    h.clear_seen();
    let kept = h.send(req("DELETE", &format!("/v1/apps/{orphan}?record_generation=2&purge=1"))).await.json();
    assert_eq!(kept, json!({"id": orphan, "removed": false, "purged": false}));
    assert!(!h.seen().iter().any(|l| l.starts_with("purge ")));
    assert!(h.app_ids().contains(&orphan));

    // sproutd without a state directory has nothing to purge: its refusal is not a failure of the delete.
    let module = elf("n");
    h.put_module(&module).await;
    let id = app_id(OWNER, "blog");
    h.put_record(&record(OWNER, "blog", 1, &module)).await;
    h.fake.lock().unwrap().failures.insert("purge".into(), "error no state directory".into());
    let done = h.send(req("DELETE", &format!("/v1/apps/{id}?record_generation=1&purge=1"))).await;
    assert_eq!((done.status, done.json()), (200, json!({"id": id, "removed": true, "purged": false})));

    // Any other refusal keeps the delete failing, so the Cloud retries it.
    let wiki = app_id(OWNER, "wiki");
    h.fake.lock().unwrap().failures.insert("purge".into(), "error purge failed for wiki".into());
    let failed = h.send(req("DELETE", &format!("/v1/apps/{wiki}?record_generation=1&purge=1"))).await;
    assert_eq!(failed.status, 409);
}
