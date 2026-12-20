//! Which browser processes the gloss extension currently owns.
//!
//! The extension opens a WebSocket to the local presence listener at
//! `GET /browser-ownership` and sends the text `enabled` (first message
//! and heartbeat). While at least one live session for a browser process
//! exists, the Mac writing guard treats that browser as the extension's
//! program and stays out of its fields. Site off and pause do NOT clear
//! ownership: only the socket going away (close, `off`, invalid frame,
//! timeout, expiry) removes that session.
//!
//! Deciding ownership uses only the live report and kernel process metadata.
//! No URL, tab, credential or field content is stored or logged here.

use std::collections::HashMap;
use std::io::{Cursor, Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::browser_peer::BrowserProcess;

/// The exact WebSocket subprotocol the extension offers.
pub(crate) const OWNERSHIP_SUBPROTOCOL: &str = "gloss.browser-ownership.v1";
/// Exact upgrade target on the loopback listener. Nothing else upgrades.
pub(crate) const OWNERSHIP_TARGET: &str = "/browser-ownership";
/// A session lives this long without an `enabled` heartbeat. The deadline
/// is hard: slow fragmented input never extends it.
pub(crate) const SESSION_TTL: Duration = Duration::from_secs(25);
/// Upper bound for the handshake read and for any single write.
pub(crate) const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(1);
/// Hard cap on concurrent ownership sockets, enforced before spawning.
pub(crate) const MAX_CONNECTIONS: usize = 24;
/// Largest accepted handshake header block.
pub(crate) const HANDSHAKE_LIMIT: usize = 8_192;
/// Largest accepted control/message payload: the protocol only ever
/// carries the words `enabled`, `ready` and `off`.
pub(crate) const MAX_PAYLOAD: usize = 64;

struct Session {
    process: BrowserProcess,
    last_seen: Instant,
}

impl Session {
    fn live(&self) -> bool {
        self.last_seen.elapsed() < SESSION_TTL
    }
}

type PeerFn = fn(&TcpStream) -> Option<BrowserProcess>;
type IdentityFn = fn(i32) -> Option<BrowserProcess>;

fn default_peer_browser(stream: &TcpStream) -> Option<BrowserProcess> {
    crate::browser_peer::peer_browser(stream)
}

fn default_process_identity(pid: i32) -> Option<BrowserProcess> {
    crate::browser_peer::process_identity(pid)
}

fn lock<T>(slot: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Observer of registry transitions: called with the pid once when its
/// first session registers and once when its last session drops (close,
/// `off`, invalid, timeout, expiry). Heartbeats never signal. The
/// registry change is already visible; no registry lock is held.
pub(crate) type ChangeCallback = std::sync::Arc<dyn Fn(i32) + Send + Sync>;

/// The ownership registry. Production runs one global instance (peer
/// identity from `crate::browser_peer`); tests build local instances
/// with injectable resolvers, so no test mutates process-wide state.
pub(crate) struct Registry {
    sessions: Mutex<HashMap<u64, Session>>,
    next: std::sync::atomic::AtomicU64,
    peer_browser: PeerFn,
    process_identity: IdentityFn,
    on_change: Mutex<Option<ChangeCallback>>,
}

impl Registry {
    pub(crate) fn new(peer_browser: PeerFn, process_identity: IdentityFn) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            next: std::sync::atomic::AtomicU64::new(1),
            peer_browser,
            process_identity,
            on_change: Mutex::new(None),
        }
    }

    /// Installs (or with `None` clears) the transition observer. The
    /// presence listener wires `crate::check::browser_ownership_changed` here.
    pub(crate) fn set_change_callback(&self, callback: Option<ChangeCallback>) {
        *lock(&self.on_change) = callback;
    }

    /// Fires after the registry changed, never with the registry lock held.
    fn notify_changed(&self, pid: i32) {
        let callback = lock(&self.on_change).clone();
        if let Some(callback) = callback {
            callback(pid);
        }
    }

    /// Whether the extension owns the browser with this pid right now.
    /// A lookup never signals the reader or runs callbacks. The socket's
    /// deadline and its cleanup own those transitions.
    pub(crate) fn owns_process(&self, pid: i32) -> bool {
        if !lock(&self.sessions).values().any(|entry| entry.process.pid == pid && entry.live()) {
            return false;
        }
        let Some(process) = (self.process_identity)(pid) else { return false };
        lock(&self.sessions).values().any(|entry| entry.process == process && entry.live())
    }

    fn insert(&self, process: BrowserProcess) -> SessionGuard<'_> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let first = {
            let mut sessions = lock(&self.sessions);
            let first = !sessions.values().any(|entry| entry.process == process && entry.live());
            sessions.insert(id, Session { process, last_seen: Instant::now() });
            first
        };
        if first {
            self.notify_changed(process.pid);
        }
        SessionGuard { registry: self, id, process }
    }

    fn heartbeat(&self, id: u64) {
        if let Some(session) = lock(&self.sessions).get_mut(&id) {
            session.last_seen = Instant::now();
        }
    }

    fn remove(&self, id: u64, process: BrowserProcess) {
        let (removed, last) = {
            let mut sessions = lock(&self.sessions);
            let removed = sessions.remove(&id).is_some();
            let last = !sessions.values().any(|entry| entry.process == process && entry.live());
            (removed, last)
        };
        if removed && last {
            self.notify_changed(process.pid);
        }
    }

    fn resolve_browser_process(&self, stream: &TcpStream) -> Option<BrowserProcess> {
        let candidate = (self.peer_browser)(stream)?;
        if candidate.pid <= 0 {
            return None;
        }
        // Startup identity guard: the pid must still belong to the same
        // process that opened the socket, otherwise it is pid reuse.
        let current = (self.process_identity)(candidate.pid)?;
        (current == candidate).then_some(candidate)
    }
}

