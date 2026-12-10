//! The data routes (AGENT.md section 7): `POST /v1/apps/<id>/d1/<BINDING>/query` and
//! `GET|PUT|DELETE /v1/apps/<id>/r2/<BUCKET>/object?key=<percent-encoded key>`.
//!
//! The agent runs unprivileged and never opens a tenant's files. For each request it checks the names, the key and the body's
//! shape, waits for a slot (2 per app, 8 on the host), asks sproutd's privileged side for a helper (`data-exec`, which runs
//! `helper.rs` as the app's own uid, confined) and relays: the request goes to the helper over its socket, the answer comes
//! back and is passed on. The whole request has one deadline from its receipt (25 s) that covers the slot wait, the busy wait
//! and the execution; past it the helper is cut off (its socket closes and the privileged side kills it) and the answer is
//! `504 timeout`, never a success.
//!
//! Every non-2xx answer is `{reason, message, statement?, path?}` (`fail.rs`).

use super::valid_app_id;
use crate::body::Body;
use crate::fail::Fail;
use crate::{d1, r2, wire};
use crate::{Adapter, Ctx, DataLimits};
use bytes::Bytes;
use http_body_util::BodyExt;
use hyper::header::{HeaderName, HeaderValue};
use hyper::{Method, Response, StatusCode};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout_at;

/// The body of a query: its SQL is at most 4 MiB, the rest is JSON.
const QUERY_BODY_MAX: usize = d1::MAX_SQL_BYTES + 2 * 1024 * 1024;
const HTTP_VALUE_MAX: usize = 512;
/// The headers a caller names an upload's size in when it sends the body chunked (no `Content-Length`): `x-declared-length` is the
/// Cloud's, `x-object-size` the name AGENT.md first gave it. `content-length` wins when present.
const SIZE_HEADERS: [&str; 2] = ["x-declared-length", "x-object-size"];
/// How long past the deadline the agent still waits for a helper's answer once the helper is running: a write that COMMIT accepted
/// right at the deadline is a success and its reply must be able to arrive (the helper itself ends before the deadline).
const REPLY_GRACE: Duration = Duration::from_millis(500);
/// The most time the agent gives sproutd to start a helper.
const RETRY_AFTER: &str = "1";

/// The slots the data routes share: how many requests run at once, per app and on the host.
pub struct DataState {
    limits: DataLimits,
    global: Arc<Semaphore>,
    apps: Mutex<HashMap<String, Arc<Semaphore>>>,
}

impl DataState {
    pub fn new(limits: DataLimits) -> Self {
        Self { global: Arc::new(Semaphore::new(limits.global)), apps: Mutex::new(HashMap::new()), limits }
    }

    /// Both slots, the app's first so one app waiting for the host does not queue behind itself: at most `per_app` of an app's
    /// requests wait on the host-wide queue, which is first in, first out. Answers \`busy\` when the wait (5 s) runs out and
    /// \`timeout\` when the request's own deadline does.
    async fn slots(&self, id: &str, deadline: Instant) -> Result<(OwnedSemaphorePermit, OwnedSemaphorePermit), Fail> {
        let until = deadline.min(Instant::now() + self.limits.slot_wait);
        let app = {
            let mut apps = self.apps.lock().unwrap_or_else(|p| p.into_inner());
            // An app with nothing running or waiting leaves no entry behind.
            apps.retain(|k, s| k == id || Arc::strong_count(s) > 1);
            apps.entry(id.to_string()).or_insert_with(|| Arc::new(Semaphore::new(self.limits.per_app))).clone()
        };
        let late = |what: &str| {
            if Instant::now() >= deadline {
                Fail::timeout()
            } else {
                Fail::busy(format!("{what} are busy; try again"))
            }
        };
        let mine = match timeout_at(until.into(), app.acquire_owned()).await {
            Ok(Ok(p)) => p,
            _ => return Err(late("this app's data requests")),
        };
        let host = match timeout_at(until.into(), self.global.clone().acquire_owned()).await {
            Ok(Ok(p)) => p,
            _ => return Err(late("the host's data requests")),
        };
        Ok((mine, host))
    }
}

