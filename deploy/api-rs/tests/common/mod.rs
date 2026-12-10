//! A fake sproutd admin socket (the same lines as deploy/adapter/fake-admin.ts) and a tiny HTTP client over unix sockets.
#![allow(dead_code)]

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sproutd_api::{serve, Adapter, Config};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

pub const TOKEN: &str = "tttttttttttttttttttttttttttttttttttttttt";

pub fn sha16(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

pub fn elf(tag: &str) -> Vec<u8> {
    let mut v = vec![0x7f, 0x45, 0x4c, 0x46];
    v.extend(tag.as_bytes());
    v
}

#[derive(Clone)]
pub struct Version {
    pub id: String,
    pub uploaded_at: u64,
    pub secrets: Option<String>,
    /// The ABI the version is tagged for (plan 002; a fake with `abi` set stores a tag, one without ignores it).
    pub abi: Option<String>,
    /// When sproutd rolled the version back by itself after it failed its probation (design 023); a test sets it.
    pub rolled_back_at: Option<u64>,
}

pub struct FakeApp {
    pub versions: Vec<Version>,
    pub active: (String, Option<String>),
    pub limits: Vec<(String, i64)>,
    pub hosts: Vec<String>,
    pub suspended: bool,
    /// The last `rate <id> N [BURST]`: (rps, burst).
    pub rate: Option<(u64, u64)>,
    /// The last `services <id> MAP`: `BINDING=APP,...`, `-` for none.
    pub services: String,
    /// Design 048: whether the running version may have process copies (its deploy said `copies=1`; every deploy starts at no; `limits ID copies 0` clears it).
    pub copies_eligible: bool,
    /// A running split (P3): the canary's version id and its share in percent. A `deploy` ends it, as the real host does.
    pub split: Option<(String, u64)>,
}

#[derive(Default)]
pub struct FakeState {
    pub apps: BTreeMap<String, FakeApp>,
    pub seen: Vec<String>,
    pub tails: Vec<mpsc::UnboundedSender<String>>,
    /// Commands to refuse: `failures.insert("limits", "error boom")` answers every `limits` line with that reply.
    pub failures: BTreeMap<String, String>,
    /// `tail` is accepted but never answered.
    pub hang_tail: bool,
    /// The ABI the fake daemon says it runs (`abi` answers it, and `deploy ... abi=X` for another one only stores). None: a daemon from before plan 002,
    /// which answers `abi` and a tagged deploy with an error.
    pub abi: Option<String>,
    /// A daemon from before process copies (design 048): `deploy` with a `copies=` word and `limits ID copies 0` answer a usage error, `copies ID` unknown command.
    pub no_copies: bool,
    /// A probation rollback that lands while the adapter probes: the next `copies ID` first makes this stored version the active one (deployed at no) and marks the one
    /// that served as rolled back, then answers as the daemon would after it.
    pub rollback_during_copies: Option<String>,
    /// What `data-exec` does: the data helper, started as the privileged side would (data.rs, AGENT.md section 7).
    pub helper: Helper,
    /// Whether each helper the fake started is still running (a thread waits for it and clears its flag).
    pub alive: Vec<Arc<std::sync::atomic::AtomicBool>>,
    /// `data-exec` lines seen: app id and the deadline in milliseconds.
    pub data_exec: Vec<(String, u64)>,
    /// The pid of the helper started last.
    pub last_pid: u32,
}

/// How the fake privileged side starts a data helper.
#[derive(Clone, Default)]
pub struct Helper {
    /// Run the helper as this uid and gid (needs root); None: as the test's own user.
    pub run_as: Option<(u32, u32)>,
    /// The helper's `SB_STORAGE_MAX_BYTES` (the app's storage limit in bytes).
    pub storage: Option<u64>,
    /// The helper's `SB_LTX_DATABASE`: the D1 binding sproutd's config captures.
    pub capture: Option<String>,
    /// Start this program instead of the helper (`/bin/false`: a helper that cannot start).
    pub program: Option<String>,
    /// Apps sproutd knows (the others are `unknown app`). None: every app.
    pub only: Option<Vec<String>>,
    /// Run the helper with its real confinement (Landlock, seccomp); the default turns it off (a debug build honours that).
    pub sandbox: bool,
    /// The helper sits until this many ms past the request's own end, right after a write's COMMIT (a debug build honours it).
    pub commit_pause_past_end_ms: Option<u64>,
    /// The fake answers `data-exec` with `error busy`, as the fork server does at its cap of live helpers.
    pub busy: bool,
}

/// Sent as a tail event, this makes the fake close the admin connection.
pub const CLOSE: &str = "<close>";

pub struct Harness {
    pub dir: tempfile::TempDir,
    pub fake: Arc<Mutex<FakeState>>,
    pub adapter_socket: PathBuf,
    pub admin_socket: PathBuf,
    pub sproutd_state: PathBuf,
    /// The running adapter's accept loop: aborting it (and dropping the adapter) stops that adapter.
    pub serve: Option<tokio::task::JoinHandle<()>>,
}

/// The host id the agent tests run as (`placement.host_id` in their records).
pub const HOST_ID: &str = "app-01";

impl Harness {
    pub fn path(&self, rel: &str) -> PathBuf {
        self.dir.path().join(rel)
    }
    pub fn seen(&self) -> Vec<String> {
        self.fake.lock().unwrap().seen.clone()
    }
    pub fn clear_seen(&self) {
        self.fake.lock().unwrap().seen.clear();
    }
    /// A generation swap: another daemon (running `abi`, None for one from before plan 002) takes over the admin path, which is a new socket file.
    /// The apps keep what they have (a test moves `active` itself where the new daemon's activation at boot would).
    pub fn swap_daemon(&self, abi: Option<&str>) {
        self.fake.lock().unwrap().abi = abi.map(String::from);
        std::fs::remove_file(&self.admin_socket).unwrap();
        let listener = UnixListener::bind(&self.admin_socket).unwrap();
        tokio::spawn(fake_admin(listener, self.fake.clone(), self.sproutd_state.clone()));
    }
    pub fn app_ids(&self) -> Vec<String> {
        self.fake.lock().unwrap().apps.keys().cloned().collect()
    }
}

pub async fn start() -> Harness {
    start_with(std::time::Duration::from_millis(400)).await
}

pub async fn start_with(tail_handshake: std::time::Duration) -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let sproutd_state = dir.path().join("sproutd-state");
    std::fs::create_dir(&sproutd_state).unwrap();
    let admin_socket = dir.path().join("admin.sock");
    let fake = Arc::new(Mutex::new(FakeState::default()));
    let listener = UnixListener::bind(&admin_socket).unwrap();
    tokio::spawn(fake_admin(listener, fake.clone(), sproutd_state.clone()));
    let adapter_socket = dir.path().join("adapter.sock");
    let mut h = Harness { dir, fake, adapter_socket, admin_socket, sproutd_state, serve: None };
    h.boot(Config { tail_handshake, ..h.config(None, 0) });
    h
}

