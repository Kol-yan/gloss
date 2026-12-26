//! Words of the day for the tray menu and the dictation island.
//!
//! One bounded in-memory cache, fenced by session identity, server origin and
//! the calendar day on this computer, the day the engine picks the words for.
//! A single background worker performs the HTTP fetch; a refresh asked while a
//! fetch is in flight queues one follow-up instead of starting overlapping
//! network work. Stale responses (a session, origin or day change in between)
//! are dropped. Without an account, a ready engine or on error the cache is
//! cleared silently: the menu section and the island line disappear.

use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

use crate::api::{Session, TodayWordFull};
use crate::state::{AppState, lock};

/// What the menu and the island show: at most the words themselves.
#[derive(Debug, Clone, PartialEq)]
pub struct CachedWord {
    pub text: String,
    pub used_today: bool,
}

/// Cache state with fencing rules unit-testable without Tauri. The
/// `generation` is a ticket: only the fetch that owns the current ticket may
/// write or clear, so a late response can never resurrect cleared words.
#[derive(Debug, Default)]
pub(crate) struct DailyCache {
    origin: Option<String>,
    token: Option<String>,
    cookie_name: Option<String>,
    day: Option<String>,
    words: Vec<CachedWord>,
    in_flight: bool,
    queued: bool,
    generation: u64,
}

impl DailyCache {
    /// A snapshot is usable only for the same origin, session and local day.
    /// `None` also covers the empty cache, so the menu and island stay quiet.
    fn snapshot(&self, origin: &str, token: &str, cookie_name: &str, today: &str) -> Option<Vec<CachedWord>> {
        if self.origin.as_deref() == Some(origin)
            && self.token.as_deref() == Some(token)
            && self.cookie_name.as_deref() == Some(cookie_name)
            && self.day.as_deref() == Some(today)
            && !self.words.is_empty()
        {
            Some(self.words.clone())
        } else {
            None
        }
    }

    /// Starts a fetch when idle and hands out its ticket; queues exactly one
    /// follow-up when busy.
    fn begin_or_queue(&mut self) -> Option<u64> {
        if self.in_flight {
            self.queued = true;
            return None;
        }
        self.in_flight = true;
        self.queued = false;
        self.generation = self.generation.wrapping_add(1);
        Some(self.generation)
    }

    /// Accepts a response only for the owning ticket with unchanged identity.
    /// Anything else is dropped without touching the cache.
    #[expect(clippy::too_many_arguments, reason = "helper keeps its call shape")]
    fn accept(
        &mut self,
        ticket: u64,
        before_origin: &str,
        before_token: &str,
        before_cookie: &str,
        before_day: &str,
        after_origin: &str,
        after_token: Option<&str>,
        after_cookie: Option<&str>,
        after_day: &str,
        words: Vec<CachedWord>,
    ) -> bool {
        if ticket != self.generation
            || !self.in_flight
            || before_origin != after_origin
            || after_token != Some(before_token)
            || after_cookie != Some(before_cookie)
            || before_day != after_day
        {
            return false;
        }
        self.origin = Some(after_origin.to_owned());
        self.token = Some(before_token.to_owned());
        self.cookie_name = Some(before_cookie.to_owned());
        self.day = Some(after_day.to_owned());
        self.words = words;
        true
    }

    /// Clears only for the owning ticket, so an error path cannot wipe a
    /// newer fetch's words and a late response cannot resurrect cleared ones.
    fn clear_if_ticket(&mut self, ticket: u64) {
        if ticket == self.generation && self.in_flight {
            self.words.clear();
            self.day = None;
        }
    }

    fn clear_silent(&mut self) {
        self.words.clear();
        self.day = None;
        self.origin = None;
        self.token = None;
        self.cookie_name = None;
        self.generation = self.generation.wrapping_add(1);
    }

    fn finish(&mut self) {
        self.in_flight = false;
    }

    fn take_queued(&mut self) -> Option<u64> {
        if self.queued {
            self.queued = false;
            self.in_flight = true;
            self.generation = self.generation.wrapping_add(1);
            Some(self.generation)
        } else {
            None
        }
    }
}

