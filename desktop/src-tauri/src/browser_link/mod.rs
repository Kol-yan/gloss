//! The link between the browser extension and the app (macOS).
//!
//! The extension reaches the app only through native messaging: the browser
//! itself checks the extension's ID against the manifest the app installs
//! ([`hosts`]) and starts the app's small helper. The helper connects to a
//! socket in the app's own folder. The app accepts that socket only from its
//! own helper, started by a browser, for the gloss extension.
//!
//! Over the link the extension asks for the engine's address and session, and
//! says that it looks after the text fields of this browser (see
//! [`crate::browser_ownership`]). No page, field or text passes here.

mod hosts;
#[allow(dead_code)] // The app and the helper each use a part of this file.
mod wire;

use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;
use std::time::{Duration, Instant};

use tauri::AppHandle;

use crate::browser_ownership::{Registry, SESSION_TTL, SessionGuard};
use crate::browser_peer::BrowserProcess;
use crate::slots::Slot;

/// How often the app looks for browsers installed while it runs.
const MANIFEST_CHECK: Duration = Duration::from_secs(60);
/// Bound for the greeting, for the rest of a started message and for a write.
const MESSAGE_TIMEOUT: Duration = Duration::from_secs(5);
/// One connection per browser profile with the extension.
const MAX_CONNECTIONS: usize = 24;
static CONNECTIONS: AtomicUsize = AtomicUsize::new(0);

/// The running engine's address and session, or `None` while it starts.
type EngineSession = Arc<dyn Fn() -> Option<(String, String)> + Send + Sync>;

/// Installs the manifests and waits for helpers.
pub(crate) fn start(app: &AppHandle) {
    let Some((home, helper)) = std::env::home_dir().zip(bundled_helper()) else {
        log::info!("browser link is off: the app does not run from its bundle");
        return;
    };
    let settings_app = app.clone();
    crate::browser_ownership::on_links_changed(move || {
        crate::state::publish(&settings_app);
        // Once more when a lost link has had its time to come back.
        let later = settings_app.clone();
        let _ = std::thread::Builder::new().name("gloss-browser-link-state".into()).spawn(move || {
            std::thread::sleep(crate::browser_ownership::RECONNECT_WINDOW);
            crate::state::publish(&later);
        });
    });
    let session_app = app.clone();
    let session: EngineSession = Arc::new(move || crate::windows::engine_connection(&session_app));
    match listen(&home, helper, crate::browser_ownership::global_registry(), session) {
        Ok(()) => crate::browser_ownership::listener_started(),
        Err(error) => log::error!("browser link is off: {error}"),
    }
}

/// The helper beside this program. A development build outside an app bundle
/// has none, so it never points the browsers at a build folder.
fn bundled_helper() -> Option<PathBuf> {
    let program = fs::canonicalize(std::env::current_exe().ok()?).ok()?;
    let folder = program.parent()?;
    let helper = folder.join(wire::HELPER_NAME);
    (folder.ends_with("Contents/MacOS") && helper.is_file()).then_some(helper)
}

fn listen(home: &Path, helper: PathBuf, registry: &'static Registry, session: EngineSession) -> io::Result<()> {
    let listener = bind(&wire::socket_path(home))?;
    let support = wire::application_support(home);
    let manifest_helper = helper.clone();
    let mut manifests = hosts::Manifests::default();
    let mut refresh = move || {
        let written = manifests.refresh(&support, &manifest_helper);
        if !written.is_empty() {
            log::info!("the extension can connect in {}", written.join(", "));
        }
    };
    refresh();
    std::thread::Builder::new().name("gloss-browser-manifests".into()).spawn(move || {
        loop {
            std::thread::sleep(MANIFEST_CHECK);
            refresh();
        }
    })?;
    std::thread::Builder::new().name("gloss-browser-link".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            let Some(slot) = Slot::acquire(&CONNECTIONS, MAX_CONNECTIONS) else { continue };
            let (helper, session) = (helper.clone(), Arc::clone(&session));
            let _ = std::thread::Builder::new().name("gloss-browser-connection".into()).spawn(move || {
                let _slot = slot;
                match browser_behind(&stream, &helper) {
                    Some(browser) => serve(stream, browser, registry, &*session),
                    None => log::warn!("refused a browser link: not the app's helper started by a browser"),
                }
            });
        }
    })?;
    Ok(())
}