/// A harness whose adapter runs the agent as `main` does: host id `HOST_ID`, the start pass (its stdout line is
/// returned) and the tick every `reconcile_ms` (0: none).
pub async fn start_agent(reconcile_ms: u64) -> (Harness, Value) {
    let mut h = start().await;
    let line = h.restart_agent(reconcile_ms).await;
    (h, line)
}

impl Harness {
    pub fn config(&self, host_id: Option<&str>, reconcile_ms: u64) -> Config {
        Config {
            admin_socket: self.admin_socket.to_string_lossy().into(),
            listen: self.adapter_socket.to_string_lossy().into(),
            token: TOKEN.into(),
            state_dir: self.dir.path().join("adapter").to_string_lossy().into(),
            sproutd_state: self.sproutd_state.to_string_lossy().into(),
            socket_mode: Some(0o660),
            tail_handshake: std::time::Duration::from_millis(400),
            host_id: host_id.map(String::from),
            reconcile_ms,
            assets_dir: None,
            edge_routes: None,
            data: Default::default(),
        }
    }

    pub fn boot(&mut self, config: Config) -> Arc<Adapter> {
        if let Some(old) = self.serve.take() {
            old.abort();
        }
        let adapter = Adapter::new(config);
        let listener = adapter.listen().unwrap();
        self.serve = Some(tokio::spawn(serve(adapter.clone(), listener)));
        adapter
    }

