//! Generation-scoped capture, transcription and insertion for push-to-talk.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::audio::{AudioError, Recorder};
use crate::check::{self, PanelAction};
use crate::dictation_state::{DictationMachine, DictationStatus, Effect, Phase, TAP_THRESHOLD};
use crate::selection;
use crate::state::{self, AppState, lock};
use crate::tray::{self, Activity};
use crate::wav;
use crate::windows;

// Below this peak level the microphone delivered silence.
const SILENCE: f32 = 0.002;

#[derive(Default)]
pub struct DictationSession {
    pub machine: DictationMachine,
    recorder: Option<(u64, Recorder)>,
    cancellation: Option<(u64, Arc<AtomicBool>)>,
}

pub fn status(state: &AppState) -> DictationStatus {
    lock(&state.dictation).machine.status(Instant::now())
}

pub fn is_recording(state: &AppState) -> bool {
    matches!(lock(&state.dictation).machine.phase(), Phase::Recording { .. })
}

pub fn on_press(app: &AppHandle) {
    on_press_with_chord(app, false);
}

pub fn on_press_with_chord(app: &AppHandle, modifier_chord: bool) {
    set_shortcut_pressed(app, true);
    let (effect, pending_generation) = {
        let state = app.state::<AppState>();
        let mut session = lock(&state.dictation);
        let effect = session.machine.key_down(Instant::now(), modifier_chord);
        let generation = match session.machine.phase() {
            Phase::Pending { generation, suppressed: false, .. } => Some(generation),
            _ => None,
        };
        (effect, generation)
    };
    perform(app, effect);
    if let Some(generation) = pending_generation {
        let app = app.clone();
        thread::spawn(move || {
            thread::sleep(TAP_THRESHOLD);
            let state = app.state::<AppState>();
            let effect = lock(&state.dictation).machine.hold_threshold(generation, Instant::now());
            perform(&app, effect);
        });
    }
}

pub fn on_release(app: &AppHandle) {
    set_shortcut_pressed(app, false);
    let effect = lock(&app.state::<AppState>().dictation).machine.key_up(Instant::now());
    perform(app, effect);
}

pub fn on_chord(app: &AppHandle) {
    let effect = lock(&app.state::<AppState>().dictation).machine.chord();
    perform(app, effect);
}

/// The tray menu item: starts hands-free recording, or ends it.
pub fn toggle(app: &AppHandle) {
    let effect = lock(&app.state::<AppState>().dictation).machine.toggle(Instant::now());
    perform(app, effect);
}

pub fn stop(app: &AppHandle) -> DictationStatus {
    let effect = lock(&app.state::<AppState>().dictation).machine.stop();
    perform(app, effect);
    status(&app.state::<AppState>())
}

pub fn cancel(app: &AppHandle) -> DictationStatus {
    let effect = lock(&app.state::<AppState>().dictation).machine.cancel();
    perform(app, effect);
    set_shortcut_pressed(app, false);
    status(&app.state::<AppState>())
}

fn set_shortcut_pressed(app: &AppHandle, pressed: bool) {
    let state = app.state::<AppState>();
    let mut changed = false;
    state.update_account(|account| {
        if account.shortcut_pressed != pressed {
            account.shortcut_pressed = pressed;
            changed = true;
        }
    });
    if changed {
        state::publish(app);
    }
}

fn perform(app: &AppHandle, effect: Effect) {
    match effect {
        Effect::None => {}
        Effect::Start { generation, .. } => start(app, generation),
        Effect::Stop { generation } => stop_generation(app, generation),
        Effect::StartAndStop { generation } => start(app, generation),
        Effect::Cancel { generation } => cancel_generation(app, generation),
    }
}

fn start(app: &AppHandle, generation: u64) {
    let cancellation = {
        let state = app.state::<AppState>();
        let mut session = lock(&state.dictation);
        if !session.machine.is_starting(generation) {
            return;
        }
        let cancellation = Arc::new(AtomicBool::new(false));
        session.cancellation = Some((generation, cancellation.clone()));
        cancellation
    };
    let app = app.clone();
    thread::spawn(move || start_worker(&app, generation, cancellation));
}

