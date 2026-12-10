use super::*;

#[test]
fn names_are_a_binding_charset() {
    for ok in ["FILES", "_b", "A1_b", &"a".repeat(64)] {
        assert!(valid_name(ok), "{ok}");
    }
    for bad in ["", "1a", "a-b", "a.b", "a/b", "..", "a b", "é", &"a".repeat(65)] {
        assert!(!valid_name(bad), "{bad}");
    }
}

#[test]
fn keys_are_checked() {
    for ok in ["a", "a/b", "a b", "é/ü", "a..b", ".hidden", "a.b/c.d", "~x", &"k".repeat(1024)] {
        assert_eq!(check_key(ok), Ok(()), "{ok}");
    }
    for bad in [
        "",
        ".",
        "..",
        "a/../b",
        "../a",
        "a/..",
        "a/./b",
        "a//b",
        "/a",
        "a/",
        "a\\b",
        "a\0b",
        "a\nb",
        "a\x7fb",
        "a\u{85}b",
        &"k".repeat(1025),
    ] {
        assert!(check_key(bad).is_err(), "{bad:?}");
    }
    // 1024 bytes, not characters.
    assert!(check_key(&"é".repeat(512)).is_ok());
    assert!(check_key(&"é".repeat(513)).is_err());
}

#[test]
fn the_key_is_decoded_strictly_from_the_query() {
    assert_eq!(key_from_query("key=a%2Fb%20c").unwrap(), "a/b c");
    assert_eq!(key_from_query("x=1&key=%C3%A9").unwrap(), "é");
    assert_eq!(key_from_query("key=a+b").unwrap(), "a+b", "a plus is a plus");
    for bad in
        ["", "x=1", "key=a&key=b", "key=%zz", "key=%2", "key=%ff", "key=%2e%2e", "key=a%2F%2e%2e%2Fb", "key=%00", "key=a%5Cb", "key="]
    {
        assert!(key_from_query(bad).is_err(), "{bad}");
    }
}

#[test]
fn the_blob_name_is_the_runtimes_hash() {
    // sha256("FILES" 0x1e "k") and with a generation: fixed by the C in inputs/transport.js.txt.
    let plain = blob_name("FILES", "k", "");
    let generation = blob_name("FILES", "k", "abc");
    assert_ne!(plain, generation);
    let mut h = Sha256::new();
    h.update(b"FILES\x1ek\x1eabc");
    assert_eq!(generation, format!("{}.blob", hex(&h.finalize())));
    let mut h = Sha256::new();
    h.update(b"FILES\x1ek");
    assert_eq!(plain, format!("{}.blob", hex(&h.finalize())));
    // A key is hashed: it is never a path.
    assert!(!blob_name("FILES", "../x", "").contains('/'));
}

#[test]
fn times_are_the_runtimes_and_http_dates() {
    assert_eq!(http_date("2026-11-05T09:30:00.000Z").unwrap(), "Thu, 05 Nov 2026 09:30:00 GMT");
    assert_eq!(http_date("1970-01-01T00:00:00.000Z").unwrap(), "Thu, 01 Jan 1970 00:00:00 GMT");
    assert_eq!(http_date("2024-02-29T23:59:59Z").unwrap(), "Thu, 29 Feb 2024 23:59:59 GMT");
    assert!(http_date("yesterday").is_none());
    let now = iso_now();
    assert!(now.len() == 24 && now.ends_with(".000Z"), "{now}");
    assert!(http_date(&now).is_some());
}

// ---- the store, on a directory ----

use std::io::Read;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

struct AppDir {
    tmp: tempfile::TempDir,
    dir: Dir,
}

fn app() -> AppDir {
    let tmp = tempfile::tempdir().unwrap();
    let dir = Dir::open_path(&tmp.path().canonicalize().unwrap()).unwrap();
    AppDir { tmp, dir }
}

impl AppDir {
    fn path(&self) -> PathBuf {
        self.tmp.path().canonicalize().unwrap()
    }
    fn store(&self) -> Store<'_> {
        Store { app: &self.dir, deadline: Instant::now() + Duration::from_secs(20) }
    }
    fn put_with(&self, store: &Store<'_>, key: &str, bytes: &[u8]) -> Result<String> {
        let mut sink = store.sink(&format!("agent-{}.upload.tmp", crate::random_suffix()))?;
        sink.write(bytes)?;
        let upload = sink.finish()?;
        store.commit("FILES", key, &upload, sink, "{}")
    }
    fn put(&self, key: &str, bytes: &[u8]) -> Result<String> {
        self.put_with(&self.store(), key, bytes)
    }
    fn get(&self, key: &str) -> Option<Vec<u8>> {
        let (_, mut f) = self.store().open("FILES", key).unwrap()?;
        let mut out = Vec::new();
        f.read_to_end(&mut out).unwrap();
        Some(out)
    }
    fn blobs(&self) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(self.path().join("r2-blobs"))
            .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
            .unwrap_or_default();
        v.sort();
        v
    }
    fn rows(&self) -> Vec<(String, String)> {
        let Ok(c) = rusqlite::Connection::open(self.path().join("store.sqlite")) else { return vec![] };
        let Ok(mut s) = c.prepare("SELECT key, blob_id FROM r2 ORDER BY key") else { return vec![] };
        s.query_map([], |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?.unwrap_or_default()))).unwrap().flatten().collect()
    }
}