/// A failure as the answer: the contract's body, and \`retry-after\` for \`busy\`.
pub(crate) fn fail_response(f: &Fail) -> Response<Body> {
    let mut r = Response::new(Body::Full(Some(Bytes::from(serde_json::to_vec(&f.body()).unwrap_or_default()))));
    *r.status_mut() = StatusCode::from_u16(f.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    r.headers_mut().insert(hyper::header::CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    if f.reason == "busy" {
        r.headers_mut().insert(hyper::header::RETRY_AFTER, HeaderValue::from_static(RETRY_AFTER));
    }
    r
}

/// The parts of \`<id>/<d1|r2>/<name>/<query|object>\`.
pub(super) struct Target<'a> {
    id: &'a str,
    kind: &'a str,
    name: &'a str,
}

/// \`rest\` is the path after \`/v1/apps/\`. None unless it is shaped like a data route.
pub(super) fn target(rest: &str) -> Option<Target<'_>> {
    let parts: Vec<&str> = rest.split('/').collect();
    match parts.as_slice() {
        [id, "d1", name, "query"] => Some(Target { id, kind: "d1", name }),
        [id, "r2", name, "object"] => Some(Target { id, kind: "r2", name }),
        _ => None,
    }
}

/// What a request becomes once it is checked: the helper's request and, for an upload, the declared size.
struct Plan {
    request: Value,
    size: Option<u64>,
}

/// The six HTTP metadata headers an object carries, validated (the helper checks them again).
fn http_headers(headers: &hyper::HeaderMap) -> Result<Value, Fail> {
    const MAP: [(&str, &str); 6] = [
        ("content-type", "contentType"),
        ("cache-control", "cacheControl"),
        ("content-disposition", "contentDisposition"),
        ("content-encoding", "contentEncoding"),
        ("content-language", "contentLanguage"),
        ("expires", "cacheExpiry"),
    ];
    let mut out = Map::new();
    for (header, key) in MAP {
        let Some(v) = headers.get(header) else { continue };
        let text = v.to_str().ok().filter(|t| !t.is_empty() && t.len() <= HTTP_VALUE_MAX && !t.chars().any(char::is_control));
        match text {
            Some(t) => {
                out.insert(key.into(), t.into());
            }
            None => return Err(Fail::invalid(format!("{header} must be 1 to {HTTP_VALUE_MAX} printable characters"))),
        }
    }
    Ok(Value::Object(out))
}

/// The size an upload declares: `Content-Length`, else `x-declared-length` or `x-object-size` (a chunked sender's). Those given must
/// agree.
fn declared_size(headers: &hyper::HeaderMap) -> Result<u64, Fail> {
    let number = |name: &str| -> Result<Option<u64>, Fail> {
        match headers.get(name) {
            None => Ok(None),
            Some(v) => v
                .to_str()
                .ok()
                .and_then(|t| t.trim().parse::<u64>().ok())
                .map(Some)
                .ok_or_else(|| Fail::invalid(format!("{name} must be a number of bytes"))),
        }
    };
    // content-length first: it wins when present.
    let mut given: Vec<u64> = number("content-length")?.into_iter().collect();
    for h in SIZE_HEADERS {
        given.extend(number(h)?);
    }
    if given.windows(2).any(|w| w[0] != w[1]) {
        return Err(Fail::invalid("content-length, x-declared-length and x-object-size differ"));
    }
    given.first().copied().ok_or_else(|| Fail::invalid("an upload needs a content-length or an x-declared-length header"))
}

fn set_header(r: &mut Response<Body>, name: &str, value: &str) {
    if let (Ok(n), Ok(v)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
        r.headers_mut().insert(n, v);
    }
}

/// The helper's own headers the agent passes on, and no others.
const PASSED: [&str; 9] = [
    "content-type",
    "cache-control",
    "content-disposition",
    "content-encoding",
    "content-language",
    "expires",
    "etag",
    "last-modified",
    "content-length",
];

impl Adapter {
    /// The data routes under \`/v1/apps/<id>/...\`. None when \`rest\` is not one (the caller answers 404).
    pub(super) async fn data_route(&self, ctx: &mut Ctx, rest: &str) -> Option<crate::error::Result<Response<Body>>> {
        let t = target(rest)?;
        let method = ctx.method.clone();
        let allowed = matches!((t.kind, &method), ("d1", &Method::POST) | ("r2", &Method::GET | &Method::PUT | &Method::DELETE));
        if !allowed {
            return None;
        }
        Some(Ok(self.serve_data(ctx, &t, &method).await))
    }

    async fn serve_data(&self, ctx: &mut Ctx, t: &Target<'_>, method: &Method) -> Response<Body> {
        let deadline = ctx.received + self.agent.data.limits.deadline;
        let plan = match self.plan(ctx, t, method).await {
            Ok(p) => p,
            Err(f) => return fail_response(&f),
        };
        let body = ctx.body.take();
        // The slot wait ends at the deadline; once a helper runs, its answer may arrive a moment after it (REPLY_GRACE).
        let slots = match timeout_at(deadline.into(), self.agent.data.slots(t.id, deadline)).await {
            Ok(Ok(slots)) => slots,
            Ok(Err(f)) => return fail_response(&f),
            Err(_) => return fail_response(&Fail::timeout()),
        };
        match timeout_at((deadline + REPLY_GRACE).into(), self.exchange(t, plan, body, slots, deadline)).await {
            Ok(Ok(response)) => response,
            Ok(Err(f)) => fail_response(&f),
            Err(_) => fail_response(&Fail::timeout()),
        }
    }

