//! Which browser processes the gloss extension currently owns.
//!
//! While its switch is on, the extension says so over the browser link
//! ([`crate::browser_link`]) and repeats it as a heartbeat. While at least one
//! live session for a browser process exists, the Mac writing guard treats that
//! browser as the extension's program and stays out of its fields. Site off and
//! pause do NOT clear ownership: only the link going away, the switch or a
//! missing heartbeat removes that session.
//!
//! A heartbeat alone shows that the extension's background runs, not that it
//! looks after pages. The session holds the browser only with recent proof of
//! that: the extension asked for the engine, or its marker was seen on a
//! focused field. Without proof the app checks the browser like any program.
//!
//! Deciding ownership uses only the live report and kernel process metadata.
//! No URL, tab, credential or field content is stored or logged here.

use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::browser_peer::BrowserProcess;

/// A session lives this long without a heartbeat (`HEARTBEAT_MS` in
/// `extension/lib/native-link.mjs` is far below it).
pub(crate) const SESSION_TTL: Duration = Duration::from_secs(25);

/// How long one sign of work keeps the browser with the extension. The next
/// marked field or check renews it at once, so only an extension that does
/// nothing for this long gives the browser back.
pub(crate) const WORK_PROOF_LASTS: Duration = Duration::from_secs(10 * 60);

struct Session {
    process: BrowserProcess,
    last_seen: Instant,
    /// When the extension last showed that it looks after pages. A new link
    /// starts with it: the browser may have just started.
    worked_at: Option<Instant>,
}

impl Session {
    fn live(&self) -> bool {
        self.last_seen.elapsed() < SESSION_TTL
    }

    /// Live, and with recent proof that the extension works.
    fn holds(&self) -> bool {
        self.live() && self.worked_at.is_some_and(|at| at.elapsed() < WORK_PROOF_LASTS)
    }
}

type IdentityFn = fn(i32) -> Option<BrowserProcess>;

fn default_process_identity(pid: i32) -> Option<BrowserProcess> {
    crate::browser_peer::process_identity(pid)
}

