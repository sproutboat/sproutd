//! Sealed boxes for secrets at rest on a host. The same schemes are implemented in TypeScript on the control plane;
//! vectors in `fixtures/secrets-seal/` pin the two. The `sproutboat-cloud/...` labels below are
//! wire constants (HKDF info, AAD and fingerprint labels) that every sealed box already depends on: they are not renamed.
//!
//! **v1**, a secrets object sealed to the host's X25519 key, bound to one app id:
//! `sealed = base64(0x01 || ephemeral_pk(32) || AES-256-GCM(key, nonce = 12 zero bytes, aad = app_id, plaintext) || tag(16))`
//! with `key = HKDF-SHA256(ikm = X25519(ephemeral_sk, host_pk), salt = ephemeral_pk || host_pk, info = INFO)`.
//!
//! **v2**, symmetric envelope encryption under a per-host key-encryption key (KEK) the operator installs on the host
//! (`agent/secrets.kek`, see `kek.rs`), bound to the record's identity (host, app, key name, generation):
//! `sealed = base64(0x02 || epoch(1) || nonce1(12) || wrapped_dek(48) || nonce2(12) || ciphertext || tag(16))`
//! `wrapped_dek = AES-256-GCM(KEK, nonce1, aad = fields("wrap", ctx, epoch), DEK)`, `ciphertext = AES-256-GCM(DEK, nonce2, aad = fields("data", ctx), plaintext)`.
//! Every nonce is 96 random bits; `fields` length-prefixes (4 bytes big-endian) each part, so two contexts never share an encoding.
//! A host opens both versions: v1 is the way back.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

const VERSION: u8 = 1;
const INFO: &[u8] = b"sproutboat-cloud/secrets/v1";
/// version byte + ephemeral public key + GCM tag: what a box weighs with an empty plaintext.
pub const MIN_SEALED_BYTES: usize = 1 + 32 + 16;

#[derive(Debug, PartialEq, Eq)]
pub enum SealError {
    /// Not base64, or shorter than any box can be.
    Format,
    /// A version byte this build does not know.
    Version,
    /// A v2 box sealed under a KEK epoch this host has not installed (or has no KEK at all).
    NoKey,
    /// Wrong host key, wrong app id, a degenerate public key, or a box that was altered. Deliberately one case: the
    /// caller cannot tell which, and neither can an attacker.
    Open,
}

impl std::fmt::Display for SealError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            SealError::Format => "sealed secrets are malformed",
            SealError::Version => "sealed secrets use an unsupported version",
            SealError::NoKey => "sealed secrets use a host key that is not installed on this host",
            SealError::Open => "sealed secrets cannot be opened with this host key for this app",
        })
    }
}

impl std::error::Error for SealError {}

/// The public half of a host secret key: what the host reports so the control plane can seal to it.
pub fn public_key(secret: &[u8; 32]) -> [u8; 32] {
    PublicKey::from(&StaticSecret::from(*secret)).to_bytes()
}

/// Derive the AES key; None when the Diffie-Hellman result is all zero (a low-order public key), which would make the
/// key independent of the secret.
fn derive_key(own_secret: &StaticSecret, peer_public: &[u8; 32], ephemeral_pk: &[u8; 32], host_pk: &[u8; 32]) -> Option<[u8; 32]> {
    let shared = own_secret.diffie_hellman(&PublicKey::from(*peer_public));
    if !shared.was_contributory() {
        return None;
    }
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(ephemeral_pk);
    salt[32..].copy_from_slice(host_pk);
    let mut key = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes()).expand(INFO, &mut key).ok()?;
    Some(key)
}

