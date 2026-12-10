//! Files of one app, reached only through a directory descriptor.
//!
//! The data helper runs as the app's own uid, but the app can still rename, replace and link inside its own tree while a
//! request runs, so nothing is opened by a path. Every name is relative to a held directory descriptor and is opened with
//! `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)`: a symlink anywhere on the way (the app directory
//! swapped for a link, `d1/`, the database, its `-wal`, a blob, `r2-blobs/`) is refused (`ELOOP`) and nothing can resolve
//! above the descriptor (`EXDEV`).
//!
//! Off Linux (development machines, where `openat2` does not exist) the same contract is kept by walking the name one
//! component at a time with `O_NOFOLLOW`, each step relative to the descriptor of the last. That is as strict and not
//! atomic, and it is not what runs on a host.

use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::path::Path;

/// Whether an error from this module means "the layout is not what it must be" rather than "missing" or an I/O failure.
pub fn is_unsafe(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(libc::ELOOP | libc::EXDEV | libc::ENOTDIR | libc::EMLINK))
}

fn cstring(s: &str) -> io::Result<CString> {
    CString::new(s).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))
}

/// `a/b/c`: no empty, `.` or `..` component, no leading slash, no NUL.
fn check_relative(rel: &str) -> io::Result<()> {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\0') || rel.split('/').any(|c| c.is_empty() || c == "." || c == "..") {
        return Err(io::Error::from_raw_os_error(libc::EINVAL));
    }
    Ok(())
}