    /// Stop the running adapter and start a new one on the same state directory, as a process restart would; returns
    /// the start pass's line.
    pub async fn restart_agent(&mut self, reconcile_ms: u64) -> Value {
        let adapter = self.boot(self.config(Some(HOST_ID), reconcile_ms));
        adapter.start_reconciler().await
    }

    /// What a sproutd restarted with an empty STATE knows: nothing.
    pub fn wipe_sproutd(&self) {
        self.fake.lock().unwrap().apps.clear();
        std::fs::remove_dir_all(&self.sproutd_state).unwrap();
        std::fs::create_dir(&self.sproutd_state).unwrap();
    }
}

async fn fake_admin(listener: UnixListener, state: Arc<Mutex<FakeState>>, sproutd_state: PathBuf) {
    loop {
        let Ok((mut socket, _)) = listener.accept().await else { return };
        let state = state.clone();
        let sproutd_state = sproutd_state.clone();
        tokio::spawn(async move {
            let raw = std::os::fd::AsRawFd::as_raw_fd(&socket);
            let mut held: Vec<std::os::unix::net::UnixStream> = Vec::new();
            let (mut rd, mut wr) = socket.split();
            let (events_tx, mut events_rx) = mpsc::unbounded_channel::<String>();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                tokio::select! {
                    n = rd.read(&mut chunk) => {
                        let Ok(n) = n else { return };
                        if n == 0 { return }
                        buf.extend_from_slice(&chunk[..n]);
                        while let Some(at) = buf.iter().position(|&b| b == b'\n') {
                            let line = String::from_utf8_lossy(&buf[..at]).into_owned();
                            buf.drain(..=at);
                            if line.starts_with("data-exec ") {
                                let (text, mine) = data_exec(&state, &sproutd_state, &line, raw);
                                if let Some(text) = text {
                                    let _ = wr.write_all(format!("{text}\n").as_bytes()).await;
                                }
                                // Our end of the helper's socket stays open until the agent's connection closes: macOS loses a
                                // descriptor that is closed right after it was sent to a receiver in the same process.
                                held.extend(mine);
                                continue;
                            }
                            let reply = handle(&state, &sproutd_state, &line, &events_tx);
                            for r in reply { if wr.write_all(format!("{r}\n").as_bytes()).await.is_err() { return } }
                        }
                    }
                    Some(event) = events_rx.recv() => {
                        if event == CLOSE { return }
                        let _ = wr.write_all(format!("{event}\n").as_bytes()).await;
                    }
                }
            }
        });
    }
}