fn start_worker(app: &AppHandle, generation: u64, cancellation: Arc<AtomicBool>) {
    let state = app.state::<AppState>();
    if is_start_cancelled(&state, generation, &cancellation) {
        return;
    }
    if state.session().is_none() {
        if fail_start(&state, generation) && !cancellation.load(Ordering::Acquire) {
            check::standalone_notice(
                app,
                "gloss is not set up yet",
                "Open gloss settings to connect to the server.",
                Some(PanelAction::OpenSettings),
            );
        }
        return;
    }
    // The text goes to the focused field, which must not be the panel.
    if windows::panel_visible(app) {
        check::dismiss(app, true);
    }
    if is_start_cancelled(&state, generation, &cancellation) {
        return;
    }
    let limit = Duration::from_secs(u64::from(state.settings().dictation_max_duration_minutes) * 60);
    match Recorder::start(limit) {
        Ok(recorder) => {
            let mut recorder = Some(recorder);
            let stop_after_start = {
                let mut session = lock(&state.dictation);
                if cancellation.load(Ordering::Acquire)
                    || !session.machine.is_starting(generation)
                    || !session.cancellation.as_ref().is_some_and(|(current, _)| *current == generation)
                {
                    None
                } else {
                    let stop_after_start = session.machine.started(generation, Instant::now());
                    if stop_after_start || session.machine.is_recording(generation) {
                        session.recorder = recorder.take().map(|recorder| (generation, recorder));
                        Some(stop_after_start)
                    } else {
                        None
                    }
                }
            };
            let Some(stop_after_start) = stop_after_start else {
                if let Some(recorder) = recorder {
                    let _ = recorder.stop();
                }
                return;
            };
            tray::set_activity(app, Activity::Listening);
            if stop_after_start {
                perform(app, Effect::Stop { generation });
            } else {
                let timer_app = app.clone();
                thread::spawn(move || {
                    thread::sleep(limit);
                    let effect = lock(&timer_app.state::<AppState>().dictation).machine.stop_generation(generation);
                    perform(&timer_app, effect);
                });
            }
        }
        Err(error) => {
            let current = fail_start(&state, generation);
            if !current {
                return;
            }
            if cancellation.load(Ordering::Acquire) {
                return;
            }
            let detail = match error {
                AudioError::NoDevice => "No microphone was found. Connect one and try again.",
                _ => "The microphone could not be opened. Check that gloss may use it in your system's privacy settings.",
            };
            tray::set_activity(app, Activity::Idle);
            check::standalone_notice(
                app,
                "Can't use the microphone",
                detail,
                Some(PanelAction::OpenMicrophoneSettings),
            );
        }
    }
}

fn fail_start(state: &AppState, generation: u64) -> bool {
    let mut session = lock(&state.dictation);
    let current = session.machine.failed_to_start(generation);
    if session.cancellation.as_ref().is_some_and(|(active, _)| *active == generation) {
        session.cancellation = None;
    }
    current
}

fn is_start_cancelled(state: &AppState, generation: u64, cancellation: &AtomicBool) -> bool {
    cancellation.load(Ordering::Acquire) || !lock(&state.dictation).machine.is_starting(generation)
}

fn stop_generation(app: &AppHandle, generation: u64) {
    let state = app.state::<AppState>();
    let (recorder, cancellation) = {
        let mut session = lock(&state.dictation);
        if !session.machine.is_sending(generation) {
            return;
        }
        let recorder = match session.recorder.take() {
            Some((current, recorder)) if current == generation => Some(recorder),
            Some(other) => {
                session.recorder = Some(other);
                None
            }
            None => None,
        };
        let Some(recorder) = recorder else {
            session.machine.finish(generation);
            tray::set_activity(app, Activity::Idle);
            return;
        };
        let cancellation = match session.cancellation.as_ref() {
            Some((current, cancellation)) if *current == generation => cancellation.clone(),
            _ => {
                let cancellation = Arc::new(AtomicBool::new(false));
                session.cancellation = Some((generation, cancellation.clone()));
                cancellation
            }
        };
        (recorder, cancellation)
    };
    tray::set_activity(app, Activity::Transcribing);
    let app = app.clone();
    thread::spawn(move || {
        let outcome = transcribe_and_insert(&app, recorder, generation, &cancellation);
        let state = app.state::<AppState>();
        let current = {
            let mut session = lock(&state.dictation);
            if let Some((active, _)) = session.cancellation.as_ref()
                && *active == generation
            {
                session.cancellation = None;
            }
            session.machine.finish(generation)
        };
        if !current || cancellation.load(Ordering::Acquire) {
            return;
        }
        match outcome {
            Outcome::Inserted => tray::set_activity(&app, Activity::Idle),
            Outcome::Brief(message) => tray::flash(&app, message),
            Outcome::Notice { title, detail, action } => {
                tray::set_activity(&app, Activity::Idle);
                check::standalone_notice(&app, title, &detail, action);
            }
            Outcome::Cancelled => {}
        }
    });
}