static GLOBAL: LazyLock<Registry> = LazyLock::new(|| Registry::new(default_peer_browser, default_process_identity));
static LISTENING_SINCE: OnceLock<Instant> = OnceLock::new();
// Allow an initial connection and one retry when either app has just started.
const STARTUP_GRACE: Duration = Duration::from_secs(5);

pub(crate) fn listener_started() {
    let _ = LISTENING_SINCE.set(Instant::now());
}

pub(crate) fn awaiting_startup_report(pid: i32, name: &str) -> bool {
    let Some(started) = LISTENING_SINCE.get() else { return false };
    if !crate::settings::is_extension_browser(name)
        && !["Dia", "Firefox"].iter().any(|browser| browser.eq_ignore_ascii_case(name))
    {
        return false;
    }
    if started.elapsed() < STARTUP_GRACE {
        return true;
    }
    let Some(process) = crate::browser_peer::process_identity(pid) else { return false };
    let Ok(now) = SystemTime::now().duration_since(UNIX_EPOCH) else { return false };
    now.as_micros().checked_sub(u128::from(process.started_at)).is_some_and(|age| age < STARTUP_GRACE.as_micros())
}

/// The production registry: peer identity from `crate::browser_peer`.
pub(crate) fn global_registry() -> &'static Registry {
    &GLOBAL
}

/// Whether the extension owns the browser with this pid right now.
/// Fast in-memory read, revalidated against startup identity.
pub(crate) fn owns_process(pid: i32) -> bool {
    global_registry().owns_process(pid)
}

/// Installs (or clears) the global transition observer.
pub(crate) fn set_change_callback(callback: Option<ChangeCallback>) {
    global_registry().set_change_callback(callback);
}

/// One live socket. Dropping the guard removes the session, so every
/// exit path (EOF, `off`, invalid frame, timeout) cleans up. The last
/// drop for a pid signals the observer.
struct SessionGuard<'a> {
    registry: &'a Registry,
    id: u64,
    process: BrowserProcess,
}

impl Drop for SessionGuard<'_> {
    fn drop(&mut self) {
        self.registry.remove(self.id, self.process);
    }
}

// ---------------------------------------------------------------------------
// Upgrade prelude validation (runs before tungstenite sees a byte).
// ---------------------------------------------------------------------------

