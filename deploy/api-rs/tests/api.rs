//! The Rust counterpart of deploy/adapter/adapter.test.ts: the same scenarios against a fake admin socket, plus the
//! contract points BEHAVIOUR.md lists.

mod common;
use common::*;
use serde_json::{json, Value};
use std::fs;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

fn names(dir: &std::path::Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    v.sort();
    v
}

#[tokio::test]
async fn every_call_needs_the_token() {
    let h = start().await;
    assert_eq!(h.send(req("GET", "/v1/health").token(None)).await.status, 401);
    assert_eq!(h.send(req("GET", "/v1/health").token(Some(&"x".repeat(40)))).await.status, 401);
    let ok = h.send(req("GET", "/v1/health")).await;
    assert_eq!(ok.status, 200);
    assert_eq!(ok.content_type.as_deref(), Some("application/json;charset=utf-8"));
    assert_eq!(ok.body, br#"{"ok":true,"apps":0}"#);
    // The token alone, without the Bearer prefix, is accepted; auth is checked before routing.
    let mut bare = req("GET", "/v1/health");
    bare.token = None;
    bare.headers.push(("Authorization", TOKEN.into()));
    assert_eq!(h.send(bare).await.status, 200);
    assert_eq!(h.send(req("GET", "/nope").token(None)).await.status, 401);
}

#[tokio::test]
async fn app_ids_are_derived_per_owner_and_never_accepted_from_the_caller() {
    let h = start().await;
    assert_ne!(app_id("alice", "blog"), app_id("bob", "blog"));
    let id = app_id("alice", "blog");
    assert!(id.starts_with("blog_") && id.len() == 17 && id[5..].bytes().all(|c| c.is_ascii_hexdigit()));
    let mine = h.deploy("alice", "blog", &elf("1"), &[]).await.json();
    let theirs = h.deploy("bob", "blog", &elf("2"), &[]).await.json();
    assert_eq!(mine["id"], app_id("alice", "blog"));
    assert_eq!(theirs["id"], app_id("bob", "blog"));
    assert_eq!(h.app_ids().len(), 2);
    // Bob cannot name Alice's app by passing her id as a project: ids are not project names.
    assert_eq!(h.send(req("GET", &format!("/v1/projects/{}", app_id("alice", "blog"))).owner("bob")).await.status, 400);
    assert_eq!(h.send(req("GET", "/v1/projects/blog")).await.status, 400);
}

#[tokio::test]
async fn deploy_stores_the_module_reports_the_version_and_keeps_no_staged_copy() {
    let h = start().await;
    let module = elf("hello");
    let res = h.deploy("alice", "blog", &module, &[]).await;
    assert_eq!(res.status, 200);
    let body = res.json();
    assert_eq!(body["vid"], sha16(&module));
    assert_eq!(body["created"], true);
    let id = body["id"].as_str().unwrap();
    assert!(names(&h.path(&format!("adapter/staging/{id}"))).is_empty());
    assert_eq!(h.deploy("alice", "blog", &module, &[]).await.json()["created"], false);
    // Key order is part of the contract (control reads fields, but diffs and logs read the text).
    assert_eq!(String::from_utf8(res.body).unwrap(), format!(r#"{{"id":"{id}","vid":"{}","created":true}}"#, sha16(&module)));
}

#[tokio::test]
async fn deploy_refuses_what_is_not_a_module_an_unexpected_hash_and_malformed_forms() {
    let h = start().await;
    assert_eq!(h.deploy("alice", "blog", b"#!/bin/sh", &[]).await.status, 400);
    assert_eq!(h.deploy("alice", "blog", &elf("x"), &[("expectedVid", &"0".repeat(16))]).await.status, 400);
    assert_eq!(h.send(req("POST", "/v1/projects/blog/deploy").owner("alice").multipart(&[])).await.status, 400);
    let no_type = h.send(Req { body: b"x".to_vec(), ..req("POST", "/v1/projects/blog/deploy").owner("alice") }).await;
    assert_eq!(
        (no_type.status, no_type.json()["error"].as_str().unwrap().to_string()),
        (400, "expected multipart: module, optional secrets and limits (JSON)".to_string())
    );
    let as_text = h.send(req("POST", "/v1/projects/blog/deploy").owner("alice").multipart(&[("module", None, &elf("x"))])).await;
    assert_eq!(as_text.json()["error"], "module is required");
    let empty = h.send(req("POST", "/v1/projects/blog/deploy").owner("alice").multipart(&[("module", Some("a.so"), b"")])).await;
    assert_eq!(empty.status, 413);
    assert_eq!(h.deploy("alice", "blog", &elf("x"), &[("secrets", "[]")]).await.json()["error"], "secrets must be a JSON object");
    assert!(h.app_ids().is_empty());
}

#[tokio::test]
async fn an_oversize_content_length_is_refused_before_anything_else() {
    let h = start().await;
    let mut s = UnixStream::connect(&h.adapter_socket).await.unwrap();
    s.write_all(b"POST /v1/projects/blog/deploy HTTP/1.1\r\nHost: a\r\nContent-Length: 99999999\r\n\r\n").await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    assert!(out.starts_with("HTTP/1.1 413"), "{out}");
}

#[tokio::test]
async fn secrets_become_a_content_addressed_file_that_survives_for_rollback_and_is_pruned_after() {
    let h = start().await;
    let id = app_id("alice", "blog");
    h.deploy("alice", "blog", &elf("1"), &[("secrets", r#"{"B":"two","A":"one"}"#)]).await;
    let dir = h.path(&format!("adapter/secrets/{id}"));
    let files = names(&dir);
    assert_eq!(files.len(), 1);
    assert_eq!(fs::read_to_string(dir.join(&files[0])).unwrap(), "#sproutd-secrets-v2\nA=one\nB=two\n");
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(fs::metadata(dir.join(&files[0])).unwrap().permissions().mode() & 0o777, 0o600);
    // New secrets, new module: the older version still names the older file, so both stay.
    h.deploy("alice", "blog", &elf("2"), &[("secrets", r#"{"A":"changed"}"#)]).await;
    assert_eq!(names(&dir).len(), 2);
    // Forget the first version, as sproutd's versions-keep would, and the file goes.
    h.fake.lock().unwrap().apps.get_mut(&id).unwrap().versions.remove(0);
    h.deploy("alice", "blog", &elf("2"), &[("secrets", r#"{"A":"changed"}"#)]).await;
    assert_eq!(names(&dir).len(), 1);
}

#[tokio::test]
async fn secrets_sproutd_cannot_carry_are_refused_by_name_and_newlines_are_escaped() {
    let h = start().await;
    let bad = json!({ "OK": "fine", "SB_TOKEN": "x", "BAD-NAME": "y", "NUL": "a\u{0}b" }).to_string();
    let res = h.deploy("alice", "blog", &elf("1"), &[("secrets", &bad)]).await;
    assert_eq!(res.status, 422);
    let mut problems: Vec<String> = res.json()["problems"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap().into()).collect();
    problems.sort();
    assert_eq!(problems, ["BAD-NAME", "NUL", "SB_TOKEN"]);
    assert!(h.app_ids().is_empty());
    let tricky =
        json!({ "SPACES": "  keeps spaces  ", "EQ": "a=b=c", "EMPTY": "", "HASH": "#x", "MULTI": "one\ntwo\r\nthree", "SLASH": "a\\nb\\" })
            .to_string();
    assert_eq!(h.deploy("alice", "blog", &elf("2"), &[("secrets", &tricky)]).await.status, 200);
    let path = h.fake.lock().unwrap().apps[&app_id("alice", "blog")].active.1.clone().unwrap();
    assert_eq!(
        fs::read_to_string(path).unwrap(),
        "#sproutd-secrets-v2\nEMPTY=\nEQ=a=b=c\nHASH=#x\nMULTI=one\\ntwo\\r\\nthree\nSLASH=a\\\\nb\\\\\nSPACES=  keeps spaces  \n"
    );
}

#[tokio::test]
async fn limits_apply_after_the_first_deploy_and_a_new_apps_worker_is_restarted() {
    let h = start().await;
    h.deploy("alice", "blog", &elf("1"), &[("limits", r#"{"memoryMb":128,"wallMs":30000}"#)]).await;
    let limits = h.fake.lock().unwrap().apps[&app_id("alice", "blog")].limits.clone();
    assert_eq!(limits.iter().find(|(k, _)| k == "memory-mb").unwrap().1, 128);
    let seen = h.seen();
    assert_eq!(seen.iter().filter(|l| l.starts_with("suspend")).count(), 1);
    assert_eq!(seen.iter().filter(|l| l.starts_with("resume")).count(), 1);
    h.clear_seen();
    h.deploy("alice", "blog", &elf("2"), &[("limits", r#"{"memoryMb":128}"#)]).await;
    assert!(!h.seen().iter().any(|l| l.starts_with("suspend")));
    assert_eq!(h.deploy("alice", "blog", &elf("3"), &[("limits", r#"{"memoryMb":7}"#)]).await.status, 400);
    assert_eq!(h.deploy("alice", "blog", &elf("3"), &[("limits", r#"{"cpuQuota":50}"#)]).await.status, 400);
    // Integral floats are integers in JavaScript, and so here.
    assert_eq!(h.deploy("alice", "blog", &elf("3"), &[("limits", r#"{"memoryMb":128.0,"cpuMs":1e2}"#)]).await.status, 200);
    assert!(h.seen().iter().any(|l| l.ends_with("memory-mb 128 cpu-ms 100")));
    assert_eq!(h.deploy("alice", "blog", &elf("3"), &[("limits", r#"{"memoryMb":12.5}"#)]).await.status, 400);
}

#[tokio::test]
async fn rollback_uses_the_verb_when_secrets_match_redeploys_when_they_differ_and_404s_a_pruned_version() {
    let h = start().await;
    let (v1, v2) = (elf("1"), elf("2"));
    let secrets = r#"{"A":"one"}"#;
    h.deploy("alice", "blog", &v1, &[("secrets", secrets)]).await;
    h.deploy("alice", "blog", &v2, &[("secrets", secrets)]).await;
    h.clear_seen();
    let post = |body: Value, owner: &'static str| {
        let h = &h;
        async move { h.send(req("POST", "/v1/projects/blog/rollback").owner(owner).json(body)).await }
    };
    let back = post(json!({"vid": sha16(&v1), "secrets": {"A": "one"}}), "alice").await.json();
    assert_eq!((back["vid"].as_str().unwrap(), back["via"].as_str().unwrap()), (sha16(&v1).as_str(), "rollback"));
    assert!(h.seen().iter().any(|l| l.starts_with("rollback ")));
    h.clear_seen();
    let changed = post(json!({"vid": sha16(&v2), "secrets": {"A": "rotated"}}), "alice").await.json();
    assert_eq!(changed["via"], "deploy");
    assert!(!h.seen().iter().any(|l| l.starts_with("rollback ")));
    assert_eq!(h.fake.lock().unwrap().apps[&app_id("alice", "blog")].active.0, sha16(&v2));
    let gone = post(json!({"vid": "f".repeat(16), "secrets": {"A": "one"}}), "alice").await;
    assert_eq!(gone.status, 404);
    assert_eq!(gone.json()["reason"], "unknown-version");
    assert_eq!(post(json!({"vid": sha16(&v1)}), "bob").await.status, 404);
    assert_eq!(post(json!({"vid": "ABC"}), "alice").await.json()["error"], "vid must be 16 hex digits");
}

#[tokio::test]
async fn a_rollback_to_a_version_whose_secrets_were_wiped_is_refused_unless_forced() {
    let h = start().await;
    let (v1, v2, v3) = (elf("1"), elf("2"), elf("3"));
    let id = app_id("alice", "blog");
    h.deploy("alice", "blog", &v1, &[("secrets", r#"{"A":"one","KEY":"deleted-later"}"#)]).await;
    h.deploy("alice", "blog", &v2, &[("secrets", r#"{"A":"one"}"#)]).await;
    // v1's secrets file was the probation target of v2; the next deploy replaces it, and the file is wiped.
    h.deploy("alice", "blog", &v3, &[("secrets", r#"{"A":"one"}"#)]).await;
    let post = |body: Value| {
        let h = &h;
        async move { h.send(req("POST", "/v1/projects/blog/rollback").owner("alice").json(body)).await }
    };
    h.clear_seen();
    let refused = post(json!({"vid": sha16(&v1), "secrets": {"A": "one"}})).await;
    assert_eq!(refused.status, 409, "{:?}", refused.json());
    assert_eq!(refused.json()["reason"], "secrets-wiped");
    assert!(refused.json()["error"].as_str().unwrap().contains("force"), "{}", refused.json());
    assert!(!h.seen().iter().any(|l| l.starts_with("rollback") || l.starts_with("deploy")), "nothing was sent: {:?}", h.seen());
    assert_eq!(h.fake.lock().unwrap().apps[&id].active.0, sha16(&v3));
    // Forced: the code goes back and the current secrets stay.
    let forced = post(json!({"vid": sha16(&v1), "secrets": {"A": "one"}, "force": true})).await;
    assert_eq!(forced.status, 200, "{:?}", forced.json());
    assert_eq!(forced.json()["via"], "deploy");
    let active = h.fake.lock().unwrap().apps[&id].active.clone();
    assert_eq!(active.0, sha16(&v1));
    assert_eq!(fs::read_to_string(active.1.unwrap()).unwrap(), "#sproutd-secrets-v2\nA=one\n");
    assert_eq!(names(&h.path("adapter/secrets").join(&id)).len(), 1, "only the active secrets file is left");
    // A version whose secrets are the current ones needs no force, and one that ran without secrets has nothing to lose.
    let (w1, w2) = (elf("w1"), elf("w2"));
    h.deploy("alice", "wiki", &w1, &[]).await;
    h.deploy("alice", "wiki", &w2, &[("secrets", r#"{"A":"one"}"#)]).await;
    let ok =
        h.send(req("POST", "/v1/projects/wiki/rollback").owner("alice").json(json!({"vid": sha16(&w1), "secrets": {"A": "one"}}))).await;
    assert_eq!(ok.status, 200, "{:?}", ok.json());
}

#[tokio::test]
async fn hosts_are_set_as_a_whole() {
    let h = start().await;
    h.deploy("alice", "blog", &elf("1"), &[]).await;
    h.deploy("bob", "wiki", &elf("2"), &[]).await;
    let put = |owner: &'static str, project: &'static str, hosts: Value| {
        let h = &h;
        async move { h.send(req("PUT", &format!("/v1/projects/{project}/hosts")).owner(owner).json(json!({ "hosts": hosts }))).await }
    };
    let hosts_of = |project: &str, owner: &str| h.fake.lock().unwrap().apps[&app_id(owner, project)].hosts.clone();
    assert_eq!(put("alice", "blog", json!(["blog.alice.sb.test", "www.example.org"])).await.status, 200);
    let mut now = hosts_of("blog", "alice");
    now.sort();
    assert_eq!(now, ["blog.alice.sb.test", "www.example.org"]);
    assert_eq!(put("alice", "blog", json!(["blog.alice.sb.test"])).await.status, 200);
    assert_eq!(hosts_of("blog", "alice"), ["blog.alice.sb.test"]);
    let taken = put("bob", "wiki", json!(["blog.alice.sb.test"])).await;
    assert_eq!(taken.status, 409);
    assert_eq!(taken.json()["error"], "blog.alice.sb.test: host taken");
    assert_eq!(put("alice", "blog", json!(["Bad Host"])).await.status, 400);
    assert_eq!(put("alice", "blog", json!(["a\nremove x"])).await.status, 400);
    assert!(!h.seen().iter().any(|l| l.starts_with("remove")));
    let sorted = put("alice", "blog", json!(["b.test", "a.test", "b.test"])).await.json();
    assert_eq!(sorted["hosts"], json!(["a.test", "b.test"]));
    // Route keys: a bare host or `host/prefix`; the prefix keeps its case, a bad one is refused before any command.
    assert_eq!(put("alice", "blog", json!(["blog.alice.sb.test", "www.example.org/Docs/api"])).await.status, 200);
    let mut now = hosts_of("blog", "alice");
    now.sort();
    assert_eq!(now, ["blog.alice.sb.test", "www.example.org/Docs/api"]);
    for bad in [
        "www.example.org/",
        "www.example.org/docs/",
        "www.example.org//x",
        "www.example.org/./x",
        "www.example.org/a b",
        "WWW.example.org/docs",
        "www.example.org/a%zz",
    ] {
        assert_eq!(put("alice", "blog", json!([bad])).await.status, 400, "{bad}");
    }
    assert_eq!(hosts_of("blog", "alice"), now);
}

#[tokio::test]
async fn nothing_a_caller_sends_can_become_a_second_admin_command() {
    let h = start().await;
    h.deploy("alice", "blog", &elf("1"), &[]).await;
    h.clear_seen();
    for project in ["blog%0Aremove%20x", "blog%20remove", "blog%00"] {
        let res = h.send(req("GET", &format!("/v1/projects/{project}")).owner("alice")).await;
        assert!(res.status >= 400, "{project}");
    }
    assert!(h.seen().is_empty());
}

#[tokio::test]
async fn tail_subscribes_to_the_owners_ids_only_and_drops_other_events() {
    let h = start().await;
    h.deploy("alice", "blog", &elf("1"), &[]).await;
    h.deploy("bob", "wiki", &elf("2"), &[]).await;
    h.clear_seen();
    let mut s = UnixStream::connect(&h.adapter_socket).await.unwrap();
    s.write_all(
        format!("GET /v1/tail?projects=blog HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer {TOKEN}\r\nX-Sb-Owner: alice\r\n\r\n").as_bytes(),
    )
    .await
    .unwrap();
    let mut got = Vec::new();
    let mut chunk = [0u8; 4096];
    // Headers arrive as soon as sproutd says `ok tailing`.
    while !String::from_utf8_lossy(&got).contains("\r\n\r\n") {
        let n = s.read(&mut chunk).await.unwrap();
        got.extend_from_slice(&chunk[..n]);
    }
    let head = String::from_utf8_lossy(&got).to_lowercase();
    assert!(
        head.starts_with("http/1.1 200") && head.contains("content-type: application/x-ndjson") && head.contains("x-sb-tailing: 1"),
        "{head}"
    );
    assert_eq!(h.seen(), [format!("tail {}", app_id("alice", "blog"))]);
    let tx = h.fake.lock().unwrap().tails.last().unwrap().clone();
    for line in [
        json!({"type":"log","app":app_id("bob","wiki"),"message":"bob's line"}).to_string(),
        "not json".into(),
        "null".into(),
        json!({"type":"log","app":app_id("alice","blog"),"message":"alice's line"}).to_string(),
        json!({"type":"dropped","count":2}).to_string(),
    ] {
        tx.send(line).unwrap();
    }
    while !String::from_utf8_lossy(&got).contains("dropped") {
        let n = s.read(&mut chunk).await.unwrap();
        assert!(n > 0);
        got.extend_from_slice(&chunk[..n]);
    }
    let text = String::from_utf8_lossy(&got).into_owned();
    assert!(text.contains("alice's line") && !text.contains("bob"));
    // Alice asking for Bob's project name tails her own (nonexistent) app, not his.
    assert_eq!(h.send(req("GET", "/v1/tail?projects=wiki").owner("alice")).await.status, 409);
    assert_eq!(h.send(req("GET", "/v1/tail?projects=blog")).await.status, 400);
    assert_eq!(h.send(req("GET", "/v1/tail?projects=blog,ab").owner("alice")).await.status, 400);
    assert_eq!(h.send(req("POST", "/v1/tail?projects=blog").owner("alice")).await.status, 404);
}

#[tokio::test]
async fn status_versions_logs_and_removal() {
    let h = start().await;
    h.deploy("alice", "blog", &elf("1"), &[("limits", r#"{"memoryMb":64}"#)]).await;
    let status = h.send(req("GET", "/v1/projects/blog").owner("alice")).await.json();
    assert_eq!(status["exists"], true);
    assert_eq!(status["activeVersion"], sha16(&elf("1")));
    assert_eq!(status["limits"]["memoryMb"], 64);
    assert_eq!(status["state"], "asleep");
    assert_eq!(h.send(req("GET", "/v1/projects/ghost").owner("alice")).await.json()["exists"], false);
    let logs = h.send(req("GET", "/v1/projects/blog/logs?lines=2").owner("alice")).await.json();
    assert_eq!(logs["lines"], json!(["line one", "line two"]));
    for bad in ["lines=0", "lines=1001", "lines=abc", "lines=", "lines=1.5"] {
        assert_eq!(h.send(req("GET", &format!("/v1/projects/blog/logs?{bad}")).owner("alice")).await.status, 400, "{bad}");
    }
    assert_eq!(h.send(req("GET", "/v1/projects/blog/logs?lines=0x10").owner("alice")).await.status, 200);
    let versions = h.send(req("GET", "/v1/projects/blog/versions").owner("alice")).await.json();
    assert_eq!(versions["versions"].as_array().unwrap().len(), 1);
    assert_eq!(h.send(req("GET", "/v1/projects/ghost/versions").owner("alice")).await.status, 404);
    let id = app_id("alice", "blog");
    let removed = h.send(req("DELETE", "/v1/projects/blog?purge=1").owner("alice")).await.json();
    assert_eq!(removed, json!({"id": id, "removed": true, "purged": true}));
    assert!(h.app_ids().is_empty());
    assert!(!h.path(&format!("adapter/secrets/{id}")).exists());
    assert_eq!(h.send(req("DELETE", "/v1/projects/blog?purge=1").owner("alice")).await.json(), json!({"id": id, "removed": false}));
    assert_eq!(h.send(req("GET", "/v1/apps")).await.json(), json!({"apps": []}));
}

#[tokio::test]
async fn an_unreachable_admin_socket_is_a_503_not_a_crash() {
    let h = start().await;
    fs::remove_file(&h.admin_socket).unwrap();
    let res = h.send(req("GET", "/v1/health")).await;
    assert_eq!(res.status, 503);
    assert_eq!(res.json()["error"], "sproutd admin socket unavailable");
}

#[tokio::test]
async fn applying_secrets_redeploys_the_running_module_only_when_they_changed() {
    let h = start().await;
    let module = elf("1");
    h.deploy("alice", "blog", &module, &[("secrets", r#"{"A":"one"}"#)]).await;
    let put = |secrets: Value| {
        let h = &h;
        async move { h.send(req("PUT", "/v1/projects/blog/secrets").owner("alice").json(json!({ "secrets": secrets }))).await }
    };
    h.clear_seen();
    assert_eq!(put(json!({"A":"one"})).await.json()["changed"], false);
    assert!(!h.seen().iter().any(|l| l.starts_with("deploy")));
    assert_eq!(put(json!({"A":"two"})).await.json()["changed"], true);
    let id = app_id("alice", "blog");
    let active = h.fake.lock().unwrap().apps[&id].active.clone();
    assert_eq!(active.0, sha16(&module));
    assert_eq!(fs::read_to_string(active.1.unwrap()).unwrap(), "#sproutd-secrets-v2\nA=two\n");
    assert_eq!(put(json!({})).await.json()["changed"], true);
    assert!(h.fake.lock().unwrap().apps[&id].active.1.is_none());
    assert_eq!(put(json!({"SB_X":"1"})).await.status, 422);
    assert_eq!(h.send(req("PUT", "/v1/projects/ghost/secrets").owner("alice").json(json!({"secrets": {}}))).await.status, 404);
    assert_eq!(put(json!([])).await.status, 400);
}

#[tokio::test]
async fn unknown_routes_and_methods_are_404_json() {
    let h = start().await;
    for (m, p) in [
        ("GET", "/"),
        ("GET", "/v1/health/"),
        ("POST", "/v1/health"),
        ("GET", "/v1/projects/blog/Deploy"),
        ("GET", "/v1/projects//deploy"),
        ("PATCH", "/v1/projects/blog"),
    ] {
        let res = h.send(req(m, p).owner("alice")).await;
        assert_eq!((res.status, res.json()["error"].as_str().map(String::from)), (404, Some("not found".into())), "{m} {p}");
    }
    // Dot segments resolve before routing, as `new URL` does.
    assert_eq!(h.send(req("GET", "/v1/x/../health")).await.status, 200);
}

#[tokio::test]
async fn project_names_follow_the_bun_pattern() {
    let h = start().await;
    for (name, ok) in
        [("a", true), ("ab", false), ("abc", true), ("a-b", true), ("-ab", false), ("ab-", false), ("Blog", false), ("bl_og", false)]
    {
        let res = h.send(req("GET", &format!("/v1/projects/{name}")).owner("alice")).await;
        assert_eq!(res.status == 200, ok, "{name}");
    }
    assert_eq!(h.send(req("GET", &format!("/v1/projects/{}", "a".repeat(51))).owner("alice")).await.status, 200);
    assert_eq!(h.send(req("GET", &format!("/v1/projects/{}", "a".repeat(52))).owner("alice")).await.status, 400);
}

#[tokio::test]
async fn owners_are_hashed_as_latin1_header_text_like_bun() {
    let h = start().await;
    let mut s = UnixStream::connect(&h.adapter_socket).await.unwrap();
    let mut request =
        format!("GET /v1/projects/blog HTTP/1.1\r\nHost: a\r\nConnection: close\r\nAuthorization: Bearer {TOKEN}\r\nX-Sb-Owner: ")
            .into_bytes();
    request.extend("é".as_bytes());
    request.extend(b"\r\n\r\n");
    s.write_all(&request).await.unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    assert!(out.contains(&format!("\"id\":\"{}\"", app_id("\u{c3}\u{a9}", "blog"))), "{out}");
}

#[tokio::test]
async fn concurrent_deploys_of_one_app_are_serialised() {
    let h = start().await;
    let (ma, mb, mc) = (elf("a"), elf("b"), elf("c"));
    let (a, b, c) =
        tokio::join!(h.deploy("alice", "blog", &ma, &[]), h.deploy("alice", "blog", &mb, &[]), h.deploy("alice", "blog", &mc, &[]),);
    let created = [a, b, c].iter().filter(|r| r.json()["created"] == true).count();
    assert_eq!(created, 1);
    // Each deploy ran its admin sequence (list, [versions], deploy, versions) without another's lines in between.
    let verbs: Vec<String> = h.seen().iter().map(|l| l.split(' ').next().unwrap().to_string()).collect();
    let mut i = 0;
    while i < verbs.len() {
        assert_eq!(verbs[i], "list");
        let len = if verbs[i + 1] == "versions" { 4 } else { 3 };
        assert_eq!(verbs[i + len - 2..i + len], ["deploy", "versions"]);
        i += len;
    }
}

// Fixed quirks (BEHAVIOUR.md, "Fixed"): the same scenarios as the shared adapter.test.ts.

#[tokio::test]
async fn a_bad_limits_value_is_refused_before_anything_is_staged_or_activated() {
    let h = start().await;
    let id = app_id("alice", "blog");
    let secrets = r#"{"A":"one"}"#;
    let fresh = h.deploy("alice", "blog", &elf("1"), &[("limits", r#"{"memoryMb":7}"#), ("secrets", secrets)]).await;
    assert_eq!(fresh.status, 400);
    assert!(h.seen().is_empty());
    assert!(h.app_ids().is_empty());
    assert!(!h.path("adapter/secrets").join(&id).exists());
    h.deploy("alice", "blog", &elf("1"), &[("secrets", secrets), ("limits", r#"{"memoryMb":64}"#)]).await;
    let active = h.fake.lock().unwrap().apps[&id].active.clone();
    h.clear_seen();
    for limits in [r#"{"memoryMb":7}"#, r#"{"cpuQuota":50}"#, r#"{"memoryMb":128,"wallMs":5}"#, r#"{"memoryMb":"128"}"#] {
        let res = h.deploy("alice", "blog", &elf("2"), &[("limits", limits), ("secrets", r#"{"A":"two"}"#)]).await;
        assert_eq!(res.status, 400, "{limits}");
    }
    assert!(h.seen().is_empty());
    assert_eq!(h.fake.lock().unwrap().apps[&id].active, active);
    assert_eq!(names(&h.path("adapter/secrets").join(&id)).len(), 1);
    assert!(names(&h.path("adapter/staging").join(&id)).is_empty());
}

#[tokio::test]
async fn a_step_that_fails_after_the_module_is_live_rolls_back_or_says_what_is_live() {
    let h = start().await;
    let (v1, v2) = (elf("1"), elf("2"));
    h.deploy("alice", "blog", &v1, &[]).await;
    h.fake.lock().unwrap().failures.insert("limits".into(), "error boom".into());
    let res = h.deploy("alice", "blog", &v2, &[("limits", r#"{"memoryMb":128}"#)]).await;
    assert_eq!(res.status, 409);
    assert_eq!(res.json(), json!({"error":"boom","state":"rolled-back","activeVersion":sha16(&v1)}));
    assert_eq!(h.fake.lock().unwrap().apps[&app_id("alice", "blog")].active.0, sha16(&v1));
    let fresh = h.deploy("bob", "wiki", &v2, &[("limits", r#"{"memoryMb":128}"#)]).await;
    assert_eq!(fresh.status, 409);
    assert_eq!(fresh.json(), json!({"error":"boom","state":"deployed","activeVersion":sha16(&v2)}));
    // The restore itself failing is reported, not hidden.
    h.fake.lock().unwrap().failures.insert("rollback".into(), "error no".into());
    let stuck = h.deploy("alice", "blog", &v2, &[("limits", r#"{"memoryMb":128}"#)]).await;
    assert_eq!(stuck.json(), json!({"error":"boom","state":"deployed","activeVersion":sha16(&v2),"rollback":"failed"}));
}

#[tokio::test]
async fn a_failed_step_after_a_secrets_only_deploy_keeps_the_new_secrets() {
    let h = start().await;
    let v1 = elf("1");
    let id = app_id("alice", "blog");
    h.deploy("alice", "blog", &v1, &[("secrets", r#"{"A":"one","KEY":"deleted-later"}"#)]).await;
    h.fake.lock().unwrap().failures.insert("limits".into(), "error boom".into());
    h.clear_seen();
    let res = h.deploy("alice", "blog", &v1, &[("secrets", r#"{"A":"one"}"#), ("limits", r#"{"memoryMb":128}"#)]).await;
    assert_eq!(res.status, 409);
    assert_eq!(res.json(), json!({"error":"boom","state":"deployed","activeVersion":sha16(&v1),"failedStep":"limits"}));
    let active = h.fake.lock().unwrap().apps[&id].active.clone();
    assert_eq!(fs::read_to_string(active.1.unwrap()).unwrap(), "#sproutd-secrets-v2\nA=one\n", "the deleted secret did not come back");
    assert!(!h.seen().iter().any(|l| l.starts_with("rollback")), "{:?}", h.seen());
    assert_eq!(h.seen().iter().filter(|l| l.starts_with("deploy")).count(), 1, "{:?}", h.seen());
    assert_eq!(names(&h.path("adapter/secrets").join(&id)).len(), 1, "the old secrets are wiped");
}

#[tokio::test]
async fn tail_ends_the_http_stream_when_sproutd_closes_the_admin_connection() {
    let h = start().await;
    h.deploy("alice", "blog", &elf("1"), &[]).await;
    let mut s = UnixStream::connect(&h.adapter_socket).await.unwrap();
    s.write_all(
        format!("GET /v1/tail?projects=blog HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer {TOKEN}\r\nX-Sb-Owner: alice\r\n\r\n").as_bytes(),
    )
    .await
    .unwrap();
    let mut got = Vec::new();
    let mut chunk = [0u8; 4096];
    while !String::from_utf8_lossy(&got).contains("\r\n\r\n") {
        let n = s.read(&mut chunk).await.unwrap();
        got.extend_from_slice(&chunk[..n]);
    }
    let tx = h.fake.lock().unwrap().tails.last().unwrap().clone();
    tx.send(json!({"type":"log","app":app_id("alice","blog"),"message":"last words"}).to_string()).unwrap();
    tx.send(CLOSE.into()).unwrap();
    // The chunked body ends with its terminating chunk and the connection stays usable: read until the zero chunk.
    let ended = tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while !got.ends_with(b"0\r\n\r\n") {
            let n = s.read(&mut chunk).await.unwrap();
            assert!(n > 0, "connection closed without the terminating chunk");
            got.extend_from_slice(&chunk[..n]);
        }
    })
    .await;
    assert!(ended.is_ok(), "the stream hung");
    assert!(String::from_utf8_lossy(&got).contains("last words"));
}

#[tokio::test]
async fn tail_answers_504_when_sproutd_never_says_ok_tailing() {
    let h = start_with(std::time::Duration::from_millis(200)).await;
    h.deploy("alice", "blog", &elf("1"), &[]).await;
    h.fake.lock().unwrap().hang_tail = true;
    let started = std::time::Instant::now();
    let res = h.send(req("GET", "/v1/tail?projects=blog").owner("alice")).await;
    assert_eq!(res.status, 504);
    assert_eq!(res.json(), json!({"error":"sproutd did not answer the tail request in time"}));
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
}

#[tokio::test]
async fn concurrent_deploys_of_one_module_each_stage_their_own_file_and_all_succeed() {
    let h = start().await;
    let m = elf("same");
    let (a, b, c, d) = tokio::join!(
        h.deploy("alice", "blog", &m, &[]),
        h.deploy("alice", "blog", &m, &[]),
        h.deploy("alice", "blog", &m, &[]),
        h.deploy("alice", "blog", &m, &[]),
    );
    let all = [a, b, c, d];
    assert!(all.iter().all(|r| r.status == 200));
    assert_eq!(all.iter().filter(|r| r.json()["created"] == true).count(), 1);
    let paths: std::collections::HashSet<String> =
        h.seen().iter().filter(|l| l.starts_with("deploy ")).map(|l| l.split(' ').nth(2).unwrap().to_string()).collect();
    assert_eq!(paths.len(), 4);
    assert!(names(&h.path("adapter/staging").join(app_id("alice", "blog"))).is_empty());
}