/// Seal with a caller-chosen ephemeral key. Deterministic, so a vector can pin it; production code calls [`seal`].
/// The zero nonce is safe only because every box gets a fresh ephemeral key.
pub fn seal_with(host_public: &[u8; 32], ephemeral_secret: &[u8; 32], app_id: &str, plaintext: &[u8]) -> String {
    let eph = StaticSecret::from(*ephemeral_secret);
    let eph_pk = PublicKey::from(&eph).to_bytes();
    let key = derive_key(&eph, host_public, &eph_pk, host_public).expect("host public key has small order");
    let ct = Aes256Gcm::new(&key.into())
        .encrypt(Nonce::from_slice(&[0u8; 12]), Payload { msg: plaintext, aad: app_id.as_bytes() })
        .expect("AES-GCM encryption does not fail for in-memory input");
    let mut out = Vec::with_capacity(1 + 32 + ct.len());
    out.push(VERSION);
    out.extend_from_slice(&eph_pk);
    out.extend_from_slice(&ct);
    STANDARD.encode(out)
}

/// Seal to a host public key with a fresh random ephemeral key.
pub fn seal(host_public: &[u8; 32], app_id: &str, plaintext: &[u8]) -> String {
    let mut eph = [0u8; 32];
    getrandom::getrandom(&mut eph).expect("the OS random source is available");
    seal_with(host_public, &eph, app_id, plaintext)
}

/// Open a box with the host's secret key. `app_id` is the associated data: a box sealed for another app fails.
pub fn unseal(host_secret: &[u8; 32], app_id: &str, sealed_b64: &str) -> Result<Vec<u8>, SealError> {
    let raw = STANDARD.decode(sealed_b64).map_err(|_| SealError::Format)?;
    if raw.len() < MIN_SEALED_BYTES {
        return Err(SealError::Format);
    }
    if raw[0] != VERSION {
        return Err(SealError::Version);
    }
    let eph_pk: [u8; 32] = raw[1..33].try_into().expect("slice is 32 bytes");
    let secret = StaticSecret::from(*host_secret);
    let host_pk = PublicKey::from(&secret).to_bytes();
    let key = derive_key(&secret, &eph_pk, &eph_pk, &host_pk).ok_or(SealError::Open)?;
    Aes256Gcm::new(&key.into())
        .decrypt(Nonce::from_slice(&[0u8; 12]), Payload { msg: &raw[33..], aad: app_id.as_bytes() })
        .map_err(|_| SealError::Open)
}

// ---------------------------------------------------------------------------------------------------------------------
// v2

const V2: u8 = 2;
/// version byte + epoch + wrap nonce + wrapped data key (32 + tag) + data nonce + GCM tag: a v2 box with an empty plaintext.
pub const MIN_SEALED_V2_BYTES: usize = 1 + 1 + 12 + 48 + 12 + 16;
const KEK_FP_LABEL: &[u8] = b"sproutboat-cloud/kek-fp/v1";

/// What a v2 box is bound to: the host it is for, the app, the kind of object (`"secrets"`) and the record generation.
#[derive(Clone, Copy, Debug)]
pub struct Context<'a> {
    pub host: &'a str,
    pub app: &'a str,
    pub name: &'a str,
    pub generation: u64,
}

/// The KEKs a host holds, by epoch.
pub type Keks = std::collections::BTreeMap<u8, [u8; 32]>;

fn fields(parts: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for p in parts {
        out.extend_from_slice(&(p.len() as u32).to_be_bytes());
        out.extend_from_slice(p);
    }
    out
}

fn aad(label: &str, ctx: &Context, epoch: Option<u8>) -> Vec<u8> {
    let (generation, epoch) = (ctx.generation.to_string(), epoch.map(|e| e.to_string()));
    let mut parts: Vec<&[u8]> = vec![label.as_bytes(), ctx.host.as_bytes(), ctx.app.as_bytes(), ctx.name.as_bytes(), generation.as_bytes()];
    if let Some(e) = &epoch {
        parts.push(e.as_bytes());
    }
    fields(&parts)
}

fn data_aad(ctx: &Context) -> Vec<u8> {
    aad("sproutboat-cloud/seal/v2/data", ctx, None)
}

