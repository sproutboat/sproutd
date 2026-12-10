//! The client for sproutd's admin socket: newline-framed, space-split lines.

use crate::error::{Error, Result};
use crate::util::is_js_space;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

/// Per command. A `deploy` answers after the swap, and sproutd's swap waits for the old worker's work for at most 30 s, so this
/// is that cap plus a margin: a capped hold must not be recorded as a failed apply. A client that deploys the same way uses the same 45 s.
const TIMEOUT: Duration = Duration::from_secs(45);

pub struct AdminClient {
    path: String,
    tail_handshake: Duration,
}

/// `/^(ok|error)\b/`
fn is_final(line: &str) -> bool {
    ["ok", "error"]
        .iter()
        .any(|w| line.strip_prefix(w).is_some_and(|rest| !rest.chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')))
}

pub fn strip_error(line: &str) -> String {
    // `.replace(/^error\s*/, "")`
    match line.strip_prefix("error") {
        Some(rest) => rest.trim_start_matches(is_js_space).to_string(),
        None => line.to_string(),
    }
}

/// Splits `\n`-framed lines out of a byte buffer.
#[derive(Default)]
pub struct Lines {
    buf: Vec<u8>,
}

impl Lines {
    pub fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
    }
    pub fn next(&mut self) -> Option<String> {
        let at = self.buf.iter().position(|&b| b == b'\n')?;
        let line = String::from_utf8_lossy(&self.buf[..at]).into_owned();
        self.buf.drain(..=at);
        Some(line)
    }
}

impl AdminClient {
    pub(crate) fn new(path: &str, tail_handshake: Duration) -> Self {
        Self { path: path.to_string(), tail_handshake }
    }

    /// Admin lines are newline-framed and space-split, so no argument may contain either.
    pub(crate) fn check(args: &[&str]) -> Result<()> {
        for arg in args {
            if arg.is_empty() || arg.chars().any(|c| is_js_space(c) || c == '\0') {
                return Err(Error::http(400, "invalid argument"));
            }
        }
        Ok(())
    }

    /// One request; the reply lines up to and including the `ok`/`error` line (several for `list`).
    pub(crate) async fn command(&self, args: &[&str]) -> Result<Vec<String>> {
        Self::check(args)?;
        let line = args.join(" ");
        match tokio::time::timeout(TIMEOUT, self.exchange(line)).await {
            Ok(r) => r,
            Err(_) => Err(Error::Other("admin socket timed out".into())),
        }
    }

    async fn exchange(&self, line: String) -> Result<Vec<String>> {
        let mut socket = UnixStream::connect(&self.path).await?;
        socket.write_all(format!("{line}\n").as_bytes()).await?;
        let mut lines = Lines::default();
        let mut out = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            while let Some(reply) = lines.next() {
                let done = is_final(&reply);
                out.push(reply);
                if done {
                    return Ok(out);
                }
            }
            let n = socket.read(&mut chunk).await?;
            if n == 0 {
                return Err(Error::Other("admin socket closed without a reply".into()));
            }
            lines.push(&chunk[..n]);
        }
    }

    /// `data-exec ID DEADLINE-MS`: ask sproutd's privileged side to start the data helper as the app's own uid (helper.rs). The
    /// reply carries one end of the helper's socket (SCM_RIGHTS). `Err(text)` is sproutd's refusal (`unknown app`, no helper
    /// configured...), `Err("")` a failure to talk to it.
    pub(crate) async fn data_exec(&self, id: &str, deadline_ms: u64) -> std::result::Result<std::os::fd::OwnedFd, String> {
        if Self::check(&[id]).is_err() {
            return Err("invalid app".into());
        }
        let (path, line) = (self.path.clone(), format!("data-exec {id} {deadline_ms}\n"));
        let wait = Duration::from_millis(deadline_ms.min(15_000));
        match tokio::task::spawn_blocking(move || data_exec_blocking(&path, &line, wait)).await {
            Ok(Ok(r)) => r,
            _ => Err(String::new()),
        }
    }

    /// The final line, which must be `ok ...`; an `error ...` reply becomes a 409.
    pub async fn ok(&self, args: &[&str]) -> Result<String> {
        let lines = self.command(args).await?;
        let last = lines.last().cloned().unwrap_or_default();
        if !last.starts_with("ok") {
            let message = strip_error(&last);
            return Err(Error::http(409, if message.is_empty() { "sproutd refused".to_string() } else { message }));
        }
        Ok(last)
    }

    /// Open a `tail` stream: resolves with the first reply line's count and the socket, with the write side still open
    /// (closing it ends the tail) and any lines already read.
    ///
    /// Without `ok tailing` within the handshake time the socket is dropped and the answer is 504.
    pub async fn tail(&self, ids: &[&str]) -> Result<(u64, UnixStream, Lines)> {
        Self::check(ids)?;
        match tokio::time::timeout(self.tail_handshake, self.tail_handshake(ids)).await {
            Ok(r) => r,
            Err(_) => Err(Error::http(504, "sproutd did not answer the tail request in time")),
        }
    }

    async fn tail_handshake(&self, ids: &[&str]) -> Result<(u64, UnixStream, Lines)> {
        let mut socket = UnixStream::connect(&self.path).await?;
        socket.write_all(format!("tail {}\n", ids.join(" ")).as_bytes()).await?;
        let mut lines = Lines::default();
        let mut chunk = [0u8; 8192];
        loop {
            if let Some(line) = lines.next() {
                if !line.starts_with("ok tailing") {
                    return Err(Error::http(409, strip_error(&line)));
                }
                let count = line.split(' ').nth(2).and_then(crate::util::js_number).filter(|n| *n != 0.0).unwrap_or(0.0);
                return Ok((count as u64, socket, lines));
            }
            let n = socket.read(&mut chunk).await?;
            if n == 0 {
                return Err(Error::Other("admin socket closed before tailing".into()));
            }
            lines.push(&chunk[..n]);
        }
    }
}

