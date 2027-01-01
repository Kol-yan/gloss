//! Checking as the learner types in another app.
//!
//! A reader thread follows the focused text field of the frontmost
//! application through Accessibility events: a focus change re-arms the
//! watcher, a value change starts a short debounce, and once typing pauses
//! Harper checks the text locally. Each app is probed once per version for
//! whether it reports usable text positions (level A, B or C). On level A the
//! marks are underlined in a click-through overlay window; on every readable
//! level a small badge near the field shows how many fixes are waiting, and
//! the settings webview prepares the local and model check results.
//!
//! The state machines below are free of AppKit so they can be tested: the
//! macOS module feeds them notifications and timers and performs the side
//! effects.

pub mod accept;
pub mod after_edit;
pub mod ai_schedule;
pub mod badge_anchor;
pub mod cardview;
#[cfg(target_os = "macos")]
pub mod check_projection;
pub mod compact_policy;
pub mod follow;
#[cfg(all(target_os = "macos", debug_assertions))]
pub mod harness;
pub mod hover;
pub mod lines;
pub mod place;
pub mod positions;
pub mod probe;
#[cfg(target_os = "macos")]
pub mod runtime;
pub mod text_runs;
#[cfg(test)]
mod text_safety_tests;
pub mod underlines;
pub mod write_back;

use std::time::{Duration, Instant};

/// Typing pauses this long before the text is checked locally. The check is
/// instant and offline, so the underlines follow typing closely.
pub const DEBOUNCE: Duration = Duration::from_millis(220);
/// Longer text is not checked automatically: up to 20 000 characters are
/// read and marked; beyond that only the part on screen is read, which stays
/// under this limit.
pub const MAX_CHARS: usize = 20_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Field {
    /// The field's text at the last read.
    pub value: String,
    /// Text the last finished check was about; a check repeats only after
    /// the text changed again.
    pub checked: Option<String>,
    /// Fixes found for `checked`.
    pub fixes: usize,
    /// Registered accessibility handle of the field element.
    pub token: u64,
    /// The badge has the keyboard focus (its click is being handled).
    pub badge_focused: bool,
    /// Whether the field can be edited. Text that is only read is never
    /// checked (owner question Q3, proposed answer a).
    pub editable: bool,
}

impl Field {
    pub fn new(value: String, token: u64) -> Self {
        Self { value, checked: None, fixes: 0, token, badge_focused: false, editable: true }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// The field changed; call `due()` after this debounce.
    Arm(Duration),
    /// Run the offline rule checker for the current field.
    CheckLocally,
    /// No count to show (field gone, empty, too long, edited or no fixes).
    /// The reader decides between the ring, the calm badge and none.
    HideBadge,
    /// Show the badge with this many fixes and this field token.
    ShowBadge { fixes: usize, token: u64 },
    /// Proofread these changed sentences with the model (panel path).
    #[cfg(test)]
    CheckModel { token: u64, sentences: Vec<ai_schedule::Sentence> },
}

#[derive(Debug, Default)]
pub struct Watcher {
    pub field: Option<Field>,
    due_at: Option<Instant>,
}

impl Watcher {
    /// Focus moved to `value`, or to no text field (`None`).
    pub fn focus(&mut self, field: Option<(String, u64)>, now: Instant) -> Vec<Action> {
        self.focus_editable(field, true, now)
    }

    pub fn focus_editable(&mut self, field: Option<(String, u64)>, editable: bool, now: Instant) -> Vec<Action> {
        self.due_at = None;
        let mut actions = vec![Action::HideBadge];
        match field {
            Some((value, token)) => {
                // Focus that lands on the same text is not a new check (an app
                // re-posted the notification); new text counts only after the
                // learner changed it, which `typed` reports.
                let same = self.field.as_ref().is_some_and(|field| field.token == token && field.value == value);
                self.field = Some(Field { editable, ..Field::new(value, token) });
                if !same && self.worth_checking() {
                    self.due_at = Some(now + DEBOUNCE);
                    actions.push(Action::Arm(DEBOUNCE));
                }
            }
            None => self.field = None,
        }
        actions
    }

    /// The field's value changed to `value`.
    pub fn typed(&mut self, value: String, now: Instant) -> Vec<Action> {
        let Some(field) = self.field.as_mut() else { return Vec::new() };
        if field.value == value {
            return Vec::new();
        }
        field.value = value;
        // Returning to earlier text still needs a fresh projection: any
        // marks invalidated by the intervening edit were already retired.
        field.checked = None;
        // A new edit makes the previous result stale; the badge goes away
        // until the next check answers.
        field.fixes = 0;
        if !self.worth_checking() {
            self.due_at = None;
            return vec![Action::HideBadge];
        }
        self.due_at = Some(now + DEBOUNCE);
        vec![Action::HideBadge, Action::Arm(DEBOUNCE)]
    }