/// Menu row text for one word. Disabled rows do nothing; full source text up
/// to the contract limit is kept, longer text gets an explicit ellipsis. The
/// used-today mark is the native menu check column, not part of this text, so
/// all three rows share one left edge.
pub fn menu_row_text(word: &CachedWord) -> String {
    const LIMIT: usize = 120;
    let collapsed: String = word.text.split_whitespace().collect::<Vec<_>>().join(" ");
    let truncated: String = collapsed.chars().take(LIMIT).collect();
    if collapsed.chars().count() > LIMIT { format!("{truncated}…") } else { truncated }
}

/// A menu row as the tray needs it: the label plus the native checked state.
/// Kept separate from the Tauri item so the mapping is testable without a GUI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MenuWord {
    pub text: String,
    pub checked: bool,
}

pub fn menu_word(word: &CachedWord) -> MenuWord {
    MenuWord { text: menu_row_text(word), checked: word.used_today }
}

/// Rendered menu rows for the content gate: the collapsed/truncated label the
/// menu shows plus the used flag. The gate compares these, so raw text that
/// renders identically never rebuilds the menu.
pub(crate) fn visible_word_rows(words: &[crate::island::TodayWord]) -> Vec<(String, bool)> {
    words
        .iter()
        .take(3)
        .map(|word| {
            let row = menu_word(&CachedWord { text: word.text.clone(), used_today: word.used_today });
            (row.text, row.checked)
        })
        .collect()
}

pub fn utc_today() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    crate::writing::utc_day_string((secs / 86_400) as i64)
}

/// The calendar day at `at` in this computer's time zone. The system looks the
/// zone up again after it changes, so a journey needs no restart.
#[cfg(unix)]
fn local_day(at: SystemTime) -> String {
    let secs = at.duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as libc::time_t;
    // SAFETY: `tm` holds only numbers and a pointer that may be null, so zeroes
    // are valid; both pointers live through the call.
    let mut parts: libc::tm = unsafe { std::mem::zeroed() };
    if unsafe { libc::localtime_r(&secs, &mut parts) }.is_null() {
        return utc_today();
    }
    format!("{:04}-{:02}-{:02}", parts.tm_year + 1900, parts.tm_mon + 1, parts.tm_mday)
}

#[cfg(not(unix))]
fn local_day(_at: SystemTime) -> String {
    utc_today()
}

/// Runtime gates for the words feature, injected by `request_refresh` and
/// `snapshot_for` so the decision path is testable without an app handle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Availability {
    pub engine_ready: bool,
    pub signed_in: bool,
}

impl Availability {
    fn usable(self) -> bool {
        self.engine_ready && self.signed_in
    }
}

/// What `request_refresh` must do after reading the runtime state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RefreshAction {
    /// No usable account: clear the cache and refresh the visible island.
    Clear,
    /// Start a fetch under this generation ticket.
    Start(u64),
    /// A fetch is already running and one follow-up is queued.
    Ignore,
}

/// One decision shared by the real `request_refresh` and its tests.
pub(crate) fn plan_refresh(availability: Availability, cache: &mut DailyCache) -> RefreshAction {
    if !availability.usable() {
        cache.clear_silent();
        return RefreshAction::Clear;
    }
    match cache.begin_or_queue() {
        Some(ticket) => RefreshAction::Start(ticket),
        None => RefreshAction::Ignore,
    }
}

/// Snapshot gate shared by the real island/menu read path and its tests.
pub(crate) fn visible_words(availability: Availability, cached: Option<Vec<CachedWord>>) -> Vec<CachedWord> {
    if availability.usable() { cached.unwrap_or_default() } else { Vec::new() }
}

