//! How far the person is in the steps of the first launch, and the two things
//! those steps do outside the window: a new TextEdit document with one mistake,
//! and dictation into the window's own field.
//!
//! The step is saved, so a restart in the middle goes on where it stopped.
//! No saved step means the steps are over, which is also what every settings
//! file from before them says.

use std::sync::atomic::Ordering;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::platform::MicrophoneAccess;
use crate::push_to_talk::{self, MonitorState};
use crate::settings::{self, Settings};
use crate::state::{self, AppState, lock};
use crate::windows::{self, FIRST_RUN};

/// The sentence of the window, checked once more in another app.
const SAMPLE: &str = "He go to school every day.";
const TEXT_EDIT: &str = "TextEdit";
const TEXT_EDIT_FAILED: &str = "TextEdit did not open.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Step {
    /// The person said "Not now" to macOS access. No launch brings the window
    /// back; the steps follow whenever they allow gloss.
    Later,
    Try,
    MenuBar,
    OtherApp,
    Dictation,
}

/// Where the steps stand once their window is closed. Closing skips what is
/// left, but nobody has seen a step while macOS still keeps gloss out.
fn after_close(step: Option<Step>, allowed: bool) -> Option<Step> {
    step.and(if allowed { None } else { Some(Step::Later) })
}

/// Whether a launch opens the window again. The dictation step waits for the
/// provider keys (`keys_known`): before them nobody can tell if it works.
pub fn resumes_at_launch(step: Option<Step>) -> bool {
    matches!(step, Some(Step::Try | Step::MenuBar | Step::OtherApp))
}

/// The key to hold, or None while dictation cannot work: no speech model, no
/// key, or a microphone that is switched off. A microphone macOS has not asked
/// about yet is fine; it asks when the key is held.
fn usable_dictation_key(
    settings: &Settings,
    speech_ready: bool,
    microphone: MicrophoneAccess,
    monitor: MonitorState,
    shortcuts_failed: bool,
) -> Option<String> {
    let key = settings.dictation_shortcut.trim();
    let heard =
        if push_to_talk::dedicated_keycode(key).is_some() { monitor == MonitorState::On } else { !shortcuts_failed };
    (speech_ready && heard && microphone != MicrophoneAccess::Missing && !settings::dictation_key_is_off(key))
        .then(|| key.to_owned())
}

pub fn dictation_key(state: &AppState) -> Option<String> {
    usable_dictation_key(
        &state.settings(),
        state.speech_ready.load(Ordering::Acquire),
        state.platform.microphone(),
        push_to_talk::state(),
        lock(&state.shortcuts).error.is_some(),
    )
}

/// gloss would check a TextEdit document by itself.
pub fn checks_text_edit(settings: &Settings) -> bool {
    cfg!(target_os = "macos") && settings.check_as_you_type && !settings::checking_suppressed(TEXT_EDIT, settings)
}

pub fn save_step(state: &AppState, step: Option<Step>) {
    let next = Settings { first_run_step: step, ..state.settings() };
    if next == state.settings() {
        return;
    }
    if state.store.save(&next).is_err() {
        log::warn!("[gloss] first launch: the step could not be saved");
    }
    // Kept in memory anyway: the open window must not start over.
    *lock(&state.settings) = next;
}

pub fn window_closed(state: &AppState) {
    let allowed = !crate::accessibility::needs_access(state.platform.accessibility());
    save_step(state, after_close(state.settings().first_run_step, allowed));
}

/// Reads whether a speech model is chosen, for the dictation step. Nobody
/// else needs it, so nothing is asked while the steps are over.
pub async fn refresh_speech(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.settings().first_run_step.is_none() {
        return;
    }
    let Some(session) = state::working_session(&state).await else { return };
    let Ok(answer) = state.client.ai_settings(&session, "GET", "/api/ai-settings", None, None).await else { return };
    state.speech_ready.store(speech_model_chosen(&answer), Ordering::Release);
    windows::emit_first_run_if_visible(app);
}

/// The server names a selected model only when its provider's key is there.
fn speech_model_chosen(answer: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(answer)
        .is_ok_and(|view| view.pointer("/tasks/dictation/selected").is_some_and(|choice| choice.is_object()))
}

/// The provider keys were read. A launch that stopped at the dictation step
/// goes on now, or ends the steps when dictation no longer works.
pub async fn keys_known(app: &AppHandle) {
    refresh_speech(app).await;
    windows::emit_first_run_if_visible(app);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = handle.state::<AppState>();
        if state.settings().first_run_step != Some(Step::Dictation) || windows::first_run_visible(&handle) {
            return;
        }
        if dictation_key(&state).is_some() {
            windows::show_first_run(&handle);
        } else {
            save_step(&state, None);
        }
    });
}

/// A new TextEdit document with the sample sentence. Main thread only.
pub fn open_sample() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if crate::platform::new_text_edit_document(SAMPLE) {
        return Ok(());
    }
    log::warn!("[gloss] first launch: TextEdit did not open");
    Err(TEXT_EDIT_FAILED.to_owned())
}

