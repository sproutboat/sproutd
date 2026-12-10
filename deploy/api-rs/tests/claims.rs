//! Host claims (src/claims.rs): one owner per host or path prefix, the adapter's wall against one owner carving routes out of another's.
//!
//! sproutd answers `host taken` only for an identical key and resolves requests by longest prefix. The adapter therefore refuses a key
//! when another owner's applied app already routes the bare host or a prefix of it, and the edge snapshot serves no key that more
//! than one app claims. Both run against the fake admin socket, which (like sproutd) refuses only an identical key.

mod common;
use common::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sproutd_api::ext::{error_text, Outcome};

const ALICE: &str = "acct_alice";
const BOB: &str = "acct_bob";

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn record(owner: &str, project: &str, generation: u64, module: &[u8], hosts: &[&str], manifest: Option<&str>) -> Value {
    let digest = sha(module);
    json!({
        "schema": 1, "app_id": app_id(owner, project), "owner": owner, "project": project,
        "record_generation": generation, "active": true, "runtime_generation": null,
        "module": { "sha256": digest, "vid": &digest[..16], "ref": null },
        "hosts": hosts, "bindings": [], "services": {}, "crons": [], "queue_consumers": [], "limits": {},
        "secrets": null, "egress_policy_ref": null, "assets_manifest_ref": manifest.map(|m| format!("assets/{m}")),
        "placement": { "host_id": HOST_ID, "generation": 0, "region": "fsn1" }
    })
}

impl Harness {
    async fn put(&self, path: &str, body: &[u8]) -> Reply {
        self.send(Req { body: body.to_vec(), ..req("PUT", path) }).await
    }
    async fn put_module(&self, module: &[u8]) {
        assert_eq!(self.put(&format!("/v1/modules/{}", sha(module)), module).await.status, 200);
    }
    async fn put_record(&self, record: &Value) -> Reply {
        let path = format!("/v1/apps/{}", record["app_id"].as_str().unwrap());
        self.send(req("PUT", &path).json(record.clone())).await
    }
    fn host_lines(&self) -> Vec<String> {
        self.seen().into_iter().filter(|l| l.starts_with("host ")).collect()
    }
}

#[tokio::test]
async fn another_owners_prefix_is_refused_before_sproutd_hears_about_it() {
    let (h, _) = start_agent(0).await;
    let module = elf("claims");
    h.put_module(&module).await;
    let held = record(ALICE, "shop", 1, &module, &["shop.example", "docs.example.com/guide"], None);
    assert_eq!(h.put_record(&held).await.status, 200);

    for (generation, key) in
        (1u64..).zip(["shop.example/login", "shop.example/a/b", "docs.example.com/guide/admin", "docs.example.com/guide", "shop.example"])
    {
        h.clear_seen();
        let res = h.put_record(&record(BOB, "squat", generation, &module, &["bob.example.com", key], None)).await;
        assert_eq!(res.status, 409, "{key}");
        let body = res.json();
        assert_eq!(body["reason"], "apply-failed", "{key}");
        assert_eq!(body["error"], format!("{key}: host owned by another account"), "{key}");
        // Not even the exact key reaches sproutd: the adapter answered first, and nothing of the new hosts was sent.
        assert!(h.host_lines().is_empty(), "{key}: {:?}", h.host_lines());
    }
    // Alice's routes are untouched.
    let alice = h.send(req("GET", &format!("/v1/apps/{}", app_id(ALICE, "shop")))).await.json();
    assert_eq!(alice["state"], "applied");
}

#[tokio::test]
async fn what_does_not_overlap_is_applied() {
    let (h, _) = start_agent(0).await;
    let module = elf("claims");
    h.put_module(&module).await;
    assert_eq!(h.put_record(&record(ALICE, "shop", 1, &module, &["shop.example/guide"], None)).await.status, 200);
    // A sibling path, a path that only shares a prefix as text, a shorter key, another host: none is a carve.
    let bob =
        record(BOB, "site", 1, &module, &["shop.example/guides", "shop.example/other", "shop.example/gui", "other.example.com"], None);
    assert_eq!(h.put_record(&bob).await.json()["state"], "applied");
    // The same owner may carve its own host into several apps.
    assert_eq!(h.put_record(&record(ALICE, "api", 1, &module, &["shop.example/guide/api"], None)).await.json()["state"], "applied");
}

#[tokio::test]
async fn a_refused_app_applies_once_the_holder_lets_go_and_a_key_it_already_has_is_not_rechecked() {
    let (h, _) = start_agent(0).await;
    let module = elf("claims");
    h.put_module(&module).await;
    let alice = |generation, hosts: &[&str]| record(ALICE, "shop", generation, &module, hosts, None);
    assert_eq!(h.put_record(&alice(1, &["shop.example"])).await.status, 200);
    let bob = |generation| record(BOB, "squat", generation, &module, &["shop.example/login"], None);
    assert_eq!(h.put_record(&bob(1)).await.status, 409);
    // Alice lets go of the host; bob's next generation applies.
    assert_eq!(h.put_record(&alice(2, &["alice.example.com"])).await.json()["state"], "applied");
    assert_eq!(h.put_record(&bob(2)).await.json()["state"], "applied");
    // Alice routes the whole host again: bob already holds a longer key, which is not re-checked on an unchanged route list, and
    // alice's own key is hers to add (the shorter key is not a carve).
    assert_eq!(h.put_record(&alice(3, &["alice.example.com", "shop.example"])).await.json()["state"], "applied");
    assert_eq!(h.put_record(&bob(3)).await.json()["state"], "applied");
}