fn cancel_generation(app: &AppHandle, generation: u64) {
    let state = app.state::<AppState>();
    let (recorder, cancellation) = {
        let mut session = lock(&state.dictation);
        let recorder = match session.recorder.take() {
            Some((current, recorder)) if current == generation => Some(recorder),
            Some(other) => {
                session.recorder = Some(other);
                None
            }
            None => None,
        };
        let cancellation = match session.cancellation.take() {
            Some((current, cancellation)) if current == generation => Some(cancellation),
            Some(other) => {
                session.cancellation = Some(other);
                None
            }
            None => None,
        };
        if let Some(cancellation) = &cancellation {
            cancellation.store(true, Ordering::Release);
        }
        (recorder, cancellation)
    };
    if let Some(recorder) = recorder {
        let _ = recorder.stop();
    }
    drop(cancellation);
    tray::set_activity(app, Activity::Idle);
}

enum Outcome {
    Inserted,
    /// A short status in the tray; nothing went wrong.
    Brief(&'static str),
    Notice {
        title: &'static str,
        detail: String,
        action: Option<PanelAction>,
    },
    Cancelled,
}

fn transcribe_and_insert(app: &AppHandle, recorder: Recorder, generation: u64, cancellation: &AtomicBool) -> Outcome {
    let state = app.state::<AppState>();
    let recording = recorder.stop();
    if is_cancelled(&state, generation, cancellation) {
        return Outcome::Cancelled;
    }
    let samples = wav::resample(&recording.samples, recording.sample_rate, wav::TARGET_RATE);
    if wav::seconds(samples.len(), wav::TARGET_RATE) < wav::MIN_SECONDS {
        return Outcome::Brief("Hold the key while you speak");
    }
    if wav::peak(&samples) < SILENCE {
        return Outcome::Notice {
            title: "gloss heard only silence",
            detail: "Check the microphone, and that gloss may use it in your system's privacy settings.".into(),
            action: Some(PanelAction::OpenMicrophoneSettings),
        };
    }
    let Some(session) = state.session() else {
        return Outcome::Notice {
            title: "gloss is not set up yet",
            detail: "Open gloss settings to connect to the server.".into(),
            action: Some(PanelAction::OpenSettings),
        };
    };
    let audio = wav::encode_pcm16(&samples, wav::TARGET_RATE);
    let _ = &session;
    if is_cancelled(&state, generation, cancellation) {
        return Outcome::Cancelled;
    }
    let result = tauri::async_runtime::block_on(async {
        if cancellation.load(Ordering::Acquire) {
            return Err(crate::api::ApiError::Unauthorized);
        }
        let Some(session) = state::working_session(&state).await else {
            return Err(crate::api::ApiError::Unauthorized);
        };
        if cancellation.load(Ordering::Acquire) {
            return Err(crate::api::ApiError::Unauthorized);
        }
        match state.client.dictate(&session, audio.clone()).await {
            Err(error) if error.is_unauthorized() && !cancellation.load(Ordering::Acquire) => {
                log::info!("[gloss] dictation refused the session; starting a new guest and retrying once");
                state.credentials.delete(&state.origin());
                let Some(fresh) = state::working_session(&state).await else { return Err(error) };
                if cancellation.load(Ordering::Acquire) {
                    return Err(error);
                }
                state.client.dictate(&fresh, audio).await
            }
            other => other,
        }
    });
    if is_cancelled(&state, generation, cancellation) {
        return Outcome::Cancelled;
    }
    match result {
        Ok(result) if result.text.trim().is_empty() => Outcome::Brief("Nothing heard"),
        Ok(result) => {
            if is_cancelled(&state, generation, cancellation) {
                return Outcome::Cancelled;
            }
            match selection::insert(state.platform.as_ref(), &result.text) {
                Ok(()) => Outcome::Inserted,
                Err(_) => Outcome::Notice {
                    title: "Couldn't paste the text",
                    detail: format!("Here is what gloss heard: {}", result.text),
                    action: None,
                },
            }
        }
        Err(error) => {
            state::forget_session_if_unauthorized(app, &error);
            Outcome::Notice {
                title: "Dictation didn't work",
                detail: error.learner_message(&state.origin()),
                action: error.is_unauthorized().then_some(PanelAction::OpenSettings),
            }
        }
    }
}

fn is_cancelled(state: &AppState, generation: u64, cancellation: &AtomicBool) -> bool {
    cancellation.load(Ordering::Acquire) || !lock(&state.dictation).machine.is_sending(generation)
}
