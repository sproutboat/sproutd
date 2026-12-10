//! The host asset store, its routes, the edge route snapshot and the prune (AGENT.md section 6) against the fake admin socket.

mod common;
use common::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sproutd_api::Config;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;
use std::time::{Duration, SystemTime};

const OWNER: &str = "acct_7f3a";

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn mode(path: &Path) -> u32 {
    std::fs::metadata(path).unwrap().permissions().mode() & 0o777
}

/// A manifest over `(path, bytes)` files, all `text/plain`; returns its text and its digest.
fn manifest(files: &[(&str, &[u8])]) -> (Vec<u8>, String) {
    let map: serde_json::Map<String, Value> =
        files.iter().map(|(p, b)| (p.to_string(), json!({ "hash": sha(b), "size": b.len(), "type": "text/plain" }))).collect();
    let text = json!({ "notFound": "404-page", "runSproutFirst": ["/"], "files": map }).to_string().into_bytes();
    let digest = sha(&text);
    (text, digest)
}

fn record(project: &str, generation: u64, module: &[u8], hosts: &[&str], manifest: Option<&str>) -> Value {
    let digest = sha(module);
    json!({
        "schema": 1, "app_id": app_id(OWNER, project), "owner": OWNER, "project": project,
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
    async fn put_blob(&self, bytes: &[u8]) -> Reply {
        self.put(&format!("/v1/assets/blobs/{}", sha(bytes)), bytes).await
    }
    async fn put_manifest(&self, text: &[u8]) -> Reply {
        self.put(&format!("/v1/assets/manifests/{}", sha(text)), text).await
    }
    async fn put_module(&self, module: &[u8]) -> Reply {
        self.put(&format!("/v1/modules/{}", sha(module)), module).await
    }
    async fn put_record(&self, record: &Value) -> Reply {
        let path = format!("/v1/apps/{}", record["app_id"].as_str().unwrap());
        self.send(req("PUT", &path).json(record.clone())).await
    }
    async fn status(&self, method: &str, path: &str) -> u16 {
        self.send(req(method, path)).await.status
    }
    fn assets(&self) -> std::path::PathBuf {
        self.path("adapter/assets")
    }
    fn routes(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.assets().join("routes.json")).unwrap()).unwrap()
    }
    /// Make a stored file look `minutes` old.
    fn age(&self, rel: &str, minutes: u64) {
        let file = std::fs::OpenOptions::new().write(true).open(self.assets().join(rel)).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(minutes * 60)).unwrap();
    }
    async fn snapshot_assets(&self) -> Value {
        self.send(req("GET", "/v1/snapshot")).await.json()["assets"].clone()
    }
}

#[tokio::test]
async fn blobs_are_verified_stored_and_reported() {
    let (h, _) = start_agent(0).await;
    assert_eq!(h.snapshot_assets().await, json!({"manifests": 0, "blobs": 0, "bytes": 0, "views": 0}));
    assert!(!h.assets().exists(), "nothing is created before the first upload");

    let blob = b"hello assets".to_vec();
    let path = format!("/v1/assets/blobs/{}", sha(&blob));
    assert_eq!(h.status("HEAD", &path).await, 404);
    let ok = h.put_blob(&blob).await;
    assert_eq!((ok.status, ok.json()), (200, json!({"sha256": sha(&blob), "size": 12, "stored": true})));
    assert_eq!(h.put_blob(&blob).await.json()["stored"], false);
    assert_eq!(h.status("HEAD", &path).await, 200);
    assert_eq!(std::fs::read(h.assets().join("blobs").join(sha(&blob))).unwrap(), blob);
    assert_eq!(
        (mode(&h.assets()), mode(&h.assets().join("blobs")), mode(&h.assets().join("blobs").join(sha(&blob)))),
        (0o755, 0o755, 0o644)
    );
    let leftovers: Vec<_> = std::fs::read_dir(h.assets().join("blobs")).unwrap().collect();
    assert_eq!(leftovers.len(), 1, "no temp file left");

    // A digest that does not match the bytes, a bad digest in the path, an empty body and one past 64 MiB.
    let wrong = h.put(&format!("/v1/assets/blobs/{}", sha(b"other")), &blob).await;
    assert_eq!((wrong.status, wrong.json()["reason"].clone()), (400, json!("digest-mismatch")));
    assert!(!h.assets().join("blobs").join(sha(b"other")).exists());
    assert_eq!(h.put("/v1/assets/blobs/ABC", &blob).await.status, 404);
    // The empty file: stored as an empty file, digest checked.
    let empty = format!("/v1/assets/blobs/{}", sha(b""));
    assert!(empty.ends_with("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"));
    assert_eq!(h.put(&format!("/v1/assets/blobs/{}", sha(b"x")), b"").await.json()["reason"], "digest-mismatch");
    assert_eq!(h.status("HEAD", &empty).await, 404);
    let stored = h.put(&empty, b"").await;
    assert_eq!((stored.status, stored.json()), (200, json!({"sha256": sha(b""), "size": 0, "stored": true})));
    assert_eq!(h.put(&empty, b"").await.json()["stored"], false);
    assert_eq!(h.status("HEAD", &empty).await, 200);
    assert_eq!(std::fs::metadata(h.assets().join("blobs").join(sha(b""))).unwrap().len(), 0);
    let big = vec![7u8; 64 * 1024 * 1024 + 1];
    assert_eq!(h.put(&format!("/v1/assets/blobs/{}", sha(&big)), &big).await.status, 413);
    assert_eq!(h.status("GET", &path).await, 404, "blobs are not read back");
    assert_eq!(h.send(req("PUT", &path).token(None)).await.status, 401);

    assert_eq!(h.snapshot_assets().await, json!({"manifests": 0, "blobs": 2, "bytes": 12, "views": 0}));
}

