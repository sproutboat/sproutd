//! The data helper: `sproutd-api data-helper <STATE> <app id>` (AGENT.md section 7).
//!
//! It is not started by the agent. The agent is unprivileged and never opens a tenant's files; for one request it asks
//! sproutd's privileged fork server (admin `data-exec`) for a helper, which the fork server starts **as the app's own uid and
//! gid**, with no capability, `no_new_privs`, limits on address space, CPU, open files, core and file size, and the
//! request's socket on fd 3. This process then confines itself further (`sandbox`: Landlock to the app's directory, seccomp),
//! says `READY`, reads one request and answers it, and exits. It opens the app's directory once by its name under the state
//! root and every file after that relative to that descriptor (`safefs`, `vfs`).
//!
//! A watchdog ends the process shortly before the request's deadline (`_exit`: a statement SQLite cannot interrupt, an
//! `integrity_check` say, is stopped too, and whatever was not committed rolls back with the process). It is disarmed by
//! `disarm_watchdog` just before a write's COMMIT, so it can never end the process between a successful COMMIT and the reply: a
//! write that committed is answered as a success. A hard stop `HARD_STOP` after the deadline remains (COMMIT itself waits at
//! most 100 ms for a lock), and the privileged side kills the process `SUPERVISOR_GRACE` after the deadline as a last resort.

use crate::fail::Fail;
use crate::safefs::Dir;
use crate::{d1, r2, sandbox, wire};
use serde_json::{json, Map, Value};
use std::io::Read;
use std::os::fd::FromRawFd;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

/// The descriptor sproutd's fork server leaves the request socket on.
const SOCKET_FD: i32 = 3;

/// Where the socket is: fd 3. A debug build (the tests) may be told another descriptor in `SPROUTD_DATA_HELPER_FD`, for a harness
/// that cannot place it on 3 (macOS tests spawn the helper with it as stdin).
fn socket_fd() -> i32 {
    #[cfg(debug_assertions)]
    if let Some(fd) = std::env::var("SPROUTD_DATA_HELPER_FD").ok().and_then(|v| v.parse().ok()) {
        return fd;
    }
    SOCKET_FD
}
/// sproutd's per-app storage default (`SB_STORAGE_MAX_BYTES` unset): 10 GiB.
const DEFAULT_STORAGE_BYTES: u64 = 10 * 1024 * 1024 * 1024;
/// The helper ends its own work this long before the request's deadline, so the answer can still get out in time.
pub(crate) const MARGIN: Duration = Duration::from_millis(250);
/// The longest a request may take, whatever the agent says: the total deadline of the data routes.
const MAX_BUDGET: Duration = Duration::from_secs(25);
const HTTP_VALUE_MAX: usize = 512;
/// After a disarm the process still ends this long after the request's end, whatever it is doing.
const HARD_STOP: Duration = Duration::from_millis(1500);

const ARMED: u8 = 0;
const DISARMED: u8 = 1;
const FIRED: u8 = 2;
static WATCHDOG: AtomicU8 = AtomicU8::new(ARMED);

/// Called by the write path right before COMMIT: the watchdog no longer ends the process at the request's end (only at the
/// hard stop). Not undone: a request does one thing. One compare-and-swap decides between this and the watchdog's firing, so
/// there is no window where both think they won; false means the watchdog already fired (the process is going).
pub fn disarm_watchdog() -> bool {
    WATCHDOG.compare_exchange(ARMED, DISARMED, Ordering::SeqCst, Ordering::SeqCst).is_ok() || WATCHDOG.load(Ordering::SeqCst) == DISARMED
}

pub fn main(args: &[String]) -> ! {
    let code = match run(args) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("adapter: data helper: {e}");
            125
        }
    };
    unsafe { libc::_exit(code) }
}

/// An app id as sproutd takes it (`valid_app_id` in native-host.cpp): letters, digits, `-` and `_`, at most 64.
fn valid_state_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn storage_limit() -> u64 {
    std::env::var("SB_STORAGE_MAX_BYTES").ok().and_then(|v| v.parse().ok()).filter(|n| *n > 0).unwrap_or(DEFAULT_STORAGE_BYTES)
}

