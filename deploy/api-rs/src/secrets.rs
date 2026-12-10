//! Rendering a `{ NAME: value }` map as sproutd's secrets file (format v2), and what cannot be carried.

use crate::util::{js_cmp, sha256_hex};
use serde_json::{json, Value};

/// The header that makes native-host.cpp's load_secrets read escaped values (format v2).
pub const SECRETS_V2_HEADER: &str = "#sproutd-secrets-v2\n";
/// load_secrets reads at most 64 KiB.
pub const MAX_SECRETS_FILE: usize = 60 * 1024;

fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn escape_value(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\n', "\\n").replace('\r', "\\r")
}

/// What `Object.keys(values)` yields for whatever JSON the caller sent, with the value where there is one.
/// Arrays and strings have index keys (never valid names); numbers, booleans and null have no keys.
fn entries(values: &Value) -> Vec<(String, Option<&Value>)> {
    match values {
        Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), Some(v))).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), Some(v))).collect(),
        Value::String(s) => (0..s.encode_utf16().count()).map(|i| (i.to_string(), None)).collect(),
        _ => Vec::new(),
    }
}

/// Whether `Object.keys(values)` is non-empty (what `stageSecrets` asks before it renders anything).
pub fn has_keys(values: &Value) -> bool {
    !entries(values).is_empty()
}

/// Ok(text) or Err(problems), as a JSON array of `{name, reason}`.
pub fn render(values: &Value) -> Result<String, Vec<Value>> {
    let mut entries = entries(values);
    entries.sort_by(|a, b| js_cmp(&a.0, &b.0));
    let mut problems = Vec::new();
    let mut lines = String::new();
    for (name, value) in entries {
        let problem = |reason: &str| json!({ "name": name, "reason": reason });
        if !valid_name(&name) {
            problems.push(problem("name is not a valid environment variable name"));
        } else if name.starts_with("SB_") || name.starts_with("SPROUTBOAT_") {
            problems.push(problem("SB_ and SPROUTBOAT_ names are reserved by sproutd"));
        } else {
            match value {
                Some(Value::String(s)) if s.contains('\0') => problems.push(problem("value contains a NUL byte")),
                Some(Value::String(s)) => lines.push_str(&format!("{name}={}\n", escape_value(s))),
                _ => problems.push(problem("value is not a string")),
            }
        }
    }
    let text = format!("{SECRETS_V2_HEADER}{lines}");
    if text.len() > MAX_SECRETS_FILE {
        problems.push(json!({ "name": "*", "reason": format!("secrets exceed {MAX_SECRETS_FILE} bytes") }));
    }
    if problems.is_empty() {
        Ok(text)
    } else {
        Err(problems)
    }
}

/// Content-addressed file name for rendered secrets: first 16 hex digits of the text's SHA-256.
pub fn file_name(text: &str) -> String {
    format!("{}.env", &sha256_hex(text.as_bytes())[..16])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_sorted_and_escaped() {
        let v = json!({ "SPACES": "  keeps spaces  ", "EQ": "a=b=c", "EMPTY": "", "HASH": "#x", "MULTI": "one\ntwo\r\nthree", "SLASH": "a\\nb\\" });
        assert_eq!(
            render(&v).unwrap(),
            "#sproutd-secrets-v2\nEMPTY=\nEQ=a=b=c\nHASH=#x\nMULTI=one\\ntwo\\r\\nthree\nSLASH=a\\\\nb\\\\\nSPACES=  keeps spaces  \n"
        );
    }

    #[test]
    fn names_the_problems() {
        let v = json!({ "OK": "fine", "SB_TOKEN": "x", "BAD-NAME": "y", "NUL": "a\u{0}b", "N": 5, "SPROUTBOAT_X": "1" });
        let names: Vec<String> = render(&v).unwrap_err().iter().map(|p| p["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["BAD-NAME", "N", "NUL", "SB_TOKEN", "SPROUTBOAT_X"]);
    }

    #[test]
    fn too_big_is_a_star_problem() {
        let v = json!({ "BIG": "x".repeat(MAX_SECRETS_FILE) });
        let p = render(&v).unwrap_err();
        assert_eq!(p[0]["name"], "*");
    }

    #[test]
    fn non_objects_behave_like_object_keys() {
        assert!(render(&json!(5)).is_ok());
        assert!(render(&json!([])).is_ok());
        assert_eq!(render(&json!(["a"])).unwrap_err()[0]["name"], "0");
        assert_eq!(render(&json!("ab")).unwrap_err().len(), 2);
    }
}