fn handle(state: &Arc<Mutex<FakeState>>, sproutd_state: &Path, line: &str, events: &mpsc::UnboundedSender<String>) -> Vec<String> {
    let mut st = state.lock().unwrap();
    st.seen.push(line.to_string());
    let st_abi = st.abi.clone();
    let no_copies = st.no_copies;
    let w: Vec<&str> = line.split(' ').collect();
    let id = w.get(1).copied().unwrap_or("").to_string();
    let one = |s: &str| vec![s.to_string()];
    if let Some(reply) = st.failures.get(w[0]) {
        return one(reply);
    }
    if w[0] == "tail" && st.hang_tail {
        return vec![];
    }
    match w[0] {
        "list" => {
            let mut out: Vec<String> = st
                .apps
                .iter()
                .map(|(id, a)| {
                    let module = sproutd_state.join(format!("{id}.versions")).join(format!("{}.so", a.active.0));
                    let hosts: String = a.hosts.iter().map(|h| format!(" {h}")).collect();
                    format!("app {id} {} {}{hosts}", if a.suspended { "suspended" } else { "asleep" }, module.display())
                })
                .collect();
            out.push(format!("ok {}", st.apps.len()));
            out
        }
        "abi" => match &st.abi {
            Some(a) => one(&format!("ok abi {a}")),
            None => one("error unknown command"),
        },
        "deploy" if no_copies && w.iter().any(|x| x.starts_with("copies=")) => one("error usage: deploy ID /MODULE [/SECRETS] [abi=HEX]"),
        "deploy" if w.last().is_some_and(|l| l.starts_with("abi=")) && st.abi.is_none() => one("error usage: deploy ID /MODULE [/SECRETS]"),
        "deploy" => {
            let bytes = std::fs::read(w[2]).unwrap();
            let vid = sha16(&bytes);
            let tag = w.iter().find_map(|l| l.strip_prefix("abi=")).map(String::from);
            let copies = w.contains(&"copies=1");
            let secrets = w.get(3).filter(|s| !s.starts_with("abi=") && !s.starts_with("copies=")).map(|s| s.to_string());
            if let Some(t) = tag.as_ref().filter(|t| Some(*t) != st.abi.as_ref()) {
                // Plan 002: a module for another ABI is stored beside the live version, tagged, and no worker starts for it.
                let Some(app) = st.apps.get_mut(&id) else { return one("error unknown app") };
                let dir = sproutd_state.join(format!("{id}.versions"));
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join(format!("{vid}.so")), &bytes).unwrap();
                if !matches!(app.versions.last(), Some(n) if n.id == vid && n.secrets == secrets) {
                    app.versions.push(Version { id: vid.clone(), uploaded_at: 1, secrets, abi: Some(t.clone()), rolled_back_at: None });
                }
                return one(&format!("ok staged {vid} abi={t}"));
            }
            let existed = st.apps.contains_key(&id);
            let app = st.apps.entry(id.clone()).or_insert_with(|| FakeApp {
                versions: vec![],
                active: (vid.clone(), secrets.clone()),
                limits: vec![("cpu-ms".into(), 2000), ("wall-ms".into(), 30000), ("memory-mb".into(), 32)],
                hosts: vec![],
                suspended: false,
                rate: None,
                services: "-".into(),
                copies_eligible: false,
                split: None,
            });
            let dir = sproutd_state.join(format!("{id}.versions"));
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(format!("{vid}.so")), &bytes).unwrap();
            let own = st_abi.clone();
            if !matches!(app.versions.last(), Some(n) if n.id == vid && n.secrets == secrets) {
                app.versions.push(Version { id: vid.clone(), uploaded_at: 1, secrets: secrets.clone(), abi: own, rolled_back_at: None });
            }
            app.active = (vid, secrets);
            app.split = None;
            app.copies_eligible = copies; // a deploy says yes or it is no: the flag of the version before is never inherited
            one(&if existed { format!("ok replaced {id}") } else { format!("ok deployed {id}") })
        }
        "copies" if no_copies => one("error unknown command"),
        "copies" if st.rollback_during_copies.is_some() => {
            let target = st.rollback_during_copies.take().unwrap();
            let Some(a) = st.apps.get_mut(&id) else { return one("error unknown app") };
            let bad = a.active.0.clone();
            if let Some(v) = a.versions.iter_mut().find(|v| v.id == bad) {
                v.rolled_back_at = Some(1_700_000_000_000);
            }
            a.active = (target, None);
            a.copies_eligible = false;
            one(&format!("ok copies {id} max=4 host-max=3 eligible=0 running=0 starting=0"))
        }
        "copies" => match st.apps.get(&id) {
            None => one("error unknown app"),
            Some(a) => one(&format!("ok copies {id} max=4 host-max=3 eligible={} running=0 starting=0", u8::from(a.copies_eligible))),
        },
        "versions" => match st.apps.get(&id) {
            None => one("error unknown app"),
            Some(a) => {
                let list: Vec<Value> = a
                    .versions
                    .iter()
                    .rev()
                    .map(|v| {
                        let active = v.id == a.active.0 && v.secrets == a.active.1;
                        let share = a.split.as_ref().map_or(0, |(_, p)| *p);
                        let percent = if active { 100 - share } else if a.split.as_ref().is_some_and(|(c, _)| *c == v.id) { share } else { 0 };
                        json!({"id": v.id, "uploadedAt": v.uploaded_at, "secrets": v.secrets, "abi": v.abi, "active": active, "percent": percent, "rolledBackAt": v.rolled_back_at})
                    })
                    .collect();
                one(&format!("ok {}", Value::Array(list)))
            }
        },
        "rollback" => match st.apps.get_mut(&id) {
            None => one("error unknown app"),
            Some(a) => match a.versions.iter().rev().find(|v| v.id == w[2]).cloned() {
                None => one(&format!("error unknown version {}", w[2])),
                Some(t) => {
                    a.active = (t.id, t.secrets);
                    one(&format!("ok rolled back {id} to {}", w[2]))
                }
            },
        },
        "limits" if no_copies && w.contains(&"copies") => one("error usage: limits ID [cpu-ms 10-600000]"),
        "limits" => match st.apps.get_mut(&id) {
            None => one("error unknown app"),
            Some(a) => {
                for pair in w[2..].chunks(2) {
                    if pair[0] == "copies" {
                        a.copies_eligible = false; // the admin off switch (`copies 1` is refused by the real daemon, so tests never send it)
                        continue;
                    }
                    let v: i64 = pair[1].parse().unwrap();
                    match a.limits.iter_mut().find(|(k, _)| k == pair[0]) {
                        Some(e) => e.1 = v,
                        None => a.limits.push((pair[0].to_string(), v)),
                    }
                }
                let kv: Vec<String> = a.limits.iter().map(|(k, v)| format!("{k}={v}")).collect();
                one(&format!("ok {id} {}", kv.join(" ")))
            }
        },
        "suspend" | "resume" => match st.apps.get_mut(&id) {
            None => one("error unknown app"),
            Some(a) => {
                a.suspended = w[0] == "suspend";
                one(&format!("ok {}ed {id}", w[0]))
            }
        },
        "rate" => match st.apps.get_mut(&id) {
            None => one("error unknown app"),
            Some(a) => {
                let rps: u64 = w[2].parse().unwrap();
                let burst: u64 = w.get(3).map_or(rps, |b| b.parse().unwrap());
                a.rate = (rps > 0).then_some((rps, burst));
                one(&format!("ok {id} rate {rps} burst {burst}"))
            }
        },
        "services" => match st.apps.get_mut(&id) {
            None => one("error unknown app"),
            Some(a) => {
                if let Some(map) = w.get(2) {
                    a.services = map.to_string();
                }
                one(&format!("ok {id} services {}", a.services))
            }
        },
        "host" => {
            if !st.apps.contains_key(&id) {
                return one("error unknown app");
            }
            if st.apps.values().any(|a| a.hosts.iter().any(|h| h == w[2])) {
                return one("error host taken");
            }
            st.apps.get_mut(&id).unwrap().hosts.push(w[2].to_string());
            one("ok")
        }
        "unhost" => {
            for a in st.apps.values_mut() {
                a.hosts.retain(|h| h != w[1]);
            }
            one("ok")
        }
        "remove" => match st.apps.remove(&id) {
            None => one("error unknown app"),
            Some(_) => one(&format!("ok removed {id}")),
        },
        "purge" => one(&format!("ok purged {id}")),
        "data-exec" => one("error data-exec needs the socket path"),
        "logs" => one(r#"ok ["line one","line two"]"#),
        "tail" => {
            for id in &w[1..] {
                if !st.apps.contains_key(*id) {
                    return one(&format!("error unknown app {id}"));
                }
            }
            st.tails.push(events.clone());
            one(&format!("ok tailing {}", w.len() - 1))
        }
        _ => one("error unknown command"),
    }
}