    /// Check what the agent can check without the helper: names, key, the body of a query, an upload's size and headers, and
    /// that the bucket is one the app's record declares.
    async fn plan(&self, ctx: &mut Ctx, t: &Target<'_>, method: &Method) -> Result<Plan, Fail> {
        if !valid_app_id(t.id) {
            return Err(Fail::invalid("the app id is not valid"));
        }
        if !r2::valid_name(t.name) {
            return Err(Fail::invalid_binding(format!(
                "a {} name is 1 to 64 letters, digits and underscores, not starting with a digit",
                if t.kind == "d1" { "database" } else { "bucket" }
            )));
        }
        // The app's record decides whether this is a route at all, and whose: before the body is read, before any helper.
        self.authorize(t, ctx.owner.as_deref())?;
        if t.kind == "d1" {
            let body = ctx.bytes_max(QUERY_BODY_MAX).await.map_err(|_| Fail::new(413, "too-large", "the request body is too large"))?;
            let value: Value = serde_json::from_slice(&body).map_err(|_| Fail::invalid("body is not JSON"))?;
            d1::parse(&value)?;
            return Ok(Plan { request: json!({ "op": "d1", "app": t.id, "name": t.name, "body": value }), size: None });
        }
        let key = r2::key_from_query(&ctx.query).map_err(Fail::invalid_key)?;
        let op = match *method {
            Method::GET => "r2-get",
            Method::PUT => "r2-put",
            _ => "r2-delete",
        };
        let mut request = json!({ "op": op, "app": t.id, "name": t.name, "key": key });
        let mut size = None;
        if *method == Method::PUT {
            let n = declared_size(&ctx.headers)?;
            if n > r2::MAX_OBJECT_BYTES {
                return Err(Fail::new(413, "too-large", "an object may be at most 64 MiB here"));
            }
            request["size"] = json!(n);
            request["http"] = http_headers(&ctx.headers)?;
            size = Some(n);
        }
        Ok(Plan { request, size })
    }

    /// Whose app this is and whether it has such a binding, from the app's record (the one thing the agent trusts about an app).
    /// The record must be live, name an owner and a project the path's id derives from, and (for R2) declare the bucket. When the request carries `X-Sb-Owner` it must be that record's owner too (the id derived from
    /// the header's owner and the record's project must be the path's id; the Cloud sends no such header today, the id it derives
    /// from the caller's owner is what scopes a request). Anything else is the same 404 a missing database or bucket gets, so a
    /// caller learns nothing about another owner's app.
    fn authorize(&self, t: &Target<'_>, owner: Option<&str>) -> Result<(), Fail> {
        let missing = || if t.kind == "d1" { Fail::no_database() } else { Fail::no_bucket() };
        let store = self.agent.existing_store().map_err(|e| Fail::internal(format!("records: {e:?}")))?;
        let Some(store) = store else { return Err(missing()) };
        let row = store.get(t.id).map_err(|e| Fail::internal(format!("records: {e:?}")))?;
        let Some(row) = row.filter(|r| !r.deleted) else { return Err(missing()) };
        let (Some(record_owner), Some(project)) = (row.owner.as_deref(), row.project.as_deref()) else { return Err(missing()) };
        if crate::app_id(record_owner, project) != t.id || owner.is_some_and(|o| crate::app_id(o, project) != t.id) {
            return Err(missing());
        }
        // A bucket must be one the record declares. A database is not looked up by binding: its file is what says it exists
        // (a missing one is `no-database`, and the helper never creates one).
        if t.kind == "r2" {
            let record: Value = row.record.as_deref().and_then(|text| serde_json::from_str(text).ok()).unwrap_or(Value::Null);
            let declared =
                record["bindings"].as_array().is_some_and(|l| l.iter().any(|x| x["kind"] == "r2" && x["name"].as_str() == Some(t.name)));
            if !declared {
                return Err(missing());
            }
        }
        Ok(())
    }

