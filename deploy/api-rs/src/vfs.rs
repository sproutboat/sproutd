//! A SQLite VFS that can open only one database's files, in one directory, and only through that directory's descriptor.
//!
//! SQLite resolves every path it is given again each time it opens a file (the database, then its `-wal`, `-shm` and
//! `-journal`), so a plain path would let a symlink swapped in between two opens redirect it. This VFS wraps the platform's
//! default one and changes what it is given:
//!
//! * `xFullPathname` turns the bare database name into `<dir>/<name>` where `<dir>` is `/proc/self/fd/<N>`, the magic link of
//!   the directory descriptor the helper holds (so SQLite derives `-wal`, `-shm` and `-journal` as plain names inside that
//!   directory, with nothing above them to resolve), and refuses any name that is not the database or one of those three;
//! * `xOpen`, `xAccess` and `xDelete` first check the name relative to the descriptor with `openat2(RESOLVE_BENEATH |
//!   RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)` (a link in its place is refused) and then let the default VFS open it with
//!   `SQLITE_OPEN_NOFOLLOW`, so a swap between the check and the open still cannot be followed: the last component is the
//!   only one left to resolve and `O_NOFOLLOW` refuses a link there. The default VFS opens the shared-memory file itself,
//!   also with `O_NOFOLLOW`.
//!
//! A refusal is remembered (`refused`) so the caller can tell "the layout is unsafe" from "the file is not there".

use crate::safefs::{self, Dir};
use rusqlite::ffi;
use std::ffi::{c_char, c_int, CStr, CString};
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct Inner {
    vfs: ffi::sqlite3_vfs,
    base: *mut ffi::sqlite3_vfs,
    dir: Dir,
    prefix: String,
    db: String,
    refused: AtomicBool,
}

/// The registered VFS. Drop it only after every connection that uses it is closed.
pub struct DirVfs {
    inner: Box<Inner>,
    name: CString,
}

// The pointers are to the process's default VFS (static) and to the box this value owns.
unsafe impl Send for DirVfs {}

/// The path of a descriptor that SQLite can open: `/proc/self/fd/N` on Linux, the descriptor's path elsewhere.
fn fd_path(fd: i32) -> io::Result<String> {
    #[cfg(target_os = "linux")]
    {
        Ok(format!("/proc/self/fd/{fd}"))
    }
    #[cfg(target_os = "macos")]
    {
        let mut buf = [0 as c_char; libc::PATH_MAX as usize];
        if unsafe { libc::fcntl(fd, libc::F_GETPATH, buf.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { CStr::from_ptr(buf.as_ptr()) }.to_string_lossy().into_owned())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = fd;
        Err(io::Error::from_raw_os_error(libc::ENOSYS))
    }
}

impl Inner {
    /// The name inside the directory, when `name` is the database or one of its three side files, as a bare name or as the
    /// full path this VFS produced.
    fn relative<'a>(&self, name: &'a str) -> Option<&'a str> {
        let rel = match name.strip_prefix(self.prefix.as_str()) {
            Some(rest) => rest.strip_prefix('/')?,
            None => name,
        };
        let suffix = rel.strip_prefix(self.db.as_str())?;
        matches!(suffix, "" | "-wal" | "-shm" | "-journal").then_some(rel)
    }

    /// Check the name relative to the directory descriptor: Ok when it is absent or a regular entry, Err when it is a link
    /// or anything `openat2` refuses.
    fn check(&self, rel: &str) -> bool {
        match self.dir.exists(rel) {
            Ok(_) => true,
            Err(e) => {
                if safefs::is_unsafe(&e) {
                    self.refused.store(true, Ordering::Relaxed);
                }
                false
            }
        }
    }
}

unsafe fn inner<'a>(vfs: *mut ffi::sqlite3_vfs) -> &'a Inner {
    &*((*vfs).pAppData as *const Inner)
}

unsafe fn text<'a>(name: *const c_char) -> Option<&'a str> {
    if name.is_null() {
        return None;
    }
    CStr::from_ptr(name).to_str().ok()
}