fn wrap_aad(ctx: &Context, epoch: u8) -> Vec<u8> {
    aad("sproutboat-cloud/seal/v2/wrap", ctx, Some(epoch))
}

/// `sbkek1.<epoch 1..255>.<base64url key>`: what the operator carries to the host.
pub fn parse_kek(text: &str) -> Result<(u8, [u8; 32]), SealError> {
    let mut it = text.trim().split('.');
    let (Some("sbkek1"), Some(epoch), Some(key), None) = (it.next(), it.next(), it.next(), it.next()) else {
        return Err(SealError::Format);
    };
    if epoch.is_empty() || epoch.len() > 3 || epoch.starts_with('0') || !epoch.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SealError::Format);
    }
    let epoch: u8 = epoch.parse().map_err(|_| SealError::Format)?;
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(key).map_err(|_| SealError::Format)?;
    Ok((epoch, raw.try_into().map_err(|_| SealError::Format)?))
}

/// A short public fingerprint of a KEK (the other side derives the same for the host it expects): shows two parties hold the same key without showing it.
pub fn kek_fingerprint(kek: &[u8; 32]) -> String {
    let digest = Sha256::new().chain_update(KEK_FP_LABEL).chain_update(kek).finalize();
    digest[..8].iter().map(|b| format!("{b:02x}")).collect()
}

/// The version byte of a sealed box.
pub fn sealed_version(sealed_b64: &str) -> Result<u8, SealError> {
    let raw = STANDARD.decode(sealed_b64).map_err(|_| SealError::Format)?;
    match raw.first() {
        Some(&v @ (VERSION | V2)) => Ok(v),
        Some(_) => Err(SealError::Version),
        None => Err(SealError::Format),
    }
}

fn gcm_seal(key: &[u8; 32], nonce: &[u8; 12], aad: &[u8], msg: &[u8]) -> Vec<u8> {
    Aes256Gcm::new(key.into())
        .encrypt(Nonce::from_slice(nonce), Payload { msg, aad })
        .expect("AES-GCM encryption does not fail for in-memory input")
}

fn gcm_open(key: &[u8], nonce: &[u8], aad: &[u8], boxed: &[u8]) -> Result<Vec<u8>, SealError> {
    Aes256Gcm::new_from_slice(key)
        .map_err(|_| SealError::Open)?
        .decrypt(Nonce::from_slice(nonce), Payload { msg: boxed, aad })
        .map_err(|_| SealError::Open)
}

/// Seal with a caller-chosen data key and nonces. Deterministic, so the vector can pin it; production code calls [`seal_v2`].
pub fn seal_v2_with(
    kek: &[u8; 32],
    epoch: u8,
    ctx: &Context,
    plaintext: &[u8],
    dek: &[u8; 32],
    nonce_wrap: &[u8; 12],
    nonce_data: &[u8; 12],
) -> String {
    let wrapped = gcm_seal(kek, nonce_wrap, &wrap_aad(ctx, epoch), dek);
    let ct = gcm_seal(dek, nonce_data, &data_aad(ctx), plaintext);
    let mut out = Vec::with_capacity(2 + 12 + wrapped.len() + 12 + ct.len());
    out.extend_from_slice(&[V2, epoch]);
    out.extend_from_slice(nonce_wrap);
    out.extend_from_slice(&wrapped);
    out.extend_from_slice(nonce_data);
    out.extend_from_slice(&ct);
    STANDARD.encode(out)
}

/// Seal under a KEK with a fresh data key and fresh random nonces.
pub fn seal_v2(kek: &[u8; 32], epoch: u8, ctx: &Context, plaintext: &[u8]) -> String {
    let (mut dek, mut n1, mut n2) = ([0u8; 32], [0u8; 12], [0u8; 12]);
    for buf in [&mut dek[..], &mut n1[..], &mut n2[..]] {
        getrandom::getrandom(buf).expect("the OS random source is available");
    }
    seal_v2_with(kek, epoch, ctx, plaintext, &dek, &n1, &n2)
}