#[test]
fn an_object_round_trips_in_the_runtimes_layout() {
    let a = app();
    let md5 = a.put("dir/a b.txt", b"hello").unwrap();
    assert_eq!(md5, "5d41402abc4b2a76b9719d911017c592");
    assert_eq!(a.get("dir/a b.txt").unwrap(), b"hello");
    let sha = hex(&Sha256::digest(b"hello"));
    assert_eq!(a.rows(), vec![("dir/a b.txt".to_string(), sha.clone())]);
    assert_eq!(a.blobs(), vec![blob_name("FILES", "dir/a b.txt", &sha)]);
    use std::os::unix::fs::PermissionsExt;
    let mode = |p: PathBuf| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(a.path().join("store.sqlite")), 0o600);
    assert_eq!(mode(a.path().join("r2-blobs")), 0o700);
    assert_eq!(mode(a.path().join("r2-blobs").join(&a.blobs()[0])), 0o600);
    assert!(a.store().head("FILES", "missing").unwrap().is_none());
    assert!(a.get("missing").is_none());
}

#[test]
fn an_overwrite_replaces_the_old_generation_and_leaves_nothing_behind() {
    let a = app();
    a.put("k", b"one").unwrap();
    a.put("k", b"two").unwrap();
    assert_eq!(a.get("k").unwrap(), b"two");
    assert_eq!(a.blobs().len(), 1, "{:?}", a.blobs());
    // The same bytes again: the same file, replaced in place.
    a.put("k", b"two").unwrap();
    assert_eq!(a.get("k").unwrap(), b"two");
    assert_eq!(a.blobs().len(), 1);
    assert!(a.store().delete("FILES", "k").unwrap());
    assert!(!a.store().delete("FILES", "k").unwrap());
    assert!(a.blobs().is_empty());
    assert!(a.rows().is_empty());
}

#[test]
fn a_put_and_a_delete_of_one_key_never_leave_a_row_without_its_blob() {
    // Concurrent put and delete of one key with the same bytes (so the same blob file): the delete must not unlink the file
    // the put's row names. Whatever order they run in, afterwards a row has its blob and no blob lacks a row.
    let a = std::sync::Arc::new(app());
    for round in 0..200 {
        let (p, d) = (a.clone(), a.clone());
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let (b1, b2) = (barrier.clone(), barrier);
        let put = std::thread::spawn(move || {
            b1.wait();
            p.put("k", b"same bytes").unwrap();
        });
        let del = std::thread::spawn(move || {
            b2.wait();
            d.store().delete("FILES", "k").unwrap();
        });
        put.join().unwrap();
        del.join().unwrap();
        let rows = a.rows();
        let blobs = a.blobs();
        match rows.as_slice() {
            [] => assert!(blobs.is_empty(), "round {round}: no row, but blobs {blobs:?}"),
            [(key, generation)] => assert_eq!(blobs, vec![blob_name("FILES", key, generation)], "round {round}: a row without its blob"),
            more => panic!("{more:?}"),
        }
        assert!(blobs.iter().all(|b| b.ends_with(".blob")), "round {round}: leftovers {blobs:?}");
        a.store().delete("FILES", "k").unwrap();
    }
}

#[test]
fn puts_of_different_bytes_race_with_deletes_too() {
    let a = std::sync::Arc::new(app());
    for round in 0..100 {
        let mut handles = Vec::new();
        for n in 0..3u8 {
            let a = a.clone();
            handles.push(std::thread::spawn(move || {
                a.put("k", &[n; 100]).unwrap();
            }));
        }
        let d = a.clone();
        handles.push(std::thread::spawn(move || {
            d.store().delete("FILES", "k").unwrap();
        }));
        for h in handles {
            h.join().unwrap();
        }
        let (rows, blobs) = (a.rows(), a.blobs());
        match rows.as_slice() {
            [] => assert!(blobs.is_empty(), "round {round}: {blobs:?}"),
            [(key, generation)] => assert_eq!(blobs, vec![blob_name("FILES", key, generation)], "round {round}"),
            more => panic!("{more:?}"),
        }
        a.store().delete("FILES", "k").unwrap();
    }
}