/// Everything the words worker reads from the running app. Production wraps
/// the real app state; tests use a mock with counters and a controlled clock.
/// The cache itself stays a plain value so each step can be observed.
pub(crate) trait DailyEnvironment {
    fn availability(&self) -> Availability;
    fn origin(&self) -> String;
    fn session(&self) -> Option<Session>;
    fn today(&self) -> String;
    fn fetch(&self, session: &Session) -> Result<Vec<CachedWord>, ()>;
    fn with_cache<R>(&self, f: impl FnOnce(&mut DailyCache) -> R) -> R;
    fn publish(&self);
    fn refresh_island(&self);
}

struct AppEnvironment<'a> {
    app: &'a AppHandle,
    state: &'a AppState,
}

impl DailyEnvironment for AppEnvironment<'_> {
    fn availability(&self) -> Availability {
        Availability {
            engine_ready: self.state.engine_ready.load(std::sync::atomic::Ordering::Acquire),
            signed_in: lock(&self.state.account).signed_in,
        }
    }

    fn origin(&self) -> String {
        self.state.origin()
    }

    fn session(&self) -> Option<Session> {
        self.state.session()
    }

    fn today(&self) -> String {
        local_day(SystemTime::now())
    }

    // The answer's own `day` is a UTC day and says nothing about these words.
    fn fetch(&self, session: &Session) -> Result<Vec<CachedWord>, ()> {
        let response = tauri::async_runtime::block_on(self.state.client.words_today(session)).map_err(|_| ())?;
        Ok(response.words.iter().take(3).map(TodayWordFull::to_cached).collect())
    }

    fn with_cache<R>(&self, f: impl FnOnce(&mut DailyCache) -> R) -> R {
        f(&mut lock(&self.state.daily_words))
    }

    fn publish(&self) {
        crate::state::publish(self.app);
    }

    fn refresh_island(&self) {
        crate::island::refresh_visible_snapshot(self.app);
    }
}

/// UI snapshots are gated on a usable account first (no credential reads on
/// the 50 Hz island path), then on the stored session identity.
fn snapshot_with<E: DailyEnvironment>(env: &E) -> Vec<CachedWord> {
    let availability = env.availability();
    if !availability.usable() {
        return Vec::new();
    }
    let Some(session) = env.session() else {
        return Vec::new();
    };
    let origin = env.origin();
    let today = env.today();
    let cached = env.with_cache(|cache| cache.snapshot(&origin, &session.token, &session.cookie_name, &today));
    visible_words(availability, cached)
}

fn snapshot_for(app: &AppHandle) -> Vec<CachedWord> {
    let state = app.state::<AppState>();
    snapshot_with(&AppEnvironment { app, state: &state })
}

/// Latest cache injected into a fresh publish/view without reopening or
/// repositioning the island.
pub fn inject_today_words(words: Vec<CachedWord>) -> Vec<crate::island::TodayWord> {
    words
        .into_iter()
        .take(3)
        .map(|word| crate::island::TodayWord { text: word.text, used_today: word.used_today })
        .collect()
}

pub fn current_snapshot(app: &AppHandle) -> Vec<crate::island::TodayWord> {
    inject_today_words(snapshot_for(app))
}

fn begin_refresh<E: DailyEnvironment>(env: &E) -> RefreshAction {
    let availability = env.availability();
    let action = env.with_cache(|cache| plan_refresh(availability, cache));
    if action == RefreshAction::Clear {
        // Shared with tests: the cleared cache only becomes visible through
        // the island refresh, and the cache lock is already dropped here.
        env.refresh_island();
    }
    action
}

/// Asks for a refresh without locking across UI or network. The worker drops
/// stale responses and republishes the menu and the live island snapshot.
pub fn request_refresh(app: &AppHandle) {
    let state = app.state::<AppState>();
    let env = AppEnvironment { app, state: &state };
    match begin_refresh(&env) {
        // Already refreshed inside the seam.
        RefreshAction::Clear => {}
        RefreshAction::Start(ticket) => {
            let app = app.clone();
            thread::spawn(move || fetch_loop(&app, ticket));
        }
        RefreshAction::Ignore => {}
    }
}

fn fetch_loop(app: &AppHandle, mut ticket: u64) {
    while let Some(next_ticket) = fetch_once(app, ticket) {
        ticket = next_ticket;
    }
}