pub struct Reply {
    pub status: u16,
    pub content_type: Option<String>,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

pub struct Req<'a> {
    pub method: &'a str,
    pub path: &'a str,
    pub owner: Option<&'a str>,
    pub token: Option<&'a str>,
    pub headers: Vec<(&'a str, String)>,
    pub body: Vec<u8>,
}

pub fn req<'a>(method: &'a str, path: &'a str) -> Req<'a> {
    Req { method, path, owner: None, token: Some(TOKEN), headers: vec![], body: vec![] }
}

impl<'a> Req<'a> {
    pub fn owner(mut self, o: &'a str) -> Self {
        self.owner = Some(o);
        self
    }
    pub fn token(mut self, t: Option<&'a str>) -> Self {
        self.token = t;
        self
    }
    pub fn json(mut self, v: Value) -> Self {
        self.headers.push(("Content-Type", "application/json".into()));
        self.body = v.to_string().into_bytes();
        self
    }
    pub fn multipart(mut self, parts: &[(&str, Option<&str>, &[u8])]) -> Self {
        let mut body = Vec::new();
        for (name, file, data) in parts {
            body.extend(b"--BND\r\n");
            let f = file.map(|f| format!("; filename=\"{f}\"")).unwrap_or_default();
            body.extend(format!("Content-Disposition: form-data; name=\"{name}\"{f}\r\n\r\n").into_bytes());
            body.extend(*data);
            body.extend(b"\r\n");
        }
        body.extend(b"--BND--\r\n");
        self.headers.push(("Content-Type", "multipart/form-data; boundary=BND".into()));
        self.body = body;
        self
    }
}

impl Harness {
    /// One request on a fresh connection, read to the end of the reply.
    pub async fn send(&self, r: Req<'_>) -> Reply {
        let mut s = UnixStream::connect(&self.adapter_socket).await.unwrap();
        let mut head = format!("{} {} HTTP/1.1\r\nHost: adapter\r\nConnection: close\r\n", r.method, r.path);
        if let Some(t) = r.token {
            head.push_str(&format!("Authorization: Bearer {t}\r\n"));
        }
        if let Some(o) = r.owner {
            head.push_str(&format!("X-Sb-Owner: {o}\r\n"));
        }
        for (k, v) in &r.headers {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        head.push_str(&format!("Content-Length: {}\r\n\r\n", r.body.len()));
        s.write_all(head.as_bytes()).await.unwrap();
        s.write_all(&r.body).await.unwrap();
        let mut data = Vec::new();
        s.read_to_end(&mut data).await.unwrap();
        parse_reply(&data)
    }

    pub async fn deploy(&self, owner: &str, project: &str, module: &[u8], extra: &[(&str, &str)]) -> Reply {
        let mut parts: Vec<(&str, Option<&str>, &[u8])> = vec![("module", Some("app.so"), module)];
        for (k, v) in extra {
            parts.push((k, None, v.as_bytes()));
        }
        let path = format!("/v1/projects/{project}/deploy");
        self.send(req("POST", &path).owner(owner).multipart(&parts)).await
    }
}

fn parse_reply(data: &[u8]) -> Reply {
    let split = data.windows(4).position(|w| w == b"\r\n\r\n").expect("a complete reply");
    let head = String::from_utf8_lossy(&data[..split]).into_owned();
    let mut lines = head.split("\r\n");
    let status = lines.next().unwrap().split(' ').nth(1).unwrap().parse().unwrap();
    let mut content_type = None;
    let mut chunked = false;
    let mut headers = Vec::new();
    for l in lines {
        let (k, v) = l.split_once(':').unwrap();
        headers.push((k.to_string(), v.trim().to_string()));
        match k.to_ascii_lowercase().as_str() {
            "content-type" => content_type = Some(v.trim().to_string()),
            "transfer-encoding" => chunked = v.trim() == "chunked",
            _ => {}
        }
    }
    let mut body = data[split + 4..].to_vec();
    if chunked {
        let mut out = Vec::new();
        let mut at = 0;
        loop {
            let eol = body[at..].windows(2).position(|w| w == b"\r\n").unwrap() + at;
            let size = usize::from_str_radix(std::str::from_utf8(&body[at..eol]).unwrap(), 16).unwrap();
            if size == 0 {
                break;
            }
            out.extend_from_slice(&body[eol + 2..eol + 2 + size]);
            at = eol + 2 + size + 2;
        }
        body = out;
    }
    Reply { status, content_type, headers, body }
}

pub fn app_id(owner: &str, project: &str) -> String {
    sproutd_api::app_id(owner, project)
}

/// `data-exec ID DEADLINE-MS`: what sproutd's fork server does: start the data helper (`data-helper STATE ID`, its socket on fd
/// 3) and hand the other end of its socket back with the reply. Returns the text of an error answer (the caller writes it); an
/// `ok` is written here, with the descriptor attached.
fn data_exec(
    state: &Arc<Mutex<FakeState>>,
    sproutd_state: &Path,
    line: &str,
    conn: i32,
) -> (Option<String>, Option<std::os::unix::net::UnixStream>) {
    use std::os::fd::AsRawFd;
    // One fork at a time in this process (the tests run as threads): a socket another thread has just made, and not yet marked
    // close-on-exec, must not leak into a helper.
    static SPAWN: Mutex<()> = Mutex::new(());
    let _one_at_a_time = SPAWN.lock().unwrap_or_else(|p| p.into_inner());
    let w: Vec<&str> = line.split(' ').collect();
    let id = w[1].to_string();
    let deadline: u64 = w.get(2).and_then(|d| d.parse().ok()).unwrap_or(0);
    let mut st = state.lock().unwrap();
    st.seen.push(line.to_string());
    st.data_exec.push((id.clone(), deadline));
    if let Some(reply) = st.failures.get("data-exec") {
        return (Some(reply.clone()), None);
    }
    if !(500..=30000).contains(&deadline) {
        return (Some("error usage: data-exec ID DEADLINE-MS (500-30000)".into()), None);
    }
    let known = match &st.helper.only {
        Some(list) => list.contains(&id),
        None => true,
    };
    if !known {
        return (Some("error unknown app".into()), None);
    }
    if st.helper.busy {
        return (Some("error busy".into()), None);
    }
    let helper = st.helper.clone();
    let (mine, mut child) = match spawn_helper(sproutd_state, &id, &helper) {
        Ok(pair) => pair,
        Err(e) => return (Some(format!("error data-exec failed: {e}")), None),
    };
    let flag = Arc::new(std::sync::atomic::AtomicBool::new(true));
    st.alive.push(flag.clone());
    st.last_pid = child.id();
    std::thread::spawn(move || {
        let _ = child.wait();
        flag.store(false, std::sync::atomic::Ordering::SeqCst);
    });
    // The reply, with the descriptor of our end attached.
    let text = b"ok data-exec\n";
    let mut iov = libc::iovec { iov_base: text.as_ptr() as *mut _, iov_len: text.len() };
    let mut control = [0u8; 64];
    let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
    message.msg_iov = &mut iov;
    message.msg_iovlen = 1;
    message.msg_control = control.as_mut_ptr() as *mut _;
    unsafe {
        message.msg_controllen = libc::CMSG_SPACE(std::mem::size_of::<i32>() as u32) as _;
        let c = libc::CMSG_FIRSTHDR(&message);
        (*c).cmsg_level = libc::SOL_SOCKET;
        (*c).cmsg_type = libc::SCM_RIGHTS;
        (*c).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<i32>() as u32) as _;
        std::ptr::write_unaligned(libc::CMSG_DATA(c) as *mut i32, mine.as_raw_fd());
        libc::sendmsg(conn, &message, 0);
    }
    (None, Some(mine))
}

impl Harness {
    /// How many of the helpers the fake started are still running.
    pub fn helpers_running(&self) -> usize {
        let st = self.fake.lock().unwrap();
        st.alive.iter().filter(|f| f.load(std::sync::atomic::Ordering::SeqCst)).count()
    }

