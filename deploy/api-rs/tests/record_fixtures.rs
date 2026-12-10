//! Walks `fixtures/app-record/`, the files shared with the TypeScript implementation on the control plane.

use serde_json::Value;
use sproutd_api::record::validate;
use std::path::PathBuf;

fn files(kind: &str) -> Vec<PathBuf> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures/app-record").join(kind);
    let mut out: Vec<PathBuf> =
        std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "json")).collect();
    out.sort();
    out
}

fn read(path: &PathBuf) -> Value {
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

/// `limits` keys that are null mean "not managed", the same as absent, and are written back without them.
fn canonical(mut v: Value) -> Value {
    // `assets_manifest_ref` is always written: a record without the key reads as null and round-trips with it.
    if let Some(m) = v.as_object_mut() {
        m.entry("assets_manifest_ref").or_insert(Value::Null);
        // `module_variants` is always written too, as {} when the record has none.
        m.entry("module_variants").or_insert(serde_json::json!({}));
    }
    if let Some(l) = v.get_mut("limits").and_then(Value::as_object_mut) {
        l.retain(|_, x| !x.is_null());
    }
    v
}

#[test]
fn valid_records_validate_and_round_trip() {
    let list = files("valid");
    assert!(list.len() >= 8, "fixtures are missing");
    for path in list {
        let input = read(&path);
        let record = validate(&input).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        assert_eq!(serde_json::to_value(&record).unwrap(), canonical(input), "{}", path.display());
    }
}

#[test]
fn invalid_records_are_refused_at_the_fixture_path() {
    let list = files("invalid");
    assert!(list.len() >= 48, "fixtures are missing");
    for path in list {
        let fixture = read(&path);
        let expected = fixture["path"].as_str().unwrap();
        match validate(&fixture["record"]) {
            Ok(_) => panic!("{}: accepted", path.display()),
            Err(e) => assert_eq!(e.path, expected, "{}: {}", path.display(), e.message),
        }
    }
}