#[test]
fn a_commit_past_the_deadline_changes_nothing() {
    let a = app();
    a.put("k", b"old").unwrap();
    let rows = a.rows();
    let late = Store { app: &a.dir, deadline: Instant::now() };
    let e = a.put_with(&late, "k", b"new").unwrap_err();
    assert_eq!((e.status, e.reason), (504, "timeout"), "{e:?}");
    assert_eq!(a.get("k").unwrap(), b"old", "the old object is intact");
    assert_eq!(a.rows(), rows);
    assert_eq!(a.blobs().len(), 1, "no new blob and nothing moved aside is left: {:?}", a.blobs());
    // The same for a delete.
    let e = late.delete("FILES", "k").unwrap_err();
    assert_eq!((e.status, e.reason), (504, "timeout"), "{e:?}");
    assert_eq!(a.get("k").unwrap(), b"old");
    assert_eq!(a.blobs().len(), 1, "{:?}", a.blobs());
}

#[test]
fn links_in_the_object_store_are_refused() {
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("secret"), b"secret").unwrap();
    std::fs::create_dir(outside.path().join("elsewhere")).unwrap();

    // r2-blobs/ is a link to another directory.
    let a = app();
    symlink(outside.path().join("elsewhere"), a.path().join("r2-blobs")).unwrap();
    let e = a.put("k", b"x").unwrap_err();
    assert_eq!((e.status, e.reason), (500, "internal"), "{e:?}");
    assert_eq!(std::fs::read_dir(outside.path().join("elsewhere")).unwrap().count(), 0);
    assert!(a.store().open("FILES", "k").is_err() || a.store().open("FILES", "k").unwrap().is_none());

    // A blob is a link to a file outside.
    let a = app();
    a.put("k", b"x").unwrap();
    let blob = a.path().join("r2-blobs").join(&a.blobs()[0]);
    std::fs::remove_file(&blob).unwrap();
    symlink(outside.path().join("secret"), &blob).unwrap();
    let e = a.store().open("FILES", "k").unwrap_err();
    assert_eq!((e.status, e.reason), (500, "internal"), "{e:?}");
    // A put over it replaces the link, never writes through it.
    a.put("k", b"x").unwrap();
    assert_eq!(std::fs::read(outside.path().join("secret")).unwrap(), b"secret");

    // store.sqlite is a link, and so are its side files.
    for side in ["store.sqlite", "store.sqlite-wal", "store.sqlite-shm", "store.sqlite-journal"] {
        let a = app();
        if side != "store.sqlite" {
            a.put("k", b"x").unwrap();
            for gone in ["-wal", "-shm", "-journal"] {
                let _ = std::fs::remove_file(a.path().join(format!("store.sqlite{gone}")));
            }
        }
        let _ = std::fs::remove_file(a.path().join(side));
        symlink(outside.path().join("secret"), a.path().join(side)).unwrap();
        assert_eq!(a.store().head("FILES", "k").unwrap_err().reason, "internal", "{side}");
        assert_eq!(a.put("k", b"y").unwrap_err().reason, "internal", "{side}");
        assert_eq!(a.store().delete("FILES", "k").unwrap_err().reason, "internal", "{side}");
        assert_eq!(std::fs::read(outside.path().join("secret")).unwrap(), b"secret", "{side}");
    }
}

#[test]
fn stale_temp_files_are_swept_and_young_ones_and_blobs_are_not() {
    let a = app();
    a.put("k", b"x").unwrap();
    let blobs = a.path().join("r2-blobs");
    let old = std::time::SystemTime::now() - Duration::from_secs(2 * 3600);
    let make = |name: &str, age: Option<std::time::SystemTime>| {
        let f = std::fs::File::create(blobs.join(name)).unwrap();
        if let Some(t) = age {
            f.set_modified(t).unwrap();
        }
    };
    make("agent-aaaa.upload.tmp", Some(old));
    make("agent-bbbb.del", Some(old));
    make("agent-cccc.upload.tmp", None);
    make("someone-elses.tmp", Some(old));
    a.store().sweep_stale();
    let left = a.blobs();
    assert!(!left.contains(&"agent-aaaa.upload.tmp".to_string()), "{left:?}");
    assert!(!left.contains(&"agent-bbbb.del".to_string()), "{left:?}");
    assert!(left.contains(&"agent-cccc.upload.tmp".to_string()), "a young temp file is somebody's upload: {left:?}");
    assert!(left.contains(&"someone-elses.tmp".to_string()), "{left:?}");
    assert!(left.iter().any(|b| b.ends_with(".blob")));
}

#[test]
fn a_dropped_sink_removes_its_temp_file() {
    let a = app();
    {
        let store = a.store();
        let mut sink = store.sink("agent-x.upload.tmp").unwrap();
        sink.write(b"partial").unwrap();
        assert_eq!(a.blobs(), vec!["agent-x.upload.tmp".to_string()]);
    }
    assert!(a.blobs().is_empty());
}

#[allow(dead_code)]
fn _unused(_: &Path) {}