fn lock<T>(slot: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Observer of registry transitions: called with the pid once when its
/// first session registers and once when its last session drops (switch,
/// closed link, expiry). Heartbeats never signal. The
/// registry change is already visible; no registry lock is held.
pub(crate) type ChangeCallback = std::sync::Arc<dyn Fn(i32) + Send + Sync>;

/// The ownership registry. Production runs one global instance (process
/// identity from `crate::browser_peer`); tests build local instances with
/// their own resolver, so no test mutates process-wide state.
pub(crate) struct Registry {
    sessions: Mutex<HashMap<u64, Session>>,
    next: std::sync::atomic::AtomicU64,
    process_identity: IdentityFn,
    on_change: Mutex<Option<ChangeCallback>>,
    links: Mutex<Links>,
}

/// The open links to browsers with the extension, for the line in Settings.
#[derive(Default)]
struct Links {
    open: usize,
    /// When the last one broke off without the extension's switch going off.
    lost: Option<Instant>,
}

/// The extension tries again at most every 30 seconds (`RETRY_MAX_MS`).
pub(crate) const RECONNECT_WINDOW: Duration = Duration::from_secs(40);

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ExtensionLink {
    Connected,
    Reconnecting,
    None,
}

fn link_state(open: usize, lost_for: Option<Duration>, engine_ready: bool) -> ExtensionLink {
    if open > 0 {
        if engine_ready { ExtensionLink::Connected } else { ExtensionLink::Reconnecting }
    } else if lost_for.is_some_and(|since| since < RECONNECT_WINDOW) {
        ExtensionLink::Reconnecting
    } else {
        ExtensionLink::None
    }
}

impl Registry {
    pub(crate) fn new(process_identity: IdentityFn) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            next: std::sync::atomic::AtomicU64::new(1),
            process_identity,
            on_change: Mutex::new(None),
            links: Mutex::default(),
        }
    }

    /// Installs (or with `None` clears) the transition observer. The
    /// app wires `crate::check::browser_ownership_changed` here.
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
    /// A lookup never runs callbacks. The link and its cleanup own those
    /// transitions.
    pub(crate) fn owns_process(&self, pid: i32) -> bool {
        if !lock(&self.sessions).values().any(|entry| entry.process.pid == pid && entry.holds()) {
            return false;
        }
        let Some(process) = (self.process_identity)(pid) else { return false };
        lock(&self.sessions).values().any(|entry| entry.process == process && entry.holds())
    }

    /// The extension's marker is on a focused field of this browser: a live
    /// session has its proof. Without a session the marker proves nothing here.
    pub(crate) fn marker_seen(&self, pid: i32) {
        for entry in lock(&self.sessions).values_mut() {
            if entry.process.pid == pid && entry.live() {
                entry.worked_at = Some(Instant::now());
            }
        }
    }

    pub(crate) fn insert(&self, process: BrowserProcess) -> SessionGuard<'_> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let first = {
            let mut sessions = lock(&self.sessions);
            let first = !sessions.values().any(|entry| entry.process == process && entry.holds());
            sessions.insert(id, Session { process, last_seen: Instant::now(), worked_at: Some(Instant::now()) });
            first
        };
        if first {
            self.notify_changed(process.pid);
        }
        SessionGuard { registry: self, id, process }
    }

    /// Counts one greeted link until the guard goes away.
    pub(crate) fn link_opened(&self) -> LinkGuard<'_> {
        let mut links = lock(&self.links);
        links.open += 1;
        links.lost = None;
        drop(links);
        links_changed();
        LinkGuard { registry: self, resting: false }
    }

    pub(crate) fn extension_link(&self, engine_ready: bool) -> ExtensionLink {
        let links = lock(&self.links);
        link_state(links.open, links.lost.map(|at| at.elapsed()), engine_ready)
    }

    fn heartbeat(&self, id: u64) {
        if let Some(session) = lock(&self.sessions).get_mut(&id) {
            session.last_seen = Instant::now();
        }
    }

    /// The extension asked for the engine, so it is about to check something.
    /// Signals the observer when this takes the browser back from the app.
    fn worked(&self, id: u64) {
        let taken_back = {
            let mut sessions = lock(&self.sessions);
            let Some(process) = sessions.get(&id).map(|session| session.process) else { return };
            let held = sessions.values().any(|entry| entry.process == process && entry.holds());
            if let Some(session) = sessions.get_mut(&id) {
                session.worked_at = Some(Instant::now());
                session.last_seen = Instant::now();
            }
            (!held).then_some(process.pid)
        };
        if let Some(pid) = taken_back {
            self.notify_changed(pid);
        }
    }

    fn remove(&self, id: u64, process: BrowserProcess) {
        let (removed, last) = {
            let mut sessions = lock(&self.sessions);
            let removed = sessions.remove(&id).is_some();
            let last = !sessions.values().any(|entry| entry.process == process && entry.holds());
            (removed, last)
        };
        if removed && last {
            self.notify_changed(process.pid);
        }
    }
}

static GLOBAL: LazyLock<Registry> = LazyLock::new(|| Registry::new(default_process_identity));
static LISTENING_SINCE: OnceLock<Instant> = OnceLock::new();
// The helper looks for the app every two seconds, and the extension opens the
// link when the browser starts: allow for both when either has just started.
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

/// The production registry: process identity from `crate::browser_peer`.
pub(crate) fn global_registry() -> &'static Registry {
    &GLOBAL
}

/// Whether the extension owns the browser with this pid right now.
/// Fast in-memory read, revalidated against startup identity.
pub(crate) fn owns_process(pid: i32) -> bool {
    global_registry().owns_process(pid)
}

/// A marked field has the focus in the browser with this pid.
pub(crate) fn marker_seen(pid: i32) {
    global_registry().marker_seen(pid);
}

/// Installs (or clears) the global transition observer.
pub(crate) fn set_change_callback(callback: Option<ChangeCallback>) {
    global_registry().set_change_callback(callback);
}

static LINKS_CHANGED: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// The app shows the state in Settings; tests set nothing.
pub(crate) fn on_links_changed(callback: impl Fn() + Send + Sync + 'static) {
    let _ = LINKS_CHANGED.set(Box::new(callback));
}

fn links_changed() {
    if let Some(callback) = LINKS_CHANGED.get() {
        callback();
    }
}

/// One greeted link.
pub(crate) struct LinkGuard<'a> {
    registry: &'a Registry,
    /// The extension's switch is off: it closes the link on purpose.
    pub(crate) resting: bool,
}

impl Drop for LinkGuard<'_> {
    fn drop(&mut self) {
        let mut links = lock(&self.registry.links);
        links.open = links.open.saturating_sub(1);
        if links.open == 0 && !self.resting {
            links.lost = Some(Instant::now());
        }
        drop(links);
        links_changed();
    }
}