/// The socket is for this user only. One left behind by a crash is replaced.
fn bind(socket: &Path) -> io::Result<UnixListener> {
    if let Some(folder) = socket.parent() {
        fs::create_dir_all(folder)?;
    }
    if fs::symlink_metadata(socket).is_ok_and(|found| found.file_type().is_socket()) {
        fs::remove_file(socket)?;
    }
    let listener = UnixListener::bind(socket)?;
    fs::set_permissions(socket, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// The browser that started the helper on this socket. The kernel names the
/// process; anything but this app's own helper under a browser is refused.
fn browser_behind(stream: &UnixStream, helper: &Path) -> Option<BrowserProcess> {
    let pid = wire::peer_pid(stream)?;
    if wire::program_of(pid)? != fs::canonicalize(helper).ok()? {
        return None;
    }
    crate::browser_peer::browser_that_started(pid)
}

enum Incoming {
    Message(serde_json::Value),
    Quiet,
    Closed,
}

fn next_message(stream: &mut UnixStream, quiet_after: Duration) -> Incoming {
    let mut first = [0_u8; 1];
    let read = stream.set_read_timeout(Some(quiet_after)).and_then(|()| stream.read(&mut first));
    match read {
        Ok(1) => {}
        Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
            return Incoming::Quiet;
        }
        _ => return Incoming::Closed,
    }
    // A message that began arrives soon, or the other side is broken.
    if stream.set_read_timeout(Some(MESSAGE_TIMEOUT)).is_err() {
        return Incoming::Closed;
    }
    wire::read_frame(&mut (&first[..]).chain(stream))
        .ok()
        .and_then(|body| serde_json::from_slice(&body).ok())
        .map_or(Incoming::Closed, Incoming::Message)
}

/// Says that a link ended, whichever way `serve` returns.
struct LogClosed(i32);

impl Drop for LogClosed {
    fn drop(&mut self) {
        log::info!("browser extension disconnected, browser pid {}", self.0);
    }
}

/// Serves one browser profile until its helper goes away.
fn serve(
    mut stream: UnixStream,
    browser: BrowserProcess,
    registry: &Registry,
    session: &dyn Fn() -> Option<(String, String)>,
) {
    let send =
        |stream: &mut UnixStream, message: serde_json::Value| wire::write_frame(stream, message.to_string().as_bytes());
    let Incoming::Message(hello) = next_message(&mut stream, MESSAGE_TIMEOUT) else { return };
    // The browser enforces the same list. This holds should someone edit the
    // manifest to let another extension start the helper.
    if hello["type"] != "hello" || !hello["caller"].as_str().is_some_and(hosts::is_gloss_extension) {
        log::warn!("refused a browser link: not the gloss extension");
        return;
    }
    if stream.set_write_timeout(Some(MESSAGE_TIMEOUT)).is_err()
        || send(&mut stream, serde_json::json!({ "type": "welcome", "link": wire::LINK_VERSION })).is_err()
    {
        return;
    }
    let mut link = registry.link_opened();
    log::info!("browser extension connected, browser pid {}", browser.pid);
    let _closed = LogClosed(browser.pid);
    let mut owned: Option<(SessionGuard<'_>, Instant)> = None;
    loop {
        let message = match next_message(&mut stream, SESSION_TTL) {
            Incoming::Message(message) => message,
            Incoming::Quiet => serde_json::Value::Null,
            Incoming::Closed => return,
        };
        let sent = match message["type"].as_str() {
            Some("extension") if message["link"].as_u64().is_some_and(|link| link > wire::LINK_VERSION) => {
                send(&mut stream, serde_json::json!({ "type": "update", "side": "app" }))
            }
            Some("engine") => {
                if let Some((guard, _)) = &owned {
                    guard.worked();
                }
                let answer = match session() {
                    Some((origin, token)) => {
                        serde_json::json!({ "type": "engine", "ready": true, "origin": origin, "sessionToken": token })
                    }
                    None => serde_json::json!({ "type": "engine", "ready": false }),
                };
                send(&mut stream, answer)
            }
            Some("own") => {
                link.resting = message["on"] != true;
                if message["on"] != true {
                    owned = None;
                } else if let Some((guard, seen)) = &mut owned {
                    guard.heartbeat();
                    *seen = Instant::now();
                } else {
                    owned = Some((registry.insert(browser), Instant::now()));
                }
                Ok(())
            }
            // A newer extension may say more than this app understands.
            _ => Ok(()),
        };
        if sent.is_err() {
            return;
        }
        if owned.as_ref().is_some_and(|(_, seen)| seen.elapsed() >= SESSION_TTL) {
            owned = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OURS: &str = "chrome-extension://eopbffapghhildghekakcmpejicjnfib/";
    const PID: i32 = 61_001;

    /// A folder of its own for one test, deleted at the end. Socket paths must
    /// be short, so it is not in the long per-user temporary folder.
    pub(crate) struct TestFolder(PathBuf);

    impl TestFolder {
        pub(crate) fn new(name: &str) -> Self {
            let folder = Path::new("/tmp").join(format!("gl-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&folder);
            fs::create_dir_all(&folder).expect("test folder");
            Self(folder)
        }

        pub(crate) fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestFolder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn registry() -> &'static Registry {
        Box::leak(Box::new(Registry::new(|pid| Some(BrowserProcess { pid, started_at: 7 }))))
    }

    /// Serves one connection as if a browser's helper had made it.
    fn connect(registry: &'static Registry, session: Option<(&'static str, &'static str)>) -> UnixStream {
        let (client, server) = UnixStream::pair().expect("socket pair");
        client.set_read_timeout(Some(Duration::from_secs(5))).expect("timeout");
        std::thread::spawn(move || {
            let session = || session.map(|(origin, token)| (origin.to_owned(), token.to_owned()));
            serve(server, BrowserProcess { pid: PID, started_at: 7 }, registry, &session);
        });
        client
    }

    fn tell(client: &mut UnixStream, message: serde_json::Value) {
        wire::write_frame(client, message.to_string().as_bytes()).expect("send");
    }

    fn hear(client: &mut UnixStream) -> Option<serde_json::Value> {
        wire::read_frame(client).ok().map(|body| serde_json::from_slice(&body).expect("JSON"))
    }

    fn greeted(registry: &'static Registry, session: Option<(&'static str, &'static str)>) -> UnixStream {
        let mut client = connect(registry, session);
        tell(&mut client, serde_json::json!({ "type": "hello", "link": 1, "caller": OURS }));
        assert_eq!(hear(&mut client), Some(serde_json::json!({ "type": "welcome", "link": 1 })));
        client
    }

    fn wait_until(what: &str, holds: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while !holds() {
            assert!(Instant::now() < deadline, "{what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn the_extension_gets_the_engine_session() {
        let mut client = greeted(registry(), Some(("http://127.0.0.1:43180", "session-value")));
        tell(&mut client, serde_json::json!({ "type": "something new" }));
        tell(&mut client, serde_json::json!({ "type": "engine" }));
        assert_eq!(
            hear(&mut client),
            Some(serde_json::json!({
                "type": "engine", "ready": true, "origin": "http://127.0.0.1:43180", "sessionToken": "session-value",
            }))
        );
    }

    #[test]
    fn the_extension_hears_that_the_engine_is_still_starting() {
        let mut client = greeted(registry(), None);
        tell(&mut client, serde_json::json!({ "type": "engine" }));
        assert_eq!(hear(&mut client), Some(serde_json::json!({ "type": "engine", "ready": false })));
    }

    #[test]
    fn another_extension_is_refused_even_through_our_helper() {
        for hello in [
            serde_json::json!({ "type": "hello", "link": 1, "caller": "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/" }),
            serde_json::json!({ "type": "hello", "link": 1 }),
            serde_json::json!({ "type": "engine", "caller": OURS }),
        ] {
            let mut client = connect(registry(), Some(("http://127.0.0.1:43180", "session-value")));
            tell(&mut client, hello);
            assert_eq!(hear(&mut client), None);
        }
    }

    #[test]
    fn a_newer_extension_hears_that_the_app_is_too_old() {
        let mut client = greeted(registry(), None);
        tell(&mut client, serde_json::json!({ "type": "extension", "link": 1 }));
        tell(&mut client, serde_json::json!({ "type": "extension", "link": 2 }));
        assert_eq!(hear(&mut client), Some(serde_json::json!({ "type": "update", "side": "app" })));
    }

    #[test]
    fn the_browser_is_owned_until_the_switch_goes_off_or_the_link_ends() {
        let registry = registry();
        let mut client = greeted(registry, None);
        assert!(!registry.owns_process(PID));
        for ending in ["switch", "link"] {
            tell(&mut client, serde_json::json!({ "type": "own", "on": true }));
            tell(&mut client, serde_json::json!({ "type": "own", "on": true }));
            wait_until("owned", || registry.owns_process(PID));
            if ending == "switch" {
                tell(&mut client, serde_json::json!({ "type": "own", "on": false }));
            } else {
                client.shutdown(std::net::Shutdown::Both).expect("close");
            }
            wait_until("released", || !registry.owns_process(PID));
        }
    }

    #[test]
    fn broken_messages_end_the_link() {
        for raw in [&b"\xff\xff\xff\xff"[..], &b"\x03\x00\x00\x00abc"[..]] {
            let mut client = connect(registry(), Some(("http://127.0.0.1:43180", "session-value")));
            io::Write::write_all(&mut client, raw).expect("send");
            assert_eq!(hear(&mut client), None);
        }
    }

    /// The whole path over the real socket. This test program is no helper, so
    /// the app must hang up before it reads a word.
    #[test]
    fn a_local_program_on_the_socket_is_refused() {
        let home = TestFolder::new("link");
        let session: EngineSession = Arc::new(|| panic!("the session was read"));
        listen(home.path(), PathBuf::from("/usr/bin/true"), registry(), session).expect("listen");
        let socket = wire::socket_path(home.path());
        assert_eq!(fs::metadata(&socket).expect("socket").permissions().mode() & 0o777, 0o600);
        let mut client = UnixStream::connect(&socket).expect("connect");
        let hello = serde_json::json!({ "type": "hello", "link": 1, "caller": OURS }).to_string();
        // The app may hang up first.
        let _ = wire::write_frame(&mut client, hello.as_bytes());
        assert_eq!(hear(&mut client), None);
    }

    #[test]
    fn a_socket_left_by_a_crash_is_replaced_and_other_files_are_not() {
        let home = TestFolder::new("bind");
        let socket = home.path().join("app.sock");
        drop(bind(&socket).expect("first"));
        assert!(socket.exists(), "the file outlives its process");
        drop(bind(&socket).expect("second"));
        fs::remove_file(&socket).expect("remove");
        fs::write(&socket, "a file").expect("file");
        assert!(bind(&socket).is_err());
        assert_eq!(fs::read_to_string(&socket).expect("kept"), "a file");
    }

    #[test]
    fn the_kernel_names_the_program_behind_a_socket() {
        let (client, _server) = UnixStream::pair().expect("pair");
        let own = i32::try_from(std::process::id()).expect("pid");
        assert_eq!(wire::peer_pid(&client), Some(own));
        assert_eq!(wire::program_of(own), std::env::current_exe().and_then(fs::canonicalize).ok());
        assert_eq!(wire::program_of(i32::MAX), None);
    }

    #[test]
    fn the_app_folder_is_the_bundle_identifier() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../../tauri.conf.json")).expect("config");
        assert_eq!(config["identifier"], wire::APP_FOLDER);
    }

    /// Not a check of its own: `tests/extension-e2e/mac-bridge.spec.ts` copies
    /// this program and the real helper into an app bundle of its own and runs
    /// it with a temporary home folder. It serves until its input closes.
    #[test]
    #[ignore = "started by the extension E2E suite"]
    fn serve_link_for_extension_e2e() {
        let origin = std::env::var("GLOSS_E2E_ENGINE_ORIGIN").expect("engine origin");
        let token = std::env::var("GLOSS_E2E_SESSION").expect("session");
        let home = PathBuf::from(std::env::var("GLOSS_E2E_HOME").expect("home"));
        // Never the real home folder: this would write into its browsers.
        assert!(home.join("gloss-e2e-home").is_file(), "not a test home");
        let helper = bundled_helper().expect("runs from a bundle");
        listen(
            &home,
            helper,
            crate::browser_ownership::global_registry(),
            Arc::new(move || Some((origin.clone(), token.clone()))),
        )
        .expect("listen");
        println!("gloss-presence-port={}", crate::windows::serve_presence_for_e2e());
        for owner in io::stdin().lines().map_while(Result::ok) {
            // One pid per line: does the extension own this browser?
            println!("gloss-owned={}", crate::browser_ownership::owns_process(owner.trim().parse().expect("pid")));
        }
    }
}