    fn worth_checking(&self) -> bool {
        self.field.as_ref().is_some_and(|field| {
            !field.value.trim().is_empty()
                && field.value.chars().count() <= MAX_CHARS
                && field.editable
                && field.checked.as_deref() != Some(field.value.as_str())
        })
    }

    /// When the pending check is due, if one is armed.
    pub fn due_at(&self) -> Option<Instant> {
        self.due_at
    }

    /// True once the debounce has passed with nothing newer.
    pub fn due(&self, now: Instant) -> bool {
        self.due_at.is_some_and(|due| now >= due)
    }

    /// Leave the due check pending while a gloss window has the keyboard.
    pub fn postpone(&mut self, at: Instant) {
        if self.due_at.is_some() {
            self.due_at = Some(at);
        }
    }

    /// The debounce is over: starts a check for the current text.
    pub fn take_due(&mut self, now: Instant) -> Option<Action> {
        if !self.due(now) {
            return None;
        }
        self.due_at = None;
        let field = self.field.as_mut()?;
        field.checked = Some(field.value.clone());
        let _ = now;
        Some(Action::CheckLocally)
    }

    /// A check answered for the text `value` it was asked about. Late answers
    /// for older text are dropped.
    pub fn answered(&mut self, value: &str, fixes: usize) -> Vec<Action> {
        let Some(field) = self.field.as_mut() else { return Vec::new() };
        if field.value != value {
            return Vec::new();
        }
        field.checked = Some(value.to_owned());
        field.fixes = fixes;
        if fixes == 0 { vec![Action::HideBadge] } else { vec![Action::ShowBadge { fixes, token: field.token }] }
    }

    /// Test hook: the field's text is `text` although the app did not report
    /// a change; arms the same debounce a keystroke does.
    #[doc(hidden)]
    pub fn focused_for_test(&mut self, text: &str, field: &crate::platform::TextField, now: Instant) -> Vec<Action> {
        let mut actions = self.focus_editable(Some((text.to_owned(), field.token)), field.editable, now);
        if let Some(current) = self.field.as_mut() {
            current.value = text.to_owned();
        }
        if (actions.is_empty() || !actions.contains(&Action::Arm(DEBOUNCE))) && self.worth_checking() {
            self.due_at = Some(now + DEBOUNCE);
            actions.push(Action::Arm(DEBOUNCE));
        }
        actions
    }

    /// Whether the watcher's field is the element `token`.
    pub fn shows(&self, token: u64) -> bool {
        self.field.as_ref().is_some_and(|field| field.token == token)
    }