    /// Start the helper, send it the request (and an upload's bytes) and turn its answer into a response.
    async fn exchange(
        &self,
        t: &Target<'_>,
        plan: Plan,
        body: Option<hyper::body::Incoming>,
        slots: (OwnedSemaphorePermit, OwnedSemaphorePermit),
        deadline: Instant,
    ) -> Result<Response<Body>, Fail> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining < Duration::from_millis(500) {
            return Err(Fail::timeout());
        }
        let admin_ms = remaining.as_millis().min(30_000) as u64;
        let fd = self.admin.data_exec(t.id, admin_ms).await.map_err(|why| {
            if why == "unknown app" {
                if t.kind == "d1" {
                    Fail::no_database()
                } else {
                    Fail::no_bucket()
                }
            } else if why == "busy" {
                // sproutd's fork server is at its cap of live helpers (8, 2 per app).
                Fail::busy("the host's data helpers are busy; try again")
            } else {
                eprintln!("adapter: data route: data-exec for {}: {}", t.id, if why.is_empty() { "no answer" } else { &why });
                Fail::unavailable()
            }
        })?;
        let std_stream = std::os::unix::net::UnixStream::from(fd);
        std_stream.set_nonblocking(true).map_err(|e| Fail::internal(format!("helper socket: {e}")))?;
        let stream = UnixStream::from_std(std_stream).map_err(|e| Fail::internal(format!("helper socket: {e}")))?;
        let (mut reader, mut writer) = stream.into_split();

        // The helper says READY once it has confined itself; EOF before that is a helper that could not start.
        match wire::read_frame_async(&mut reader).await {
            Ok((wire::READY, _)) => {}
            other => {
                eprintln!("adapter: data route: the helper for {} did not say READY: {:?}", t.id, other.map(|(k, _)| k));
                return Err(Fail::unavailable());
            }
        }
        let mut request = plan.request;
        request["budget_ms"] = json!(deadline.saturating_duration_since(Instant::now()).as_millis() as u64);
        wire::write_frame_async(&mut writer, wire::REQ, request.to_string().as_bytes()).await.map_err(|_| Fail::unavailable())?;

        // An upload's bytes go out while the answer is awaited: a helper that refuses first (quota, no such bucket) answers
        // before it reads any of them, and that answer is the one to give.
        let head = {
            let mut answer = Box::pin(read_answer_head(&mut reader));
            if let (Some(size), Some(body)) = (plan.size, body) {
                let pump = pump_body(&mut writer, body, size, self.agent.data.limits.body_idle);
                tokio::pin!(pump);
                tokio::select! {
                    head = &mut answer => head,
                    pumped = &mut pump => { pumped?; answer.await }
                }
            } else {
                answer.await
            }
        };
        let (status, headers, stream_body) = match head {
            Ok(h) => h,
            // The helper ends a moment before the request's end (its own margin): a helper that ends without an answer that late is
            // a request that ran out of time, and saying `internal` there told a user 500 for a timeout under load.
            Err(f)
                if f.message == HELPER_ENDED && Instant::now() >= deadline.checked_sub(Duration::from_millis(100)).unwrap_or(deadline) =>
            {
                return Err(Fail::timeout());
            }
            Err(f) => return Err(f),
        };
        if stream_body {
            return Ok(stream_response(status, headers, reader, slots, deadline));
        }
        let bytes = read_body(&mut reader).await?;
        drop(writer);
        drop(slots);
        // No late check here: the helper answers 2xx only inside its own deadline or after a COMMIT that was accepted (never turned
        // into a timeout), and an error status is the helper's own.
        if status >= 400 {
            let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            return Err(Fail::from_body(status, &value)
                .unwrap_or_else(|| Fail::internal(format!("the helper answered {status} in an unknown shape"))));
        }
        let mut r = Response::new(Body::Full(Some(Bytes::from(bytes))));
        *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
        for (k, v) in &headers {
            if PASSED.contains(&k.as_str()) && k != "content-length" {
                set_header(&mut r, k, v);
            }
        }
        if !headers.contains_key("content-type") {
            set_header(&mut r, "content-type", "application/json; charset=utf-8");
        }
        Ok(r)
    }
}

type Head = (u16, HashMap<String, String>, bool);

/// What a helper that ends before it answers leaves behind (`read_answer_head`): at its own end this is a timeout, not a fault.
const HELPER_ENDED: &str = "the helper ended without an answer";