/// One fetch under its generation ticket. Returns the queued follow-up ticket,
/// if a refresh was asked mid-flight, so post-event state is never lost.
fn fetch_once(app: &AppHandle, ticket: u64) -> Option<u64> {
    let state = app.state::<AppState>();
    fetch_once_with(&AppEnvironment { app, state: &state }, ticket)
}

fn fetch_once_with<E: DailyEnvironment>(env: &E, ticket: u64) -> Option<u64> {
    let before_origin = env.origin();
    // One captured session: no second read that could race a sign-out into
    // a panic.
    let Some(before_session) = env.session() else {
        let again = env.with_cache(|cache| {
            cache.clear_if_ticket(ticket);
            cache.finish();
            cache.take_queued()
        });
        env.publish();
        env.refresh_island();
        return again;
    };
    let before_day = env.today();
    let fetched = env.fetch(&before_session);
    let usable = env.availability().usable();
    let after_origin = env.origin();
    let after_session = env.session();
    let after_day = env.today();
    let again = env.with_cache(|cache| {
        match fetched {
            Ok(words) if usable => {
                if !cache.accept(
                    ticket,
                    &before_origin,
                    &before_session.token,
                    &before_session.cookie_name,
                    &before_day,
                    &after_origin,
                    after_session.as_ref().map(|session| session.token.as_str()),
                    after_session.as_ref().map(|session| session.cookie_name.as_str()),
                    &after_day,
                    words,
                ) {
                    cache.clear_if_ticket(ticket);
                }
            }
            _ => {
                cache.clear_if_ticket(ticket);
            }
        }
        cache.finish();
        cache.take_queued()
    });
    // Republish without recursion: publish reads the cache, it never asks
    // for another refresh.
    env.publish();
    env.refresh_island();
    again
}

/// Invalidate before publishing an unavailable account, including an engine
/// restart while an earlier request is still in flight.
pub fn clear_if_unavailable(app: &AppHandle) {
    let state = app.state::<AppState>();
    if !state.engine_ready.load(std::sync::atomic::Ordering::Acquire) || !lock(&state.account).signed_in {
        lock(&state.daily_words).clear_silent();
        crate::island::refresh_visible_snapshot(app);
    }
}