/// One live session. Dropping the guard removes it, so every exit path of the
/// link cleans up. The last drop for a pid signals the observer.
pub(crate) struct SessionGuard<'a> {
    registry: &'a Registry,
    id: u64,
    process: BrowserProcess,
}

impl SessionGuard<'_> {
    pub(crate) fn heartbeat(&self) {
        self.registry.heartbeat(self.id);
    }

    pub(crate) fn worked(&self) {
        self.registry.worked(self.id);
    }
}

impl Drop for SessionGuard<'_> {
    fn drop(&mut self) {
        self.registry.remove(self.id, self.process);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_PID: i32 = 61_001;
    const TEST_STARTED: u64 = 1_700_000_000;

    fn test_process() -> BrowserProcess {
        BrowserProcess { pid: TEST_PID, started_at: TEST_STARTED }
    }

    fn test_registry() -> Registry {
        Registry::new(|pid| Some(BrowserProcess { pid, started_at: TEST_STARTED }))
    }

    #[test]
    fn the_link_line_has_three_states() {
        let registry = test_registry();
        assert_eq!(registry.extension_link(true), ExtensionLink::None);
        let first = registry.link_opened();
        let second = registry.link_opened();
        assert_eq!(registry.extension_link(true), ExtensionLink::Connected);
        assert_eq!(registry.extension_link(false), ExtensionLink::Reconnecting, "the engine starts");
        drop(first);
        assert_eq!(registry.extension_link(true), ExtensionLink::Connected, "another browser is still there");
        drop(second);
        assert_eq!(registry.extension_link(true), ExtensionLink::Reconnecting);
        assert_eq!(link_state(0, Some(RECONNECT_WINDOW), true), ExtensionLink::None, "it gave up");
    }

    #[test]
    fn a_switched_off_extension_is_not_reconnecting() {
        let registry = test_registry();
        let mut link = registry.link_opened();
        link.resting = true;
        drop(link);
        assert_eq!(registry.extension_link(true), ExtensionLink::None);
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
        // The link saw pid 61_001, then the pid was reused by a new
        // process: the read must not trust the stale session.
        let registry = Registry::new(|_| Some(BrowserProcess { pid: TEST_PID, started_at: TEST_STARTED + 7 }));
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
            Session {
                process: test_process(),
                last_seen: Instant::now() - SESSION_TTL - Duration::from_secs(1),
                worked_at: Some(Instant::now()),
            },
        );
        assert!(!registry.owns_process(TEST_PID));
    }

    fn idle(registry: &Registry, guard: &SessionGuard<'_>) {
        lock(&registry.sessions).get_mut(&guard.id).unwrap().worked_at = None;
    }

    /// The link and its heartbeat go on, but the extension does nothing.
    #[test]
    fn an_extension_that_only_keeps_its_link_does_not_hold_the_browser() {
        let registry = test_registry();
        let guard = registry.insert(test_process());
        assert!(registry.owns_process(TEST_PID));
        idle(&registry, &guard);
        guard.heartbeat();
        assert!(!registry.owns_process(TEST_PID), "the app checks this browser");
    }

    #[test]
    fn an_extension_that_works_again_takes_the_browser_back_at_once() {
        let registry = test_registry();
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let observed = seen.clone();
        let guard = registry.insert(test_process());
        registry.set_change_callback(Some(std::sync::Arc::new(move |pid| lock(&observed).push(pid))));
        guard.worked();
        assert!(lock(&seen).is_empty(), "it never let go");
        idle(&registry, &guard);
        guard.worked();
        assert!(registry.owns_process(TEST_PID));
        assert_eq!(*lock(&seen), [TEST_PID], "the app is told to step back");
        idle(&registry, &guard);
        registry.marker_seen(TEST_PID);
        assert!(registry.owns_process(TEST_PID), "a marked field in focus is proof too");
    }

    #[test]
    fn a_marker_without_a_live_link_gives_no_session() {
        let registry = test_registry();
        registry.marker_seen(TEST_PID);
        assert!(!registry.owns_process(TEST_PID));
        let guard = registry.insert(test_process());
        lock(&registry.sessions).get_mut(&guard.id).unwrap().last_seen -= SESSION_TTL;
        registry.marker_seen(TEST_PID);
        assert!(!registry.owns_process(TEST_PID));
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
        first.heartbeat();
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
}
