//! Generation-fenced state and explicit actions for the non-focusing dictation island.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::api::DictationWordUse;
use crate::platform::{AppPresentation, FocusedApp};
use crate::state::{AppState, lock};

pub const EVENT_NAME: &str = "dictation-island-state";
const MAX_APP_NAME_CHARS: usize = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IslandPhase {
    Starting,
    Recording,
    Processing,
    Copied,
    Error,
    Cancelled,
    Inserted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IslandMode {
    Stream,
    AfterStop,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandAnchor {
    pub app_pid: i32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayWord {
    pub text: String,
    pub used_today: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IslandState {
    pub recording_id: u64,
    pub phase: IslandPhase,
    pub text: String,
    pub level: f32,
    pub elapsed_ms: u64,
    pub max_duration_seconds: u64,
    pub app_name: String,
    pub app_icon: Option<String>,
    pub mode: IslandMode,
    pub anchor: Option<IslandAnchor>,
    /// The plain one-line note shown under the spoken text on error. The
    /// spoken words stay in `text` so nothing dictated is ever lost.
    #[serde(default)]
    pub error_detail: String,
    #[serde(default)]
    pub counted_words: Vec<DictationWordUse>,
    /// Words of the day for the recording hint. `None` (absent) keeps older
    /// frontends untouched; the webview reads `todayWords` optionally.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub today_words: Option<Vec<TodayWord>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PublishOutcome {
    accepted: bool,
}

#[derive(Default)]
struct IslandStore {
    highest_recording_id: u64,
    current: Option<IslandState>,
    terminal: bool,
    window_position_pending: bool,
    window_hide_pending: bool,
    positioned_for_anchor: bool,
    presentation_pid: Option<i32>,
    presentation_attempted: bool,
    presentation: AppPresentation,
}

impl IslandStore {
    fn prepare(&mut self, state: &IslandState) -> Option<Option<i32>> {
        let id = state.recording_id;
        if id == 0 || id < self.highest_recording_id || (id == self.highest_recording_id && self.terminal) {
            return None;
        }
        if self
            .current
            .as_ref()
            .is_some_and(|current| current.recording_id == id && phase_rank(state.phase) < phase_rank(current.phase))
        {
            return None;
        }
        if id > self.highest_recording_id {
            self.highest_recording_id = id;
            self.terminal = false;
            self.current = None;
            self.window_position_pending = false;
            self.window_hide_pending = true;
            self.positioned_for_anchor = false;
            self.presentation_pid = None;
            self.presentation_attempted = false;
            self.presentation = AppPresentation::default();
        }
        if self.presentation_pid.is_none()
            && let Some(anchor) = state.anchor
        {
            // Presentation is resolved at most once for this recording. The
            // target anchor is captured at take start and later snapshots may
            // omit or refine it without causing repeated AppKit image work.
            self.presentation_pid = Some(anchor.app_pid);
        }
        if !state.app_name.is_empty() && state.app_name != "Your app" {
            self.presentation.name = Some(state.app_name.clone());
        }
        if state.app_icon.is_some() {
            self.presentation.icon_png_data_url = state.app_icon.clone();
        }
        let Some(anchor) = state.anchor else {
            return Some(None);
        };
        if self.presentation.name.is_some() && self.presentation.icon_png_data_url.is_some() {
            self.presentation_attempted = true;
            return Some(None);
        }
        if self.presentation_attempted {
            return Some(None);
        }
        self.presentation_attempted = true;
        Some(Some(anchor.app_pid))
    }

    fn install_presentation(&mut self, recording_id: u64, app_pid: i32, next: AppPresentation) {
        if recording_id != self.highest_recording_id || self.presentation_pid != Some(app_pid) {
            return;
        }
        if self.presentation.name.is_none() {
            self.presentation.name = next.name;
        }
        if self.presentation.icon_png_data_url.is_none() {
            self.presentation.icon_png_data_url = next.icon_png_data_url;
        }
    }

    /// Updates the words hint on the current snapshot only, when it is still
    /// a blank recording or starting state. Newer text, phases and the
    /// recording fence are preserved: a stale blank snapshot can never erase
    /// the first transcript.
    fn refresh_words(&mut self, words: Option<Vec<TodayWord>>) -> bool {
        let Some(current) = self.current.as_mut() else { return false };
        if current.recording_id != self.highest_recording_id || self.terminal {
            return false;
        }
        if current.phase != IslandPhase::Recording && current.phase != IslandPhase::Starting {
            return false;
        }
        if !current.text.trim().is_empty() {
            return false;
        }
        current.today_words = words;
        true
    }

    fn publish(&mut self, mut state: IslandState) -> PublishOutcome {
        let id = state.recording_id;
        if id == 0 || id < self.highest_recording_id || (id == self.highest_recording_id && self.terminal) {
            return PublishOutcome { accepted: false };
        }
        if self
            .current
            .as_ref()
            .is_some_and(|current| current.recording_id == id && phase_rank(state.phase) < phase_rank(current.phase))
        {
            return PublishOutcome { accepted: false };
        }
        let new_recording = self.current.as_ref().is_none_or(|current| current.recording_id != id);
        if id > self.highest_recording_id {
            self.highest_recording_id = id;
            self.presentation_pid = None;
            self.presentation_attempted = false;
            self.presentation = AppPresentation::default();
        }
        if new_recording {
            self.positioned_for_anchor = state.anchor.is_some();
            self.window_position_pending = true;
            self.window_hide_pending = false;
        } else if state.anchor.is_some() && !self.positioned_for_anchor {
            // The initial Starting event may precede selection target capture.
            // Move once to the target display when its frame first appears.
            self.positioned_for_anchor = true;
            self.window_position_pending = true;
        }
        if let Some(anchor) = state.anchor
            && self.presentation_pid == Some(anchor.app_pid)
        {
            if state.app_name.is_empty() {
                state.app_name = self.presentation.name.clone().unwrap_or_default();
            }
            if state.app_icon.is_none() {
                state.app_icon = self.presentation.icon_png_data_url.clone();
            }
        }
        self.terminal = is_terminal(state.phase);
        self.current = Some(state);
        PublishOutcome { accepted: true }
    }

    fn view(&self) -> Option<IslandState> {
        self.current.clone()
    }

    fn can_copy(&self, recording_id: u64) -> Option<&str> {
        self.current
            .as_ref()
            .filter(|state| state.recording_id == recording_id && state.phase == IslandPhase::Copied)
            .map(|state| state.text.as_str())
    }

    fn invalidate(&mut self, recording_id: u64) -> bool {
        if recording_id == 0 || recording_id < self.highest_recording_id {
            return false;
        }
        if recording_id > self.highest_recording_id {
            self.highest_recording_id = recording_id;
            self.presentation_pid = None;
            self.presentation_attempted = false;
            self.presentation = AppPresentation::default();
        }
        if self.current.is_none() && self.terminal {
            self.window_position_pending = false;
            self.positioned_for_anchor = false;
            self.window_hide_pending = true;
            return true;
        }
        self.current = None;
        self.terminal = true;
        self.window_position_pending = false;
        self.window_hide_pending = true;
        self.positioned_for_anchor = false;
        true
    }
}

fn is_terminal(phase: IslandPhase) -> bool {
    matches!(phase, IslandPhase::Copied | IslandPhase::Error | IslandPhase::Cancelled | IslandPhase::Inserted)
}

fn phase_rank(phase: IslandPhase) -> u8 {
    match phase {
        IslandPhase::Starting => 0,
        IslandPhase::Recording => 1,
        IslandPhase::Processing => 2,
        IslandPhase::Copied | IslandPhase::Error | IslandPhase::Cancelled | IslandPhase::Inserted => 3,
    }
}

fn shared_store() -> &'static Mutex<IslandStore> {
    static STORE: OnceLock<Mutex<IslandStore>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(IslandStore::default()))
}

static UI_FLUSH_PENDING: AtomicBool = AtomicBool::new(false);

fn normalized(mut state: IslandState) -> IslandState {
    if !state.level.is_finite() {
        state.level = 0.0;
    }
    state.level = state.level.clamp(0.0, 1.0);
    if let Some(anchor) = state.anchor
        && (!anchor.x.is_finite()
            || !anchor.y.is_finite()
            || !anchor.width.is_finite()
            || !anchor.height.is_finite()
            || anchor.width <= 0.0
            || anchor.height <= 0.0)
    {
        state.anchor = None;
    }
    state.app_name = state.app_name.trim().chars().take(MAX_APP_NAME_CHARS).collect();
    state
}

/// Refreshes the visible snapshot with the latest words cache under a single
/// store lock, without reopening or repositioning the island window.
pub fn refresh_visible_snapshot(app: &AppHandle) {
    let words = crate::daily_words::current_snapshot(app);
    let words = if words.is_empty() { None } else { Some(words) };
    if !lock(shared_store()).refresh_words(words) {
        return;
    }
    schedule_flush(app);
}

/// Publishes to the island window only. Old recording ids and events after a
/// terminal result are rejected before reaching either the store or webview.
pub fn publish(app: &AppHandle, next: &IslandState) -> bool {
    let mut next = normalized(next.clone());
    let words = crate::daily_words::current_snapshot(app);
    next.today_words = if words.is_empty() { None } else { Some(words) };
    let lookup_pid = {
        let mut store = lock(shared_store());
        match store.prepare(&next) {
            None => return false,
            Some(lookup_pid) => lookup_pid,
        }
    };
    if let Some(app_pid) = lookup_pid {
        let presentation = app.state::<AppState>().platform.app_presentation(FocusedApp { pid: app_pid });
        lock(shared_store()).install_presentation(next.recording_id, app_pid, presentation);
    }

    let outcome = lock(shared_store()).publish(next.clone());
    if !outcome.accepted {
        return false;
    }
    schedule_flush(app);
    true
}

fn schedule_flush(app: &AppHandle) {
    if UI_FLUSH_PENDING.swap(true, Ordering::AcqRel) {
        return;
    }
    let scheduler = app.clone();
    let ui_app = app.clone();
    if scheduler
        .run_on_main_thread(move || {
            // Reset at callback entry. One more flush can be queued while this
            // callback is drawing or emitting, and it will read the latest state.
            UI_FLUSH_PENDING.store(false, Ordering::Release);
            let mut store = lock(shared_store());
            if let Some(snapshot) =
                store.current.clone().filter(|state| state.recording_id == store.highest_recording_id)
            {
                // The window is placed at most at the start of a take (and once
                // more if the target's display is learned late); the pill grows
                // inside it. The state goes out first so the page can size the
                // pill before the window appears.
                let place = std::mem::take(&mut store.window_position_pending);
                let anchor = snapshot.anchor;
                store.window_hide_pending = false;
                let _ = ui_app.emit_to("dictation", EVENT_NAME, snapshot);
                if place {
                    crate::windows::show_dictation_island(&ui_app, anchor.as_ref());
                }
            } else if store.window_hide_pending && store.terminal {
                crate::windows::hide_dictation_island(&ui_app);
                store.window_hide_pending = false;
            }
        })
        .is_err()
    {
        UI_FLUSH_PENDING.store(false, Ordering::Release);
    }
}

/// Returns the current generation to the island on window load/reload.
pub fn view(app: &AppHandle) -> Option<IslandState> {
    let mut snapshot = lock(shared_store()).view()?;
    let words = crate::daily_words::current_snapshot(app);
    snapshot.today_words = if words.is_empty() { None } else { Some(words) };
    Some(snapshot)
}

/// Explicitly copies the ready transcript without pasting or activating an app.
pub fn copy_text(app: &AppHandle, recording_id: u64) -> Result<(), String> {
    let text = {
        let store = lock(shared_store());
        store
            .can_copy(recording_id)
            .filter(|text| !text.trim().is_empty())
            .ok_or_else(|| "That dictation is no longer ready to copy.".to_string())?
            .to_owned()
    };
    let state = app.state::<AppState>();
    let mut clipboard = state.platform.clipboard().map_err(|_| "The clipboard is not available.".to_string())?;
    if clipboard.write_text(&text, false) { Ok(()) } else { Err("The clipboard is not available.".into()) }
}

/// Closes only the island for the matching generation. The high-water mark is
/// retained so a late callback cannot reopen a dismissed result.
pub fn dismiss(app: &AppHandle, recording_id: u64) -> bool {
    invalidate(app, recording_id)
}

/// Fences the matching generation before cancellation can race an initial or
/// queued publish, even when no island state has been displayed yet.
pub fn invalidate(app: &AppHandle, recording_id: u64) -> bool {
    let invalidated = lock(shared_store()).invalidate(recording_id);
    if invalidated {
        schedule_flush(app);
    }
    invalidated
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(id: u64, phase: IslandPhase, text: &str) -> IslandState {
        IslandState {
            recording_id: id,
            phase,
            text: text.into(),
            level: 0.0,
            elapsed_ms: 0,
            max_duration_seconds: 900,
            app_name: "Editor".into(),
            app_icon: None,
            mode: IslandMode::Stream,
            anchor: None,
            counted_words: Vec::new(),
            today_words: None,
            error_detail: String::new(),
        }
    }

    #[test]
    fn newer_recording_ids_replace_old_state_and_old_ids_are_ignored() {
        let mut store = IslandStore::default();
        assert!(store.publish(state(7, IslandPhase::Recording, "new words")).accepted);
        assert!(store.publish(state(8, IslandPhase::Starting, "")).accepted);
        assert!(!store.publish(state(7, IslandPhase::Copied, "old result")).accepted);
        assert_eq!(store.view().unwrap().recording_id, 8);
    }

    #[test]
    fn every_terminal_generation_rejects_late_events() {
        for terminal in [IslandPhase::Copied, IslandPhase::Cancelled, IslandPhase::Error, IslandPhase::Inserted] {
            let mut store = IslandStore::default();
            assert!(store.publish(state(3, IslandPhase::Processing, "partial")).accepted);
            assert!(store.publish(state(3, terminal, "final")).accepted);
            assert!(!store.publish(state(3, IslandPhase::Copied, "late")).accepted);
            assert_eq!(store.view().unwrap().phase, terminal);
        }
    }

    #[test]
    fn backward_phases_are_ignored_before_terminal_state() {
        let mut store = IslandStore::default();
        assert!(store.publish(state(2, IslandPhase::Recording, "words")).accepted);
        assert!(!store.publish(state(2, IslandPhase::Starting, "")).accepted);
        assert!(store.publish(state(2, IslandPhase::Processing, "words")).accepted);
        assert!(!store.publish(state(2, IslandPhase::Recording, "older partial")).accepted);
        assert_eq!(store.view().unwrap().phase, IslandPhase::Processing);
    }

    #[test]
    fn app_presentation_lookup_is_claimed_once_per_recording_even_without_an_icon() {
        let mut store = IslandStore::default();
        let mut first = state(6, IslandPhase::Starting, "");
        first.app_name.clear();
        first.anchor = Some(IslandAnchor { app_pid: 42, x: 1.0, y: 2.0, width: 30.0, height: 10.0 });
        assert_eq!(store.prepare(&first), Some(Some(42)));
        store.install_presentation(6, 42, AppPresentation { name: Some("Editor".into()), icon_png_data_url: None });

        let mut update = state(6, IslandPhase::Recording, "partial");
        update.app_name.clear();
        update.anchor = first.anchor;
        assert_eq!(store.prepare(&update), Some(None));
        assert_eq!(store.presentation.name.as_deref(), Some("Editor"));
        assert_eq!(store.presentation.icon_png_data_url, None);

        let mut changed_anchor = update;
        changed_anchor.anchor = Some(IslandAnchor { app_pid: 99, x: 1.0, y: 2.0, width: 30.0, height: 10.0 });
        assert_eq!(store.prepare(&changed_anchor), Some(None));
        assert_eq!(store.presentation_pid, Some(42));
        assert_eq!(store.prepare(&state(5, IslandPhase::Copied, "stale")), None);
    }

    #[test]
    fn first_anchor_repositions_an_already_started_generation_once() {
        let mut store = IslandStore::default();
        let first = store.publish(state(12, IslandPhase::Starting, ""));
        assert!(first.accepted);
        assert!(store.window_position_pending);

        // Model the first window placement, which uses the pointer fallback.
        store.window_position_pending = false;
        let mut anchored = state(12, IslandPhase::Recording, "partial");
        anchored.anchor = Some(IslandAnchor { app_pid: 75, x: 80.0, y: 120.0, width: 240.0, height: 28.0 });
        assert!(store.publish(anchored.clone()).accepted);
        assert!(store.window_position_pending);

        // The subsequent 50 Hz audio-level events must not reposition again.
        store.window_position_pending = false;
        anchored.level = 0.7;
        assert!(store.publish(anchored).accepted);
        assert!(!store.window_position_pending);
    }

    /// Models the main-thread flush: true when this publish placed the window.
    fn placed(store: &mut IslandStore) -> bool {
        std::mem::take(&mut store.window_position_pending)
    }

    #[test]
    fn the_window_is_placed_before_the_first_word_and_never_while_the_pill_grows() {
        let mut store = IslandStore::default();
        let anchor = Some(IslandAnchor { app_pid: 75, x: 80.0, y: 120.0, width: 240.0, height: 28.0 });
        let mut placements = 0;

        assert!(store.publish(state(40, IslandPhase::Starting, "")).accepted);
        placements += usize::from(placed(&mut store));
        let mut blank = state(40, IslandPhase::Recording, "");
        blank.anchor = anchor;
        assert!(store.publish(blank).accepted);
        placements += usize::from(placed(&mut store));
        // The first show, then the move to the target field's display.
        assert_eq!(placements, 2);

        // Words arrive for a long take (one to well past four lines) with
        // the level meter updating between them: no placement at all.
        let mut text = String::new();
        for word in 0..160 {
            text.push_str("growing ");
            if word % 25 == 24 {
                text.push('\n');
            }
            let mut next = state(40, IslandPhase::Recording, &text);
            next.anchor = anchor;
            next.level = (word % 10) as f32 / 10.0;
            next.elapsed_ms = word * 250;
            assert!(store.publish(next).accepted);
            assert!(!placed(&mut store), "the window moved at word {word}");
        }
        let mut processing = state(40, IslandPhase::Processing, &text);
        processing.anchor = anchor;
        assert!(store.publish(processing).accepted);
        assert!(!placed(&mut store));
        assert!(store.publish(state(40, IslandPhase::Inserted, &text)).accepted);
        assert!(!placed(&mut store));
    }

    #[test]
    fn invalidation_before_first_publish_fences_late_starting_and_stale_dismissal() {
        let mut store = IslandStore::default();
        assert!(store.invalidate(21));
        assert!(store.window_hide_pending);
        assert!(!store.publish(state(21, IslandPhase::Starting, "")).accepted);
        assert_eq!(store.view(), None);
        assert!(store.publish(state(22, IslandPhase::Starting, "")).accepted);
        assert!(!store.window_hide_pending);
        assert!(!store.invalidate(21));
    }

    #[test]
    fn copy_requires_the_exact_current_copied_generation() {
        let mut store = IslandStore::default();
        assert!(store.publish(state(4, IslandPhase::Copied, "copied text")).accepted);
        assert_eq!(store.can_copy(3), None);
        assert_eq!(store.can_copy(4), Some("copied text"));
        assert!(store.publish(state(5, IslandPhase::Error, "network error")).accepted);
        assert_eq!(store.can_copy(4), None);
        assert_eq!(store.can_copy(5), None);
    }

    #[test]
    fn dismissal_keeps_the_generation_fence_until_a_new_take() {
        let mut store = IslandStore::default();
        store.publish(state(10, IslandPhase::Error, "Microphone unavailable"));
        assert!(store.invalidate(10));
        assert_eq!(store.view(), None);
        assert!(!store.publish(state(10, IslandPhase::Copied, "late result")).accepted);
        assert!(store.publish(state(11, IslandPhase::Starting, "")).accepted);
    }

    fn today_word(text: &str) -> TodayWord {
        TodayWord { text: text.into(), used_today: false }
    }

    #[test]
    fn words_refresh_updates_the_blank_snapshot_under_one_lock() {
        let mut store = IslandStore::default();
        assert!(store.publish(state(30, IslandPhase::Recording, "")).accepted);
        assert!(store.refresh_words(Some(vec![today_word("delay")])));
        assert_eq!(store.view().unwrap().today_words, Some(vec![today_word("delay")]));
    }

    #[test]
    fn words_refresh_never_erases_the_first_transcript() {
        let mut store = IslandStore::default();
        assert!(store.publish(state(31, IslandPhase::Recording, "")).accepted);
        // A live partial races in between: the refresh must keep its text.
        assert!(store.publish(state(31, IslandPhase::Recording, "hello")).accepted);
        assert!(!store.refresh_words(Some(vec![today_word("delay")])));
        assert_eq!(store.view().unwrap().text, "hello");
        assert_eq!(store.view().unwrap().today_words, None);
    }

    #[test]
    fn words_refresh_respects_terminal_state_and_recording_fence() {
        let mut store = IslandStore::default();
        assert!(store.publish(state(32, IslandPhase::Recording, "")).accepted);
        assert!(store.publish(state(32, IslandPhase::Copied, "done")).accepted);
        assert!(!store.refresh_words(Some(vec![today_word("delay")])));
        assert!(store.invalidate(32));
        assert!(!store.refresh_words(Some(vec![today_word("delay")])));
    }

    #[test]
    fn status_values_are_bounded_and_invalid_geometry_uses_fallback_positioning() {
        let mut next = state(1, IslandPhase::Recording, "");
        next.level = f32::INFINITY;
        next.anchor = Some(IslandAnchor { app_pid: 2, x: f64::NAN, y: 3.0, width: 40.0, height: 20.0 });
        let normalized = normalized(next);
        assert_eq!(normalized.level, 0.0);
        assert_eq!(normalized.anchor, None);
    }
}
