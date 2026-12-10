//! Sealed secrets v2 on the host agent (src/seal.rs, src/kek.rs): the agent opens v1 and v2 boxes, binds a v2 box to
//! host, app and record generation, reports what it holds in the snapshot, and installs a key while running. The record verbs and the fake admin socket
//! are those of tests/agent.rs.

mod common;
use common::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sproutd_api::seal::{self, Context};

const OWNER: &str = "acct_7f3a";
const KEK: [u8; 32] = [0x42; 32];
const OTHER_KEK: [u8; 32] = [0x43; 32];

fn kek_text(epoch: u8, key: &[u8; 32]) -> String {
    format!("sbkek1.{epoch}.{}", base64url(key))
}

fn base64url(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn record(project: &str, generation: u64, module: &[u8], sealed: Option<String>) -> Value {
    let digest = sha(module);
    json!({
        "schema": 1, "app_id": app_id(OWNER, project), "owner": OWNER, "project": project,
        "record_generation": generation, "active": true, "runtime_generation": null,
        "module": { "sha256": digest, "vid": &digest[..16], "ref": null },
        "hosts": [], "bindings": [], "services": {}, "crons": [], "queue_consumers": [], "limits": {},
        "secrets": sealed.map(|s| json!({ "sealed": s })), "egress_policy_ref": null,
        "placement": { "host_id": HOST_ID, "generation": 0, "region": "fsn1" }
    })
}

fn ctx<'a>(app: &'a str, generation: u64) -> Context<'a> {
    Context { host: HOST_ID, app, name: "secrets", generation }
}

async fn put_module(h: &Harness, module: &[u8]) {
    let r = h.send(Req { body: module.to_vec(), ..req("PUT", &format!("/v1/modules/{}", sha(module))) }).await;
    assert_eq!(r.status, 200);
}

async fn put(h: &Harness, record: &Value) -> Reply {
    h.send(req("PUT", &format!("/v1/apps/{}", record["app_id"].as_str().unwrap())).json(record.clone())).await
}

async fn host_public_key(h: &Harness) -> [u8; 32] {
    let snapshot = h.send(req("GET", "/v1/snapshot")).await.json();
    let hex = snapshot["secrets_public_key"].as_str().unwrap().to_string();
    let bytes: Vec<u8> = (0..32).map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap()).collect();
    bytes.try_into().unwrap()
}

async fn snapshot_seal(h: &Harness) -> Value {
    h.send(req("GET", "/v1/snapshot")).await.json()["seal"].clone()
}

fn install(h: &Harness, epoch: u8, key: &[u8; 32]) {
    sproutd_api::kek::install(&h.path("adapter"), &kek_text(epoch, key)).unwrap();
}

fn secrets_text(h: &Harness, id: &str) -> String {
    let path = h.fake.lock().unwrap().apps[id].active.1.clone().expect("deployed with a secrets file");
    std::fs::read_to_string(path).unwrap()
}