/// Starts the 60-second timer once; each tick asks for a refresh so day
/// rollover and transient same-day errors both recover.
pub fn start_day_timer(app: &AppHandle) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_secs(60));
            if app.try_state::<AppState>().is_none() {
                return;
            }
            request_refresh(&app);
        }
    });
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};

    use super::*;

    fn word(text: &str, used: bool) -> CachedWord {
        CachedWord { text: text.into(), used_today: used }
    }

    fn test_session(origin: &str) -> Session {
        Session {
            server: url::Url::parse(origin).unwrap(),
            token: "token".into(),
            cookie_name: "glossy_session".into(),
            owned: true,
        }
    }

    type AfterFetch = Box<dyn Fn(&MockEnvironment)>;

    /// Mock runtime used by the real orchestration functions: availability,
    /// identity, clock, fetch answer and publication side effects are all
    /// controlled, and session reads are counted.
    struct MockEnvironment {
        availability: Cell<Availability>,
        origin: RefCell<String>,
        session: RefCell<Option<Session>>,
        session_reads: Cell<usize>,
        day: RefCell<String>,
        fetched: RefCell<Result<Vec<CachedWord>, ()>>,
        cache: RefCell<DailyCache>,
        publishes: Cell<usize>,
        island_refreshes: Cell<usize>,
        after_fetch: RefCell<Option<AfterFetch>>,
    }

    impl MockEnvironment {
        fn new(availability: Availability) -> Self {
            let origin = "http://127.0.0.1:1".to_owned();
            Self {
                availability: Cell::new(availability),
                origin: RefCell::new(origin.clone()),
                session: RefCell::new(Some(test_session(&origin))),
                session_reads: Cell::new(0),
                day: RefCell::new("2026-11-29".into()),
                fetched: RefCell::new(Ok(vec![word("fresh", false)])),
                cache: RefCell::new(seeded()),
                publishes: Cell::new(0),
                island_refreshes: Cell::new(0),
                after_fetch: RefCell::new(None),
            }
        }

        fn usable() -> Self {
            Self::new(Availability { engine_ready: true, signed_in: true })
        }
    }

    impl DailyEnvironment for MockEnvironment {
        fn availability(&self) -> Availability {
            self.availability.get()
        }

        fn origin(&self) -> String {
            self.origin.borrow().clone()
        }

        fn session(&self) -> Option<Session> {
            self.session_reads.set(self.session_reads.get() + 1);
            self.session.borrow().clone()
        }

        fn today(&self) -> String {
            self.day.borrow().clone()
        }

        fn fetch(&self, _session: &Session) -> Result<Vec<CachedWord>, ()> {
            let result = self.fetched.borrow().clone();
            if let Some(effect) = self.after_fetch.borrow().as_ref() {
                effect(self);
            }
            result
        }

        fn with_cache<R>(&self, f: impl FnOnce(&mut DailyCache) -> R) -> R {
            f(&mut self.cache.borrow_mut())
        }

        fn publish(&self) {
            self.publishes.set(self.publishes.get() + 1);
        }

        fn refresh_island(&self) {
            self.island_refreshes.set(self.island_refreshes.get() + 1);
        }
    }

    fn seeded() -> DailyCache {
        DailyCache {
            origin: Some("http://127.0.0.1:1".into()),
            token: Some("token".into()),
            cookie_name: Some("glossy_session".into()),
            day: Some("2026-11-29".into()),
            words: vec![word("delay", false)],
            in_flight: false,
            queued: false,
            generation: 0,
        }
    }

    #[test]
    fn the_day_follows_the_clock_of_this_computer() {
        // A zone belongs to the whole process, so each one gets its own.
        for (zone, day) in [
            ("America/Vancouver", "2026-12-25"),
            ("UTC", "2026-12-26"),
            ("Asia/Tokyo", "2026-12-26"),
            ("Pacific/Honolulu", "2026-12-25"),
        ] {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "daily_words::tests::prints_the_local_day", "--ignored", "--nocapture"])
                .env("TZ", zone)
                .output()
                .unwrap();
            let printed = String::from_utf8_lossy(&output.stdout).into_owned();
            assert!(printed.contains(&format!("day={day};")), "{zone}: {printed}");
        }
    }

    #[test]
    #[ignore = "run by the_day_follows_the_clock_of_this_computer in a zone of its own"]
    fn prints_the_local_day() {
        // 2026-12-26 01:30 UTC, still the evening of December 25 in Vancouver.
        println!("day={};", local_day(UNIX_EPOCH + Duration::from_secs(1_798_248_600)));
    }

    #[test]
    fn snapshot_needs_origin_session_and_day() {
        let cache = seeded();
        let good = cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29");
        assert_eq!(good, Some(vec![word("delay", false)]));
        assert!(cache.snapshot("http://127.0.0.1:2", "token", "glossy_session", "2026-11-29").is_none());
        assert!(cache.snapshot("http://127.0.0.1:1", "other", "glossy_session", "2026-11-29").is_none());
        assert!(cache.snapshot("http://127.0.0.1:1", "token", "glossy_session_3000", "2026-11-29").is_none());
        assert!(cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-30").is_none());
        let mut empty = seeded();
        empty.words.clear();
        assert!(empty.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29").is_none());
    }

    #[test]
    fn stale_identity_responses_are_dropped() {
        let mut cache = seeded();
        let ticket = cache.begin_or_queue().expect("idle starts a fetch");
        let words = vec![word("new", false)];
        assert!(!cache.accept(
            ticket,
            "o1",
            "t1",
            "c",
            "2026-11-29",
            "o2",
            Some("t1"),
            Some("c"),
            "2026-11-29",
            words.clone()
        ));
        assert!(!cache.accept(
            ticket,
            "o1",
            "t1",
            "c",
            "2026-11-29",
            "o1",
            Some("t2"),
            Some("c"),
            "2026-11-29",
            words.clone()
        ));
        assert!(!cache.accept(
            ticket,
            "o1",
            "t1",
            "c",
            "2026-11-29",
            "o1",
            Some("t1"),
            Some("other"),
            "2026-11-29",
            words.clone()
        ));
        assert!(!cache.accept(
            ticket,
            "o1",
            "t1",
            "c",
            "2026-11-29",
            "o1",
            Some("t1"),
            Some("c"),
            "2026-11-30",
            words.clone()
        ));
        assert!(!cache.accept(ticket, "o1", "t1", "c", "2026-11-29", "o1", None, None, "2026-11-29", words.clone()));
        assert_eq!(cache.snapshot("o1", "t1", "c", "2026-11-29"), None);
        assert!(cache.accept(ticket, "o1", "t1", "c", "2026-11-29", "o1", Some("t1"), Some("c"), "2026-11-29", words));
        assert!(cache.snapshot("o1", "t1", "c", "2026-11-29").is_some());
    }

    #[test]
    fn old_generation_tickets_cannot_write_or_clear() {
        let mut cache = seeded();
        let first = cache.begin_or_queue().expect("idle starts a fetch");
        cache.finish();
        let second = cache.take_queued().or_else(|| cache.begin_or_queue()).expect("follow-up ticket");
        assert_ne!(first, second);
        // The late first response is rejected even with matching identity.
        assert!(!cache.accept(
            first,
            "http://127.0.0.1:1",
            "token",
            "glossy_session",
            "2026-11-29",
            "http://127.0.0.1:1",
            Some("token"),
            Some("glossy_session"),
            "2026-11-29",
            vec![word("late", false)],
        ));
        // Its error path cannot wipe the newer fetch either.
        cache.clear_if_ticket(first);
        assert_eq!(
            cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29"),
            Some(vec![word("delay", false)])
        );
        assert!(cache.accept(
            second,
            "http://127.0.0.1:1",
            "token",
            "glossy_session",
            "2026-11-29",
            "http://127.0.0.1:1",
            Some("token"),
            Some("glossy_session"),
            "2026-11-29",
            vec![word("fresh", true)],
        ));
    }

    #[test]
    fn losing_availability_invalidates_an_in_flight_response() {
        let mut cache = seeded();
        let ticket = cache.begin_or_queue().unwrap();
        cache.clear_silent();
        assert!(cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29").is_none());
        assert!(!cache.accept(
            ticket,
            "http://127.0.0.1:1",
            "token",
            "glossy_session",
            "2026-11-29",
            "http://127.0.0.1:1",
            Some("token"),
            Some("glossy_session"),
            "2026-11-29",
            vec![word("late", false)],
        ));
        // A request during the old flight still gets one fresh follow-up.
        assert!(cache.begin_or_queue().is_none());
        cache.finish();
        let next = cache.take_queued().unwrap();
        assert!(cache.accept(
            next,
            "http://127.0.0.1:1",
            "token",
            "glossy_session",
            "2026-11-29",
            "http://127.0.0.1:1",
            Some("token"),
            Some("glossy_session"),
            "2026-11-29",
            vec![word("delay", true)],
        ));
        assert_eq!(
            cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29"),
            Some(vec![word("delay", true)])
        );
    }

    #[test]
    fn forced_refresh_during_flight_queues_one_follow_up() {
        let mut cache = DailyCache::default();
        assert!(cache.begin_or_queue().is_some());
        assert!(cache.begin_or_queue().is_none());
        assert!(cache.begin_or_queue().is_none());
        assert!(cache.queued);
        cache.finish();
        let follow_up = cache.take_queued();
        assert!(follow_up.is_some());
        assert!(!cache.queued);
        cache.finish();
        assert!(cache.take_queued().is_none());
        assert!(cache.begin_or_queue().is_some());
    }

    #[test]
    fn error_clears_silently_and_recovers_on_next_day() {
        let mut cache = seeded();
        let ticket = cache.begin_or_queue().expect("idle starts a fetch");
        cache.clear_if_ticket(ticket);
        assert!(cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29").is_none());
        cache.finish();
        let next = cache.begin_or_queue().expect("retry after error");
        assert!(cache.accept(
            next,
            "http://127.0.0.1:1",
            "token",
            "glossy_session",
            "2026-11-30",
            "http://127.0.0.1:1",
            Some("token"),
            Some("glossy_session"),
            "2026-11-30",
            vec![word("delay", false)],
        ));
    }

    #[test]
    fn menu_rows_leave_the_used_mark_to_the_native_check_column() {
        assert_eq!(menu_row_text(&word("delay", true)), "delay");
        assert_eq!(menu_row_text(&word("receive", false)), "receive");
        assert_eq!(menu_row_text(&word("  spaced   out  ", false)), "spaced out");
        let long = "w".repeat(130);
        let row = menu_row_text(&word(&long, false));
        assert!(row.ends_with('…'));
        assert_eq!(row.chars().count(), 121);

        let used = menu_word(&word("delay", true));
        assert_eq!(used, MenuWord { text: "delay".into(), checked: true });
        let fresh = menu_word(&word("receive", false));
        assert_eq!(fresh, MenuWord { text: "receive".into(), checked: false });
    }

    #[test]
    fn content_gate_compares_rendered_labels_not_raw_text() {
        let raw = |text: &str| crate::island::TodayWord { text: text.into(), used_today: false };
        assert_eq!(visible_word_rows(&[raw("delay")]), vec![("delay".to_owned(), false)]);
        // Whitespace that renders identically must compare equal downstream.
        assert_eq!(visible_word_rows(&[raw("  spaced   out  ")]), visible_word_rows(&[raw("spaced out")]));
    }

    #[test]
    fn refresh_plan_uses_mock_runtime_availability() {
        let mut cache = seeded();
        let signed_out = Availability { engine_ready: true, signed_in: false };
        assert_eq!(plan_refresh(signed_out, &mut cache), RefreshAction::Clear);
        assert!(cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29").is_none());

        let mut cache = seeded();
        let engine_down = Availability { engine_ready: false, signed_in: true };
        assert_eq!(plan_refresh(engine_down, &mut cache), RefreshAction::Clear);
        assert!(cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29").is_none());

        let mut cache = DailyCache::default();
        let usable = Availability { engine_ready: true, signed_in: true };
        assert!(matches!(plan_refresh(usable, &mut cache), RefreshAction::Start(_)));
        // A second refresh during the same flight queues one follow-up only.
        assert_eq!(plan_refresh(usable, &mut cache), RefreshAction::Ignore);
        assert!(cache.queued);
    }

    #[test]
    fn visible_words_uses_the_supplied_snapshot_only_when_usable() {
        let cached = Some(vec![word("delay", true), word("receive", false)]);
        assert_eq!(
            visible_words(Availability { engine_ready: true, signed_in: true }, cached.clone()),
            cached.as_ref().cloned().unwrap_or_default()
        );
        assert_eq!(visible_words(Availability { engine_ready: false, signed_in: true }, cached.clone()), Vec::new());
        assert_eq!(visible_words(Availability { engine_ready: true, signed_in: false }, cached), Vec::new());
        assert_eq!(visible_words(Availability { engine_ready: true, signed_in: true }, None), Vec::new());
    }

    #[test]
    fn snapshot_orchestration_checks_availability_identity_and_day() {
        let env = MockEnvironment::usable();
        assert_eq!(snapshot_with(&env), vec![word("delay", false)]);
        assert_eq!(env.session_reads.get(), 1);

        // No session lookup at all while the account or engine is unusable.
        let signed_out = MockEnvironment::new(Availability { engine_ready: true, signed_in: false });
        assert!(snapshot_with(&signed_out).is_empty());
        assert_eq!(signed_out.session_reads.get(), 0);
        let engine_down = MockEnvironment::new(Availability { engine_ready: false, signed_in: true });
        assert!(snapshot_with(&engine_down).is_empty());
        assert_eq!(engine_down.session_reads.get(), 0);

        // The cache itself is fenced by origin, token, cookie name and day.
        let other_origin = MockEnvironment::usable();
        *other_origin.origin.borrow_mut() = "http://127.0.0.1:2".into();
        assert!(snapshot_with(&other_origin).is_empty());
        let other_token = MockEnvironment::usable();
        other_token.session.borrow_mut().as_mut().unwrap().token = "other".into();
        assert!(snapshot_with(&other_token).is_empty());
        let other_cookie = MockEnvironment::usable();
        other_cookie.session.borrow_mut().as_mut().unwrap().cookie_name = "glossy_session_3000".into();
        assert!(snapshot_with(&other_cookie).is_empty());
        let other_day = MockEnvironment::usable();
        *other_day.day.borrow_mut() = "2026-11-30".into();
        assert!(snapshot_with(&other_day).is_empty());

        let no_session = MockEnvironment::usable();
        *no_session.session.borrow_mut() = None;
        assert!(snapshot_with(&no_session).is_empty());
        assert_eq!(no_session.session_reads.get(), 1);
    }

    #[test]
    fn request_and_fetch_orchestration_publishes_after_a_successful_fetch() {
        let env = MockEnvironment::usable();
        let RefreshAction::Start(ticket) = begin_refresh(&env) else { panic!("idle fetch must start") };
        assert_eq!(begin_refresh(&env), RefreshAction::Ignore);
        let follow_up = fetch_once_with(&env, ticket);
        assert!(follow_up.is_some(), "a refresh asked mid-flight is kept");
        assert_eq!(env.publishes.get(), 1);
        assert_eq!(env.island_refreshes.get(), 1);
        assert_eq!(
            env.cache.borrow().snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29"),
            Some(vec![word("fresh", false)])
        );
    }

    #[test]
    fn request_and_fetch_orchestration_clears_without_a_usable_account() {
        let env = MockEnvironment::new(Availability { engine_ready: true, signed_in: false });
        assert_eq!(begin_refresh(&env), RefreshAction::Clear);
        assert_eq!(env.publishes.get(), 0);
        assert_eq!(env.island_refreshes.get(), 1);
        assert_eq!(env.session_reads.get(), 0);
        assert!(env.cache.borrow().snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29").is_none());
    }

    #[test]
    fn fetch_orchestration_publishes_but_rejects_a_lost_session_or_failed_fetch() {
        let lost = MockEnvironment::usable();
        let RefreshAction::Start(ticket) = begin_refresh(&lost) else { panic!("idle fetch must start") };
        *lost.session.borrow_mut() = None;
        assert!(fetch_once_with(&lost, ticket).is_none());
        assert_eq!(lost.publishes.get(), 1);
        assert_eq!(lost.island_refreshes.get(), 1);

        let failed = MockEnvironment::usable();
        let RefreshAction::Start(ticket) = begin_refresh(&failed) else { panic!("idle fetch must start") };
        *failed.fetched.borrow_mut() = Err(());
        assert!(fetch_once_with(&failed, ticket).is_none());
        assert_eq!(failed.publishes.get(), 1);
        assert!(
            failed.cache.borrow().snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29").is_none()
        );

        // Availability revoked while the HTTP answer is in flight: the words
        // are dropped even though the fetch itself succeeded.
        let revoked = MockEnvironment::usable();
        let RefreshAction::Start(ticket) = begin_refresh(&revoked) else { panic!("idle fetch must start") };
        *revoked.after_fetch.borrow_mut() = Some(Box::new(|env: &MockEnvironment| {
            env.availability.set(Availability { engine_ready: true, signed_in: false });
        }));
        assert!(fetch_once_with(&revoked, ticket).is_none());
        assert_eq!(revoked.publishes.get(), 1);
        assert!(
            revoked.cache.borrow().snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29").is_none()
        );
    }
}