/// One `data-exec` exchange on a blocking socket: the line out, one reply line and its descriptor back.
fn data_exec_blocking(path: &str, line: &str, wait: Duration) -> std::io::Result<std::result::Result<std::os::fd::OwnedFd, String>> {
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let mut socket = std::os::unix::net::UnixStream::connect(path)?;
    socket.set_read_timeout(Some(wait))?;
    socket.set_write_timeout(Some(wait))?;
    socket.write_all(line.as_bytes())?;
    let mut text: Vec<u8> = Vec::new();
    let mut passed: Option<OwnedFd> = None;
    loop {
        let mut buf = [0u8; 512];
        let mut control = [0u8; 64];
        let mut iov = libc::iovec { iov_base: buf.as_mut_ptr() as *mut _, iov_len: buf.len() };
        let mut message: libc::msghdr = unsafe { std::mem::zeroed() };
        message.msg_iov = &mut iov;
        message.msg_iovlen = 1;
        message.msg_control = control.as_mut_ptr() as *mut _;
        message.msg_controllen = control.len() as _;
        let n = unsafe { libc::recvmsg(socket.as_raw_fd(), &mut message, 0) };
        if n < 0 {
            let e = std::io::Error::last_os_error();
            if e.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(e);
        }
        unsafe {
            let mut c = libc::CMSG_FIRSTHDR(&message);
            while !c.is_null() {
                if (*c).cmsg_level == libc::SOL_SOCKET && (*c).cmsg_type == libc::SCM_RIGHTS {
                    let count = ((*c).cmsg_len as usize - libc::CMSG_LEN(0) as usize) / std::mem::size_of::<libc::c_int>();
                    let data = libc::CMSG_DATA(c) as *const libc::c_int;
                    for i in 0..count {
                        let fd = std::ptr::read_unaligned(data.add(i));
                        libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
                        let owned = OwnedFd::from_raw_fd(fd);
                        if passed.is_none() {
                            passed = Some(owned);
                        }
                    }
                }
                c = libc::CMSG_NXTHDR(&message, c);
            }
        }
        if n == 0 {
            return Ok(Err(String::new()));
        }
        text.extend_from_slice(&buf[..n as usize]);
        if let Some(at) = text.iter().position(|&b| b == b'\n') {
            let reply = String::from_utf8_lossy(&text[..at]).into_owned();
            return Ok(match (is_final(&reply) && reply.starts_with("ok"), passed) {
                (true, Some(fd)) => Ok(fd),
                _ => Err(strip_error(&reply)),
            });
        }
        if text.len() > 4096 {
            return Ok(Err(String::new()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn final_lines() {
        assert!(is_final("ok"));
        assert!(is_final("ok 3"));
        assert!(is_final("error unknown app"));
        assert!(is_final("ok-ish"));
        assert!(!is_final("okay"));
        assert!(!is_final("app x asleep"));
    }

    #[test]
    fn arguments_are_checked() {
        assert!(AdminClient::check(&["deploy", "a_1"]).is_ok());
        assert!(AdminClient::check(&["a b"]).is_err());
        assert!(AdminClient::check(&[""]).is_err());
        assert!(AdminClient::check(&["a\nb"]).is_err());
        assert!(AdminClient::check(&["a\u{a0}b"]).is_err());
    }
}