unsafe extern "C" fn x_full_pathname(vfs: *mut ffi::sqlite3_vfs, name: *const c_char, n_out: c_int, out: *mut c_char) -> c_int {
    let this = inner(vfs);
    let Some(rel) = text(name).and_then(|n| this.relative(n)) else { return ffi::SQLITE_CANTOPEN };
    let full = format!("{}/{}", this.prefix, rel);
    if full.len() + 1 > n_out.max(0) as usize {
        return ffi::SQLITE_CANTOPEN;
    }
    std::ptr::copy_nonoverlapping(full.as_ptr(), out as *mut u8, full.len());
    *out.add(full.len()) = 0;
    ffi::SQLITE_OK
}

unsafe extern "C" fn x_open(
    vfs: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    file: *mut ffi::sqlite3_file,
    flags: c_int,
    out_flags: *mut c_int,
) -> c_int {
    let this = inner(vfs);
    let Some(rel) = text(name).and_then(|n| this.relative(n)) else { return ffi::SQLITE_CANTOPEN };
    if !this.check(rel) {
        return ffi::SQLITE_CANTOPEN;
    }
    match (*this.base).xOpen {
        Some(open) => open(this.base, name, file, flags | ffi::SQLITE_OPEN_NOFOLLOW, out_flags),
        None => ffi::SQLITE_CANTOPEN,
    }
}

unsafe extern "C" fn x_delete(vfs: *mut ffi::sqlite3_vfs, name: *const c_char, sync_dir: c_int) -> c_int {
    let this = inner(vfs);
    let Some(rel) = text(name).and_then(|n| this.relative(n)) else { return ffi::SQLITE_IOERR_DELETE };
    if !this.check(rel) {
        return ffi::SQLITE_IOERR_DELETE;
    }
    match (*this.base).xDelete {
        Some(delete) => delete(this.base, name, sync_dir),
        None => ffi::SQLITE_IOERR_DELETE,
    }
}

unsafe extern "C" fn x_access(vfs: *mut ffi::sqlite3_vfs, name: *const c_char, flags: c_int, out: *mut c_int) -> c_int {
    let this = inner(vfs);
    let Some(rel) = text(name).and_then(|n| this.relative(n)) else { return ffi::SQLITE_IOERR_ACCESS };
    if !this.check(rel) {
        return ffi::SQLITE_IOERR_ACCESS;
    }
    match (*this.base).xAccess {
        Some(access) => access(this.base, name, flags, out),
        None => ffi::SQLITE_IOERR_ACCESS,
    }
}

impl DirVfs {
    /// A VFS for the database `db` (a bare file name) in `dir`. Register it, then open `db` with `vfs.name()`.
    pub fn register(dir: &Dir, db: &str) -> io::Result<DirVfs> {
        if db.is_empty() || db.contains('/') || db.contains('\0') {
            return Err(io::Error::from_raw_os_error(libc::EINVAL));
        }
        let held = dir.try_clone()?;
        let prefix = fd_path(held.raw())?;
        let base = unsafe { ffi::sqlite3_vfs_find(std::ptr::null()) };
        if base.is_null() {
            return Err(io::Error::from_raw_os_error(libc::ENOSYS));
        }
        let name = CString::new(format!("sproutd-dir-{}", COUNTER.fetch_add(1, Ordering::Relaxed))).map_err(io::Error::other)?;
        let mut vfs: ffi::sqlite3_vfs = unsafe { std::ptr::read(base) };
        vfs.pNext = std::ptr::null_mut();
        vfs.zName = name.as_ptr();
        vfs.xOpen = Some(x_open);
        vfs.xDelete = Some(x_delete);
        vfs.xAccess = Some(x_access);
        vfs.xFullPathname = Some(x_full_pathname);
        let mut inner = Box::new(Inner { vfs, base, dir: held, prefix, db: db.to_string(), refused: AtomicBool::new(false) });
        let app: *mut Inner = &mut *inner;
        inner.vfs.pAppData = app as *mut _;
        let rc = unsafe { ffi::sqlite3_vfs_register(&mut inner.vfs, 0) };
        if rc != ffi::SQLITE_OK {
            return Err(io::Error::other(format!("sqlite3_vfs_register: {rc}")));
        }
        Ok(DirVfs { inner, name })
    }

    pub fn name(&self) -> &str {
        self.name.to_str().unwrap_or("")
    }

    /// Whether the VFS refused a name because the layout was unsafe (a link where a file must be).
    pub fn refused(&self) -> bool {
        self.inner.refused.load(Ordering::Relaxed)
    }
}

impl Drop for DirVfs {
    fn drop(&mut self) {
        unsafe { ffi::sqlite3_vfs_unregister(&mut self.inner.vfs) };
    }
}
