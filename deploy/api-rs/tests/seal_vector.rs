//! The sealing vector shared with the control plane's TypeScript implementation (`fixtures/secrets-seal/v1.json`).

use serde_json::Value;
use sproutd_api::seal::{public_key, seal_with, unseal};

fn key(v: &Value, name: &str) -> [u8; 32] {
    let s = v[name].as_str().unwrap();
    assert_eq!(s.len(), 64, "{name}");
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

fn vector() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/secrets-seal/v1.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn public_keys_derive_from_the_secrets() {
    let v = vector();
    assert_eq!(public_key(&key(&v, "host_secret_key")), key(&v, "host_public_key"));
    assert_eq!(public_key(&key(&v, "ephemeral_secret_key")), key(&v, "ephemeral_public_key"));
}

#[test]
fn unseals_the_vector() {
    let v = vector();
    let plain = unseal(&key(&v, "host_secret_key"), v["app_id"].as_str().unwrap(), v["sealed"].as_str().unwrap()).unwrap();
    assert_eq!(plain, v["plaintext"].as_str().unwrap().as_bytes());
}

#[test]
fn seals_the_vector_byte_for_byte() {
    let v = vector();
    let sealed = seal_with(
        &key(&v, "host_public_key"),
        &key(&v, "ephemeral_secret_key"),
        v["app_id"].as_str().unwrap(),
        v["plaintext"].as_str().unwrap().as_bytes(),
    );
    assert_eq!(sealed, v["sealed"].as_str().unwrap());
}

// ---- v2 (symmetric envelope): `fixtures/secrets-seal/v2.json`, the same file the control plane's `src/seal.test.ts` checks.

use sproutd_api::seal::{kek_fingerprint, open_v2, parse_kek, seal_v2_with, Context, Keks};

fn v2() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/secrets-seal/v2.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

fn bytes<const N: usize>(v: &Value, name: &str) -> [u8; N] {
    let s = v[name].as_str().unwrap();
    assert_eq!(s.len(), 2 * N, "{name}");
    let mut out = [0u8; N];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

fn context(v: &Value) -> Context<'_> {
    let c = &v["context"];
    Context {
        host: c["host"].as_str().unwrap(),
        app: c["app"].as_str().unwrap(),
        name: c["name"].as_str().unwrap(),
        generation: c["generation"].as_u64().unwrap(),
    }
}

#[test]
fn v2_kek_text_and_fingerprint_match_the_vector() {
    let v = v2();
    let (epoch, kek) = parse_kek(v["kek_text"].as_str().unwrap()).unwrap();
    assert_eq!(epoch as u64, v["epoch"].as_u64().unwrap());
    assert_eq!(kek, bytes::<32>(&v, "kek"));
    assert_eq!(kek_fingerprint(&kek), v["kek_fingerprint"].as_str().unwrap());
}

#[test]
fn opens_the_v2_vector() {
    let v = v2();
    let keks: Keks = [(v["epoch"].as_u64().unwrap() as u8, bytes::<32>(&v, "kek"))].into();
    let plain = open_v2(&keks, &context(&v), v["sealed"].as_str().unwrap()).unwrap();
    assert_eq!(plain, v["plaintext"].as_str().unwrap().as_bytes());
}

#[test]
fn seals_the_v2_vector_byte_for_byte() {
    let v = v2();
    let sealed = seal_v2_with(
        &bytes::<32>(&v, "kek"),
        v["epoch"].as_u64().unwrap() as u8,
        &context(&v),
        v["plaintext"].as_str().unwrap().as_bytes(),
        &bytes::<32>(&v, "data_key"),
        &bytes::<12>(&v, "nonce_wrap"),
        &bytes::<12>(&v, "nonce_data"),
    );
    assert_eq!(sealed, v["sealed"].as_str().unwrap());
}