    /// What the badge says: the number of fixes, nothing else.
    #[cfg(test)]
    pub fn badge_text(&self) -> Option<String> {
        self.field.as_ref().filter(|field| field.fixes > 0).map(|field| field.fixes.to_string())
    }
}

/// Defers the request closure until a panel has actually been opened.
pub fn request_ai_if_panel_opened<T>(panel_opened: bool, request: impl FnOnce() -> T) -> Option<T> {
    panel_opened.then(request)
}

/// Keeps Accessibility from reading a field where checks stay off: a program
/// the person switched off or a one-hour snooze. Browsers always reach the
/// reader: extension ownership is decided by the marker, never by the app
/// name. System security surfaces (the lock screen, the password and
/// authorization prompts) are skipped here too, as defense in depth behind
/// the native gate.
pub fn read_if_enabled<T>(name: &str, settings: &crate::settings::Settings, read: impl FnOnce() -> T) -> Option<T> {
    if crate::platform::privacy_gate::denies_process_name(name) {
        return None;
    }
    if crate::settings::checking_suppressed(name, settings) { None } else { Some(read()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_checks_stay_local_until_the_panel_is_opened() {
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let closed = request_ai_if_panel_opened(false, || calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        assert_eq!(closed, None);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
        let opened = request_ai_if_panel_opened(true, || calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
        assert_eq!(opened, Some(0));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn switched_off_program_is_skipped_before_the_field_is_read() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let called = AtomicBool::new(false);
        let mut settings =
            crate::settings::Settings { disabled_programs: vec!["TextEdit".into()], ..Default::default() };
        let field = read_if_enabled("TextEdit", &settings, || {
            called.store(true, Ordering::SeqCst);
            "field"
        });
        assert_eq!(field, None);
        assert!(!called.load(Ordering::SeqCst));
        // Browsers reach the reader by default: extension ownership is
        // decided by the marker, so Chrome without the extension (and Dia
        // with the switch off) still gets checked.
        for browser in ["Google Chrome", "Dia", "Arc", "Brave Browser", "Microsoft Edge"] {
            let field = read_if_enabled(browser, &crate::settings::Settings::default(), || "field");
            assert_eq!(field, Some("field"), "{browser}");
        }
        assert!(crate::settings::is_extension_browser("Google Chrome"));
        // An explicit Block list row still switches a browser off.
        settings.disabled_programs = vec!["Google Chrome".into()];
        let field = read_if_enabled("Google Chrome", &settings, || "field");
        assert_eq!(field, None);
    }

    #[test]
    fn system_security_programs_are_skipped_before_the_field_is_read() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let settings = crate::settings::Settings::default();
        for name in [
            "loginwindow",
            "SecurityAgent",
            "SecurityAgentHelper",
            "SecurityAgentHelper-arm64",
            "SecurityAgentHelper-x86_64",
            "coreautha",
            "AuthorizationPromptService",
        ] {
            let reads = AtomicUsize::new(0);
            let field = read_if_enabled(name, &settings, || {
                reads.fetch_add(1, Ordering::SeqCst);
                "field"
            });
            assert_eq!(field, None, "{name}");
            assert_eq!(reads.load(Ordering::SeqCst), 0, "{name} called the reader");
        }
    }

    #[test]
    fn identical_text_in_another_field_still_needs_its_own_result() {
        let mut watcher = Watcher::default();
        let now = Instant::now();
        watcher.focus(Some(("He go.".into(), 7)), now);
        watcher.take_due(now + DEBOUNCE);
        watcher.answered("He go.", 1);
        assert_eq!(
            watcher.focus(Some(("He go.".into(), 8)), now + DEBOUNCE),
            vec![Action::HideBadge, Action::Arm(DEBOUNCE)]
        );
    }

    #[test]
    fn waits_for_a_pause_in_typing() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        assert_eq!(watcher.focus(Some(("He go".into(), 7)), t0), vec![Action::HideBadge, Action::Arm(DEBOUNCE)]);
        assert!(!watcher.due(t0 + Duration::from_millis(200)));
        assert_eq!(watcher.due_at(), Some(t0 + DEBOUNCE));
        // Each keystroke restarts the wait.
        let _ = watcher.typed("He go home".into(), t0 + Duration::from_millis(300));
        let restarted = t0 + Duration::from_millis(300) + DEBOUNCE;
        assert!(!watcher.due(restarted - Duration::from_millis(1)));
        assert!(watcher.due(restarted));
        assert_eq!(watcher.take_due(restarted), Some(Action::CheckLocally));
        assert_eq!(watcher.take_due(t0 + Duration::from_millis(700)), None, "one check per pause");
        assert_eq!(watcher.due_at(), None, "nothing scheduled after the check");
    }

    #[test]
    fn the_badge_shows_fixes_and_hides_for_a_clean_text_or_new_typing() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        watcher.focus(Some(("He go".into(), 7)), t0);
        watcher.take_due(t0 + DEBOUNCE);
        assert_eq!(
            watcher.answered("He go", 2),
            vec![Action::ShowBadge { fixes: 2, token: 7 }],
            "two fixes show a badge"
        );
        assert_eq!(watcher.badge_text().as_deref(), Some("2"));
        assert_eq!(watcher.answered("He go", 0), vec![Action::HideBadge]);
        assert_eq!(watcher.badge_text(), None);
        // Typing hides the old badge and arms a new check.
        let actions = watcher.typed("He go home".into(), t0 + Duration::from_secs(3));
        assert_eq!(actions, vec![Action::HideBadge, Action::Arm(DEBOUNCE)]);
    }

    #[test]
    fn a_late_answer_for_older_text_is_dropped() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        watcher.focus(Some(("old".into(), 1)), t0);
        watcher.typed("new".into(), t0 + Duration::from_millis(10));
        assert!(watcher.answered("old", 3).is_empty());
    }

    #[test]
    fn empty_long_and_unchanged_texts_are_not_checked() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        assert_eq!(watcher.focus(Some(("   ".into(), 1)), t0), vec![Action::HideBadge]);
        assert!(watcher.take_due(t0 + DEBOUNCE).is_none());
        let long = "a".repeat(MAX_CHARS + 1);
        watcher.focus(Some((long, 2)), t0);
        assert!(watcher.take_due(t0 + DEBOUNCE).is_none());
        // A finished check does not repeat while the text stays the same.
        watcher.focus(Some(("He go".into(), 3)), t0);
        watcher.take_due(t0 + DEBOUNCE);
        watcher.answered("He go", 1);
        watcher.focus(Some(("He go".into(), 3)), t0 + Duration::from_secs(5));
        assert!(watcher.take_due(t0 + Duration::from_secs(9)).is_none(), "same text, no second check");
    }

    #[test]
    fn the_badge_only_shows_for_the_field_with_fixes() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        watcher.focus(Some(("He go".into(), 1)), t0);
        assert!(watcher.shows(1) && !watcher.shows(2));
        assert_eq!(watcher.badge_text(), None);
        watcher.answered("He go", 1);
        assert_eq!(watcher.badge_text().as_deref(), Some("1"));
    }
}