#[tokio::test]
async fn a_v2_box_opens_with_the_installed_key_and_the_app_runs_with_its_secrets() {
    let (h, _) = start_agent(0).await;
    let module = elf("v2-open");
    put_module(&h, &module).await;
    install(&h, 1, &KEK);
    let id = app_id(OWNER, "blog");
    let sealed = seal::seal_v2(&KEK, 1, &ctx(&id, 1), br#"{"TOKEN":"s3cret","A":"b"}"#);
    let res = put(&h, &record("blog", 1, &module, Some(sealed))).await;
    assert_eq!(res.status, 200, "{}", res.json());
    assert_eq!(secrets_text(&h, &id), "#sproutd-secrets-v2\nA=b\nTOKEN=s3cret\n");
    let got = h.send(req("GET", &format!("/v1/apps/{id}"))).await.json();
    assert_eq!(
        seal::sealed_version(got["record"]["secrets"]["sealed"].as_str().unwrap()),
        Ok(2),
        "the stored record keeps the sealed box, never plaintext"
    );
    assert!(!got.to_string().contains("s3cret"));
}

#[tokio::test]
async fn v1_and_v2_boxes_live_side_by_side_and_the_snapshot_says_what_the_host_holds() {
    let (h, _) = start_agent(0).await;
    assert_eq!(
        snapshot_seal(&h).await,
        json!({ "versions": [1], "kek_fps": {}, "stored": { "v1": 0, "v2": 0 } }),
        "no key installed: v1 only"
    );
    let (m1, m2) = (elf("both-1"), elf("both-2"));
    put_module(&h, &m1).await;
    put_module(&h, &m2).await;
    let old = app_id(OWNER, "old");
    let new = app_id(OWNER, "new");
    let v1 = seal::seal(&host_public_key(&h).await, &old, br#"{"K":"1"}"#);
    assert_eq!(put(&h, &record("old", 1, &m1, Some(v1))).await.status, 200, "v1 is read without any key installed");
    install(&h, 1, &KEK);
    assert_eq!(put(&h, &record("new", 1, &m2, Some(seal::seal_v2(&KEK, 1, &ctx(&new, 1), br#"{"K":"2"}"#)))).await.status, 200);
    let report = snapshot_seal(&h).await;
    assert_eq!(report["versions"], json!([1, 2]));
    assert_eq!(report["stored"], json!({ "v1": 1, "v2": 1 }));
    assert_eq!(report["kek_fps"], json!({ "1": seal::kek_fingerprint(&KEK) }));
    assert!(!report.to_string().contains(&base64url(&KEK)), "the key itself never appears");
}

#[tokio::test]
async fn regenerating_v1_as_v2_changes_the_stored_box_and_restarts_nothing() {
    let (h, _) = start_agent(0).await;
    let module = elf("regen");
    put_module(&h, &module).await;
    install(&h, 1, &KEK);
    let id = app_id(OWNER, "blog");
    let plain = br#"{"K":"v"}"#;
    let v1 = seal::seal(&host_public_key(&h).await, &id, plain);
    assert_eq!(put(&h, &record("blog", 1, &module, Some(v1))).await.status, 200);
    let before = secrets_text(&h, &id);
    h.clear_seen();
    // The Cloud's regeneration: the same plaintext, the next record generation, a v2 box.
    let res = put(&h, &record("blog", 2, &module, Some(seal::seal_v2(&KEK, 1, &ctx(&id, 2), plain)))).await;
    assert_eq!(res.status, 200, "{}", res.json());
    assert_eq!(secrets_text(&h, &id), before, "the same rendered secrets file: content-addressed, so the same version keeps running");
    assert!(h.seen().iter().all(|l| !l.starts_with("deploy ")), "no deploy, so no restart: {:?}", h.seen());
    assert_eq!(snapshot_seal(&h).await["stored"], json!({ "v1": 0, "v2": 1 }));
    // And back: a v1 box at generation 3 is read as well.
    let back = seal::seal(&host_public_key(&h).await, &id, plain);
    assert_eq!(put(&h, &record("blog", 3, &module, Some(back))).await.status, 200);
    assert_eq!(snapshot_seal(&h).await["stored"], json!({ "v1": 1, "v2": 0 }));
}

#[tokio::test]
async fn a_v2_box_the_host_cannot_open_is_refused_with_nothing_run() {
    let (h, _) = start_agent(0).await;
    let module = elf("v2-refuse");
    put_module(&h, &module).await;
    let id = app_id(OWNER, "blog");
    let plain = br#"{"K":"v"}"#;
    let refused = |res: &Reply, text: &str| {
        assert_eq!((res.status, res.json()), (422, json!({ "error": text, "reason": "secrets" })));
    };
    // No key installed at all.
    let sealed = seal::seal_v2(&KEK, 1, &ctx(&id, 1), plain);
    refused(
        &put(&h, &record("blog", 1, &module, Some(sealed.clone()))).await,
        "secrets are sealed under a host key that is not installed on this host",
    );
    // Another epoch than the one installed.
    install(&h, 1, &KEK);
    refused(
        &put(&h, &record("blog", 1, &module, Some(seal::seal_v2(&KEK, 2, &ctx(&id, 1), plain)))).await,
        "secrets are sealed under a host key that is not installed on this host",
    );
    // The right epoch, another key; another generation, host, app or key name; a flipped bit.
    for bad in [
        seal::seal_v2(&OTHER_KEK, 1, &ctx(&id, 1), plain),
        seal::seal_v2(&KEK, 1, &ctx(&id, 2), plain),
        seal::seal_v2(&KEK, 1, &Context { host: "app-02", ..ctx(&id, 1) }, plain),
        seal::seal_v2(&KEK, 1, &ctx(&app_id(OWNER, "wiki"), 1), plain),
        seal::seal_v2(&KEK, 1, &Context { name: "cert:01", ..ctx(&id, 1) }, plain),
    ] {
        refused(&put(&h, &record("blog", 1, &module, Some(bad))).await, "secrets cannot be decrypted");
    }
    let mut raw = {
        use base64::Engine;
        base64::engine::general_purpose::STANDARD.decode(&sealed).unwrap()
    };
    let last = raw.len() - 1;
    raw[last] ^= 1;
    refused(
        &put(
            &h,
            &record(
                "blog",
                1,
                &module,
                Some({
                    use base64::Engine;
                    base64::engine::general_purpose::STANDARD.encode(raw)
                }),
            ),
        )
        .await,
        "secrets cannot be decrypted",
    );
    assert!(h.app_ids().is_empty(), "nothing was deployed");
    assert!(h.seen().iter().all(|l| !l.starts_with("deploy ")));
}

#[tokio::test]
async fn a_key_installed_while_the_agent_runs_is_used_at_once_without_a_restart() {
    let (h, _) = start_agent(0).await;
    let module = elf("v2-live");
    put_module(&h, &module).await;
    let id = app_id(OWNER, "blog");
    let rec = record("blog", 1, &module, Some(seal::seal_v2(&KEK, 1, &ctx(&id, 1), br#"{"K":"v"}"#)));
    assert_eq!(put(&h, &rec).await.status, 422);
    install(&h, 1, &KEK);
    assert_eq!(put(&h, &rec).await.status, 200, "the retry opens");
    assert_eq!(snapshot_seal(&h).await["kek_fps"]["1"], json!(seal::kek_fingerprint(&KEK)));
}

#[tokio::test]
async fn a_damaged_key_file_fails_the_v2_open_but_not_the_snapshot_and_v1_still_opens() {
    let (h, _) = start_agent(0).await;
    let module = elf("v2-damaged");
    put_module(&h, &module).await;
    std::fs::create_dir_all(h.path("adapter/agent")).unwrap();
    std::fs::write(h.path("adapter/agent/secrets.kek"), "not a key\n").unwrap();
    let report = snapshot_seal(&h).await;
    assert_eq!((report["versions"].clone(), report["kek_error"].clone()), (json!([1]), json!(true)));
    let id = app_id(OWNER, "blog");
    let v1 = seal::seal(&host_public_key(&h).await, &id, br#"{"K":"v"}"#);
    assert_eq!(put(&h, &record("blog", 1, &module, Some(v1))).await.status, 200);
}