/// The edge snapshot: one app, one key. A key two apps claim is served for neither, so the edge never picks an app sproutd did not.
#[tokio::test]
async fn the_edge_snapshot_serves_no_key_that_two_apps_claim() {
    let (h, _) = start_agent(0).await;
    let module = elf("site");
    let blob = b"<h1>hi</h1>".to_vec();
    let text = json!({ "notFound": "404-page", "runSproutFirst": ["/"], "files": { "/index.html": { "hash": sha(&blob), "size": blob.len(), "type": "text/html" } } })
        .to_string()
        .into_bytes();
    let digest = sha(&text);
    h.put_module(&module).await;
    assert_eq!(h.put(&format!("/v1/assets/blobs/{}", sha(&blob)), &blob).await.status, 200);
    assert_eq!(h.put(&format!("/v1/assets/manifests/{digest}"), &text).await.status, 200);
    let routes = || -> Vec<String> {
        let v: Value = serde_json::from_slice(&std::fs::read(h.path("adapter/assets/routes.json")).unwrap()).unwrap();
        v["apps"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| format!("{} {}", a["hostname"].as_str().unwrap(), a["app_id"].as_str().unwrap()))
            .collect()
    };

    let one = app_id(ALICE, "one");
    let two = app_id(ALICE, "two");
    assert_eq!(
        h.put_record(&record(ALICE, "one", 1, &module, &["shared.example.com", "one.example.com"], Some(&digest))).await.status,
        200
    );
    assert_eq!(routes(), [format!("one.example.com {one}"), format!("shared.example.com {one}")]);

    // A second app gets the same key past sproutd (a restart that re-read its table in another order, a second sproutd, a raced
    // write): the fake answers `ok` to every `host` line from here on, which sproutd does not.
    h.fake.lock().unwrap().failures.insert("host".into(), "ok".into());
    assert_eq!(
        h.put_record(&record(ALICE, "two", 1, &module, &["shared.example.com", "two.example.com"], Some(&digest))).await.status,
        200
    );
    assert_eq!(routes(), [format!("one.example.com {one}"), format!("two.example.com {two}")]);

    // A claimant without assets still contests the key: sproutd routes it either way.
    assert_eq!(h.put_record(&record(ALICE, "two", 2, &module, &["shared.example.com"], None)).await.status, 200);
    assert_eq!(routes(), [format!("one.example.com {one}")]);
    // When only one claimant is left the key is served again.
    assert_eq!(h.put_record(&record(ALICE, "two", 3, &module, &["two.example.com"], None)).await.status, 200);
    assert_eq!(routes(), [format!("one.example.com {one}"), format!("shared.example.com {one}")]);
}

/// Alice holds `shop.example` on the host; a booted agent with the ext door is the wall under test.
async fn ext_rig() -> (Harness, std::sync::Arc<sproutd_api::Adapter>, Vec<u8>) {
    let mut h = start().await;
    let config = h.config(Some(HOST_ID), 0);
    let adapter = h.boot(config);
    let module = elf("claims-ext");
    assert!(adapter.store_module(&sha(&module), &module).unwrap());
    assert_eq!(h.put_record(&record(ALICE, "shop", 1, &module, &["shop.example"], None)).await.status, 200);
    (h, adapter, module)
}

#[tokio::test]
async fn the_ext_door_refuses_a_record_the_validator_would_not_take() {
    // A record that `validate` accepted and that was then mutated (Bob's project under Alice's owner, carving
    // under her host). The seam takes the raw value and validates it itself, as `PUT /v1/apps/{id}` does, so this is refused before
    // anything is stored and sproutd never hears of its hosts.
    let (h, adapter, module) = ext_rig().await;
    let mut forged = record(BOB, "squat2", 1, &module, &["bob.example"], None);
    forged["owner"] = json!(ALICE);
    forged["hosts"] = json!(["shop.example/login"]);
    h.clear_seen();
    let err = adapter.apply_desired(&forged).await.expect_err("a record the validator refuses must not be applied");
    assert!(error_text(&err).contains("app_id"), "{}", error_text(&err));
    assert!(h.host_lines().is_empty(), "nothing reached sproutd: {:?}", h.host_lines());
}

#[tokio::test]
async fn the_ext_door_applies_a_record_the_validator_takes() {
    let (h, adapter, module) = ext_rig().await;
    let before = h.host_lines().len();
    let valid = record(BOB, "squat2", 1, &module, &["bob.example"], None);
    assert_eq!(adapter.apply_desired(&valid).await.unwrap(), Outcome::Applied);
    let lines = h.host_lines();
    assert!(lines.len() > before, "{lines:?}");
    assert!(lines.iter().any(|l| l.ends_with(" bob.example")), "{lines:?}");
}