fn run(args: &[String]) -> Result<(), String> {
    let [root, id] = args else { return Err("usage: data-helper <state root> <app id>".into()) };
    if !valid_state_id(id) {
        return Err("not an app id".into());
    }
    let mut sock = unsafe { UnixStream::from_raw_fd(socket_fd()) };
    let root = Dir::open_root(Path::new(root)).map_err(|e| format!("state root {root:?}: {e}"))?;
    // The one place a name is resolved by the path: the app's directory under the root, never through a link.
    let app = root.sub(id);
    sandbox::confine(app.as_ref().ok())?;
    drop(root);
    d1::limit_heap();
    wire::write_frame(&mut sock, wire::READY, b"").map_err(|e| format!("ready: {e}"))?;

    let (kind, payload) = wire::read_frame(&mut sock).map_err(|e| format!("request: {e}"))?;
    if kind != wire::REQ {
        return Err("the first frame is not a request".into());
    }
    let received = Instant::now();
    let req: Value = serde_json::from_slice(&payload).map_err(|e| format!("request: {e}"))?;
    let budget = req.get("budget_ms").and_then(Value::as_u64).map_or(MAX_BUDGET, Duration::from_millis).min(MAX_BUDGET);
    let end = received + budget;
    let deadline = end.checked_sub(MARGIN).unwrap_or(received);
    watchdog(end.checked_sub(Duration::from_millis(50)).unwrap_or(received), end + HARD_STOP);

    let app = app.map_err(|e| e.raw_os_error());
    let result = handle(&req, app, &mut sock, deadline);
    if let Err(fail) = result {
        respond(&mut sock, fail.status, &fail.body(), &[]).map_err(|e| format!("answer: {e}"))?;
    }
    Ok(())
}

/// End the process at `at`, unless a write has disarmed it (then at `hard`). `_exit`, not unwinding: the point is to stop whatever
/// the main thread is stuck in. A COMMIT that began is never cut by `at`.
fn watchdog(at: Instant, hard: Instant) {
    std::thread::spawn(move || {
        std::thread::sleep(at.saturating_duration_since(Instant::now()));
        if WATCHDOG.compare_exchange(ARMED, FIRED, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            std::thread::sleep(hard.saturating_duration_since(Instant::now()));
        }
        unsafe { libc::_exit(3) };
    });
}

/// One JSON answer: a `HEAD`, the body as one `DATA`, `END`.
fn respond(sock: &mut UnixStream, status: u16, body: &Value, headers: &[(&str, String)]) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(body).unwrap_or_default();
    let mut map = Map::new();
    map.insert("content-type".into(), "application/json".into());
    for (k, v) in headers {
        map.insert((*k).into(), v.clone().into());
    }
    let head = json!({ "status": status, "headers": map, "stream": false });
    wire::write_frame(sock, wire::HEAD, head.to_string().as_bytes())?;
    wire::write_frame(sock, wire::DATA, &bytes)?;
    wire::write_frame(sock, wire::END, b"")
}

fn str_of<'a>(req: &'a Value, key: &str) -> Option<&'a str> {
    req.get(key).and_then(Value::as_str)
}

/// The six HTTP metadata headers an object carries, as the runtime's `http_json`.
fn http_json(map: Option<&Value>) -> Result<String, Fail> {
    const KEYS: [&str; 6] = ["contentType", "cacheControl", "contentDisposition", "contentEncoding", "contentLanguage", "cacheExpiry"];
    let mut out = Map::new();
    if let Some(obj) = map.and_then(Value::as_object) {
        for (k, v) in obj {
            if !KEYS.contains(&k.as_str()) {
                return Err(Fail::invalid(format!("unknown metadata {k}")));
            }
            let Some(text) = v.as_str().filter(|t| !t.is_empty() && t.len() <= HTTP_VALUE_MAX && !t.chars().any(char::is_control)) else {
                return Err(Fail::invalid(format!("{k} must be 1 to {HTTP_VALUE_MAX} printable characters")));
            };
            out.insert(k.clone(), text.into());
        }
    }
    Ok(Value::Object(out).to_string())
}

/// Whether the host's capture scope (SB_LTX_SCOPE, a comma list of d1, store and do-sql) names a kind of file.
fn scope_has(list: &str, kind: &str) -> bool {
    list.split(',').any(|k| k == kind)
}

