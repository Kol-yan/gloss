//! What the app and its small browser helper (`src/bin/gloss-browser-link.rs`)
//! share: names, the message framing and who is on the other end of a socket.
//! The helper compiles this file on its own, so it uses nothing else of the app.

use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

/// The program browsers start, beside the app's own program in the bundle.
pub const HELPER_NAME: &str = "gloss-browser-link";
/// The app's folder in Application Support; the bundle identifier.
pub const APP_FOLDER: &str = "gloss.desktop";
const SOCKET_NAME: &str = "browser-link.sock";
/// The messages between the extension, the helper and the app. It goes up only
/// when an older side could no longer understand a newer one.
pub const LINK_VERSION: u64 = 1;
/// Largest message either way. Real ones are far below 1 KB.
const MAX_FRAME: u32 = 64 * 1024;

pub fn application_support(home: &Path) -> PathBuf {
    home.join("Library/Application Support")
}

pub fn socket_path(home: &Path) -> PathBuf {
    application_support(home).join(APP_FOLDER).join(SOCKET_NAME)
}

/// One native message: a length in the Mac's byte order, then JSON. Browsers
/// define this form; the app's socket uses the same one, so the helper passes
/// messages on without reading them.
pub fn read_frame(from: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut length = [0_u8; 4];
    from.read_exact(&mut length)?;
    let length = u32::from_ne_bytes(length);
    if length > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too long"));
    }
    let mut body = vec![0_u8; length as usize];
    from.read_exact(&mut body)?;
    Ok(body)
}

pub fn write_frame(to: &mut impl Write, body: &[u8]) -> io::Result<()> {
    let length = u32::try_from(body.len())
        .ok()
        .filter(|length| *length <= MAX_FRAME)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "message too long"))?;
    let mut frame = length.to_ne_bytes().to_vec();
    frame.extend_from_slice(body);
    to.write_all(&frame)?;
    to.flush()
}

const SOL_LOCAL: i32 = 0;
const LOCAL_PEERPID: i32 = 2;
/// `PROC_PIDPATHINFO_MAXSIZE` in `<sys/proc_info.h>`.
const PATH_CAPACITY: usize = 4096;

// Both functions are part of libSystem, which every Mac program links.
unsafe extern "C" {
    fn getsockopt(socket: i32, level: i32, name: i32, value: *mut i32, length: *mut u32) -> i32;
    fn proc_pidpath(pid: i32, buffer: *mut u8, capacity: u32) -> i32;
}

/// The process on the other end of a local socket, named by the kernel.
pub fn peer_pid(stream: &UnixStream) -> Option<i32> {
    let mut pid = 0_i32;
    let mut length = size_of::<i32>() as u32;
    // SAFETY: `pid` is a writable `int` and `length` holds its size.
    let status = unsafe { getsockopt(stream.as_raw_fd(), SOL_LOCAL, LOCAL_PEERPID, &mut pid, &mut length) };
    (status == 0 && pid > 0).then_some(pid)
}

/// Where the program of a running process is now, with links resolved.
pub fn program_of(pid: i32) -> Option<PathBuf> {
    let mut buffer = [0_u8; PATH_CAPACITY];
    // SAFETY: `buffer` is writable for `PATH_CAPACITY` bytes.
    let length = unsafe { proc_pidpath(pid, buffer.as_mut_ptr(), PATH_CAPACITY as u32) };
    let length = usize::try_from(length).ok().filter(|length| *length > 0)?;
    std::fs::canonicalize(std::str::from_utf8(buffer.get(..length)?).ok()?).ok()
}