/// The helper's \`HEAD\` frame: status, the headers it names and whether a stream of \`DATA\` frames follows.
async fn read_answer_head(reader: &mut tokio::net::unix::OwnedReadHalf) -> Result<Head, Fail> {
    let (kind, payload) = wire::read_frame_async(reader).await.map_err(|_| Fail::internal(HELPER_ENDED))?;
    if kind != wire::HEAD {
        return Err(Fail::internal("the helper answered out of turn"));
    }
    let head: Value = serde_json::from_slice(&payload).map_err(|e| Fail::internal(format!("the helper's answer: {e}")))?;
    let status = head["status"].as_u64().filter(|s| (200..600).contains(s)).ok_or_else(|| Fail::internal("the helper's status"))? as u16;
    let headers = head["headers"]
        .as_object()
        .map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.to_ascii_lowercase(), v.to_string()))).collect())
        .unwrap_or_default();
    Ok((status, headers, head["stream"].as_bool().unwrap_or(false)))
}

/// The \`DATA\` frames of a JSON answer, at most a frame's worth, up to \`END\`.
async fn read_body(reader: &mut tokio::net::unix::OwnedReadHalf) -> Result<Vec<u8>, Fail> {
    let mut out = Vec::new();
    loop {
        match wire::read_frame_async(reader).await {
            Ok((wire::DATA, d)) => {
                out.extend_from_slice(&d);
                if out.len() > wire::MAX_FRAME {
                    return Err(Fail::internal("the helper's answer is too large"));
                }
            }
            Ok((wire::END, _)) => return Ok(out),
            _ => return Err(Fail::internal("the helper's answer was cut off")),
        }
    }
}

/// Send an upload's bytes to the helper as they arrive, at most \`declared\` of them and exactly that many: a body that stalls
/// (60 s), is cut off, is longer or is shorter than declared is the caller's error and the upload goes no further.
async fn pump_body(
    writer: &mut tokio::net::unix::OwnedWriteHalf,
    mut body: hyper::body::Incoming,
    declared: u64,
    idle: Duration,
) -> Result<(), Fail> {
    let mut total = 0u64;
    loop {
        let frame = match tokio::time::timeout(idle, body.frame()).await {
            Err(_) => return Err(Fail::new(504, "timeout", "the upload stalled")),
            Ok(None) => break,
            Ok(Some(Err(_))) => return Err(Fail::invalid("the upload was cut off")),
            Ok(Some(Ok(frame))) => frame,
        };
        let Some(data) = frame.data_ref() else { continue };
        total += data.len() as u64;
        if total > r2::MAX_OBJECT_BYTES {
            return Err(Fail::new(413, "too-large", "an object may be at most 64 MiB here"));
        }
        if total > declared {
            return Err(Fail::invalid("the body is longer than its declared size"));
        }
        for part in data.chunks(wire::CHUNK) {
            // A helper that has answered and gone is not the caller's error: its answer is read next.
            if wire::write_frame_async(writer, wire::BODY, part).await.is_err() {
                futures_pending().await;
            }
        }
    }
    if total != declared {
        return Err(Fail::invalid("the body is not the size it declared"));
    }
    if wire::write_frame_async(writer, wire::END, b"").await.is_err() {
        futures_pending().await;
    }
    Ok(())
}

/// Never completes: the caller's other branch (the helper's answer) decides.
async fn futures_pending() {
    std::future::pending::<()>().await
}

/// An object read: the headers now, the bytes as the helper sends them (through a small channel: a slow client slows the
/// helper, nothing is buffered). The slots stay held until the helper is done. A stream that ends short, runs long or past the
/// deadline is cut: the client sees a connection error, never a short object that looks whole.
fn stream_response(
    status: u16,
    headers: HashMap<String, String>,
    mut reader: tokio::net::unix::OwnedReadHalf,
    slots: (OwnedSemaphorePermit, OwnedSemaphorePermit),
    deadline: Instant,
) -> Response<Body> {
    let length: Option<u64> = headers.get("content-length").and_then(|v| v.parse().ok());
    let (tx, rx) = mpsc::channel::<Bytes>(4);
    tokio::spawn(async move {
        let _slots = slots;
        let mut sent = 0u64;
        loop {
            match timeout_at(deadline.into(), wire::read_frame_async(&mut reader)).await {
                Ok(Ok((wire::DATA, d))) => {
                    sent += d.len() as u64;
                    if length.is_some_and(|l| sent > l) || tx.send(Bytes::from(d)).await.is_err() {
                        return;
                    }
                }
                Ok(Ok((wire::END, _))) if length.is_none_or(|l| sent == l) => return,
                // Dropping the sender without the full length makes the response fail on the wire.
                _ => return,
            }
        }
    });
    let mut response = Response::new(Body::Stream(rx));
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::OK);
    for (k, v) in &headers {
        if PASSED.contains(&k.as_str()) {
            set_header(&mut response, k, v);
        }
    }
    response
}