/// A single file name: one component.
fn check_name(name: &str) -> io::Result<()> {
    check_relative(name)?;
    if name.contains('/') {
        return Err(io::Error::from_raw_os_error(libc::EINVAL));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
mod resolve {
    pub const BENEATH: u64 = 0x08;
    pub const NO_SYMLINKS: u64 = 0x04;
    pub const NO_MAGICLINKS: u64 = 0x02;
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct OpenHow {
    flags: u64,
    mode: u64,
    resolve: u64,
}

/// A directory the helper holds open.
#[derive(Debug)]
pub struct Dir {
    fd: OwnedFd,
}

impl Dir {
    /// A directory by its plain path (the state root, which the operator owns), not confined to anything.
    pub fn open_path(path: &Path) -> io::Result<Dir> {
        let c = cstring(&path.to_string_lossy())?;
        let fd = unsafe { libc::open(c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Dir { fd: unsafe { OwnedFd::from_raw_fd(fd) } })
    }

    /// The state root, to find an app's directory in. STATE is 0711 (every tenant traverses it, none lists it), so a tenant uid cannot
    /// open it for reading: on Linux this is `O_PATH`, which asks for search permission on the way and nothing on the directory itself,
    /// and is enough as the directory descriptor of `openat2`. Not for listing.
    pub fn open_root(path: &Path) -> io::Result<Dir> {
        #[cfg(target_os = "linux")]
        let flags = libc::O_PATH | libc::O_DIRECTORY | libc::O_CLOEXEC;
        #[cfg(not(target_os = "linux"))]
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC;
        let c = cstring(&path.to_string_lossy())?;
        let fd = unsafe { libc::open(c.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Dir { fd: unsafe { OwnedFd::from_raw_fd(fd) } })
    }

    pub fn raw(&self) -> RawFd {
        self.fd.as_raw_fd()
    }

    /// Another descriptor for the same directory.
    pub fn try_clone(&self) -> io::Result<Dir> {
        Ok(Dir { fd: self.fd.try_clone()? })
    }

    /// `rel` (one or more components) under this directory, opened with `flags`: never through a link, never above it.
    /// `O_CLOEXEC` is always set.
    pub fn open_at(&self, rel: &str, flags: i32, mode: u32) -> io::Result<OwnedFd> {
        check_relative(rel)?;
        self.open_checked(rel, flags, mode)
    }

    #[cfg(target_os = "linux")]
    fn open_checked(&self, rel: &str, flags: i32, mode: u32) -> io::Result<OwnedFd> {
        let c = cstring(rel)?;
        let how = OpenHow {
            flags: (flags | libc::O_CLOEXEC) as u64,
            mode: if flags & (libc::O_CREAT | libc::O_TMPFILE) != 0 { u64::from(mode) } else { 0 },
            resolve: resolve::BENEATH | resolve::NO_SYMLINKS | resolve::NO_MAGICLINKS,
        };
        loop {
            let fd =
                unsafe { libc::syscall(libc::SYS_openat2, self.raw(), c.as_ptr(), &how as *const OpenHow, std::mem::size_of::<OpenHow>()) };
            if fd >= 0 {
                return Ok(unsafe { OwnedFd::from_raw_fd(fd as RawFd) });
            }
            let e = io::Error::last_os_error();
            if e.raw_os_error() != Some(libc::EINTR) {
                return Err(e);
            }
        }
    }

    #[cfg(not(target_os = "linux"))]
    fn open_checked(&self, rel: &str, flags: i32, mode: u32) -> io::Result<OwnedFd> {
        let parts: Vec<&str> = rel.split('/').collect();
        let (last, dirs) = parts.split_last().ok_or_else(|| io::Error::from_raw_os_error(libc::EINVAL))?;
        let mut held: Option<OwnedFd> = None;
        for part in dirs {
            let at = held.as_ref().map_or(self.raw(), |f| f.as_raw_fd());
            let c = cstring(part)?;
            let fd = unsafe { libc::openat(at, c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            held = Some(unsafe { OwnedFd::from_raw_fd(fd) });
        }
        let at = held.as_ref().map_or(self.raw(), |f| f.as_raw_fd());
        let c = cstring(last)?;
        let fd = unsafe { libc::openat(at, c.as_ptr(), flags | libc::O_NOFOLLOW | libc::O_CLOEXEC, mode as libc::c_uint) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    /// A subdirectory, opened for reading.
    pub fn sub(&self, rel: &str) -> io::Result<Dir> {
        Ok(Dir { fd: self.open_at(rel, libc::O_RDONLY | libc::O_DIRECTORY, 0)? })
    }

    /// A subdirectory made if it is not there (mode 0700, set with `fchmod` on the descriptor so the umask does not matter).
    pub fn sub_or_create(&self, name: &str) -> io::Result<Dir> {
        check_name(name)?;
        match self.sub(name) {
            Ok(d) => Ok(d),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let c = cstring(name)?;
                if unsafe { libc::mkdirat(self.raw(), c.as_ptr(), 0o700) } != 0 {
                    let e = io::Error::last_os_error();
                    if e.raw_os_error() != Some(libc::EEXIST) {
                        return Err(e);
                    }
                }
                let d = self.sub(name)?;
                fchmod(d.raw(), 0o700)?;
                Ok(d)
            }
            Err(e) => Err(e),
        }
    }

    /// Whether `rel` exists, without following a link: `Ok(false)` for no such file, an error for a link or anything else.
    pub fn exists(&self, rel: &str) -> io::Result<bool> {
        match self.open_at(rel, libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOCTTY, 0) {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Size of the regular file `rel`, or None when it is not there.
    pub fn file_size(&self, rel: &str) -> io::Result<Option<u64>> {
        match self.open_at(rel, libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOCTTY, 0) {
            Ok(fd) => Ok(Some(fstat(fd.as_raw_fd())?.1)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Remove the file `name` of this directory (a link is removed, never followed).
    pub fn unlink(&self, name: &str) -> io::Result<()> {
        check_name(name)?;
        let c = cstring(name)?;
        if unsafe { libc::unlinkat(self.raw(), c.as_ptr(), 0) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Rename within this directory.
    pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        check_name(from)?;
        check_name(to)?;
        let (a, b) = (cstring(from)?, cstring(to)?);
        if unsafe { libc::renameat(self.raw(), a.as_ptr(), self.raw(), b.as_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// The names and regular-file sizes and times in this directory (not recursive): `(name, size, mtime seconds)`.
    pub fn files(&self) -> io::Result<Vec<(String, u64, i64)>> {
        let dup = unsafe { libc::dup(self.raw()) };
        if dup < 0 {
            return Err(io::Error::last_os_error());
        }
        let dir = unsafe { libc::fdopendir(dup) };
        if dir.is_null() {
            let e = io::Error::last_os_error();
            unsafe { libc::close(dup) };
            return Err(e);
        }
        let mut out = Vec::new();
        unsafe {
            libc::rewinddir(dir);
            loop {
                let entry = libc::readdir(dir);
                if entry.is_null() {
                    break;
                }
                let name = std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()).to_string_lossy().into_owned();
                if name == "." || name == ".." {
                    continue;
                }
                let c = cstring(&name)?;
                let mut st: libc::stat = std::mem::zeroed();
                if libc::fstatat(self.raw(), c.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) == 0
                    && (st.st_mode & libc::S_IFMT) == libc::S_IFREG
                {
                    out.push((name, st.st_size.max(0) as u64, st.st_mtime as i64));
                }
            }
            libc::closedir(dir);
        }
        Ok(out)
    }

    /// The bytes of the regular files under this directory, links not followed. Directories are entered through their own
    /// descriptors, so a swap during the walk cannot lead it out.
    pub fn tree_bytes(&self) -> u64 {
        let dup = unsafe { libc::dup(self.raw()) };
        if dup < 0 {
            return 0;
        }
        let dir = unsafe { libc::fdopendir(dup) };
        if dir.is_null() {
            unsafe { libc::close(dup) };
            return 0;
        }
        let mut total = 0u64;
        let mut subdirs = Vec::new();
        unsafe {
            libc::rewinddir(dir);
            loop {
                let entry = libc::readdir(dir);
                if entry.is_null() {
                    break;
                }
                let name = std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()).to_owned();
                let bytes = name.to_bytes();
                if bytes == b"." || bytes == b".." {
                    continue;
                }
                let mut st: libc::stat = std::mem::zeroed();
                if libc::fstatat(self.raw(), name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) != 0 {
                    continue;
                }
                match st.st_mode & libc::S_IFMT {
                    libc::S_IFREG => total += st.st_size.max(0) as u64,
                    libc::S_IFDIR => subdirs.push(name.to_string_lossy().into_owned()),
                    _ => {}
                }
            }
            libc::closedir(dir);
        }
        for name in subdirs {
            if let Ok(d) = self.sub(&name) {
                total += d.tree_bytes();
            }
        }
        total
    }
}

/// `(mode, size, mtime seconds, uid)` of an open file.
pub fn fstat(fd: RawFd) -> io::Result<(libc::mode_t, u64, i64)> {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((st.st_mode, st.st_size.max(0) as u64, st.st_mtime as i64))
}

/// Whether the descriptor is a regular file.
pub fn is_regular(fd: RawFd) -> bool {
    fstat(fd).is_ok_and(|(mode, _, _)| (mode & libc::S_IFMT) == libc::S_IFREG)
}

/// `fchmod`, never `chmod` by path.
pub fn fchmod(fd: RawFd, mode: u32) -> io::Result<()> {
    if unsafe { libc::fchmod(fd, mode as libc::mode_t) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Give an open file the owner of `reference` with `fchown`, when this process may (it is root, or already the owner:
/// then it is a no-op). The helper runs as the app's uid, so what it creates is the app's already; this is for a run as root
/// in a tree owned by someone else, and it never touches a path.
pub fn fchown_like(fd: RawFd, reference: RawFd) {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(reference, &mut st) } == 0 && (unsafe { libc::geteuid() } == 0 || st.st_uid == unsafe { libc::geteuid() }) {
        unsafe { libc::fchown(fd, st.st_uid, st.st_gid) };
    }
}

#[cfg(test)]
mod tests;
