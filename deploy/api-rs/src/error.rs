use serde_json::{Map, Value};

/// What a route can fail with. `Http` is a deliberate answer; the rest are mapped by `handle`.
#[derive(Debug)]
pub enum Error {
    Http {
        status: u16,
        message: String,
        extra: Map<String, Value>,
    },
    Io(std::io::Error),
    /// Anything else: a bad reply from sproutd, a timeout. A 500 "adapter failure", logged.
    Other(String),
    /// The request body went past the bound: Bun answers a bare 413 and closes the connection.
    TooLarge,
}

impl Error {
    pub fn http(status: u16, message: impl Into<String>) -> Self {
        Error::Http { status, message: message.into(), extra: Map::new() }
    }
    pub fn http_with(status: u16, message: impl Into<String>, key: &str, value: Value) -> Self {
        let mut extra = Map::new();
        extra.insert(key.to_string(), value);
        Error::Http { status, message: message.into(), extra }
    }
    /// The same error with more keys in its body (the state a failed deploy left behind).
    pub fn with_extra(self, more: Map<String, Value>) -> Self {
        match self {
            Error::Http { status, message, mut extra } => {
                extra.extend(more);
                Error::Http { status, message, extra }
            }
            other => other,
        }
    }
    /// `{ error: "unknown app", reason: "unknown-app" }`-style 404s.
    pub fn reason(status: u16, message: &str, reason: &str) -> Self {
        Self::http_with(status, message, "reason", Value::String(reason.into()))
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error::Other(e.to_string())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Other(format!("records.sqlite: {e}"))
    }
}
