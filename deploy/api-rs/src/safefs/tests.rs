use super::*;
use std::os::unix::fs::symlink;

fn root() -> (tempfile::TempDir, Dir) {
    let d = tempfile::tempdir().unwrap();
    let dir = Dir::open_path(&d.path().canonicalize().unwrap()).unwrap();
    (d, dir)
}

fn write(path: &Path, bytes: &[u8]) {
    std::fs::write(path, bytes).unwrap();
}

use std::path::Path;

#[test]
fn a_file_below_the_directory_opens_and_a_missing_one_is_not_found() {
    let (d, dir) = root();
    std::fs::create_dir(d.path().join("a")).unwrap();
    write(&d.path().join("a/b.txt"), b"hi");
    assert!(dir.open_at("a/b.txt", libc::O_RDONLY, 0).is_ok());
    assert_eq!(dir.file_size("a/b.txt").unwrap(), Some(2));
    assert_eq!(dir.file_size("a/none").unwrap(), None);
    assert_eq!(dir.open_at("none/x", libc::O_RDONLY, 0).unwrap_err().kind(), std::io::ErrorKind::NotFound);
    assert!(!dir.exists("a/none").unwrap());
}

#[test]
fn a_link_is_refused_at_every_level() {
    let (d, dir) = root();
    let outside = tempfile::tempdir().unwrap();
    write(&outside.path().join("secret"), b"secret");
    std::fs::create_dir(d.path().join("real")).unwrap();
    write(&d.path().join("real/file"), b"ok");
    // The last component, a middle directory and the first one.
    symlink(outside.path().join("secret"), d.path().join("file-link")).unwrap();
    symlink(outside.path(), d.path().join("dir-link")).unwrap();
    symlink(d.path().join("real"), d.path().join("inner-link")).unwrap();
    std::fs::create_dir(d.path().join("real/sub")).unwrap();
    symlink(outside.path(), d.path().join("real/sub-link")).unwrap();
    for rel in ["file-link", "dir-link/secret", "inner-link/file", "real/sub-link/secret"] {
        let e = dir.open_at(rel, libc::O_RDONLY, 0).unwrap_err();
        assert!(is_unsafe(&e), "{rel}: {e}");
        assert!(dir.exists(rel).is_err(), "{rel}");
        assert!(dir.file_size(rel).is_err(), "{rel}");
    }
    assert!(dir.sub("dir-link").is_err());
    assert!(is_unsafe(&dir.sub("dir-link").unwrap_err()));
    // A dangling link is refused too, whether it is opened to read or to create.
    symlink(outside.path().join("nothing"), d.path().join("dangling")).unwrap();
    assert!(is_unsafe(&dir.open_at("dangling", libc::O_RDONLY, 0).unwrap_err()));
    assert!(dir.open_at("dangling", libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL, 0o600).is_err());
    assert!(!outside.path().join("nothing").exists(), "nothing was created through the link");
}

#[test]
fn names_cannot_climb_or_be_absolute() {
    let (_d, dir) = root();
    for rel in ["", "/etc/passwd", "../x", "a/../b", "a//b", "./a", "a/.", "a\0b"] {
        assert!(dir.open_at(rel, libc::O_RDONLY, 0).is_err(), "{rel:?}");
    }
    for name in ["a/b", "..", ".", ""] {
        assert!(dir.unlink(name).is_err(), "{name:?}");
        assert!(dir.rename(name, "x").is_err(), "{name:?}");
    }
}

#[test]
fn unlink_and_rename_act_on_the_entry_not_on_what_a_link_points_to() {
    let (d, dir) = root();
    let outside = tempfile::tempdir().unwrap();
    write(&outside.path().join("keep"), b"keep");
    symlink(outside.path().join("keep"), d.path().join("link")).unwrap();
    dir.unlink("link").unwrap();
    assert!(outside.path().join("keep").exists(), "the target is untouched");
    assert!(std::fs::symlink_metadata(d.path().join("link")).is_err());
    write(&d.path().join("a"), b"a");
    symlink(outside.path().join("keep"), d.path().join("b")).unwrap();
    dir.rename("a", "b").unwrap();
    assert_eq!(std::fs::read(d.path().join("b")).unwrap(), b"a", "the link was replaced, not written through");
    assert_eq!(std::fs::read(outside.path().join("keep")).unwrap(), b"keep");
}

#[test]
fn a_subdirectory_is_made_private_and_a_link_in_its_place_is_refused() {
    let (d, dir) = root();
    let sub = dir.sub_or_create("r2-blobs").unwrap();
    assert!(sub.raw() >= 0);
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(d.path().join("r2-blobs")).unwrap().permissions().mode() & 0o777, 0o700);
    // Again: the same directory.
    dir.sub_or_create("r2-blobs").unwrap();
    let outside = tempfile::tempdir().unwrap();
    symlink(outside.path(), d.path().join("other")).unwrap();
    assert!(is_unsafe(&dir.sub_or_create("other").unwrap_err()));
    assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
}

#[test]
fn the_tree_size_counts_files_and_ignores_links() {
    let (d, dir) = root();
    let outside = tempfile::tempdir().unwrap();
    write(&outside.path().join("big"), &vec![0u8; 100_000]);
    std::fs::create_dir_all(d.path().join("a/b")).unwrap();
    write(&d.path().join("x"), &[1u8; 10]);
    write(&d.path().join("a/y"), &[1u8; 20]);
    write(&d.path().join("a/b/z"), &[1u8; 30]);
    symlink(outside.path().join("big"), d.path().join("link-to-file")).unwrap();
    symlink(outside.path(), d.path().join("a/link-to-dir")).unwrap();
    assert_eq!(dir.tree_bytes(), 60);
}

#[test]
fn files_lists_regular_files_with_sizes_and_times() {
    let (d, dir) = root();
    write(&d.path().join("one"), b"12345");
    std::fs::create_dir(d.path().join("dir")).unwrap();
    symlink(d.path().join("one"), d.path().join("link")).unwrap();
    let files = dir.files().unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!((files[0].0.as_str(), files[0].1), ("one", 5));
    assert!(files[0].2 > 1_000_000_000);
}

#[test]
fn creating_with_a_mode_and_fchmod() {
    let (d, dir) = root();
    let fd = dir.open_at("new", libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL, 0o666).unwrap();
    fchmod(fd.as_raw_fd(), 0o600).unwrap();
    use std::os::unix::fs::PermissionsExt;
    assert_eq!(std::fs::metadata(d.path().join("new")).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(is_regular(fd.as_raw_fd()));
    assert_eq!(
        dir.open_at("new", libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL, 0o600).unwrap_err().kind(),
        std::io::ErrorKind::AlreadyExists
    );
}