/// Raw prelude checks: exact `GET /browser-ownership`, exact loopback
/// host, no forwarded headers, exactly one mandatory extension origin,
/// and a WebSocket upgrade for our subprotocol.
fn validate_prelude(raw: &[u8]) -> Option<()> {
    if raw.len() > HANDSHAKE_LIMIT || !raw.windows(4).any(|part| part == b"\r\n\r\n") {
        return None;
    }
    let text = std::str::from_utf8(raw).ok()?;
    let mut lines = text.split("\r\n");
    let mut request = lines.next()?.split_whitespace();
    if request.next()? != "GET" || request.next()? != OWNERSHIP_TARGET || request.next()? != "HTTP/1.1" {
        return None;
    }
    let mut hosts: Vec<&str> = Vec::new();
    let mut origins: Vec<&str> = Vec::new();
    let mut upgrade = false;
    let mut connection_upgrade = false;
    let mut version_ok = false;
    let mut key_ok = false;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':')?;
        match name.trim().to_ascii_lowercase().as_str() {
            "host" => hosts.push(value.trim()),
            "origin" => origins.push(value.trim()),
            "upgrade" => upgrade |= value.trim().eq_ignore_ascii_case("websocket"),
            "connection" => {
                connection_upgrade |= value.split(',').any(|part| part.trim().eq_ignore_ascii_case("upgrade"))
            }
            "sec-websocket-version" => version_ok |= value.trim() == "13",
            "sec-websocket-key" => key_ok |= !value.trim().is_empty(),
            name if name == "forwarded" || name.starts_with("x-forwarded-") => return None,
            _ => {}
        }
    }
    if hosts.len() != 1 || hosts[0] != super::windows::PRESENCE_HOST {
        return None;
    }
    if origins.len() != 1 || !super::windows::is_extension_origin(origins[0]) {
        return None;
    }
    if !(upgrade && connection_upgrade && version_ok && key_ok) {
        return None;
    }
    Some(())
}

/// Streams the already-read handshake bytes first, then the live socket,
/// so tungstenite validates the exact bytes the client sent (AS-IS).
struct ReplayStream {
    head: Cursor<Vec<u8>>,
    stream: TcpStream,
    deadline: Instant,
}

impl ReplayStream {
    fn new(raw: Vec<u8>, stream: TcpStream) -> Self {
        Self { head: Cursor::new(raw), stream, deadline: Instant::now() + HANDSHAKE_TIMEOUT }
    }
}

impl Read for ReplayStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if (self.head.position() as usize) < self.head.get_ref().len() {
            return self.head.read(buf);
        }
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        self.stream.set_read_timeout(Some(remaining))?;
        self.stream.read(buf)
    }
}

impl Write for ReplayStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.stream.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}

fn ws_config() -> tungstenite::protocol::WebSocketConfig {
    tungstenite::protocol::WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(4096)
        .max_message_size(Some(MAX_PAYLOAD))
        .max_frame_size(Some(MAX_PAYLOAD))
}

static ACTIVE: AtomicUsize = AtomicUsize::new(0);

struct ActiveSlot;

impl ActiveSlot {
    fn acquire() -> Option<Self> {
        if ACTIVE.fetch_add(1, Ordering::Relaxed) < MAX_CONNECTIONS {
            Some(Self)
        } else {
            ACTIVE.fetch_sub(1, Ordering::Relaxed);
            None
        }
    }
}