/// The window's dictation field waits for words. Everywhere else gloss keeps
/// dictation out of its own windows.
pub fn takes_dictation(app: &AppHandle) -> bool {
    app.get_webview_window(FIRST_RUN).is_some_and(|window| window.is_focused().unwrap_or(false))
        && app.state::<AppState>().settings().first_run_step == Some(Step::Dictation)
}

/// Writes dictated words into that field. False when the person left it, so
/// the words go to the clipboard like everywhere else.
pub fn insert_words(app: &AppHandle, words: &str) -> bool {
    windows::first_run_visible(app)
        && app.state::<AppState>().settings().first_run_step == Some(Step::Dictation)
        && app.emit_to(FIRST_RUN, "first-run-words", words).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const ON: MonitorState = MonitorState::On;

    #[test]
    fn closing_the_window_ends_the_steps_only_after_they_could_be_seen() {
        assert_eq!(after_close(Some(Step::Try), true), None);
        assert_eq!(after_close(Some(Step::Dictation), true), None);
        assert_eq!(after_close(Some(Step::Try), false), Some(Step::Later));
        assert_eq!(after_close(Some(Step::Later), false), Some(Step::Later));
        for allowed in [true, false] {
            assert_eq!(after_close(None, allowed), None, "finished steps never come back");
        }
    }

    #[test]
    fn a_launch_goes_on_with_open_steps_and_leaves_everyone_else_alone() {
        for step in [Step::Try, Step::MenuBar, Step::OtherApp] {
            assert!(resumes_at_launch(Some(step)), "{step:?}");
        }
        assert!(!resumes_at_launch(Some(Step::Later)));
        assert!(!resumes_at_launch(Some(Step::Dictation)), "waits for the keys");
        assert!(!resumes_at_launch(None));
    }

    #[test]
    fn the_dictation_step_needs_a_model_a_key_and_a_microphone() {
        let settings = Settings { dictation_shortcut: "RightOption".into(), ..Settings::default() };
        let key = |settings: &Settings, speech, microphone, monitor, failed| {
            usable_dictation_key(settings, speech, microphone, monitor, failed)
        };
        for microphone in [MicrophoneAccess::Granted, MicrophoneAccess::NotAsked] {
            assert_eq!(key(&settings, true, microphone, ON, false).as_deref(), Some("RightOption"));
        }
        assert_eq!(key(&settings, false, MicrophoneAccess::Granted, ON, false), None, "no speech model");
        assert_eq!(key(&settings, true, MicrophoneAccess::Missing, ON, false), None, "no microphone");
        assert_eq!(key(&settings, true, MicrophoneAccess::Granted, MonitorState::Off, false), None, "key not heard");
        let off = Settings { dictation_shortcut: settings::DICTATION_OFF.into(), ..Settings::default() };
        assert_eq!(key(&off, true, MicrophoneAccess::Granted, ON, false), None, "no key set");
        // An ordinary shortcut does not need the monitor, but it must be registered.
        let custom = Settings { dictation_shortcut: "Control+Alt+D".into(), ..Settings::default() };
        let monitor = MonitorState::Off;
        assert!(key(&custom, true, MicrophoneAccess::Granted, monitor, false).is_some());
        assert_eq!(key(&custom, true, MicrophoneAccess::Granted, monitor, true), None);
    }

    #[test]
    fn a_speech_model_counts_only_when_one_is_selected() {
        let chosen = r#"{"tasks":{"dictation":{"selected":{"provider":"soniox","model":"m"}}}}"#;
        assert!(speech_model_chosen(chosen));
        assert!(!speech_model_chosen(r#"{"tasks":{"dictation":{"selected":null},"writing":{"selected":{}}}}"#));
        assert!(!speech_model_chosen("not json"));
    }

    #[test]
    fn text_edit_is_offered_only_where_gloss_would_check_it() {
        assert_eq!(checks_text_edit(&Settings::default()), cfg!(target_os = "macos"));
        assert!(!checks_text_edit(&Settings { check_as_you_type: false, ..Settings::default() }));
        assert!(!checks_text_edit(&Settings { disabled_programs: vec!["TextEdit".into()], ..Settings::default() }));
    }

    #[test]
    fn a_step_is_saved_and_an_unknown_one_costs_nothing_else() {
        let directory = std::env::temp_dir().join(format!("gloss-first-run-{}", std::process::id()));
        let state = AppState::new(settings::SettingsStore::new(&directory));
        assert_eq!(state.settings().first_run_step, None);
        save_step(&state, Some(Step::MenuBar));
        assert_eq!(settings::SettingsStore::new(&directory).load().first_run_step, Some(Step::MenuBar));
        save_step(&state, None);
        assert_eq!(settings::SettingsStore::new(&directory).load().first_run_step, None);
        let _ = std::fs::remove_dir_all(&directory);

        let odd: Settings =
            serde_json::from_str(r#"{"firstRunStep":"dance","checkShortcut":"Control+Alt+K"}"#).unwrap();
        assert_eq!(odd.first_run_step, None);
        assert_eq!(odd.check_shortcut, "Control+Alt+K");
    }
}