fn captured(kind: &str) -> bool {
    std::env::var("SB_LTX_SCOPE").is_ok_and(|v| scope_has(&v, kind))
}

fn handle(req: &Value, app: Result<Dir, Option<i32>>, sock: &mut UnixStream, deadline: Instant) -> Result<(), Fail> {
    let op = str_of(req, "op").unwrap_or("");
    let name = str_of(req, "name").unwrap_or("");
    let missing = |op: &str| if op == "d1" { Fail::no_database() } else { Fail::no_bucket() };
    if !r2::valid_name(name) {
        return Err(Fail::invalid_binding("a binding name is 1 to 64 letters, digits and underscores, not starting with a digit"));
    }
    // Storage S1: with store.sqlite captured the app's worker owns it (exclusive locking), and its R2 metadata cannot be read or
    // written from here. Remote object access goes through the worker once that route exists (plan 013 B6); until then it is refused
    // at once, not after the busy timeout.
    if op.starts_with("r2-") && captured("store") {
        return Err(Fail::capture_active_store());
    }
    let app = match app {
        Ok(dir) => dir,
        Err(Some(libc::ENOENT)) => return Err(missing(op)),
        Err(Some(libc::ELOOP | libc::EXDEV | libc::ENOTDIR | libc::EMLINK)) => {
            return Err(Fail::unsafe_layout("the app's directory is a link or not a directory"))
        }
        Err(other) => return Err(Fail::internal(format!("app directory: {other:?}"))),
    };
    match op {
        "d1" => query(req, &app, name, sock, deadline),
        "r2-get" => get(req, &app, name, sock, deadline),
        "r2-put" => put(req, &app, name, sock, deadline),
        "r2-delete" => delete(req, &app, name, sock, deadline),
        #[cfg(all(debug_assertions, target_os = "linux"))]
        "probe" => probe(&app, sock),
        _ => Err(Fail::invalid("unknown operation")),
    }
}

fn key_of(req: &Value) -> Result<String, Fail> {
    let key = str_of(req, "key").ok_or_else(|| Fail::invalid_key("key is required"))?;
    r2::check_key(key).map_err(Fail::invalid_key)?;
    Ok(key.to_string())
}

fn query(req: &Value, app: &Dir, binding: &str, sock: &mut UnixStream, deadline: Instant) -> Result<(), Fail> {
    let body = req.get("body").ok_or_else(|| Fail::invalid("a query is required"))?;
    let q = d1::parse(body)?;
    let mut o = d1::options_from(body, deadline);
    let d1dir = match app.sub("d1") {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(Fail::no_database()),
        Err(e) => return Err(r2::io_fail("d1 directory", &e)),
    };
    let db = format!("{binding}.sqlite");
    o.storage_limit = storage_limit();
    o.capture = captured("d1") || std::env::var("SB_LTX_DATABASE").is_ok_and(|v| v == binding);
    if !q.readonly {
        // What the app's other files use: its whole directory less this database's own files.
        let own: u64 =
            [db.clone(), format!("{db}-wal"), format!("{db}-shm")].iter().map(|f| d1dir.file_size(f).ok().flatten().unwrap_or(0)).sum();
        o.other_usage = app.tree_bytes().saturating_sub(own);
    }
    let out = d1::run(&d1dir, &db, &q, &o)?;
    respond(sock, 200, &out, &[]).map_err(|e| Fail::internal(format!("answer: {e}")))
}