impl Drop for ActiveSlot {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Serves one ownership socket on the production registry.
pub(crate) fn start_connection(stream: TcpStream, raw: Vec<u8>) {
    let Some(slot) = ActiveSlot::acquire() else { return };
    let _ = std::thread::Builder::new().name("gloss-browser-ownership".into()).spawn(move || {
        let _slot = slot;
        serve_on(global_registry(), stream, raw);
    });
}

/// Serves one ownership socket on the given registry: handshake, then
/// `enabled` heartbeats until EOF / `off` / invalid / timeout. The
/// session deadline is hard: slow fragmented input never extends it.
/// RAII clears the session on every exit. Never touches the existing
/// `/` and `/connection` routes: the listener only calls here for
/// `GET /browser-ownership`.
fn reject(mut stream: &TcpStream, status: u16, body: &str) {
    let status_text = if status == 403 { "Forbidden" } else { "Bad Request" };
    let response = format!(
        "HTTP/1.1 {status} {status_text}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT));
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn serve_on(registry: &Registry, stream: TcpStream, raw: Vec<u8>) {
    if validate_prelude(&raw).is_none() {
        reject(&stream, 403, "forbidden");
        return;
    }
    if stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT)).is_err() {
        reject(&stream, 403, "forbidden");
        return;
    }
    // The peer-process scan can take seconds on a busy Mac (it walks every
    // process table). Handshake first so a real extension origin gets its
    // 101 at once instead of hanging until the scan finishes or the client
    // gives up; registration still waits for a proven browser identity, and
    // an unproven peer is closed without ever sending `ready`.
    let peer_stream = match stream.try_clone() {
        Ok(clone) => clone,
        Err(_) => return,
    };

    let replay = ReplayStream::new(raw, stream);
    let callback = |request: &tungstenite::handshake::server::Request,
                    mut response: tungstenite::handshake::server::Response| {
        let offers = request
            .headers()
            .get("Sec-WebSocket-Protocol")
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .split(',')
            .any(|part| part.trim() == OWNERSHIP_SUBPROTOCOL);
        if !offers {
            return Err(tungstenite::http::Response::builder()
                .status(403)
                .body(Some("expected ownership subprotocol".to_owned()))
                .expect("static 403 response builds"));
        }
        response.headers_mut().insert(
            "Sec-WebSocket-Protocol",
            OWNERSHIP_SUBPROTOCOL.parse().expect("static subprotocol is a valid header value"),
        );
        Ok(response)
    };
    let mut socket = match tungstenite::accept_hdr_with_config(replay, callback, Some(ws_config())) {
        Ok(socket) => socket,
        Err(_) => return,
    };

    let Some(process) = registry.resolve_browser_process(&peer_stream) else {
        let _ = socket.close(None);
        let _ = socket.get_mut().stream.flush();
        return;
    };

    let mut guard: Option<SessionGuard<'_>> = None;
    socket.get_mut().deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let message = match socket.read() {
            Ok(message) if Instant::now() < socket.get_mut().deadline => message,
            _ => break,
        };
        match message {
            tungstenite::protocol::Message::Text(text) if text.as_str() == "enabled" => {
                socket.get_mut().deadline = Instant::now() + SESSION_TTL;
                if let Some(guard) = &guard {
                    registry.heartbeat(guard.id);
                } else {
                    guard = Some(registry.insert(process));
                    if socket.send(tungstenite::protocol::Message::Text("ready".into())).is_err() {
                        break;
                    }
                }
            }
            _ => break,
        }
    }
    drop(guard);
    let _ = socket.close(None);
    let _ = socket.flush();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};

    const TEST_PID: i32 = 61_001;
    const TEST_STARTED: u64 = 1_700_000_000;

    fn test_process() -> BrowserProcess {
        BrowserProcess { pid: TEST_PID, started_at: TEST_STARTED }
    }

    fn test_registry() -> Registry {
        Registry::new(|_| Some(test_process()), |pid| Some(BrowserProcess { pid, started_at: TEST_STARTED }))
    }

    #[test]
    fn unknown_pid_is_not_owned() {
        let registry = test_registry();
        assert!(!registry.owns_process(987_654_321));
    }

    #[test]
    fn non_positive_pids_are_never_owned() {
        let registry = test_registry();
        assert!(!registry.owns_process(0));
        assert!(!registry.owns_process(-1));
    }

    #[test]
    fn lookup_revalidates_startup_identity() {
        // The handshake saw pid 61_001, then the pid was reused by a new
        // process: the read must not trust the stale session.
        let registry = Registry::new(
            |_| Some(test_process()),
            |_| Some(BrowserProcess { pid: TEST_PID, started_at: TEST_STARTED + 7 }),
        );
        let _guard = registry.insert(test_process());
        assert!(!registry.owns_process(TEST_PID), "reused pid is not owned");
    }

    #[test]
    fn second_browser_does_not_clear_the_first() {
        let registry = test_registry();
        let first = registry.insert(BrowserProcess { pid: TEST_PID, started_at: TEST_STARTED });
        let second = registry.insert(BrowserProcess { pid: TEST_PID + 1, started_at: TEST_STARTED });
        assert!(registry.owns_process(TEST_PID));
        assert!(registry.owns_process(TEST_PID + 1));
        drop(second);
        assert!(registry.owns_process(TEST_PID));
        assert!(!registry.owns_process(TEST_PID + 1));
        drop(first);
    }

    #[test]
    fn multiple_profiles_of_one_process_share_ownership() {
        let registry = test_registry();
        let first = registry.insert(test_process());
        let second = registry.insert(test_process());
        assert!(registry.owns_process(TEST_PID));
        drop(first);
        assert!(registry.owns_process(TEST_PID), "one profile closing must not clear the process");
        drop(second);
        assert!(!registry.owns_process(TEST_PID));
    }

    #[test]
    fn expired_session_is_not_owned() {
        let registry = test_registry();
        lock(&registry.sessions).insert(
            999_001,
            Session { process: test_process(), last_seen: Instant::now() - SESSION_TTL - Duration::from_secs(1) },
        );
        assert!(!registry.owns_process(TEST_PID));
    }

    #[test]
    fn pid_reuse_without_matching_start_is_rejected() {
        let registry = Registry::new(
            |_| Some(BrowserProcess { pid: TEST_PID, started_at: TEST_STARTED + 7 }),
            |_| Some(test_process()),
        );
        let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral listener");
        let stream = TcpStream::connect(listener.local_addr().expect("addr")).expect("connect");
        assert!(registry.resolve_browser_process(&stream).is_none());
    }

    #[test]
    fn change_fires_on_first_register_and_last_drop_only() {
        let registry = test_registry();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = seen.clone();
        registry.set_change_callback(Some(std::sync::Arc::new(move |pid| {
            lock(&observed).push(pid);
        })));
        let seen_now = || seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        let first = registry.insert(test_process());
        assert_eq!(seen_now(), vec![TEST_PID], "first session signals once");
        registry.heartbeat(first.id);
        assert_eq!(seen_now(), vec![TEST_PID], "heartbeat never signals");
        let second = registry.insert(test_process());
        assert_eq!(seen_now(), vec![TEST_PID], "second profile never signals");
        drop(first);
        assert_eq!(seen_now(), vec![TEST_PID], "dropping one of two never signals");
        drop(second);
        assert_eq!(seen_now(), vec![TEST_PID, TEST_PID], "dropping the last signals");
    }

    #[test]
    fn expiry_lookup_does_not_run_the_change_callback() {
        let registry = test_registry();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = seen.clone();
        registry.set_change_callback(Some(std::sync::Arc::new(move |pid| {
            lock(&observed).push(pid);
        })));
        let guard = registry.insert(test_process());
        lock(&registry.sessions).get_mut(&guard.id).unwrap().last_seen -= SESSION_TTL;
        assert!(!registry.owns_process(TEST_PID));
        assert_eq!(*lock(&seen), vec![TEST_PID], "lookup never calls downstream code");
        drop(guard);
        assert_eq!(*lock(&seen), vec![TEST_PID, TEST_PID], "cleanup signals release");
    }

    // -- transport helpers: a hand-rolled WebSocket client over the loopback --

    const CLIENT_KEY: &str = "dGhlIHNhbXBsZSBub25jZQ==";

    fn handshake_request(origin: Option<&str>, extra: &str) -> Vec<u8> {
        // The Host header is always the exact production value, even
        // though the fixture socket lives on an ephemeral port.
        let mut request = format!(
            "GET {OWNERSHIP_TARGET} HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {CLIENT_KEY}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: {OWNERSHIP_SUBPROTOCOL}\r\n",
            super::super::windows::PRESENCE_HOST,
        );
        if let Some(origin) = origin {
            request.push_str(&format!("Origin: {origin}\r\n"));
        }
        request.push_str(extra);
        request.push_str("\r\n");
        request.into_bytes()
    }

    fn read_head(stream: &mut TcpStream) -> Vec<u8> {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut raw = Vec::new();
        let mut buffer = [0u8; 512];
        while !raw.windows(4).any(|part| part == b"\r\n\r\n") && raw.len() < HANDSHAKE_LIMIT {
            match stream.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => raw.extend_from_slice(&buffer[..read]),
            }
        }
        raw
    }

    /// Serves one socket on an ephemeral port with the production path,
    /// but on a local registry with injectable identity.
    fn serve_once(registry: Registry, listener: TcpListener, raw_limit: usize) {
        let (stream, _) = listener.accept().expect("accept");
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut raw = Vec::new();
        let mut buffer = [0u8; 512];
        while raw.len() < raw_limit && !raw.windows(4).any(|part| part == b"\r\n\r\n") {
            match (&stream).read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(read) => raw.extend_from_slice(&buffer[..read]),
            }
        }
        serve_on(&registry, stream, raw);
    }

    fn masked_text(payload: &str) -> Vec<u8> {
        let bytes = payload.as_bytes();
        let mask = [0x11u8, 0x22, 0x33, 0x44];
        let mut frame = vec![0x81, 0x80 | bytes.len() as u8];
        frame.extend_from_slice(&mask);
        frame.extend(bytes.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        frame
    }

    fn read_server_text(stream: &mut TcpStream) -> Option<String> {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
        let mut head = [0u8; 2];
        let mut filled = 0;
        while filled < 2 {
            match stream.read(&mut head[filled..]) {
                Ok(0) | Err(_) => return None,
                Ok(read) => filled += read,
            }
        }
        if head[0] != 0x81 || head[1] & 0x80 != 0 || head[1] as usize > MAX_PAYLOAD {
            return None;
        }
        let len = (head[1] & 0x7f) as usize;
        let mut body = vec![0u8; len];
        if stream.read_exact(&mut body).is_err() {
            return None;
        }
        String::from_utf8(body).ok()
    }

    fn with_server(registry: Registry) -> (TcpListener, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral listener");
        let owned = listener.try_clone().expect("clone listener");
        let handle = std::thread::spawn(move || serve_once(registry, owned, HANDSHAKE_LIMIT));
        (listener, handle)
    }

    #[test]
    fn valid_client_registers_and_heartbeats_silently() {
        let registry = test_registry();
        let (listener, handle) = with_server(registry);
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        client.write_all(&handshake_request(Some("chrome-extension://abc"), "")).expect("handshake");
        let head = String::from_utf8(read_head(&mut client)).expect("text head");
        assert!(head.starts_with("HTTP/1.1 101"), "expected upgrade, got: {head}");
        assert!(head.contains(OWNERSHIP_SUBPROTOCOL));
        client.write_all(&masked_text("enabled")).expect("enabled");
        assert_eq!(read_server_text(&mut client).as_deref(), Some("ready"));
        // The heartbeat renews the hard deadline but earns no reply.
        client.write_all(&masked_text("enabled")).expect("heartbeat");
        let _ = client.set_read_timeout(Some(Duration::from_millis(300)));
        assert!(read_server_text(&mut client).is_none(), "heartbeat must not be answered");
        drop(client);
        handle.join().expect("server thread");
    }

    #[test]
    fn off_message_clears_the_session() {
        let registry = Registry::new(|_| Some(test_process()), |_| Some(test_process()));
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen_writer = seen.clone();
        registry.set_change_callback(Some(std::sync::Arc::new(move |pid| {
            seen_writer.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(pid);
        })));
        let (listener, handle) = with_server(registry);
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        client.write_all(&handshake_request(Some("moz-extension://abc"), "")).expect("handshake");
        let head = String::from_utf8(read_head(&mut client)).expect("text head");
        assert!(head.starts_with("HTTP/1.1 101"));
        client.write_all(&masked_text("enabled")).expect("enabled");
        assert_eq!(read_server_text(&mut client).as_deref(), Some("ready"));
        client.write_all(&masked_text("off")).expect("off");
        handle.join().expect("server thread");
        assert_eq!(*seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner()), vec![TEST_PID, TEST_PID]);
    }

    #[test]
    fn bad_origin_leaves_no_state() {
        for origin in [None, Some("https://evil.example")] {
            let (listener, handle) = with_server(test_registry());
            let addr = listener.local_addr().expect("addr");
            let mut client = TcpStream::connect(addr).expect("connect");
            client.write_all(&handshake_request(origin, "")).expect("handshake");
            let head = String::from_utf8_lossy(&read_head(&mut client)).into_owned();
            assert!(head.starts_with("HTTP/1.1 403"), "clear refusal, got: {head}");
            drop(client);
            handle.join().expect("server thread");
        }
    }

    #[test]
    fn wrong_host_and_forwarded_headers_leave_no_state() {
        let (listener, handle) = with_server(test_registry());
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        // A Host that is not exactly the loopback presence host is rejected.
        let request = handshake_request(Some("chrome-extension://abc"), "X-Forwarded-Host: evil.example\r\n")
            .into_iter()
            .map(|byte| byte)
            .collect::<Vec<u8>>();
        let mut tampered = String::from_utf8(request).expect("text");
        tampered = tampered.replacen(super::super::windows::PRESENCE_HOST, "evil.example", 1);
        client.write_all(tampered.as_bytes()).expect("handshake");
        let head = String::from_utf8_lossy(&read_head(&mut client)).into_owned();
        assert!(head.starts_with("HTTP/1.1 403"), "clear refusal, got: {head}");
        drop(client);
        handle.join().expect("server thread");
    }

    #[test]
    fn unknown_browser_identity_leaves_no_state() {
        let registry = Registry::new(|_| None, |_| None);
        let (listener, handle) = with_server(registry);
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        client.write_all(&handshake_request(Some("chrome-extension://abc"), "")).expect("handshake");
        let head = read_head(&mut client);
        // Handshake answers at once (101), but an unproven peer never gets
        // `ready` or a session: the socket closes instead of hanging.
        assert!(head.starts_with(b"HTTP/1.1 101"), "handshake must not hang, got: {head:?}");
        assert_eq!(read_server_text(&mut client), None, "no ready without identity");
        drop(client);
        handle.join().expect("server thread");
    }

    #[test]
    fn wrong_subprotocol_gets_a_clear_refusal() {
        let (listener, handle) = with_server(test_registry());
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        let request = String::from_utf8(handshake_request(Some("chrome-extension://abc"), "")).expect("text").replacen(
            OWNERSHIP_SUBPROTOCOL,
            "gloss.other.v9",
            1,
        );
        client.write_all(request.as_bytes()).expect("handshake");
        let head = String::from_utf8_lossy(&read_head(&mut client)).into_owned();
        assert!(head.starts_with("HTTP/1.1 403"), "clear refusal, got: {head}");
        drop(client);
        handle.join().expect("server thread");
    }

    #[test]
    fn process_is_owned_while_socket_open_and_released_on_close() {
        let registry = std::sync::Arc::new(test_registry());
        let listener = TcpListener::bind("127.0.0.1:0").expect("ephemeral listener");
        let owned = listener.try_clone().expect("clone listener");
        let server_registry = registry.clone();
        let handle = std::thread::spawn(move || {
            let (stream, _) = owned.accept().expect("accept");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut raw = Vec::new();
            let mut buffer = [0u8; 512];
            while raw.len() < HANDSHAKE_LIMIT && !raw.windows(4).any(|part| part == b"\r\n\r\n") {
                match (&stream).read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => raw.extend_from_slice(&buffer[..read]),
                }
            }
            serve_on(&server_registry, stream, raw);
        });
        let addr = listener.local_addr().expect("addr");
        let mut client = TcpStream::connect(addr).expect("connect");
        client.write_all(&handshake_request(Some("chrome-extension://abc"), "")).expect("handshake");
        let head = String::from_utf8(read_head(&mut client)).expect("text head");
        assert!(head.starts_with("HTTP/1.1 101"), "got: {head}");
        assert!(!registry.owns_process(TEST_PID), "not owned before first enabled");
        client.write_all(&masked_text("enabled")).expect("enabled");
        assert_eq!(read_server_text(&mut client).as_deref(), Some("ready"));
        assert!(registry.owns_process(TEST_PID), "owned while the socket is open");
        drop(client);
        handle.join().expect("server thread");
        assert!(!registry.owns_process(TEST_PID), "released when the socket closes");
    }

    #[test]
    fn legacy_plain_request_is_not_an_upgrade() {
        let registry = test_registry();
        // A plain GET without upgrade headers must fail the prelude and
        // leave no state; the `/` and `/connection` routes are untouched
        // because routing happens before this module is ever called.
        assert!(validate_prelude(b"GET / HTTP/1.1\r\nHost: 127.0.0.1:47931\r\nConnection: close\r\n\r\n").is_none());
        assert!(
            validate_prelude(
                b"GET /connection HTTP/1.1\r\nHost: 127.0.0.1:47931\r\nX-Gloss-Extension-Client: gloss\r\n\r\n"
            )
            .is_none()
        );
        assert!(!registry.owns_process(TEST_PID));
    }
}
