//! The frames the host agent and its data helper exchange over the helper's socket (AGENT.md section 7).
//!
//! A frame is a kind byte, a big-endian `u32` length and that many bytes. Agent to helper: one `REQ` (JSON), then for an object
//! upload `BODY` frames and `END` (or `ABORT`). Helper to agent: `READY` once it has confined itself and before it reads the
//! request, then one answer: `HEAD` (JSON `{status, headers, stream}`), `DATA` frames and `END`, or `ABORT` when it cannot
//! finish a stream it began. A JSON answer (a query result, an error) is a `HEAD` with one `DATA`; an object read is a `HEAD`
//! with `stream: true` and the bytes in `DATA` frames of at most 64 KiB.

use std::io::{self, Read, Write};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const REQ: u8 = 1;
pub const BODY: u8 = 2;
pub const END: u8 = 3;
pub const ABORT: u8 = 4;
pub const READY: u8 = 5;
pub const HEAD: u8 = 6;
pub const DATA: u8 = 7;

/// The biggest frame either side accepts: a query result (8 MiB of rows, a little more as JSON text) with room to spare.
pub const MAX_FRAME: usize = 16 * 1024 * 1024;
/// How much of an object goes in one frame.
pub const CHUNK: usize = 64 * 1024;

pub fn header(kind: u8, len: usize) -> [u8; 5] {
    let mut h = [0u8; 5];
    h[0] = kind;
    h[1..].copy_from_slice(&(len as u32).to_be_bytes());
    h
}

fn parse(h: [u8; 5]) -> io::Result<(u8, usize)> {
    let len = u32::from_be_bytes([h[1], h[2], h[3], h[4]]) as usize;
    if len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "frame too large"));
    }
    Ok((h[0], len))
}

pub fn write_frame<W: Write>(w: &mut W, kind: u8, payload: &[u8]) -> io::Result<()> {
    w.write_all(&header(kind, payload.len()))?;
    w.write_all(payload)?;
    w.flush()
}

pub fn read_frame<R: Read>(r: &mut R) -> io::Result<(u8, Vec<u8>)> {
    let mut h = [0u8; 5];
    r.read_exact(&mut h)?;
    let (kind, len) = parse(h)?;
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload)?;
    Ok((kind, payload))
}

pub async fn write_frame_async<W: AsyncWrite + Unpin>(w: &mut W, kind: u8, payload: &[u8]) -> io::Result<()> {
    w.write_all(&header(kind, payload.len())).await?;
    w.write_all(payload).await?;
    w.flush().await
}

pub async fn read_frame_async<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<(u8, Vec<u8>)> {
    let mut h = [0u8; 5];
    r.read_exact(&mut h).await?;
    let (kind, len) = parse(h)?;
    let mut payload = vec![0u8; len];
    r.read_exact(&mut payload).await?;
    Ok((kind, payload))
}