fn get(req: &Value, app: &Dir, bucket: &str, sock: &mut UnixStream, deadline: Instant) -> Result<(), Fail> {
    let key = key_of(req)?;
    let store = r2::Store { app, deadline };
    let Some((object, mut file)) = store.open(bucket, &key)? else { return Err(Fail::no_object()) };
    let length = file.metadata().map(|m| m.len()).unwrap_or(object.size);
    let mut headers = Map::new();
    let meta = |k: &str| object.http[k].as_str().filter(|s| !s.is_empty()).map(String::from);
    // The stored content type only: none is made up (the Cloud decides what an object without one is served as).
    if let Some(v) = meta("contentType") {
        headers.insert("content-type".into(), v.into());
    }
    for (header, key) in [
        ("cache-control", "cacheControl"),
        ("content-disposition", "contentDisposition"),
        ("content-encoding", "contentEncoding"),
        ("content-language", "contentLanguage"),
        ("expires", "cacheExpiry"),
    ] {
        if let Some(v) = meta(key) {
            headers.insert(header.into(), v.into());
        }
    }
    headers.insert("content-length".into(), length.to_string().into());
    headers.insert("etag".into(), format!("\"{}\"", object.public_etag()).into());
    if let Some(date) = r2::http_date(&object.uploaded) {
        headers.insert("last-modified".into(), date.into());
    }
    let io = |e: std::io::Error| Fail::internal(format!("answer: {e}"));
    wire::write_frame(sock, wire::HEAD, json!({ "status": 200, "headers": headers, "stream": true }).to_string().as_bytes()).map_err(io)?;
    let mut buf = vec![0u8; wire::CHUNK];
    let mut sent = 0u64;
    loop {
        let n = match file.read(&mut buf) {
            Ok(n) => n,
            Err(_) => {
                let _ = wire::write_frame(sock, wire::ABORT, b"");
                return Ok(());
            }
        };
        if n == 0 {
            break;
        }
        sent += n as u64;
        if Instant::now() >= deadline || sent > length {
            let _ = wire::write_frame(sock, wire::ABORT, b"");
            return Ok(());
        }
        wire::write_frame(sock, wire::DATA, &buf[..n]).map_err(io)?;
    }
    if sent != length {
        let _ = wire::write_frame(sock, wire::ABORT, b"");
        return Ok(());
    }
    wire::write_frame(sock, wire::END, b"").map_err(io)
}

fn delete(req: &Value, app: &Dir, bucket: &str, sock: &mut UnixStream, deadline: Instant) -> Result<(), Fail> {
    let key = key_of(req)?;
    let store = r2::Store { app, deadline };
    store.sweep_stale();
    let existed = store.delete(bucket, &key)?;
    respond(sock, 200, &json!({ "key": key, "deleted": true, "existed": existed }), &[]).map_err(|e| Fail::internal(format!("answer: {e}")))
}

fn put(req: &Value, app: &Dir, bucket: &str, sock: &mut UnixStream, deadline: Instant) -> Result<(), Fail> {
    let key = key_of(req)?;
    let declared = req.get("size").and_then(Value::as_u64).ok_or_else(|| Fail::invalid("the object's size is required"))?;
    if declared > r2::MAX_OBJECT_BYTES {
        return Err(Fail::new(413, "too-large", "an object may be at most 64 MiB here"));
    }
    let http = http_json(req.get("http"))?;
    // Refused when the app already holds its storage limit; the write that crosses it is accepted, as in the runtime.
    let used = app.tree_bytes();
    let limit = storage_limit();
    if used >= limit {
        return Err(Fail::quota(format!("storage quota exceeded (this app stores {used} bytes; the limit is {limit})")));
    }
    let store = r2::Store { app, deadline };
    store.sweep_stale();
    let mut sink = store.sink(&format!("agent-{}.upload.tmp", crate::random_suffix()))?;
    let mut total = 0u64;
    loop {
        if Instant::now() >= deadline {
            return Err(Fail::timeout());
        }
        let (kind, chunk) = wire::read_frame(sock).map_err(|_| Fail::invalid("the upload was cut off"))?;
        match kind {
            wire::BODY => {
                total += chunk.len() as u64;
                if total > r2::MAX_OBJECT_BYTES {
                    return Err(Fail::new(413, "too-large", "an object may be at most 64 MiB here"));
                }
                if total > declared {
                    return Err(Fail::invalid("the body is longer than its declared size"));
                }
                sink.write(&chunk)?;
            }
            wire::END => break,
            _ => return Err(Fail::invalid("the upload was cut off")),
        }
    }
    if total != declared {
        return Err(Fail::invalid("the body is not the size it declared"));
    }
    let upload = sink.finish()?;
    let (size, sha) = (upload.size, upload.sha256.clone());
    let md5 = store.commit(bucket, &key, &upload, sink, &http)?;
    let etag = format!("\"{md5}\"");
    respond(sock, 200, &json!({ "key": key, "size": size, "etag": etag, "sha256": sha }), &[("etag", etag.clone())])
        .map_err(|e| Fail::internal(format!("answer: {e}")))
}

