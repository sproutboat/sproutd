//! The error contract of the data routes (AGENT.md section 7), one type for the agent and the helper: every non-2xx answer
//! is `{reason, message, statement?, path?}` with the status below. `message` never holds a path.
//!
//! | situation | status, reason |
//! |---|---|
//! | bad request (a key or name problem adds `path: "key"` or `"binding"`) | 400 `invalid` |
//! | SQL refused by the authorizer | 400 `refused` |
//! | SQL error | 400 `sql-error` (the only reason with `statement`) |
//! | a write on a readonly request | 403 `readonly` |
//! | missing | 404 `no-database`, `no-bucket`, `no-object` |
//! | a write to a database with backup capture on | 409 `capture-active` |
//! | corrupt database | 409 `bad-database` |
//! | result too large | 413 `result-too-large` |
//! | object too large | 413 `too-large` |
//! | memory limit | 422 `memory-limit` |
//! | quota | 507 `quota-exceeded` |
//! | slots full or locked | 503 `busy` (and a `retry-after` header) |
//! | the helper cannot start | 503 `storage-unavailable` |
//! | deadline (also an upload that stalls) | 504 `timeout` |
//! | anything else | 500 `internal` (the Cloud maps it) |

use serde_json::{json, Map, Value};

/// A failed data request.
#[derive(Debug, Clone, PartialEq)]
pub struct Fail {
    pub status: u16,
    pub reason: &'static str,
    pub message: String,
    pub statement: Option<usize>,
    pub path: Option<&'static str>,
}

impl Fail {
    pub fn new(status: u16, reason: &'static str, message: impl Into<String>) -> Self {
        Self { status, reason, message: message.into(), statement: None, path: None }
    }
    pub fn at(mut self, statement: usize) -> Self {
        self.statement = Some(statement);
        self
    }
    pub fn on(mut self, path: &'static str) -> Self {
        self.path = Some(path);
        self
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(400, "invalid", message)
    }
    pub fn invalid_key(message: impl Into<String>) -> Self {
        Self::invalid(message).on("key")
    }
    pub fn invalid_binding(message: impl Into<String>) -> Self {
        Self::invalid(message).on("binding")
    }
    /// Object storage of an app whose store.sqlite is under capture (storage stage S1): its worker owns the file.
    pub fn capture_active_store() -> Self {
        Self::new(
            409,
            "capture-active",
            "remote object access is not available while backup capture covers this app's storage; use your app",
        )
    }
    pub fn no_database() -> Self {
        Self::new(404, "no-database", "no such database")
    }
    pub fn no_bucket() -> Self {
        Self::new(404, "no-bucket", "no such bucket")
    }
    pub fn no_object() -> Self {
        Self::new(404, "no-object", "no such object")
    }
    pub fn busy(message: impl Into<String>) -> Self {
        Self::new(503, "busy", message)
    }
    pub fn timeout() -> Self {
        Self::new(504, "timeout", "the request ran past its deadline; a write that had not committed was rolled back")
    }
    pub fn unavailable() -> Self {
        Self::new(503, "storage-unavailable", "the host cannot reach this app's storage right now")
    }
    pub fn quota(message: impl Into<String>) -> Self {
        Self::new(507, "quota-exceeded", message)
    }
    /// What went wrong is the host's, not the caller's; the detail goes to the log, never into the answer.
    pub fn internal(detail: impl std::fmt::Display) -> Self {
        eprintln!("adapter: data route: {detail}");
        Self::new(500, "internal", "the host could not complete the request")
    }
    /// A path the helper refuses to follow (a link where a directory or file must be, a name that is not the expected one).
    pub fn unsafe_layout(detail: impl std::fmt::Display) -> Self {
        eprintln!("adapter: data route: unsafe storage layout: {detail}");
        Self::new(500, "internal", "the app's storage is not laid out as the host requires")
    }

    /// The body of the answer.
    pub fn body(&self) -> Value {
        let mut m = Map::new();
        m.insert("reason".into(), self.reason.into());
        m.insert("message".into(), self.message.clone().into());
        if let (Some(i), "sql-error") = (self.statement, self.reason) {
            m.insert("statement".into(), json!(i));
        }
        if let Some(p) = self.path {
            m.insert("path".into(), p.into());
        }
        Value::Object(m)
    }

    /// The same failure from a helper's answer (status and body), for the agent to hand on unchanged.
    pub fn from_body(status: u16, body: &Value) -> Option<Fail> {
        let reason = body.get("reason")?.as_str()?;
        let reason = REASONS.iter().find(|r| **r == reason)?;
        let message = body.get("message").and_then(Value::as_str).unwrap_or("").to_string();
        Some(Fail {
            status,
            reason,
            message,
            statement: body.get("statement").and_then(Value::as_u64).map(|n| n as usize).filter(|_| *reason == "sql-error"),
            path: body.get("path").and_then(Value::as_str).and_then(|p| ["key", "binding"].into_iter().find(|k| *k == p)),
        })
    }
}

/// Every reason an answer may carry.
pub const REASONS: [&str; 17] = [
    "invalid",
    "refused",
    "sql-error",
    "readonly",
    "no-database",
    "no-bucket",
    "no-object",
    "capture-active",
    "bad-database",
    "result-too-large",
    "too-large",
    "memory-limit",
    "quota-exceeded",
    "busy",
    "storage-unavailable",
    "timeout",
    "internal",
];

impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}: {}", self.status, self.reason, self.message)
    }
}