#[tokio::test]
async fn the_missing_endpoint_lists_absent_digests_once() {
    let (h, _) = start_agent(0).await;
    h.put_blob(b"one").await;
    let post = |body: Value| h.send(req("POST", "/v1/assets/missing").json(body));
    let r = post(json!({"sha256": [sha(b"one"), sha(b"two"), sha(b"two"), sha(b"three")]})).await;
    assert_eq!((r.status, r.json()), (200, json!({"missing": [sha(b"two"), sha(b"three")]})));
    assert_eq!(post(json!({"sha256": []})).await.json(), json!({"missing": []}));
    assert_eq!(post(json!({"sha256": ["nope"]})).await.status, 400);
    assert_eq!(post(json!({"nope": []})).await.status, 400);
    assert_eq!(h.send(Req { body: b"not json".to_vec(), ..req("POST", "/v1/assets/missing") }).await.status, 400);
    let many: Vec<String> = (0..sproutd_api::assets::MAX_MISSING_QUERY + 1).map(|i| sha(i.to_string().as_bytes())).collect();
    assert_eq!(post(json!({ "sha256": many[..sproutd_api::assets::MAX_MISSING_QUERY] })).await.status, 200);
    assert_eq!(post(json!({ "sha256": many })).await.status, 413);
}

#[tokio::test]
async fn a_manifest_needs_its_digest_its_format_and_its_blobs() {
    let (h, _) = start_agent(0).await;
    let files: Vec<(String, Vec<u8>)> = (0..150).map(|i| (format!("/f{i}.txt"), format!("file {i}").into_bytes())).collect();
    let borrowed: Vec<(&str, &[u8])> = files.iter().map(|(p, b)| (p.as_str(), b.as_slice())).collect();
    let (text, digest) = manifest(&borrowed);
    let path = format!("/v1/assets/manifests/{digest}");

    let wrong = h.put(&format!("/v1/assets/manifests/{}", sha(b"x")), &text).await;
    assert_eq!((wrong.status, wrong.json()["reason"].clone()), (400, json!("digest-mismatch")));
    let (bad, bad_digest) = (br#"{"notFound":"none","runSproutFirst":false,"files":{"/a/../b":{}}}"#.to_vec(), String::new());
    let refused = h.put(&format!("/v1/assets/manifests/{}", sha(&bad)), &bad).await;
    assert_eq!((refused.status, refused.json()["path"].clone()), (400, json!("files./a/../b")), "{bad_digest}");
    let huge = vec![b' '; 4 * 1024 * 1024 + 1];
    assert_eq!(h.put(&format!("/v1/assets/manifests/{}", sha(&huge)), &huge).await.status, 413);

    // None of the 150 blobs is stored: 409, the first 100 listed in manifest order.
    let none = h.put(&path, &text).await;
    assert_eq!(none.status, 409);
    let body = none.json();
    assert_eq!(body["reason"], "assets-missing");
    assert_eq!(body["missing_count"], 150);
    let listed: Vec<&str> = body["missing"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    assert_eq!(listed.len(), 100);
    assert!(listed.iter().all(|m| files.iter().any(|(_, b)| sha(b) == *m)));
    assert_eq!(h.status("HEAD", &path).await, 404);

    for (_, bytes) in &files[..149] {
        h.put_blob(bytes).await;
    }
    let one = h.put(&path, &text).await;
    assert_eq!(one.json()["missing"], json!([sha(&files[149].1)]));
    h.put_blob(&files[149].1).await;

    let ok = h.put(&path, &text).await;
    let total: usize = files.iter().map(|(_, b)| b.len()).sum();
    assert_eq!(
        (ok.status, ok.json()),
        (200, json!({"sha256": digest, "ref": format!("assets/{digest}"), "files": 150, "bytes": total, "stored": true}))
    );
    assert_eq!(h.put(&path, &text).await.json()["stored"], false);
    assert_eq!(h.status("HEAD", &path).await, 200);
    let stored = h.assets().join("manifests").join(format!("{digest}.json"));
    assert_eq!((std::fs::read(&stored).unwrap(), mode(&stored), mode(&h.assets().join("manifests"))), (text, 0o644, 0o755));
    let snapshot = h.snapshot_assets().await;
    assert_eq!((snapshot["manifests"].clone(), snapshot["blobs"].clone()), (json!(1), json!(150)));
}

#[tokio::test]
async fn a_record_naming_a_manifest_waits_for_it_and_the_edge_snapshot_follows_the_records() {
    let (h, _) = start_agent(0).await;
    let module = elf("site");
    let (text, digest) = manifest(&[("/index.html", b"<h1>hi</h1>"), ("/404.html", b"nope")]);
    let r = record("site", 1, &module, &["a.example.com", "b.example.com"], Some(&digest));

    // The module is checked first, then the manifest.
    let first = h.put_record(&r).await;
    assert_eq!((first.status, first.json()["reason"].clone()), (409, json!("module-missing")));
    h.put_module(&module).await;
    let second = h.put_record(&r).await;
    assert_eq!((second.status, second.json()["reason"].clone()), (409, json!("assets-missing")));
    assert!(h.app_ids().is_empty(), "nothing was applied");
    assert!(!h.assets().join("routes.json").exists());

    h.put_blob(b"<h1>hi</h1>").await;
    h.put_blob(b"nope").await;
    assert_eq!(h.put_manifest(&text).await.status, 200);
    let applied = h.put_record(&r).await;
    assert_eq!((applied.status, applied.json()["state"].clone()), (200, json!("applied")));

    let dir = h.assets();
    let id = app_id(OWNER, "site");
    let entry = |host: &str| json!({"hostname": host, "app_id": id, "manifest": format!("{}/manifests/{digest}.json", dir.display()), "blobs": format!("{}/blobs", dir.display())});
    assert_eq!(h.routes(), json!({"version": 1, "apps": [entry("a.example.com"), entry("b.example.com")]}));
    let file = h.assets().join("routes.json");
    let expected = format!(
        "{{\"version\":1,\"apps\":[{{\"hostname\":\"a.example.com\",\"app_id\":\"{id}\",\"manifest\":\"{d}/manifests/{digest}.json\",\"blobs\":\"{d}/blobs\"}},{{\"hostname\":\"b.example.com\",\"app_id\":\"{id}\",\"manifest\":\"{d}/manifests/{digest}.json\",\"blobs\":\"{d}/blobs\"}}]}}\n",
        d = dir.display()
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), expected);
    assert_eq!(mode(&file), 0o644);

    // Records without assets, and inactive ones, have no entry; a host name sorts into place.
    let plain = record("blog", 1, &module, &["0.example.com"], None);
    assert_eq!(h.put_record(&plain).await.status, 200);
    let mut off = record("off", 1, &module, &["z.example.com"], Some(&digest));
    off["active"] = json!(false);
    assert_eq!(h.put_record(&off).await.status, 200);
    let hosts = |v: &Value| v["apps"].as_array().unwrap().iter().map(|a| a["hostname"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(hosts(&h.routes()), ["a.example.com", "b.example.com"]);

    // Unchanged content is not rewritten (the edge polls the mtime): a reconcile pass leaves the very same file.
    let before = std::fs::metadata(&file).unwrap();
    std::thread::sleep(Duration::from_millis(20));
    h.send(req("POST", "/v1/reconcile")).await;
    let after = std::fs::metadata(&file).unwrap();
    assert_eq!(
        (before.modified().unwrap(), std::os::unix::fs::MetadataExt::ino(&before)),
        (after.modified().unwrap(), std::os::unix::fs::MetadataExt::ino(&after))
    );

    // A new generation with other hosts moves the entries; dropping the manifest drops them.
    let moved = record("site", 2, &module, &["c.example.com"], Some(&digest));
    assert_eq!(h.put_record(&moved).await.status, 200);
    assert_eq!(hosts(&h.routes()), ["c.example.com"]);
    let bare = record("site", 3, &module, &["c.example.com"], None);
    assert_eq!(h.put_record(&bare).await.status, 200);
    assert_eq!(h.routes(), json!({"version": 1, "apps": []}));
    let again = record("site", 4, &module, &["c.example.com"], Some(&digest));
    assert_eq!(h.put_record(&again).await.status, 200);
    assert_eq!(hosts(&h.routes()), ["c.example.com"]);

    // A delete removes the entry at once.
    assert_eq!(h.status("DELETE", &format!("/v1/apps/{id}?record_generation=5")).await, 200);
    assert_eq!(h.routes(), json!({"version": 1, "apps": []}));
}

#[tokio::test]
async fn no_snapshot_is_written_without_an_assets_directory_or_the_variable() {
    let (mut h, _) = start_agent(0).await;
    let module = elf("plain");
    h.put_module(&module).await;
    assert_eq!(h.put_record(&record("blog", 1, &module, &["blog.example.com"], None)).await.status, 200);
    assert!(!h.assets().exists(), "a Community-style host gets no assets directory and no routes.json");
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(!h.assets().exists());

    // With the variable set the snapshot is written wherever it points, even with no asset ever uploaded.
    let target = h.path("edge/routes.json");
    h.boot(Config { edge_routes: Some(target.to_string_lossy().into()), ..h.config(Some(HOST_ID), 0) });
    assert_eq!(h.send(req("POST", "/v1/reconcile")).await.status, 200);
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "{\"version\":1,\"apps\":[]}\n");
}

#[tokio::test]
async fn the_configured_assets_directory_replaces_the_default() {
    let (mut h, _) = start_agent(0).await;
    let dir = h.path("elsewhere");
    h.boot(Config { assets_dir: Some(dir.to_string_lossy().into()), ..h.config(Some(HOST_ID), 0) });
    assert_eq!(h.put_blob(b"x").await.status, 200);
    assert!(dir.join("blobs").join(sha(b"x")).is_file() && !h.assets().exists());
}

#[tokio::test]
async fn a_record_stored_before_the_field_existed_is_not_a_conflict() {
    let (h, _) = start_agent(0).await;
    let module = elf("old");
    h.put_module(&module).await;
    let r = record("blog", 1, &module, &[], None);
    assert_eq!(h.put_record(&r).await.status, 200);
    // Rewrite the row as the previous version stored it: no key in the text, the digest of that text.
    let id = app_id(OWNER, "blog");
    let conn = rusqlite::Connection::open(h.path("adapter/records.sqlite")).unwrap();
    let text: String = conn.query_row("SELECT record FROM records WHERE app_id = ?1", [&id], |row| row.get(0)).unwrap();
    let mut value: Value = serde_json::from_str(&text).unwrap();
    assert!(value.as_object_mut().unwrap().remove("assets_manifest_ref").is_some(), "the key is always written");
    let old = serde_json::to_string(&value).unwrap();
    conn.execute("UPDATE records SET record = ?2, record_sha256 = ?3 WHERE app_id = ?1", rusqlite::params![id, old, sha(old.as_bytes())])
        .unwrap();
    let again = h.put_record(&r).await;
    assert_eq!((again.status, again.json()["unchanged"].clone()), (200, json!(true)));
    // The same generation with a manifest named is a real change.
    let (_, digest) = manifest(&[("/a", b"a")]);
    let changed = h.put_record(&record("blog", 1, &module, &[], Some(&digest))).await;
    assert_eq!((changed.status, changed.json()["reason"].clone()), (409, json!("conflict")));
}

#[tokio::test]
async fn the_prune_keeps_what_live_records_name_and_what_is_young() {
    let (h, _) = start_agent(0).await;
    let module = elf("prune");
    h.put_module(&module).await;
    let (kept_text, kept) = manifest(&[("/k", b"kept file")]);
    let (loose_text, loose) = manifest(&[("/l", b"loose file"), ("/shared", b"kept file")]);
    for blob in [&b"kept file"[..], b"loose file", b"orphan"] {
        h.put_blob(blob).await;
    }
    h.put_manifest(&kept_text).await;
    h.put_manifest(&loose_text).await;
    assert_eq!(h.put_record(&record("site", 1, &module, &["a.example.com"], Some(&kept))).await.status, 200);

    // Everything is young: nothing goes.
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(h.snapshot_assets().await["blobs"], 3);
    assert_eq!(h.snapshot_assets().await["manifests"], 2);

    // Old and unreferenced goes; old and referenced stays, with the blobs it names; the young manifest keeps its blobs.
    for rel in [
        format!("manifests/{kept}.json"),
        format!("blobs/{}", sha(b"kept file")),
        format!("blobs/{}", sha(b"loose file")),
        format!("blobs/{}", sha(b"orphan")),
    ] {
        h.age(&rel, 11);
    }
    h.send(req("POST", "/v1/reconcile")).await;
    let have = |rel: String| h.assets().join(rel).exists();
    assert!(have(format!("manifests/{kept}.json")) && have(format!("blobs/{}", sha(b"kept file"))));
    assert!(have(format!("manifests/{loose}.json")), "younger than the grace");
    assert!(have(format!("blobs/{}", sha(b"loose file"))), "named by a manifest that is kept");
    assert!(!have(format!("blobs/{}", sha(b"orphan"))));

    // Now the loose manifest is old too: it and its own blob go, the blob the live manifest shares stays.
    h.age(&format!("manifests/{loose}.json"), 11);
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(!have(format!("manifests/{loose}.json")) && !have(format!("blobs/{}", sha(b"loose file"))));
    assert!(have(format!("blobs/{}", sha(b"kept file"))));
    assert_eq!(h.snapshot_assets().await, json!({"manifests": 1, "blobs": 1, "bytes": 9 + kept_text.len(), "views": 1}));

    // Deleting the app unreferences its manifest, which is old already: the pass takes it and its blobs.
    let id = app_id(OWNER, "site");
    assert_eq!(h.status("DELETE", &format!("/v1/apps/{id}?record_generation=2")).await, 200);
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(h.snapshot_assets().await, json!({"manifests": 0, "blobs": 0, "bytes": 0, "views": 0}));
}

#[tokio::test]
async fn a_reupload_refreshes_the_age_and_the_tick_prunes_too() {
    let (mut h, _) = start_agent(0).await;
    let module = elf("tick");
    h.put_module(&module).await;
    h.put_record(&record("blog", 1, &module, &[], None)).await;
    h.put_blob(b"again").await;
    h.age(&format!("blobs/{}", sha(b"again")), 11);
    h.put_blob(b"again").await;
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(h.snapshot_assets().await["blobs"], 1, "a re-upload made it young again");
    h.age(&format!("blobs/{}", sha(b"again")), 11);
    h.restart_agent(30).await;
    for _ in 0..50 {
        if h.snapshot_assets().await["blobs"] == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the timer did not prune");
}

#[tokio::test]
async fn a_failing_newer_generation_keeps_the_applied_one_in_the_snapshot_and_the_prune() {
    let (h, _) = start_agent(0).await;
    let module = elf("live");
    h.put_module(&module).await;
    let (text1, m1) = manifest(&[("/a", b"first")]);
    let (text2, m2) = manifest(&[("/b", b"second")]);
    for blob in [&b"first"[..], b"second"] {
        h.put_blob(blob).await;
    }
    h.put_manifest(&text1).await;
    h.put_manifest(&text2).await;
    assert_eq!(h.put_record(&record("site", 2, &module, &["a.example.com"], Some(&m1))).await.status, 200);
    let hosts = |v: &Value| v["apps"].as_array().unwrap().iter().map(|a| a["hostname"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    let manifests =
        |v: &Value| v["apps"].as_array().unwrap().iter().map(|a| a["manifest"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert!(manifests(&h.routes())[0].contains(&m1));

    // Generation 3 (other manifest, one more host) fails at the host step: sproutd still runs generation 2.
    h.fake.lock().unwrap().failures.insert("host".into(), "error boom".into());
    let failed = h.put_record(&record("site", 3, &module, &["a.example.com", "b.example.com"], Some(&m2))).await;
    assert_eq!(failed.json()["reason"], "apply-failed");
    assert_eq!(hosts(&h.routes()), ["a.example.com"]);
    assert!(manifests(&h.routes())[0].contains(&m1));

    // Both manifests are referenced (the newest record's and the applied one's): old, they survive a pass that fails again.
    h.age(&format!("manifests/{m1}.json"), 11);
    h.age(&format!("manifests/{m2}.json"), 11);
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(h.assets().join(format!("manifests/{m1}.json")).exists() && h.assets().join(format!("manifests/{m2}.json")).exists());
    assert_eq!(hosts(&h.routes()), ["a.example.com"]);

    // The retry succeeds: the snapshot moves, and the old manifest becomes prunable on the next pass.
    h.fake.lock().unwrap().failures.clear();
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(hosts(&h.routes()), ["a.example.com", "b.example.com"]);
    assert!(manifests(&h.routes()).iter().all(|m| m.contains(&m2)));
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(!h.assets().join(format!("manifests/{m1}.json")).exists());
}

#[tokio::test]
async fn a_database_from_before_applied_record_is_migrated_and_keeps_serving() {
    let (mut h, _) = start_agent(0).await;
    std::fs::create_dir_all(h.path("adapter")).unwrap();
    let conn = rusqlite::Connection::open(h.path("adapter/records.sqlite")).unwrap();
    conn.execute_batch(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
         CREATE TABLE records (app_id TEXT PRIMARY KEY, owner TEXT, project TEXT, record_generation INTEGER NOT NULL,
           placement_generation INTEGER NOT NULL, record TEXT, record_sha256 TEXT, received_at TEXT NOT NULL,
           applied_generation INTEGER, applied_at TEXT, state TEXT NOT NULL, error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
           next_attempt_at TEXT, deleted INTEGER NOT NULL DEFAULT 0, applied_rate TEXT);
         CREATE TABLE owners (owner TEXT PRIMARY KEY, placement_generation INTEGER NOT NULL);",
    )
    .unwrap();
    drop(conn);
    h.restart_agent(0).await;
    let module = elf("mig");
    h.put_module(&module).await;
    assert_eq!(h.put_record(&record("blog", 1, &module, &[], None)).await.status, 200);
    let conn = rusqlite::Connection::open(h.path("adapter/records.sqlite")).unwrap();
    let kept: Option<String> = conn.query_row("SELECT applied_record FROM records", [], |r| r.get(0)).unwrap();
    assert!(kept.unwrap().contains("\"record_generation\":1"));
}

#[tokio::test]
async fn an_existing_assets_root_keeps_its_mode_and_new_directories_are_0755() {
    let (mut h, _) = start_agent(0).await;
    let root = h.path("prepared");
    std::fs::create_dir(&root).unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o750)).unwrap();
    h.boot(Config { assets_dir: Some(root.to_string_lossy().into()), ..h.config(Some(HOST_ID), 0) });
    assert_eq!(h.put_blob(b"x").await.status, 200);
    assert_eq!((mode(&root), mode(&root.join("blobs"))), (0o750, 0o755));
}

#[tokio::test]
async fn blobs_reported_present_are_touched_so_a_prune_cannot_take_them() {
    let (h, _) = start_agent(0).await;
    let module = elf("touch");
    h.put_module(&module).await;
    h.put_record(&record("blog", 1, &module, &[], None)).await;
    h.put_blob(b"old").await;
    h.age(&format!("blobs/{}", sha(b"old")), 11);
    let r = h.send(req("POST", "/v1/assets/missing").json(json!({"sha256": [sha(b"old")]}))).await;
    assert_eq!(r.json(), json!({"missing": []}));
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(h.assets().join(format!("blobs/{}", sha(b"old"))).exists(), "touched by the missing check");

    // A HEAD of a manifest touches it too.
    let (text, digest) = manifest(&[("/o", b"old")]);
    h.put_manifest(&text).await;
    h.age(&format!("manifests/{digest}.json"), 11);
    assert_eq!(h.status("HEAD", &format!("/v1/assets/manifests/{digest}")).await, 200);
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(h.assets().join(format!("manifests/{digest}.json")).exists());
}

#[tokio::test]
async fn the_routes_temp_file_is_one_fixed_sibling_and_gone_after_a_write() {
    let (h, _) = start_agent(0).await;
    let module = elf("tmp");
    h.put_module(&module).await;
    let (text, digest) = manifest(&[("/a", b"a")]);
    h.put_blob(b"a").await;
    h.put_manifest(&text).await;
    h.put_record(&record("site", 1, &module, &["a.example.com"], Some(&digest))).await;
    let names: Vec<String> =
        std::fs::read_dir(h.assets()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(names.contains(&"routes.json".to_string()) && !names.iter().any(|n| n.ends_with(".tmp")), "{names:?}");
}

#[tokio::test]
async fn path_routes_on_one_hostname_are_separate_snapshot_entries_sorted_by_hostname_then_path() {
    let (h, _) = start_agent(0).await;
    let module = elf("site");
    let (text, digest) = manifest(&[("/index.html", b"<h1>hi</h1>"), ("/404.html", b"nope")]);
    h.put_module(&module).await;
    h.put_blob(b"<h1>hi</h1>").await;
    h.put_blob(b"nope").await;
    assert_eq!(h.put_manifest(&text).await.status, 200);

    // Three records on one hostname: the root app, and two path-scoped ones (one also has its own hostname).
    let root = record("root", 1, &module, &["example.com"], Some(&digest));
    let docs = record("docs", 1, &module, &["docs.example.com", "example.com/docs"], Some(&digest));
    let shop = record("shop", 1, &module, &["example.com/shop/v1"], Some(&digest));
    for r in [&shop, &docs, &root] {
        assert_eq!(h.put_record(r).await.status, 200);
    }
    let dir = h.assets();
    let (root_id, docs_id, shop_id) = (app_id(OWNER, "root"), app_id(OWNER, "docs"), app_id(OWNER, "shop"));
    let manifest_path = format!("{}/manifests/{digest}.json", dir.display());
    let blobs = format!("{}/blobs", dir.display());
    let entry = |host: &str, path: Option<&str>, id: &str| {
        let mut e = json!({"hostname": host});
        if let Some(p) = path {
            e["path"] = json!(p);
        }
        e["app_id"] = json!(id);
        e["manifest"] = json!(manifest_path);
        e["blobs"] = json!(blobs);
        e
    };
    assert_eq!(
        h.routes(),
        json!({"version": 1, "apps": [
            entry("docs.example.com", None, &docs_id),
            entry("example.com", None, &root_id),
            entry("example.com", Some("/docs"), &docs_id),
            entry("example.com", Some("/shop/v1"), &shop_id),
        ]})
    );
    // A bare entry has no `path` key at all, so a reader that predates path routes still understands it.
    let text = std::fs::read_to_string(dir.join("routes.json")).unwrap();
    assert!(text.contains(&format!("{{\"hostname\":\"example.com\",\"app_id\":\"{root_id}\"")), "{text}");
    assert!(text.contains(&format!("{{\"hostname\":\"example.com\",\"path\":\"/docs\",\"app_id\":\"{docs_id}\"")), "{text}");

    // Dropping a path entry's record leaves the others.
    assert_eq!(h.status("DELETE", &format!("/v1/apps/{docs_id}?record_generation=2")).await, 200);
    let remaining: Vec<String> = h.routes()["apps"].as_array().unwrap().iter().map(|a| a["app_id"].as_str().unwrap().to_string()).collect();
    assert_eq!(remaining, [root_id, shop_id]);
}

// The per-deployment views (AGENT.md section 6): what the host confines a worker to.

fn names(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    v.sort();
    v
}

impl Harness {
    fn view(&self, project: &str) -> std::path::PathBuf {
        self.assets().join("views").join(app_id(OWNER, project))
    }
}

#[tokio::test]
async fn a_view_holds_a_copy_of_the_applied_manifest_and_hardlinks_of_its_blobs() {
    let (h, _) = start_agent(0).await;
    let module = elf("view");
    h.put_module(&module).await;
    let (text, digest) = manifest(&[("/index.html", b"<h1>hi</h1>"), ("/a/b.txt", b"bee"), ("/dup.txt", b"bee")]);
    for blob in [&b"<h1>hi</h1>"[..], b"bee"] {
        h.put_blob(blob).await;
    }
    h.put_manifest(&text).await;
    assert!(!h.assets().join("views").exists(), "no view before a record is applied");
    assert_eq!(h.put_record(&record("site", 1, &module, &["a.example.com"], Some(&digest))).await.status, 200);

    let view = h.view("site");
    assert_eq!(names(&view), ["blobs", "manifest.json"]);
    assert_eq!(std::fs::read(view.join("manifest.json")).unwrap(), text);
    let copy = std::fs::symlink_metadata(view.join("manifest.json")).unwrap();
    let stored = std::fs::metadata(h.assets().join("manifests").join(format!("{digest}.json"))).unwrap();
    assert!(copy.file_type().is_file() && copy.ino() != stored.ino(), "a copy, not a link");
    assert_eq!(names(&view.join("blobs")), {
        let mut v = vec![sha(b"<h1>hi</h1>"), sha(b"bee")];
        v.sort();
        v
    });
    for blob in [&b"<h1>hi</h1>"[..], b"bee"] {
        let linked = std::fs::metadata(view.join("blobs").join(sha(blob))).unwrap();
        let original = std::fs::metadata(h.assets().join("blobs").join(sha(blob))).unwrap();
        assert_eq!((linked.ino(), linked.dev(), linked.nlink()), (original.ino(), original.dev(), 2));
    }
    assert_eq!(
        (mode(&h.assets().join("views")), mode(&view), mode(&view.join("blobs")), mode(&view.join("manifest.json"))),
        (0o755, 0o755, 0o755, 0o644)
    );
    assert_eq!(mode(&view.join("blobs").join(sha(b"bee"))), 0o644);
    assert_eq!(h.snapshot_assets().await["views"], 1);
    // The edge snapshot is unchanged by the views.
    assert!(!h.routes()["apps"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn an_applied_record_without_assets_gets_an_empty_view_and_losing_them_empties_it() {
    let (h, _) = start_agent(0).await;
    let module = elf("empty");
    h.put_module(&module).await;
    std::fs::create_dir_all(h.assets()).unwrap();
    assert_eq!(h.put_record(&record("blog", 1, &module, &["blog.example.com"], None)).await.status, 200);
    assert!(h.view("blog").is_dir());
    assert!(names(&h.view("blog")).is_empty());
    assert_eq!(mode(&h.view("blog")), 0o755);

    // Assets arrive, then go: the view is emptied at once, the directory stays.
    let (text, digest) = manifest(&[("/i", b"i")]);
    h.put_blob(b"i").await;
    h.put_manifest(&text).await;
    assert_eq!(h.put_record(&record("blog", 2, &module, &["blog.example.com"], Some(&digest))).await.status, 200);
    let ino = std::fs::metadata(h.view("blog")).unwrap().ino();
    assert_eq!(names(&h.view("blog")), ["blobs", "manifest.json"]);
    assert_eq!(h.put_record(&record("blog", 3, &module, &["blog.example.com"], None)).await.status, 200);
    assert!(names(&h.view("blog")).is_empty());
    assert_eq!(std::fs::metadata(h.view("blog")).unwrap().ino(), ino, "the directory is never replaced");
}

#[tokio::test]
async fn old_blobs_stay_until_the_manifest_is_ten_minutes_old_and_a_reconcile_prunes_them() {
    let (h, _) = start_agent(0).await;
    let module = elf("swap");
    h.put_module(&module).await;
    let (t1, m1) = manifest(&[("/a", b"first"), ("/shared", b"shared")]);
    let (t2, m2) = manifest(&[("/b", b"second"), ("/shared", b"shared")]);
    for blob in [&b"first"[..], b"second", b"shared"] {
        h.put_blob(blob).await;
    }
    h.put_manifest(&t1).await;
    h.put_manifest(&t2).await;
    assert_eq!(h.put_record(&record("site", 1, &module, &[], Some(&m1))).await.status, 200);
    let view = h.view("site");
    let ino = std::fs::metadata(&view).unwrap().ino();
    assert_eq!(std::fs::read(view.join("manifest.json")).unwrap(), t1);

    // The new generation: new blobs linked, manifest swapped, the old blob kept for a retiring worker.
    assert_eq!(h.put_record(&record("site", 2, &module, &[], Some(&m2))).await.status, 200);
    assert_eq!(std::fs::read(view.join("manifest.json")).unwrap(), t2);
    let have = |b: &[u8]| view.join("blobs").join(sha(b)).exists();
    assert!(have(b"first") && have(b"second") && have(b"shared"));
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(have(b"first"), "the manifest is young");

    // Ten minutes after the swap the pass takes what the manifest does not name.
    h.age(&format!("views/{}/manifest.json", app_id(OWNER, "site")), 11);
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(!have(b"first") && have(b"second") && have(b"shared"));
    assert_eq!(std::fs::metadata(&view).unwrap().ino(), ino);
    // The store's own blob is untouched by the view's prune.
    assert!(h.assets().join("blobs").join(sha(b"first")).exists());
}

#[tokio::test]
async fn deleted_and_stray_views_go_and_nothing_outside_the_view_is_followed() {
    let (h, _) = start_agent(0).await;
    let module = elf("stray");
    h.put_module(&module).await;
    let (text, digest) = manifest(&[("/i", b"i")]);
    h.put_blob(b"i").await;
    h.put_manifest(&text).await;
    assert_eq!(h.put_record(&record("site", 1, &module, &[], Some(&digest))).await.status, 200);
    let views = h.assets().join("views");
    let outside = h.path("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("secret"), b"secret").unwrap();

    // Stray entries: a view dir of no record, a symlink named like an app id, and a name that is no app id (left alone).
    let ghost = "ghost_0123456789ab";
    std::fs::create_dir_all(views.join(ghost).join("blobs")).unwrap();
    std::fs::write(views.join(ghost).join("blobs").join("x"), b"x").unwrap();
    std::os::unix::fs::symlink(&outside, views.join("link_0123456789ab")).unwrap();
    std::fs::create_dir(views.join("not an id")).unwrap();
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(names(&views), ["not an id".to_string(), app_id(OWNER, "site")]);
    assert_eq!(std::fs::read(outside.join("secret")).unwrap(), b"secret");

    // A symlink where the app's own view should be, and a symlink where one of its blobs should be, are replaced and not followed.
    let id = app_id(OWNER, "site");
    std::fs::remove_dir_all(views.join(&id)).unwrap();
    std::os::unix::fs::symlink(&outside, views.join(&id)).unwrap();
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(std::fs::symlink_metadata(views.join(&id)).unwrap().is_dir());
    assert_eq!(names(&outside), ["secret"], "nothing was written through the link");
    let blob = views.join(&id).join("blobs").join(sha(b"i"));
    std::fs::remove_file(&blob).unwrap();
    std::os::unix::fs::symlink(outside.join("secret"), &blob).unwrap();
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(std::fs::symlink_metadata(&blob).unwrap().file_type().is_file(), "a regular hardlink again");
    assert_eq!(std::fs::read(&blob).unwrap(), b"i");
    assert_eq!(std::fs::read(outside.join("secret")).unwrap(), b"secret");

    // A delete removes the view at once.
    assert_eq!(h.status("DELETE", &format!("/v1/apps/{id}?record_generation=2")).await, 200);
    assert!(!views.join(&id).exists());
    assert_eq!(h.snapshot_assets().await["views"], 0);
}

#[tokio::test]
async fn a_view_that_cannot_be_built_does_not_fail_the_apply_and_is_retried() {
    let (h, _) = start_agent(0).await;
    let module = elf("fail");
    h.put_module(&module).await;
    let (text, digest) = manifest(&[("/i", b"i"), ("/j", b"j")]);
    h.put_blob(b"i").await;
    h.put_blob(b"j").await;
    h.put_manifest(&text).await;
    // The store loses a blob after the manifest was accepted.
    std::fs::remove_file(h.assets().join("blobs").join(sha(b"j"))).unwrap();
    let applied = h.put_record(&record("site", 1, &module, &["a.example.com"], Some(&digest))).await;
    assert_eq!((applied.status, applied.json()["state"].clone()), (200, json!("applied")));
    assert!(!h.view("site").join("manifest.json").exists(), "the manifest is swapped in only once every blob is linked");
    h.put_blob(b"j").await;
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(std::fs::read(h.view("site").join("manifest.json")).unwrap(), text);
    assert!(h.view("site").join("blobs").join(sha(b"j")).is_file());
}

#[tokio::test]
async fn a_views_directory_that_is_a_link_is_refused_and_a_host_without_assets_gets_none() {
    let (h, _) = start_agent(0).await;
    let module = elf("root");
    h.put_module(&module).await;
    assert_eq!(h.put_record(&record("blog", 1, &module, &[], None)).await.status, 200);
    assert!(!h.assets().exists(), "no assets directory, no views");

    let outside = h.path("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::create_dir_all(h.assets()).unwrap();
    std::os::unix::fs::symlink(&outside, h.assets().join("views")).unwrap();
    assert_eq!(h.put_record(&record("blog", 2, &module, &[], None)).await.status, 200);
    h.send(req("POST", "/v1/reconcile")).await;
    assert!(names(&outside).is_empty(), "nothing is created through a linked views directory");
}

#[tokio::test]
async fn the_view_of_an_app_with_a_live_row_that_is_not_applied_yet_is_never_removed() {
    // A first deployment is a row from the moment it is accepted; its worker can start (and be granted the view directory by inode)
    // before the record is marked applied. Another app's pass must not remove that directory, whatever the row's state.
    let (h, _) = start_agent(0).await;
    let (a, b) = (elf("kept-a"), elf("kept-b"));
    h.put_module(&a).await;
    h.put_module(&b).await;
    std::fs::create_dir_all(h.assets()).unwrap();
    assert_eq!(h.put_record(&record("okay", 1, &a, &["ok.example.com"], None)).await.status, 200);
    h.fake.lock().unwrap().failures.insert("host".into(), "error boom".into());
    let res = h.put_record(&record("fresh", 1, &b, &["new.example.com"], None)).await;
    assert_eq!((res.status, res.json()["state"].clone()), (409, json!("failed")));
    let got = h.send(req("GET", &format!("/v1/apps/{}", app_id(OWNER, "fresh")))).await.json();
    assert_eq!(got["applied_generation"], Value::Null, "a live row with nothing applied");

    // What the worker's spawn does: create the app's directory under the views root.
    let id = app_id(OWNER, "fresh");
    let dir = h.assets().join("views").join(&id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("marker"), b"m").unwrap();
    let ino = std::fs::metadata(&dir).unwrap().ino();
    let ghost = h.assets().join("views").join("ghost_0123456789ab");
    std::fs::create_dir_all(&ghost).unwrap();

    // Another app's change, and a reconcile pass: both sync the views.
    assert_eq!(h.put_record(&record("okay", 2, &a, &["ok.example.com"], None)).await.status, 200);
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(std::fs::metadata(&dir).unwrap().ino(), ino, "the same directory (a worker's grant is on its inode)");
    assert_eq!(std::fs::read(dir.join("marker")).unwrap(), b"m");
    assert!(!ghost.exists(), "a view of no row still goes");
    assert!(h.view("okay").is_dir());

    // Once the app is deleted its view goes.
    assert_eq!(h.status("DELETE", &format!("/v1/apps/{id}?record_generation=2")).await, 200);
    assert!(!dir.exists());
}

#[tokio::test]
async fn a_stored_manifest_that_is_a_symlink_is_refused_and_the_view_keeps_its_manifest() {
    let (h, _) = start_agent(0).await;
    let module = elf("nofollow");
    h.put_module(&module).await;
    let (text, digest) = manifest(&[("/i", b"i")]);
    let (other_text, other) = manifest(&[("/o", b"other")]);
    for blob in [&b"i"[..], b"other"] {
        h.put_blob(blob).await;
    }
    h.put_manifest(&text).await;
    h.put_manifest(&other_text).await;
    assert_eq!(h.put_record(&record("site", 1, &module, &["a.example.com"], Some(&digest))).await.status, 200);
    let view = h.view("site");
    assert_eq!(std::fs::read(view.join("manifest.json")).unwrap(), text);

    // The stored manifest becomes a link to another valid manifest: reading it would copy that one into the view.
    let stored = h.assets().join("manifests").join(format!("{digest}.json"));
    std::fs::remove_file(&stored).unwrap();
    std::os::unix::fs::symlink(h.assets().join("manifests").join(format!("{other}.json")), &stored).unwrap();
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(std::fs::read(view.join("manifest.json")).unwrap(), text, "the view keeps its manifest");
    assert_eq!(names(&view.join("blobs")), [sha(b"i")], "nothing of the linked manifest was linked into the view");

    // A real file again: the view is in sync.
    std::fs::remove_file(&stored).unwrap();
    std::fs::write(&stored, &text).unwrap();
    h.send(req("POST", "/v1/reconcile")).await;
    assert_eq!(std::fs::read(view.join("manifest.json")).unwrap(), text);
}
