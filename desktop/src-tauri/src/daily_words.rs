//! Words of the day for the tray menu and the dictation island.
//!
//! One bounded in-memory cache, fenced by session identity, server origin and
//! the UTC day. A single background worker performs the HTTP fetch; a refresh
//! asked while a fetch is in flight queues one follow-up instead of starting
//! overlapping network work. Stale responses (a session, origin or day change
//! in between) are dropped. Without an account, a ready engine or on error the
//! cache is cleared silently: the menu section and the island line disappear.

use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

use crate::api::TodayWordFull;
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
    /// A snapshot is usable only for the same origin, session and UTC day.
    /// `None` also covers the empty cache, so the menu and island stay quiet.
    fn snapshot(
        &self,
        origin: &str,
        token: &str,
        cookie_name: &str,
        today: &str,
    ) -> Option<Vec<CachedWord>> {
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
/// to the contract limit is kept, longer text gets an explicit ellipsis.
pub fn menu_row_text(word: &CachedWord) -> String {
    const LIMIT: usize = 120;
    let collapsed: String = word.text.split_whitespace().collect::<Vec<_>>().join(" ");
    let truncated: String = collapsed.chars().take(LIMIT).collect();
    let text = if collapsed.chars().count() > LIMIT { format!("{truncated}…") } else { truncated };
    if word.used_today { format!("✓ {text}") } else { text }
}

pub fn utc_today() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    crate::writing::utc_day_string((secs / 86_400) as i64)
}

/// UI snapshots are gated on a usable account first (no credential reads on
/// the 50 Hz island path), then on the stored session identity.
fn snapshot_for(app: &AppHandle) -> Vec<CachedWord> {
    let state = app.state::<AppState>();
    if !state.engine_ready.load(std::sync::atomic::Ordering::Acquire) {
        return Vec::new();
    }
    if !lock(&state.account).signed_in {
        return Vec::new();
    }
    let Some(session) = state.session() else {
        return Vec::new();
    };
    let origin = state.origin();
    let today = utc_today();
    lock(&state.daily_words)
        .snapshot(&origin, &session.token, &session.cookie_name, &today)
        .unwrap_or_default()
}

/// Latest cache injected into a fresh publish/view without reopening or
/// repositioning the island.
pub fn inject_today_words(words: Vec<CachedWord>) -> Vec<crate::island::TodayWord> {
    words.into_iter().take(3).map(|word| crate::island::TodayWord {
        text: word.text,
        used_today: word.used_today,
    }).collect()
}

pub fn current_snapshot(app: &AppHandle) -> Vec<crate::island::TodayWord> {
    inject_today_words(snapshot_for(app))
}

/// Asks for a refresh without locking across UI or network. The worker drops
/// stale responses and republishes the menu and the live island snapshot.
pub fn request_refresh(app: &AppHandle) {
    let state = app.state::<AppState>();
    if !state.engine_ready.load(std::sync::atomic::Ordering::Acquire) || !lock(&state.account).signed_in {
        lock(&state.daily_words).clear_silent();
        crate::island::refresh_visible_snapshot(app);
        return;
    }
    let Some(ticket) = lock(&state.daily_words).begin_or_queue() else { return };
    let app = app.clone();
    thread::spawn(move || fetch_loop(&app, ticket));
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
    let before_origin = state.origin();
    // One captured session: no second read that could race a sign-out into
    // a panic.
    let Some(before_session) = state.session() else {
        let mut cache = lock(&state.daily_words);
        cache.clear_if_ticket(ticket);
        cache.finish();
        let again = cache.take_queued();
        drop(cache);
        crate::state::publish(app);
        crate::island::refresh_visible_snapshot(app);
        return again;
    };
    let before_day = utc_today();
    let fetched = tauri::async_runtime::block_on(state.client.words_today(&before_session));
    let state = app.state::<AppState>();
    let usable = state.engine_ready.load(std::sync::atomic::Ordering::Acquire)
        && lock(&state.account).signed_in;
    let after_origin = state.origin();
    let after_session = state.session();
    let after_day = utc_today();
    let mut cache = lock(&state.daily_words);
    match fetched {
        Ok(response) if usable && response.day == before_day => {
            let words: Vec<CachedWord> =
                response.words.iter().take(3).map(TodayWordFull::to_cached).collect();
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
    let again = cache.take_queued();
    drop(cache);
    // Republish without recursion: publish reads the cache, it never asks
    // for another refresh.
    crate::state::publish(app);
    crate::island::refresh_visible_snapshot(app);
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
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(60));
        if app.try_state::<AppState>().is_none() {
            return;
        }
        request_refresh(&app);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &str, used: bool) -> CachedWord {
        CachedWord { text: text.into(), used_today: used }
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
        assert!(!cache.accept(ticket, "o1", "t1", "c", "2026-11-29", "o2", Some("t1"), Some("c"), "2026-11-29", words.clone()));
        assert!(!cache.accept(ticket, "o1", "t1", "c", "2026-11-29", "o1", Some("t2"), Some("c"), "2026-11-29", words.clone()));
        assert!(!cache.accept(ticket, "o1", "t1", "c", "2026-11-29", "o1", Some("t1"), Some("other"), "2026-11-29", words.clone()));
        assert!(!cache.accept(ticket, "o1", "t1", "c", "2026-11-29", "o1", Some("t1"), Some("c"), "2026-11-30", words.clone()));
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
            first, "http://127.0.0.1:1", "token", "glossy_session", "2026-11-29",
            "http://127.0.0.1:1", Some("token"), Some("glossy_session"), "2026-11-29",
            vec![word("late", false)],
        ));
        // Its error path cannot wipe the newer fetch either.
        cache.clear_if_ticket(first);
        assert_eq!(cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29"),
            Some(vec![word("delay", false)]));
        assert!(cache.accept(
            second, "http://127.0.0.1:1", "token", "glossy_session", "2026-11-29",
            "http://127.0.0.1:1", Some("token"), Some("glossy_session"), "2026-11-29",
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
            ticket, "http://127.0.0.1:1", "token", "glossy_session", "2026-11-29",
            "http://127.0.0.1:1", Some("token"), Some("glossy_session"), "2026-11-29",
            vec![word("late", false)],
        ));
        // A request during the old flight still gets one fresh follow-up.
        assert!(cache.begin_or_queue().is_none());
        cache.finish();
        let next = cache.take_queued().unwrap();
        assert!(cache.accept(
            next, "http://127.0.0.1:1", "token", "glossy_session", "2026-11-29",
            "http://127.0.0.1:1", Some("token"), Some("glossy_session"), "2026-11-29",
            vec![word("delay", true)],
        ));
        assert_eq!(cache.snapshot("http://127.0.0.1:1", "token", "glossy_session", "2026-11-29"),
            Some(vec![word("delay", true)]));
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
            next, "http://127.0.0.1:1", "token", "glossy_session", "2026-11-30",
            "http://127.0.0.1:1", Some("token"), Some("glossy_session"), "2026-11-30",
            vec![word("delay", false)],
        ));
    }

    #[test]
    fn menu_rows_show_a_checkmark_and_keep_full_text() {
        assert_eq!(menu_row_text(&word("delay", true)), "✓ delay");
        assert_eq!(menu_row_text(&word("receive", false)), "receive");
        assert_eq!(menu_row_text(&word("  spaced   out  ", false)), "spaced out");
        let long = "w".repeat(130);
        let row = menu_row_text(&word(&long, false));
        assert!(row.ends_with('…'));
        assert_eq!(row.chars().count(), 121);
    }
}
