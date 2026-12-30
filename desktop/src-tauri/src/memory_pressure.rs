//! macOS memory-pressure notifications forwarded to the embedded Node engine.

#[cfg(target_os = "macos")]
use std::io;
#[cfg(target_os = "macos")]
use std::sync::atomic::{AtomicU8, Ordering};
#[cfg(target_os = "macos")]
use std::sync::{Mutex, OnceLock};

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
enum Level {
    Normal = 0,
    Warning = 1,
    Critical = 2,
}

#[cfg(any(target_os = "macos", test))]
impl Level {
    fn protocol_line(self) -> &'static [u8] {
        match self {
            Self::Normal => b"memory-pressure normal\n",
            Self::Warning => b"memory-pressure warning\n",
            Self::Critical => b"memory-pressure critical\n",
        }
    }

    #[cfg(target_os = "macos")]
    fn from_event_flags(flags: usize) -> Option<Self> {
        // Coalesced transitions have no ordering; keep the most conservative
        // pressure level until a later normal-only event arrives.
        if flags & MEMORYPRESSURE_CRITICAL != 0 {
            Some(Self::Critical)
        } else if flags & MEMORYPRESSURE_WARN != 0 {
            Some(Self::Warning)
        } else if flags & MEMORYPRESSURE_NORMAL != 0 {
            Some(Self::Normal)
        } else {
            None
        }
    }
}

#[cfg(target_os = "macos")]
const MEMORYPRESSURE_NORMAL: usize = 0x01;
#[cfg(target_os = "macos")]
const MEMORYPRESSURE_WARN: usize = 0x02;
#[cfg(target_os = "macos")]
const MEMORYPRESSURE_CRITICAL: usize = 0x04;

#[cfg(target_os = "macos")]
// Dispatch reports transitions rather than exposing a status query. On a
// fresh app launch, normal is the starting estimate until the first event.
// While the app remains alive, Node restarts always receive the latest event.
static CURRENT_LEVEL: AtomicU8 = AtomicU8::new(Level::Normal as u8);

#[cfg(target_os = "macos")]
static PIPE: Mutex<Option<(u32, std::os::fd::RawFd)>> = Mutex::new(None);

#[cfg(target_os = "macos")]
static SOURCE: OnceLock<usize> = OnceLock::new();

#[cfg(target_os = "macos")]
fn current_level() -> Level {
    match CURRENT_LEVEL.load(Ordering::Acquire) {
        value if value == Level::Critical as u8 => Level::Critical,
        value if value == Level::Warning as u8 => Level::Warning,
        _ => Level::Normal,
    }
}

/// Starts the process-wide macOS dispatch source once. The source is kept for
/// the lifetime of the app so Node restarts can receive the latest level.
#[cfg(target_os = "macos")]
pub fn initialize() -> bool {
    *SOURCE.get_or_init(|| {
        // SAFETY: the exported dispatch source type and functions are provided
        // by libSystem. The queue and source are process-lifetime dispatch
        // objects; the callback context is the source pointer itself.
        unsafe {
            let queue = dispatch_get_global_queue(DISPATCH_QUEUE_PRIORITY_DEFAULT, 0);
            let source = dispatch_source_create(
                std::ptr::addr_of!(_dispatch_source_type_memorypressure),
                0,
                MEMORYPRESSURE_NORMAL | MEMORYPRESSURE_WARN | MEMORYPRESSURE_CRITICAL,
                queue,
            );
            if source.is_null() {
                return 0;
            }
            dispatch_set_context(source, source);
            dispatch_source_set_event_handler_f(source, Some(memory_pressure_event));
            dispatch_resume(source);
            source as usize
        }
    }) != 0
}

/// Installs this Node child's stdin as the non-blocking pressure channel and
/// immediately sends the current level for restart synchronization.
#[cfg(target_os = "macos")]
pub fn attach_stdin(child_id: u32, stdin: &impl std::os::fd::AsRawFd) -> io::Result<()> {
    let fd = stdin.as_raw_fd();
    // SAFETY: `fd` is the parent's open write end of the child's stdin pipe.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 {
        return Err(io::Error::last_os_error());
    }
    if flags & libc::O_NONBLOCK == 0 {
        // SAFETY: `fd` remains owned by ChildStdin in the child process slot.
        if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
            return Err(io::Error::last_os_error());
        }
    }

    let mut pipe = PIPE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *pipe = Some((child_id, fd));
    match write_level(fd, current_level()) {
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(()),
        Err(error) => {
            *pipe = None;
            Err(error)
        }
        Ok(()) => Ok(()),
    }
}

/// Clears the pipe only when it still belongs to the child that just exited.
#[cfg(target_os = "macos")]
pub fn detach_stdin(child_id: u32) {
    let mut pipe = PIPE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if pipe.is_some_and(|(owner, _)| owner == child_id) {
        *pipe = None;
    }
}