    /// Wait until no helper is running (they end themselves at the deadline or when their socket closes).
    pub async fn helpers_gone(&self, within: std::time::Duration) -> bool {
        let until = std::time::Instant::now() + within;
        while std::time::Instant::now() < until {
            if self.helpers_running() == 0 {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        self.helpers_running() == 0
    }

    pub fn data_exec_calls(&self) -> Vec<(String, u64)> {
        self.fake.lock().unwrap().data_exec.clone()
    }

    pub fn set_helper(&self, helper: Helper) {
        self.fake.lock().unwrap().helper = helper;
    }
}

/// Start the data helper the way sproutd's fork server does (`sproutd-api data-helper STATE ID`, an empty environment, the
/// request socket on fd 3) and return our end of its socket. On macOS the socket goes to the helper as its stdin and the helper
/// is told (a debug build honours `SPROUTD_DATA_HELPER_FD`): forking from a threaded test process there races with sockets made
/// by other threads, and a descriptor placed by hand in the child can be lost to it.
/// The binary that answers `data-helper`: this crate's, or the binary of a crate that includes these helpers.
fn helper_bin() -> &'static str {
    option_env!("CARGO_BIN_EXE_sproutd-api").or(option_env!("CARGO_BIN_EXE_sproutd-adapter")).expect("a binary that answers data-helper")
}

pub fn spawn_helper(
    state_root: &Path,
    id: &str,
    helper: &Helper,
) -> std::io::Result<(std::os::unix::net::UnixStream, std::process::Child)> {
    use std::os::unix::process::CommandExt;
    let (mine, theirs) = std::os::unix::net::UnixStream::pair()?;
    let program = helper.program.clone().unwrap_or_else(|| helper_bin().to_string());
    let mut cmd = std::process::Command::new(&program);
    if helper.program.is_none() {
        cmd.args(["data-helper", &state_root.to_string_lossy(), id]);
    }
    cmd.env_clear();
    // `SPROUTD_TEST_SANDBOX=1` runs every helper of a test run with its real confinement (Landlock, seccomp), on a Linux host.
    if !helper.sandbox && std::env::var("SPROUTD_TEST_SANDBOX").is_err() {
        cmd.env("SPROUTD_DATA_HELPER_SANDBOX", "none");
    }
    if let Some(n) = helper.storage {
        cmd.env("SB_STORAGE_MAX_BYTES", n.to_string());
    }
    if let Some(db) = &helper.capture {
        cmd.env("SB_LTX_DATABASE", db);
    }
    if let Some(ms) = helper.commit_pause_past_end_ms {
        cmd.env("SPROUTD_DATA_HELPER_COMMIT_PAUSE_PAST_END_MS", ms.to_string());
    }
    if let Some((uid, gid)) = helper.run_as {
        cmd.uid(uid).gid(gid);
    }
    cmd.stdout(std::process::Stdio::null());
    #[cfg(target_os = "macos")]
    {
        cmd.env("SPROUTD_DATA_HELPER_FD", "0");
        cmd.stdin(std::process::Stdio::from(std::os::fd::OwnedFd::from(theirs)));
    }
    #[cfg(not(target_os = "macos"))]
    {
        use std::os::fd::AsRawFd;
        let their_fd = theirs.as_raw_fd();
        unsafe {
            cmd.pre_exec(move || {
                // The socket becomes fd 3 (clearing close-on-exec).
                if their_fd == 3 {
                    let flags = libc::fcntl(3, libc::F_GETFD);
                    libc::fcntl(3, libc::F_SETFD, flags & !libc::FD_CLOEXEC);
                } else if libc::dup2(their_fd, 3) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        cmd.stdin(std::process::Stdio::null());
        let child = cmd.spawn()?;
        drop(theirs);
        Ok((mine, child))
    }
    #[cfg(target_os = "macos")]
    {
        let child = cmd.spawn()?;
        Ok((mine, child))
    }
}