/// Open a v2 box with the KEK of its epoch. One `Open` for every failure (wrong key, wrong context, altered bytes), as with v1.
pub fn open_v2(keks: &Keks, ctx: &Context, sealed_b64: &str) -> Result<Vec<u8>, SealError> {
    let raw = STANDARD.decode(sealed_b64).map_err(|_| SealError::Format)?;
    if raw.len() < MIN_SEALED_V2_BYTES {
        return Err(SealError::Format);
    }
    if raw[0] != V2 {
        return Err(SealError::Version);
    }
    let epoch = raw[1];
    let kek = keks.get(&epoch).ok_or(SealError::NoKey)?;
    let dek = gcm_open(kek, &raw[2..14], &wrap_aad(ctx, epoch), &raw[14..62])?;
    gcm_open(&dek, &raw[62..74], &data_aad(ctx), &raw[74..])
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST_SK: [u8; 32] = [7; 32];
    const EPH_SK: [u8; 32] = [9; 32];

    /// Produced independently with Node's crypto (X25519, HKDF-SHA256, AES-256-GCM) from host key [7; 32] and ephemeral
    /// key [9; 32]. A second, independent check next to the shared vector in `tests/seal_vector.rs`.
    const NODE_VECTOR: &str = "AVfbSzWfI65eFG5OJRIFZwRyJQY0jBUMFHU9DJM9BNQh/FLYRhtiIhyM6WjcuFlIFxL12TOROgOtz5ZVxCVXa6oVHM7hwf6yHHGO";

    #[test]
    fn matches_an_independent_implementation_in_both_directions() {
        let id = "blog_8a2621b70c5a";
        let plain = br#"{"A":"b","TOKEN":"s3cret"}"#;
        assert_eq!(seal_with(&public_key(&HOST_SK), &EPH_SK, id, plain), NODE_VECTOR);
        assert_eq!(unseal(&HOST_SK, id, NODE_VECTOR).unwrap(), plain);
    }

    #[test]
    fn round_trips() {
        let pk = public_key(&HOST_SK);
        let sealed = seal(&pk, "blog_8a2621b70c5a", br#"{"A":"b"}"#);
        assert_eq!(unseal(&HOST_SK, "blog_8a2621b70c5a", &sealed).unwrap(), br#"{"A":"b"}"#);
    }

    #[test]
    fn fresh_ephemeral_key_each_time() {
        let pk = public_key(&HOST_SK);
        assert_ne!(seal(&pk, "a_000000000000", b"x"), seal(&pk, "a_000000000000", b"x"));
    }

    #[test]
    fn empty_plaintext_is_the_minimum_box() {
        let pk = public_key(&HOST_SK);
        let sealed = seal_with(&pk, &EPH_SK, "a_000000000000", b"");
        assert_eq!(STANDARD.decode(&sealed).unwrap().len(), MIN_SEALED_BYTES);
        assert_eq!(unseal(&HOST_SK, "a_000000000000", &sealed).unwrap(), b"");
    }

    #[test]
    fn layout_is_version_ephemeral_key_ciphertext() {
        let pk = public_key(&HOST_SK);
        let raw = STANDARD.decode(seal_with(&pk, &EPH_SK, "a_000000000000", b"hello")).unwrap();
        assert_eq!(raw[0], 1);
        assert_eq!(&raw[1..33], &public_key(&EPH_SK));
        assert_eq!(raw.len(), 1 + 32 + 5 + 16);
    }

    #[test]
    fn another_app_id_cannot_open_it() {
        let sealed = seal_with(&public_key(&HOST_SK), &EPH_SK, "blog_8a2621b70c5a", b"x");
        assert_eq!(unseal(&HOST_SK, "blog_8a2621b70c5b", &sealed), Err(SealError::Open));
    }

    #[test]
    fn another_host_key_cannot_open_it() {
        let sealed = seal_with(&public_key(&HOST_SK), &EPH_SK, "a_000000000000", b"x");
        assert_eq!(unseal(&[8; 32], "a_000000000000", &sealed), Err(SealError::Open));
    }

    #[test]
    fn a_flipped_bit_anywhere_fails() {
        let sealed = seal_with(&public_key(&HOST_SK), &EPH_SK, "a_000000000000", b"secret");
        let raw = STANDARD.decode(sealed).unwrap();
        for i in 1..raw.len() {
            let mut bad = raw.clone();
            bad[i] ^= 1;
            assert_eq!(unseal(&HOST_SK, "a_000000000000", &STANDARD.encode(bad)), Err(SealError::Open), "byte {i}");
        }
    }

    #[test]
    fn malformed_boxes_are_told_apart_from_failed_ones() {
        assert_eq!(unseal(&HOST_SK, "a", "not base64!"), Err(SealError::Format));
        assert_eq!(unseal(&HOST_SK, "a", &STANDARD.encode([1u8; 48])), Err(SealError::Format));
        let mut raw = vec![2u8; 49];
        raw[0] = 2;
        assert_eq!(unseal(&HOST_SK, "a", &STANDARD.encode(raw)), Err(SealError::Version));
    }

    #[test]
    fn a_low_order_ephemeral_key_is_refused() {
        let mut raw = vec![0u8; 49];
        raw[0] = 1;
        assert_eq!(unseal(&HOST_SK, "a", &STANDARD.encode(raw)), Err(SealError::Open));
    }

    #[test]
    fn x25519_matches_rfc_7748() {
        // RFC 7748 section 6.1: Alice's private key and public key.
        let sk = hex("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a");
        let pk = hex("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
        assert_eq!(public_key(&sk).to_vec(), pk.to_vec());
    }

    // ---- v2

    const KEK: [u8; 32] = [0x42; 32];
    const CTX: Context = Context { host: "app-01", app: "blog_8a2621b70c5a", name: "secrets", generation: 7 };

    fn keks() -> Keks {
        [(1u8, KEK)].into()
    }

    #[test]
    fn v2_round_trips_with_fresh_randomness_and_the_documented_layout() {
        let a = seal_v2(&KEK, 1, &CTX, br#"{"A":"b"}"#);
        assert_eq!(open_v2(&keks(), &CTX, &a).unwrap(), br#"{"A":"b"}"#);
        assert_ne!(a, seal_v2(&KEK, 1, &CTX, br#"{"A":"b"}"#), "a fresh data key and nonces every time");
        let raw = STANDARD.decode(&a).unwrap();
        assert_eq!((raw[0], raw[1], raw.len()), (2, 1, 1 + 1 + 12 + 48 + 12 + 9 + 16));
        let empty = STANDARD.decode(seal_v2(&KEK, 1, &CTX, b"")).unwrap();
        assert_eq!(empty.len(), MIN_SEALED_V2_BYTES);
        assert_eq!(open_v2(&keks(), &CTX, &STANDARD.encode(empty)).unwrap(), b"");
    }

    #[test]
    fn v2_binds_host_app_name_generation_key_and_epoch() {
        let sealed = seal_v2(&KEK, 1, &CTX, b"x");
        for other in [
            Context { host: "app-02", ..CTX },
            Context { app: "blog_8a2621b70c5b", ..CTX },
            Context { name: "cert:01", ..CTX },
            Context { generation: 8, ..CTX },
        ] {
            assert_eq!(open_v2(&keks(), &other, &sealed), Err(SealError::Open), "{other:?}");
        }
        let wrong: Keks = [(1u8, [0x43; 32])].into();
        assert_eq!(open_v2(&wrong, &CTX, &sealed), Err(SealError::Open));
        assert_eq!(open_v2(&Keks::new(), &CTX, &sealed), Err(SealError::NoKey));
        let two: Keks = [(2u8, KEK)].into();
        assert_eq!(open_v2(&two, &CTX, &sealed), Err(SealError::NoKey), "the epoch picks the key");
    }

    #[test]
    fn v2_a_flipped_bit_anywhere_after_the_version_byte_fails_and_so_do_extra_or_missing_bytes() {
        let raw = STANDARD.decode(seal_v2(&KEK, 1, &CTX, b"secret")).unwrap();
        for i in 1..raw.len() {
            let mut bad = raw.clone();
            bad[i] ^= 1;
            // Byte 1 is the epoch: another epoch has no key here. Every other byte fails the tag.
            let want = if i == 1 { SealError::NoKey } else { SealError::Open };
            assert_eq!(open_v2(&keks(), &CTX, &STANDARD.encode(bad)), Err(want), "byte {i}");
        }
        let mut longer = raw.clone();
        longer.push(0);
        assert_eq!(open_v2(&keks(), &CTX, &STANDARD.encode(longer)), Err(SealError::Open));
        assert_eq!(open_v2(&keks(), &CTX, &STANDARD.encode(&raw[..raw.len() - 1])), Err(SealError::Open));
    }

    #[test]
    fn v2_malformed_and_wrong_version_boxes_are_told_apart() {
        assert_eq!(open_v2(&keks(), &CTX, "not base64!"), Err(SealError::Format));
        assert_eq!(open_v2(&keks(), &CTX, &STANDARD.encode([2u8; 89])), Err(SealError::Format));
        let mut v1_shaped = vec![1u8; 90];
        assert_eq!(open_v2(&keks(), &CTX, &STANDARD.encode(&v1_shaped)), Err(SealError::Version));
        v1_shaped[0] = 9;
        assert_eq!(sealed_version(&STANDARD.encode(&v1_shaped)), Err(SealError::Version));
        assert_eq!(sealed_version(&seal_v2(&KEK, 1, &CTX, b"x")), Ok(2));
        assert_eq!(sealed_version(&seal(&public_key(&HOST_SK), "a", b"x")), Ok(1));
        assert_eq!(sealed_version(""), Err(SealError::Format));
    }

    #[test]
    fn a_v2_box_is_not_a_v1_box_and_the_reverse() {
        let v1 = seal(&public_key(&HOST_SK), "a_000000000000", &[7u8; 64]); // long enough to pass the v2 length check
        assert_eq!(open_v2(&keks(), &CTX, &v1), Err(SealError::Version));
        let short = seal(&public_key(&HOST_SK), "a_000000000000", b"x");
        assert_eq!(open_v2(&keks(), &CTX, &short), Err(SealError::Format));
        assert_eq!(unseal(&HOST_SK, "a_000000000000", &seal_v2(&KEK, 1, &CTX, b"x")), Err(SealError::Version));
    }

    #[test]
    fn kek_text_is_strict_and_the_fingerprint_is_stable() {
        let text = format!("sbkek1.1.{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(KEK));
        assert_eq!(parse_kek(&format!("{text}\n")).unwrap(), (1, KEK));
        for bad in [
            "",
            "sbkek1.0.x",
            "sbkek1.01.AAAA",
            "sbkek1.256.AAAA",
            "sbkek2.1.AAAA",
            "sbkek1.1",
            "sbkek1.1.AAAA.extra",
            "sbkek1.1.short",
            "sbkek1..AAAA",
        ] {
            assert_eq!(parse_kek(bad), Err(SealError::Format), "{bad}");
        }
        assert_eq!(kek_fingerprint(&KEK).len(), 16);
        assert_ne!(kek_fingerprint(&KEK), kek_fingerprint(&[0x43; 32]));
    }

    fn hex(s: &str) -> [u8; 32] {
        let mut out = [0u8; 32];
        for (i, b) in out.iter_mut().enumerate() {
            *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap();
        }
        out
    }
}