#[cfg(target_os = "macos")]
fn publish(level: Level) {
    let previous = CURRENT_LEVEL.swap(level as u8, Ordering::AcqRel);
    if previous == level as u8 {
        return;
    }

    let mut pipe = PIPE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((_, fd)) = *pipe {
        if let Err(error) = write_level(fd, level) {
            if error.kind() != io::ErrorKind::WouldBlock {
                *pipe = None;
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn write_level(fd: std::os::fd::RawFd, level: Level) -> io::Result<()> {
    let bytes = level.protocol_line();
    loop {
        // SAFETY: `bytes` stays readable for its full length during this
        // non-blocking write to the child's stdin pipe.
        let written = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if written == bytes.len() as isize {
            return Ok(());
        }
        if written == -1 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        return Err(io::Error::new(io::ErrorKind::WriteZero, "incomplete memory pressure message"));
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C" fn memory_pressure_event(context: *mut std::ffi::c_void) {
    if context.is_null() {
        return;
    }
    // SAFETY: Dispatch passes back the source pointer installed as its context.
    let flags = unsafe { dispatch_source_get_data(context) };
    if let Some(level) = Level::from_event_flags(flags) {
        publish(level);
    }
}

#[cfg(target_os = "macos")]
const DISPATCH_QUEUE_PRIORITY_DEFAULT: isize = 0;

#[cfg(target_os = "macos")]
#[repr(C)]
struct DispatchSourceType {
    _opaque: [u8; 0],
}

#[cfg(target_os = "macos")]
#[link(name = "System")]
unsafe extern "C" {
    static _dispatch_source_type_memorypressure: DispatchSourceType;
    fn dispatch_get_global_queue(identifier: isize, flags: usize) -> *mut std::ffi::c_void;
    fn dispatch_source_create(
        source_type: *const DispatchSourceType,
        handle: usize,
        mask: usize,
        queue: *mut std::ffi::c_void,
    ) -> *mut std::ffi::c_void;
    fn dispatch_set_context(object: *mut std::ffi::c_void, context: *mut std::ffi::c_void);
    fn dispatch_source_set_event_handler_f(
        source: *mut std::ffi::c_void,
        handler: Option<unsafe extern "C" fn(*mut std::ffi::c_void)>,
    );
    fn dispatch_source_get_data(source: *mut std::ffi::c_void) -> usize;
    fn dispatch_resume(object: *mut std::ffi::c_void);
}

#[cfg(test)]
mod tests {
    use super::Level;

    #[test]
    fn forwards_the_three_memory_pressure_protocol_lines() {
        assert_eq!(Level::Normal.protocol_line(), b"memory-pressure normal\n");
        assert_eq!(Level::Warning.protocol_line(), b"memory-pressure warning\n");
        assert_eq!(Level::Critical.protocol_line(), b"memory-pressure critical\n");
    }
}

#[cfg(all(test, target_os = "macos"))]
mod forwarding_tests {
    use super::{CURRENT_LEVEL, Level, PIPE, attach_stdin, detach_stdin, publish};
    use std::io::{self, Read};
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;
    use std::sync::atomic::Ordering;
    use std::time::Duration;

    fn read_protocol_line(reader: &mut UnixStream) -> Vec<u8> {
        let mut line = Vec::new();
        loop {
            let mut byte = [0_u8; 1];
            reader.read_exact(&mut byte).expect("protocol line arrives");
            line.push(byte[0]);
            if byte[0] == b'\n' {
                return line;
            }
        }
    }

    #[test]
    fn forwards_transitions_and_resynchronizes_the_latest_level_on_attach() {
        *PIPE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        CURRENT_LEVEL.store(Level::Normal as u8, Ordering::Release);

        let (mut reader, writer) = UnixStream::pair().expect("create pipe fixture");
        reader.set_read_timeout(Some(Duration::from_secs(2))).expect("bound fixture reads");
        attach_stdin(101, &writer).expect("attach the current child's stdin");
        assert_eq!(read_protocol_line(&mut reader), b"memory-pressure normal\n");
        // SAFETY: `writer` is an open Unix socket used as the child's stdin fixture.
        let flags = unsafe { libc::fcntl(writer.as_raw_fd(), libc::F_GETFL) };
        assert!(flags >= 0, "read the attached fd flags");
        assert_ne!(flags & libc::O_NONBLOCK, 0, "forwarding writes must not block shutdown");

        publish(Level::Warning);
        assert_eq!(read_protocol_line(&mut reader), b"memory-pressure warning\n");
        publish(Level::Critical);
        assert_eq!(read_protocol_line(&mut reader), b"memory-pressure critical\n");

        detach_stdin(202);
        publish(Level::Warning);
        assert_eq!(read_protocol_line(&mut reader), b"memory-pressure warning\n");

        detach_stdin(101);
        reader.set_nonblocking(true).expect("make the empty fixture read non-blocking");
        publish(Level::Normal);
        let mut byte = [0_u8; 1];
        assert_eq!(reader.read(&mut byte).expect_err("detached child gets no write").kind(), io::ErrorKind::WouldBlock);

        let (mut restarted_reader, restarted_writer) = UnixStream::pair().expect("create restart fixture");
        restarted_reader.set_read_timeout(Some(Duration::from_secs(2))).expect("bound restart fixture reads");
        attach_stdin(303, &restarted_writer).expect("attach restarted Node stdin");
        assert_eq!(read_protocol_line(&mut restarted_reader), b"memory-pressure normal\n");
        detach_stdin(303);
    }
}