/// Tests only (a debug build): what this process is and what its confinement lets it do. The tests run it as the app's uid, with
/// and without the sandbox, on a Linux host.
#[cfg(all(debug_assertions, target_os = "linux"))]
fn probe(app: &Dir, sock: &mut UnixStream) -> Result<(), Fail> {
    // Not /proc/self/status: a confined helper may not read it. System calls say the same.
    let (cap_eff, cap_prm, cap_inh) = sandbox::capabilities();
    let bounding = (0..64).filter(|c| unsafe { libc::prctl(libc::PR_CAPBSET_READ, *c, 0, 0, 0) } == 1).count();
    let limit = |resource: i32| {
        let mut r = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        unsafe { libc::getrlimit(resource as _, &mut r) };
        json!([r.rlim_cur, r.rlim_max])
    };
    let tries = json!({
        "read_etc_passwd": std::fs::File::open("/etc/passwd").is_ok(),
        "read_proc_other": std::fs::File::open("/proc/1/environ").is_ok(),
        "write_tmp": std::fs::File::create("/tmp/sproutd-probe").is_ok(),
        "list_root": std::fs::read_dir("/").is_ok(),
        "own_file": app.open_at("probe.tmp", libc::O_WRONLY | libc::O_CREAT, 0o600).is_ok(),
        "tcp_socket": unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) } >= 0,
        "unix_socket": unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) } >= 0,
        "exec": std::process::Command::new("/bin/true").status().is_ok(),
        "fork": unsafe {
            let pid = libc::fork();
            if pid == 0 {
                libc::_exit(0);
            }
            if pid > 0 {
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            }
            pid >= 0
        },
        "ptrace": unsafe { libc::syscall(libc::SYS_ptrace, libc::PTRACE_TRACEME, 0, 0, 0) } == 0,
        // The parent is the supervisor: the app's uid, so these would work without the filter.
        "kill_parent": unsafe { libc::kill(libc::getppid(), 0) } == 0,
        "tgkill_self": unsafe { libc::syscall(libc::SYS_tgkill, libc::getpid(), libc::getpid(), 0) } == 0,
        "pidfd_open_parent": unsafe { libc::syscall(libc::SYS_pidfd_open, libc::getppid(), 0) } >= 0,
        "kcmp_parent": unsafe { libc::syscall(libc::SYS_kcmp, libc::getpid(), libc::getppid(), 0, 0, 0) } >= 0,
        // A bad descriptor is EBADF when the call is allowed and EPERM when the filter refuses it.
        "process_madvise": unsafe { libc::syscall(libc::SYS_process_madvise, -1, 0, 0, 0, 0) } != -1
            || std::io::Error::last_os_error().raw_os_error() != Some(libc::EPERM),
        "pidfd_getfd": unsafe { libc::syscall(libc::SYS_pidfd_getfd, -1, 0, 0) } != -1 || std::io::Error::last_os_error().raw_os_error() != Some(libc::EPERM),
        "setuid_root": unsafe { libc::setuid(0) } == 0,
    });
    let out = json!({
        "uid": unsafe { libc::getuid() }, "euid": unsafe { libc::geteuid() }, "gid": unsafe { libc::getgid() }, "egid": unsafe { libc::getegid() },
        "cap_eff": format!("{cap_eff:016x}"), "cap_prm": format!("{cap_prm:016x}"), "cap_inh": format!("{cap_inh:016x}"),
        "cap_bounding_count": bounding,
        "no_new_privs": unsafe { libc::prctl(libc::PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) },
        "seccomp": unsafe { libc::prctl(libc::PR_GET_SECCOMP) },
        "rlimit_core": limit(libc::RLIMIT_CORE as i32),
        "tries": tries,
    });
    respond(sock, 200, &out, &[]).map_err(|e| Fail::internal(format!("answer: {e}")))
}

#[cfg(test)]
mod scope_tests {
    use super::scope_has;

    #[test]
    fn scope_names_whole_kinds_only() {
        assert!(scope_has("d1,store,do-sql", "store"));
        assert!(scope_has("d1", "d1"));
        assert!(!scope_has("d1,do-sql", "store"));
        assert!(!scope_has("d12", "d1"));
        assert!(!scope_has("", "d1"));
    }
}
