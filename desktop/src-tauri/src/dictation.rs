//! Generation-scoped capture, hosted streaming, and guarded delivery.

#[path = "dictation/runtime.rs"]
mod runtime;
#[path = "dictation/trace.rs"]
mod trace;
use runtime::StreamSink;
use trace::{DictationTrace, api_error_class, audio_error_class, delivery_line, key_line};

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::api::{self, ApiError, Session, SpeechStreamSession};
use crate::audio::{AudioError, AudioStopHandle, StreamingRecorder};
use crate::dictation_state::{DictationMachine, DictationStatus, Effect, Phase, TAP_THRESHOLD};
use crate::island::{IslandAnchor, IslandMode, IslandPhase, IslandState};
use crate::microphone_gate::{self, Answer, Start};
use crate::selection::{self, DeliveryOutcome, DeliveryTarget};
use crate::state::{self, AppState, lock};
use crate::tray::{self, Activity};
use crate::wav;

// A BYOK workspace can use the legacy recognize-after-stop path, whose server
// request accepts at most one minute of audio. Never record more and truncate.
const BATCH_DICTATION_LIMIT: Duration = Duration::from_secs(60);
const SILENCE: f32 = 0.002;

#[derive(Default)]
pub struct DictationSession {
    pub machine: DictationMachine,
    cancellation: Option<(u64, Arc<AtomicBool>)>,
    audio_stop: Option<(u64, AudioStopHandle)>,
    transport: Option<(u64, Arc<HttpStreamTransport>)>,
    delivery_target: Option<(u64, Option<DeliveryTarget>)>,
    early_audio: Option<EarlyAudio>,
    trace: Option<(u64, Arc<DictationTrace>)>,
}

/// The microphone opened at key down, before the hold threshold and before
/// any network request, so the first words are never lost. Frames wait in the
/// recorder's queue until the stream or the after-stop path reads them.
struct EarlyAudio {
    generation: u64,
    pressed: Instant,
    cancel: Arc<AtomicBool>,
    opened: mpsc::Receiver<Result<StreamingRecorder, AudioError>>,
}

impl EarlyAudio {
    fn open(generation: u64, pressed: Instant, limit: Duration) -> Self {
        let cancel = Arc::new(AtomicBool::new(false));
        let (sender, opened) = mpsc::sync_channel(1);
        let opening_cancel = cancel.clone();
        thread::spawn(move || {
            // A recorder sent after the receiver is gone is dropped here,
            // and its Drop stops the device.
            let _ = sender.send(StreamingRecorder::start_cancellable(limit, &opening_cancel));
        });
        Self { generation, pressed, cancel, opened }
    }

    /// Stops a microphone nobody will read. Call it without the dictation
    /// lock held: dropping an opened recorder joins its worker thread.
    fn discard(self) {
        self.cancel.store(true, Ordering::Release);
        drop(self.opened);
    }

    /// Waits for the device to open; a cancelled recording stops it.
    fn take(self, cancellation: &AtomicBool) -> Result<(StreamingRecorder, Instant), AudioError> {
        loop {
            if cancellation.load(Ordering::Acquire) {
                self.discard();
                return Err(AudioError::Cancelled);
            }
            match self.opened.recv_timeout(Duration::from_millis(25)) {
                Ok(result) => return result.map(|recorder| (recorder, self.pressed)),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(AudioError::Unavailable),
            }
        }
    }
}

/// The longest take the early microphone may record; the stream and the
/// after-stop path enforce their own, shorter limits on the samples.
fn early_audio_limit(state: &AppState) -> Duration {
    let configured = u64::from(state.settings().dictation_max_duration_minutes) * 60;
    Duration::from_secs(configured.clamp(BATCH_DICTATION_LIMIT.as_secs(), 30 * 60))
}

fn early_audio_wanted(phase: Phase, generation: u64) -> bool {
    match phase {
        Phase::Pending { generation: current, suppressed: false, .. } | Phase::Starting { generation: current, .. } => {
            current == generation
        }
        _ => false,
    }
}

/// Stops the early microphone once its key press became a shortcut chord, a
/// cancel, or a finished take.
fn drop_stale_early_audio(state: &AppState) {
    let stale = {
        let mut session = lock(&state.dictation);
        let phase = session.machine.phase();
        if session.early_audio.as_ref().is_some_and(|early| early_audio_wanted(phase, early.generation)) {
            None
        } else {
            session.early_audio.take()
        }
    };
    if let Some(stale) = stale {
        stale.discard();
    }
}

#[derive(Clone)]
struct HttpStreamTransport {
    client: api::Client,
    session: Session,
    stream: SpeechStreamSession,
    cancel_sent: Arc<AtomicBool>,
}

impl HttpStreamTransport {
    fn new(client: api::Client, session: Session, stream: SpeechStreamSession) -> Self {
        Self { client, session, stream, cancel_sent: Arc::new(AtomicBool::new(false)) }
    }

    fn send_audio(&self, sequence: u64, bytes: &[u8]) -> Result<u64, ApiError> {
        tauri::async_runtime::block_on(self.client.send_speech_audio(&self.session, &self.stream, sequence, bytes))
    }

    fn poll_events(&self, after: u64) -> Result<api::SpeechStreamEventsResponse, ApiError> {
        tauri::async_runtime::block_on(self.client.poll_speech_events(&self.session, &self.stream, after))
    }

    fn stop(&self, last_audio_sequence: i64) -> (Option<u16>, Result<api::SpeechStreamControlStatus, ApiError>) {
        tauri::async_runtime::block_on(self.client.stop_speech_stream_with_status(
            &self.session,
            &self.stream,
            last_audio_sequence,
        ))
    }

    fn request_cancel(&self) {
        if self.cancel_sent.swap(true, Ordering::AcqRel) {
            return;
        }
        let client = self.client.clone();
        let session = self.session.clone();
        let stream = self.stream.clone();
        thread::spawn(move || {
            let _ = tauri::async_runtime::block_on(client.cancel_speech_stream(&session, &stream));
        });
    }
}

impl runtime::StreamTransport for HttpStreamTransport {
    fn send_audio(&self, sequence: u64, bytes: &[u8]) -> Result<u64, ApiError> {
        HttpStreamTransport::send_audio(self, sequence, bytes)
    }

    fn poll_events(&self, after: u64) -> Result<api::SpeechStreamEventsResponse, ApiError> {
        HttpStreamTransport::poll_events(self, after)
    }

    fn stop(&self, last_audio_sequence: i64) -> (Option<u16>, Result<api::SpeechStreamControlStatus, ApiError>) {
        HttpStreamTransport::stop(self, last_audio_sequence)
    }

    fn request_cancel(&self) {
        HttpStreamTransport::request_cancel(self);
    }
}

fn status(state: &AppState) -> DictationStatus {
    lock(&state.dictation).machine.status(Instant::now())
}

pub fn is_recording(state: &AppState) -> bool {
    matches!(lock(&state.dictation).machine.phase(), Phase::Recording { .. })
}

/// Runs one key or menu event through the machine and logs what it did, so a
/// press that did nothing says why (for example the previous take is still
/// sending).
fn apply_to_machine(state: &AppState, event: &str, apply: impl FnOnce(&mut DictationMachine) -> Effect) -> Effect {
    let (effect, phase) = {
        let mut session = lock(&state.dictation);
        let effect = apply(&mut session.machine);
        (effect, session.machine.phase())
    };
    log::info!("{}", key_line(event, phase, effect));
    effect
}

/// The trace of a take; a detached one when the take already ended.
fn trace_for(state: &AppState, generation: u64) -> Arc<DictationTrace> {
    lock(&state.dictation)
        .trace
        .as_ref()
        .filter(|(current, _)| *current == generation)
        .map(|(_, trace)| trace.clone())
        .unwrap_or_else(|| Arc::new(DictationTrace::new(generation, Instant::now())))
}

pub fn on_press(app: &AppHandle) {
    on_press_with_chord(app, false);
}

pub fn on_press_with_chord(app: &AppHandle, modifier_chord: bool) {
    set_shortcut_pressed(app, true);
    let (effect, pending_generation, stale) = {
        let state = app.state::<AppState>();
        let limit = early_audio_limit(&state);
        // A press can still become a shortcut of another app. It must not
        // bring up the question about the microphone.
        let allowed = microphone_gate::start(state.platform.microphone()) == Start::Record;
        let mut session = lock(&state.dictation);
        let pressed = Instant::now();
        let effect = session.machine.key_down(pressed, modifier_chord);
        let event = if modifier_chord { "down (chord, a gloss window has focus)" } else { "down" };
        log::info!("{}", key_line(event, session.machine.phase(), effect));
        let generation = match session.machine.phase() {
            Phase::Pending { generation, suppressed: false, .. } => Some(generation),
            _ => None,
        };
        let stale = generation
            .filter(|_| allowed)
            .and_then(|generation| session.early_audio.replace(EarlyAudio::open(generation, pressed, limit)));
        (effect, generation, stale)
    };
    if let Some(stale) = stale {
        stale.discard();
    }
    perform(app, effect);
    drop_stale_early_audio(&app.state::<AppState>());
    if let Some(generation) = pending_generation {
        let app = app.clone();
        thread::spawn(move || {
            thread::sleep(TAP_THRESHOLD);
            let state = app.state::<AppState>();
            let effect = lock(&state.dictation).machine.hold_threshold(generation, Instant::now());
            perform(&app, effect);
            drop_stale_early_audio(&state);
        });
    }
}

pub fn on_release(app: &AppHandle) {
    set_shortcut_pressed(app, false);
    let effect = apply_to_machine(&app.state::<AppState>(), "up", |machine| machine.key_up(Instant::now()));
    perform(app, effect);
    drop_stale_early_audio(&app.state::<AppState>());
}

pub fn on_chord(app: &AppHandle) {
    let effect = apply_to_machine(&app.state::<AppState>(), "chord", |machine| machine.chord());
    perform(app, effect);
    drop_stale_early_audio(&app.state::<AppState>());
}

/// The tray menu item: starts hands-free recording, or ends it.
pub fn toggle(app: &AppHandle) {
    let effect = apply_to_machine(&app.state::<AppState>(), "toggle", |machine| machine.toggle(Instant::now()));
    perform(app, effect);
    drop_stale_early_audio(&app.state::<AppState>());
}

pub fn stop(app: &AppHandle) -> DictationStatus {
    let effect = apply_to_machine(&app.state::<AppState>(), "stop", |machine| machine.stop());
    perform(app, effect);
    status(&app.state::<AppState>())
}

pub fn cancel(app: &AppHandle) -> DictationStatus {
    let effect = apply_to_machine(&app.state::<AppState>(), "cancel", |machine| machine.cancel());
    perform(app, effect);
    set_shortcut_pressed(app, false);
    status(&app.state::<AppState>())
}

/// Closing the island cancels active capture only when the supplied local
/// generation is still current. Terminal states are merely dismissed.
pub fn dismiss_island(app: &AppHandle, recording_id: u64) -> bool {
    let effect = {
        let state = app.state::<AppState>();
        let mut session = lock(&state.dictation);
        if !dismiss_should_cancel(&session.machine, recording_id) { None } else { Some(session.machine.cancel()) }
    };
    if effect.is_some() {
        crate::island::invalidate(app, recording_id);
    }
    if let Some(effect) = effect {
        perform(app, effect);
    }
    crate::island::dismiss(app, recording_id)
}

fn set_activity_for_generation(app: &AppHandle, generation: u64, activity: Activity, require_active: bool) {
    let app_for_callback = app.clone();
    let _ = app.run_on_main_thread(move || {
        let state = app_for_callback.state::<AppState>();
        let current = {
            let session = lock(&state.dictation);
            activity_is_current(&session.machine, generation, require_active)
        };
        if current {
            tray::set_activity(&app_for_callback, activity);
        }
    });
}

fn activity_is_current(machine: &DictationMachine, generation: u64, require_active: bool) -> bool {
    machine.status(Instant::now()).generation == generation
        && (!require_active || !matches!(machine.phase(), Phase::Idle))
}

fn dismiss_should_cancel(machine: &DictationMachine, recording_id: u64) -> bool {
    machine.status(Instant::now()).generation == recording_id
        && matches!(machine.phase(), Phase::Starting { .. } | Phase::Recording { .. } | Phase::Sending { .. })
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

/// Nothing shows time or "Listening" before macOS allows the microphone.
fn start(app: &AppHandle, generation: u64) {
    match microphone_gate::start(app.state::<AppState>().platform.microphone()) {
        Start::Record => start_recording(app, generation),
        Start::Refuse => refuse(app, generation),
        Start::Ask => {
            app.state::<AppState>().platform.request_microphone();
            let app = app.clone();
            thread::spawn(move || wait_for_answer(&app, generation));
        }
    }
}

fn wait_for_answer(app: &AppHandle, generation: u64) {
    let asked = Instant::now();
    let state = app.state::<AppState>();
    loop {
        thread::sleep(microphone_gate::ANSWER_POLL);
        let access = state.platform.microphone();
        let phase = lock(&state.dictation).machine.phase();
        let answer = microphone_gate::answer(access, phase, generation, asked.elapsed());
        match answer {
            Answer::Wait => continue,
            Answer::Record => start_recording(app, generation),
            Answer::Refuse => return refuse(app, generation),
            Answer::End => {
                lock(&state.dictation).machine.failed_to_start(generation);
            }
            Answer::Gone => {}
        }
        return microphone_access_changed(app);
    }
}

/// Ends a dictation macOS gives no microphone to, and says so with Allow.
fn refuse(app: &AppHandle, generation: u64) {
    let state = app.state::<AppState>();
    if !lock(&state.dictation).machine.failed_to_start(generation) {
        return;
    }
    log::info!("[gloss] dictation {generation}: the microphone is not allowed");
    drop_stale_early_audio(&state);
    let mut ui = initial_island(&state, generation);
    apply_error(&mut ui, runtime::MICROPHONE_OFF);
    crate::island::publish(app, &ui);
    set_activity_for_generation(app, generation, Activity::Idle, false);
    microphone_access_changed(app);
}

/// General and the steps of the first launch show the access as it is now.
pub fn microphone_access_changed(app: &AppHandle) {
    state::publish(app);
    crate::windows::emit_first_run_if_visible(app);
}

fn initial_island(state: &AppState, generation: u64) -> IslandState {
    IslandState {
        recording_id: generation,
        phase: IslandPhase::Starting,
        text: String::new(),
        level: 0.0,
        elapsed_ms: 0,
        max_duration_seconds: u64::from(state.settings().dictation_max_duration_minutes) * 60,
        app_name: String::new(),
        app_icon: None,
        mode: IslandMode::Stream,
        anchor: None,
        counted_words: Vec::new(),
        unedited: false,
        today_words: None,
        error_detail: String::new(),
    }
}

fn start_recording(app: &AppHandle, generation: u64) {
    let state = app.state::<AppState>();
    let initial = initial_island(&state, generation);
    let cancellation = Arc::new(AtomicBool::new(false));
    let limit = early_audio_limit(&state);
    let (stale, trace) = {
        let mut session = lock(&state.dictation);
        if !session.machine.is_starting(generation) {
            return;
        }
        // Times in the log count from the key press when the early
        // microphone knows it.
        let pressed =
            session.early_audio.as_ref().filter(|early| early.generation == generation).map(|early| early.pressed);
        let trace = Arc::new(DictationTrace::new(generation, pressed.unwrap_or_else(Instant::now)));
        session.trace = Some((generation, trace.clone()));
        let stale = if session.early_audio.as_ref().is_some_and(|early| early.generation == generation) {
            None
        } else {
            session.early_audio.replace(EarlyAudio::open(generation, Instant::now(), limit))
        };
        session.cancellation = Some((generation, cancellation.clone()));
        session.delivery_target = None;
        session.audio_stop = None;
        session.transport = None;
        (stale, trace)
    };
    if let Some(stale) = stale {
        stale.discard();
    }
    trace.step("recording starts");
    // Island presentation may hop to the main thread; never hold AppState's
    // dictation mutex across that UI call.
    let published = crate::island::publish(app, &initial);
    if !published || is_start_cancelled(&state, generation, &cancellation) {
        crate::island::dismiss(app, generation);
        finish_generation(app, generation, &cancellation);
        return;
    }
    set_activity_for_generation(app, generation, Activity::Listening, true);
    let app = app.clone();
    thread::spawn(move || start_worker(&app, generation, cancellation, initial));
}

fn start_worker(app: &AppHandle, generation: u64, cancellation: Arc<AtomicBool>, mut ui: IslandState) {
    let state = app.state::<AppState>();
    if is_start_cancelled(&state, generation, &cancellation) {
        finish_generation(app, generation, &cancellation);
        return;
    }

    // Capture the target before session validation or any stream request.
    let source_app = state.platform.focused_app();
    // The first launch has a field of gloss's own; it takes the words itself.
    let into_first_run = crate::first_run::takes_dictation(app);
    let decision = if into_first_run {
        Err(selection::NoTarget::OwnApp)
    } else {
        selection::capture_delivery_decision(state.platform.as_ref())
    };
    if let Err(reason) = &decision
        && !into_first_run
    {
        // Kind of reason and app name only, never field text.
        let app_name =
            source_app.and_then(|source| state.platform.app_name(source)).unwrap_or_else(|| "unknown".into());
        log::info!("[gloss] dictation copy only: {} (app: {app_name})", reason.describe());
    }
    let mut target = decision.ok();
    if source_app.is_some_and(|source| target.as_ref().is_some_and(|target| target.app_pid() != source.pid)) {
        if let Some(target) = target.take() {
            target.cancel();
        }
    }
    if !store_delivery_target(&state, generation, target.clone(), &cancellation) {
        finish_generation(app, generation, &cancellation);
        return;
    }
    ui.anchor = target.as_ref().and_then(|target| {
        target.presentation_anchor().map(|(app_pid, (x, y, width, height))| IslandAnchor {
            app_pid,
            x,
            y,
            width,
            height,
        })
    });
    // K3 resolves presentation from an anchor when one exists. For Copy-only
    // or frameless fields, resolve the captured source process here instead.
    if ui.anchor.is_none() {
        let presentation_app =
            source_app.or_else(|| target.as_ref().map(|target| crate::platform::FocusedApp { pid: target.app_pid() }));
        if let Some(presentation_app) = presentation_app {
            let presentation = state.platform.app_presentation(presentation_app);
            ui.app_name = presentation.name.unwrap_or_default();
            ui.app_icon = presentation.icon_png_data_url;
        }
    }
    let trace = trace_for(&state, generation);
    trace.step(match target.as_ref() {
        Some(target) if target.presentation_anchor().is_some() => "target: field with frame",
        Some(_) => "target: app without a readable field",
        None if into_first_run => "target: the field of the first launch",
        None => "target: none, copy only",
    });
    let mut sink = AppStreamSink {
        app: app.clone(),
        generation,
        cancellation: cancellation.clone(),
        target,
        into_first_run,
        ui,
        trace: trace.clone(),
    };
    sink.publish_current();

    let Some(session) = tauri::async_runtime::block_on(state::working_session(&state)) else {
        trace.failed("no_session");
        sink.error("Can't reach gloss. Quit it and open it again.");
        finish_generation(app, generation, &cancellation);
        return;
    };
    if is_start_cancelled(&state, generation, &cancellation) {
        finish_generation(app, generation, &cancellation);
        return;
    }

    let requested_seconds = sink.ui.max_duration_seconds.min(u64::from(u32::MAX)) as u32;
    let start_result =
        tauri::async_runtime::block_on(state.client.start_speech_stream(&session, generation, requested_seconds));
    match start_result {
        Ok(stream) => {
            let transport = Arc::new(HttpStreamTransport::new(state.client.clone(), session, stream.clone()));
            if !store_transport(&state, generation, transport.clone(), &cancellation) {
                transport.request_cancel();
                finish_generation(app, generation, &cancellation);
                return;
            }
            trace.step(&format!("stream open, limit {} s", stream.max_duration_seconds()));
            sink.ui.max_duration_seconds = u64::from(stream.max_duration_seconds());
            sink.ui.mode = IslandMode::Stream;
            sink.publish_current();
            run_stream_recording(app, &state, generation, cancellation.clone(), stream, transport, sink);
        }
        Err(ApiError::Server { ref code, .. }) if code == "batch_transcription_required" => {
            // This explicit server response selects the legacy after-stop path.
            // It carries no BYOK credential and never falls back to an operator key.
            trace.step("after-stop mode");
            sink.ui.mode = IslandMode::AfterStop;
            sink.ui.max_duration_seconds = BATCH_DICTATION_LIMIT.as_secs();
            sink.publish_current();
            run_batch_recording(app, &state, generation, cancellation.clone(), session, sink);
        }
        Err(error) => {
            if is_start_cancelled(&state, generation, &cancellation) {
                finish_generation(app, generation, &cancellation);
                return;
            }
            trace.failed(&api_error_class(&error));
            state::forget_session_if_unauthorized(app, &error);
            sink.error(&state.error_message(&error));
            finish_generation(app, generation, &cancellation);
        }
    }
}

fn run_stream_recording(
    app: &AppHandle,
    state: &AppState,
    generation: u64,
    cancellation: Arc<AtomicBool>,
    stream: SpeechStreamSession,
    transport: Arc<HttpStreamTransport>,
    mut sink: AppStreamSink,
) {
    if cancellation.load(Ordering::Acquire) {
        transport.request_cancel();
        finish_generation(app, generation, &cancellation);
        return;
    }
    let trace = sink.trace.clone();
    match start_capture(
        app,
        state,
        generation,
        &cancellation,
        Duration::from_secs(u64::from(stream.max_duration_seconds())),
        &mut sink,
    ) {
        Ok((recorder, started)) => {
            runtime::run_stream_session(
                recorder,
                transport,
                &mut sink,
                cancellation.clone(),
                stream.max_duration_seconds(),
                &state.origin(),
                started,
                &trace,
            );
        }
        Err(AudioError::Cancelled) => {
            transport.request_cancel();
        }
        Err(error) => {
            transport.request_cancel();
            if !cancellation.load(Ordering::Acquire) {
                sink.trace.failed(audio_error_class(&error));
                sink.error(&runtime::audio_error_message(&error));
            }
        }
    }
    finish_generation(app, generation, &cancellation);
}

fn run_batch_recording(
    app: &AppHandle,
    state: &AppState,
    generation: u64,
    cancellation: Arc<AtomicBool>,
    session: Session,
    mut sink: AppStreamSink,
) {
    if cancellation.load(Ordering::Acquire) {
        finish_generation(app, generation, &cancellation);
        return;
    }
    match start_capture(app, state, generation, &cancellation, BATCH_DICTATION_LIMIT, &mut sink) {
        Ok((mut recorder, started)) => {
            let mut samples = Vec::with_capacity(wav::TARGET_RATE as usize * BATCH_DICTATION_LIMIT.as_secs() as usize);
            let sample_limit = wav::TARGET_RATE as usize * BATCH_DICTATION_LIMIT.as_secs() as usize;
            loop {
                if cancellation.load(Ordering::Acquire) {
                    recorder.stop();
                    finish_generation(app, generation, &cancellation);
                    return;
                }
                match recorder.recv_timeout(Duration::from_millis(20)) {
                    Ok(crate::audio::StreamRead::Frame(mut frame)) => {
                        sink.trace.first_audio_frame();
                        let remaining = sample_limit.saturating_sub(samples.len());
                        if remaining == 0 {
                            recorder.stop();
                            continue;
                        }
                        frame.samples.truncate(remaining);
                        sink.audio_level(frame.level, started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
                        samples.extend(frame.samples.into_iter().map(|sample| f32::from(sample) / 32768.0));
                        if samples.len() == sample_limit {
                            recorder.stop();
                        }
                    }
                    Ok(crate::audio::StreamRead::Timeout) => {
                        sink.audio_level(0.0, started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
                    }
                    Ok(crate::audio::StreamRead::End(_)) => break,
                    Err(AudioError::Cancelled) if cancellation.load(Ordering::Acquire) => {
                        finish_generation(app, generation, &cancellation);
                        return;
                    }
                    Err(error) => {
                        sink.trace.failed(audio_error_class(&error));
                        sink.error(&runtime::audio_error_message(&error));
                        finish_generation(app, generation, &cancellation);
                        return;
                    }
                }
            }
            if cancellation.load(Ordering::Acquire) {
                finish_generation(app, generation, &cancellation);
                return;
            }
            sink.processing();
            if wav::seconds(samples.len(), wav::TARGET_RATE) < wav::MIN_SECONDS {
                sink.trace.failed("too_short");
                sink.error("Hold the key while you speak, then try again.");
                finish_generation(app, generation, &cancellation);
                return;
            }
            if wav::peak(&samples) < SILENCE {
                sink.trace.failed("silence");
                sink.error("gloss heard only silence. Check the microphone and try again.");
                finish_generation(app, generation, &cancellation);
                return;
            }
            let audio = wav::encode_pcm16(&samples, wav::TARGET_RATE);
            let response = tauri::async_runtime::block_on(state.client.dictate(&session, audio));
            if cancellation.load(Ordering::Acquire) {
                finish_generation(app, generation, &cancellation);
                return;
            }
            match response {
                Ok(result) if result.text.trim().is_empty() => {
                    sink.trace.failed("empty_final");
                    sink.error("Nothing was recognized. Try again.");
                }
                Ok(result) => {
                    sink.trace.result(&format!("after-stop transcript, {} chars", result.text.chars().count()));
                    sink.deliver_final(&result.text, &result.counted_words, result.unedited);
                }
                Err(error) => {
                    sink.trace.failed(&api_error_class(&error));
                    state::forget_session_if_unauthorized(app, &error);
                    sink.error(&state.error_message(&error));
                }
            }
        }
        Err(AudioError::Cancelled) => {}
        Err(error) => {
            sink.trace.failed(audio_error_class(&error));
            sink.error(&runtime::audio_error_message(&error));
        }
    }
    finish_generation(app, generation, &cancellation);
}

fn start_capture(
    app: &AppHandle,
    state: &AppState,
    generation: u64,
    cancellation: &AtomicBool,
    limit: Duration,
    sink: &mut AppStreamSink,
) -> Result<(StreamingRecorder, Instant), AudioError> {
    let early = {
        let mut session = lock(&state.dictation);
        match session.early_audio.take() {
            Some(early) if early.generation == generation => Ok(early),
            other => Err(other),
        }
    };
    let (recorder, started) = match early {
        Ok(early) => early.take(cancellation)?,
        Err(stale) => {
            if let Some(stale) = stale {
                stale.discard();
            }
            (StreamingRecorder::start_cancellable(limit, cancellation)?, Instant::now())
        }
    };
    trace_for(state, generation).step("microphone open");
    let stop = recorder.stop_handle();
    let stop_after_start = {
        let mut session = lock(&state.dictation);
        if cancellation.load(Ordering::Acquire) || !session.machine.is_starting(generation) {
            false
        } else {
            session.audio_stop = Some((generation, stop.clone()));
            session.machine.started(generation, started)
        }
    };
    let is_current = {
        let session = lock(&state.dictation);
        !cancellation.load(Ordering::Acquire)
            && runtime::generation_is_current(&session.machine, generation)
            && (session.machine.is_recording(generation) || session.machine.is_sending(generation))
    };
    if !is_current {
        stop.stop();
        drop(recorder);
        return Err(AudioError::Cancelled);
    }
    sink.ui.phase = IslandPhase::Recording;
    sink.ui.elapsed_ms = 0;
    sink.publish_current();
    set_activity_for_generation(
        app,
        generation,
        if stop_after_start { Activity::Transcribing } else { Activity::Listening },
        true,
    );
    if stop_after_start {
        stop.stop();
    }
    Ok((recorder, started))
}

/// An error never discards the words spoken so far: they stay in `text`
/// while the plain reason goes into `error_detail` underneath.
fn apply_error(ui: &mut IslandState, message: &str) {
    ui.phase = IslandPhase::Error;
    ui.error_detail = message.to_owned();
    ui.level = 0.0;
}

fn stop_generation(app: &AppHandle, generation: u64) {
    let state = app.state::<AppState>();
    let stop = {
        let session = lock(&state.dictation);
        if session.machine.is_sending(generation) {
            session.audio_stop.as_ref().filter(|(current, _)| *current == generation).map(|(_, stop)| stop.clone())
        } else {
            None
        }
    };
    set_activity_for_generation(app, generation, Activity::Transcribing, true);
    if let Some(stop) = stop {
        stop.stop();
    }
}

fn cancel_generation(app: &AppHandle, generation: u64) {
    crate::island::invalidate(app, generation);
    let state = app.state::<AppState>();
    let trace =
        lock(&state.dictation).trace.as_ref().filter(|(current, _)| *current == generation).map(|(_, t)| t.clone());
    if let Some(trace) = trace {
        trace.cancelled();
    }
    let (stop, transport) = {
        let mut session = lock(&state.dictation);
        if let Some((current, cancellation)) = session.cancellation.as_ref()
            && *current == generation
        {
            cancellation.store(true, Ordering::Release);
        }
        if let Some((current, Some(target))) = session.delivery_target.as_ref()
            && *current == generation
        {
            // This shares the final paste lock, so cancellation either wins
            // before Paste or the completed delivery linearizes first.
            target.cancel();
        }
        let stop = take_generation(&mut session.audio_stop, generation);
        let transport = take_generation(&mut session.transport, generation);
        (stop, transport)
    };
    if let Some(stop) = stop {
        stop.stop();
    }
    if let Some(transport) = transport {
        runtime::StreamTransport::request_cancel(transport.as_ref());
    }
    crate::island::dismiss(app, generation);
    set_activity_for_generation(app, generation, Activity::Idle, false);
    drop_stale_early_audio(&state);
}

fn take_generation<T>(slot: &mut Option<(u64, T)>, generation: u64) -> Option<T> {
    match slot.take() {
        Some((current, value)) if current == generation => Some(value),
        Some(other) => {
            *slot = Some(other);
            None
        }
        None => None,
    }
}

/// The last dictated text and when it was written into a field.
static SPOKEN: std::sync::Mutex<Option<(String, Instant)>> = std::sync::Mutex::new(None);
const SPOKEN_FOR: Duration = Duration::from_secs(30);

/// The text dictated a moment ago. The check then knows that it was spoken,
/// not pasted. An older one is dropped.
pub fn just_spoken() -> Option<String> {
    let mut spoken = lock(&SPOKEN);
    if spoken.as_ref().is_some_and(|(_, at)| at.elapsed() > SPOKEN_FOR) {
        *spoken = None;
    }
    spoken.as_ref().map(|(text, _)| text.clone())
}

fn store_delivery_target(
    state: &AppState,
    generation: u64,
    target: Option<DeliveryTarget>,
    cancellation: &AtomicBool,
) -> bool {
    let mut session = lock(&state.dictation);
    if cancellation.load(Ordering::Acquire) || !session.machine.is_starting(generation) {
        if let Some(target) = target {
            target.cancel();
        }
        return false;
    }
    session.delivery_target = Some((generation, target));
    true
}

fn store_transport(
    state: &AppState,
    generation: u64,
    transport: Arc<HttpStreamTransport>,
    cancellation: &AtomicBool,
) -> bool {
    let mut session = lock(&state.dictation);
    if cancellation.load(Ordering::Acquire) || !session.machine.is_starting(generation) {
        return false;
    }
    session.transport = Some((generation, transport));
    true
}

fn is_start_cancelled(state: &AppState, generation: u64, cancellation: &AtomicBool) -> bool {
    cancellation.load(Ordering::Acquire) || !lock(&state.dictation).machine.is_starting(generation)
}

fn finish_generation(app: &AppHandle, generation: u64, cancellation: &AtomicBool) {
    let state = app.state::<AppState>();
    let trace = {
        let mut session = lock(&state.dictation);
        session.machine.finish(generation);
        if session.cancellation.as_ref().is_some_and(|(current, _)| *current == generation) {
            session.cancellation = None;
        }
        if session.audio_stop.as_ref().is_some_and(|(current, _)| *current == generation) {
            session.audio_stop = None;
        }
        if session.transport.as_ref().is_some_and(|(current, _)| *current == generation) {
            session.transport = None;
        }
        if session.delivery_target.as_ref().is_some_and(|(current, _)| *current == generation) {
            session.delivery_target = None;
        }
        match session.trace.take() {
            Some((current, trace)) if current == generation => Some(trace),
            other => {
                session.trace = other;
                None
            }
        }
    };
    if let Some(trace) = trace {
        trace.finished();
    }
    drop_stale_early_audio(&state);
    if cancellation.load(Ordering::Acquire) {
        crate::island::dismiss(app, generation);
    }
    set_activity_for_generation(app, generation, Activity::Idle, false);
}

struct AppStreamSink {
    app: AppHandle,
    generation: u64,
    cancellation: Arc<AtomicBool>,
    target: Option<DeliveryTarget>,
    /// The words belong into the field of the first launch.
    into_first_run: bool,
    ui: IslandState,
    trace: Arc<DictationTrace>,
}

impl AppStreamSink {
    fn publish_current(&self) -> bool {
        if self.cancellation.load(Ordering::Acquire) {
            return false;
        }
        let state = self.app.state::<AppState>();
        let stale = {
            let session = lock(&state.dictation);
            self.cancellation.load(Ordering::Acquire)
                || !runtime::generation_is_current(&session.machine, self.generation)
        };
        if stale {
            return false;
        }
        let published = crate::island::publish(&self.app, &self.ui);
        let still_current = {
            let session = lock(&state.dictation);
            !self.cancellation.load(Ordering::Acquire)
                && runtime::generation_is_current(&session.machine, self.generation)
        };
        if !still_current {
            crate::island::dismiss(&self.app, self.generation);
            return false;
        }
        published
    }
}

impl runtime::StreamSink for AppStreamSink {
    fn audio_level(&mut self, level: f32, elapsed_ms: u64) {
        self.ui.level = level.clamp(0.0, 1.0);
        self.ui.elapsed_ms = elapsed_ms;
        self.publish_current();
    }

    fn partial(&mut self, text: &str) {
        if self.ui.phase != IslandPhase::Processing {
            self.ui.phase = IslandPhase::Recording;
        }
        self.ui.text.clear();
        self.ui.text.push_str(text);
        self.publish_current();
    }

    fn processing(&mut self) {
        if self.cancellation.load(Ordering::Acquire) {
            return;
        }
        let state = self.app.state::<AppState>();
        {
            let mut session = lock(&state.dictation);
            if session.machine.is_recording(self.generation) {
                session.machine.stop_generation(self.generation);
            }
        }
        self.ui.phase = IslandPhase::Processing;
        self.ui.level = 0.0;
        self.publish_current();
        set_activity_for_generation(&self.app, self.generation, Activity::Transcribing, true);
    }

    fn deliver_final(
        &mut self,
        text: &str,
        counted_words: &[api::DictationWordUse],
        unedited: bool,
    ) -> DeliveryOutcome {
        if self.cancellation.load(Ordering::Acquire) {
            return DeliveryOutcome::Suppressed { reason: selection::CopyReason::Cancelled };
        }
        let state = self.app.state::<AppState>();
        // Before the paste: the reader can see the new text at once.
        *lock(&SPOKEN) = Some((text.to_owned(), Instant::now()));
        let shown_here = self.into_first_run && crate::first_run::insert_words(&self.app, text);
        let outcome = if shown_here {
            DeliveryOutcome::Inserted
        } else {
            selection::deliver_to_target_cancellable(
                state.platform.as_ref(),
                self.target.as_ref(),
                text,
                Some(&self.cancellation),
            )
        };
        let route = match self.target.as_ref() {
            Some(target) if target.presentation_anchor().is_some() => "paste into the focused field",
            Some(_) => "paste into the app",
            None if shown_here => "the field of the first launch",
            None => "copy only",
        };
        self.trace.step(&delivery_line(route, &outcome));
        match &outcome {
            DeliveryOutcome::Inserted => {
                self.ui.phase = IslandPhase::Inserted;
                self.ui.text = text.to_owned();
                self.ui.counted_words = counted_words.to_vec();
                self.ui.unedited = unedited;
                self.ui.level = 0.0;
                self.publish_current();
            }
            DeliveryOutcome::Copied { .. } => {
                self.ui.phase = IslandPhase::Copied;
                self.ui.text = text.to_owned();
                self.ui.level = 0.0;
                self.publish_current();
            }
            DeliveryOutcome::CopyFailed { reason } => {
                self.ui.phase = IslandPhase::Error;
                self.ui.text = text.to_owned();
                self.ui.error_detail = match reason {
                    selection::CopyReason::ClipboardChanged => {
                        "The clipboard changed before dictation could be copied."
                    }
                    _ => "The clipboard is not available.",
                }
                .to_owned();
                self.ui.level = 0.0;
                self.publish_current();
            }
            DeliveryOutcome::Suppressed { .. } => {}
        }
        if !matches!(outcome, DeliveryOutcome::Suppressed { .. }) {
            // An accepted final may complete a word of the day; the fetch
            // runs on its own thread and never blocks delivery.
            crate::daily_words::request_refresh(&self.app);
        }
        outcome
    }

    fn error(&mut self, message: &str) {
        // Callers log the classified failure first; this only covers a path
        // that reported an error to the learner without one.
        self.trace.failed_unclassified();
        if self.cancellation.load(Ordering::Acquire) {
            crate::island::dismiss(&self.app, self.generation);
            return;
        }
        let state = self.app.state::<AppState>();
        {
            let mut session = lock(&state.dictation);
            session.machine.failed_to_start(self.generation);
        }
        // The spoken words stay visible; the plain reason goes underneath.
        apply_error(&mut self.ui, message);
        self.publish_current();
        set_activity_for_generation(&self.app, self.generation, Activity::Idle, false);
    }

    fn cancelled(&mut self) {
        crate::island::dismiss(&self.app, self.generation);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dictation_state::PublicPhase;

    #[test]
    fn stop_and_cancel_effects_keep_the_machine_generation_fences() {
        let now = Instant::now();
        let mut machine = DictationMachine::default();
        assert_eq!(machine.key_down(now, false), Effect::None);
        let generation = machine.status(now).generation;
        assert_eq!(machine.key_up(now + Duration::from_millis(5)), Effect::Start { generation, latched: true });
        assert!(!machine.started(generation, now + Duration::from_millis(10)));
        assert_eq!(machine.stop(), Effect::Stop { generation });
        assert_eq!(machine.status(now).phase, PublicPhase::Sending);
        assert_eq!(machine.cancel(), Effect::Cancel { generation });
        assert_eq!(machine.status(now).phase, PublicPhase::Idle);
    }

    #[test]
    fn error_keeps_the_spoken_words_and_adds_one_plain_line() {
        let mut ui = IslandState {
            recording_id: 9,
            phase: IslandPhase::Recording,
            text: "Hello, this is a live".into(),
            level: 0.6,
            elapsed_ms: 4000,
            max_duration_seconds: 900,
            app_name: "Editor".into(),
            app_icon: None,
            mode: IslandMode::Stream,
            anchor: None,
            counted_words: Vec::new(),
            unedited: false,
            today_words: None,
            error_detail: String::new(),
        };
        apply_error(&mut ui, "Check your connection and try again.");
        assert_eq!(ui.phase, IslandPhase::Error);
        assert_eq!(ui.text, "Hello, this is a live");
        assert_eq!(ui.error_detail, "Check your connection and try again.");
    }

    #[test]
    fn island_dismiss_cancels_only_the_matching_active_take() {
        let now = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(now, false);
        let first = machine.status(now).generation;
        machine.key_up(now + Duration::from_millis(5));
        assert!(dismiss_should_cancel(&machine, first));
        machine.cancel();
        machine.key_down(now + Duration::from_secs(1), false);
        let second = machine.status(now + Duration::from_secs(1)).generation;
        assert!(!dismiss_should_cancel(&machine, first));
        assert!(!dismiss_should_cancel(&machine, second), "pending input has not started a visible island");
        machine.key_up(now + Duration::from_secs(1) + Duration::from_millis(5));
        assert!(dismiss_should_cancel(&machine, second));
        machine.started(second, now + Duration::from_secs(1) + Duration::from_millis(10));
        machine.stop();
        assert!(dismiss_should_cancel(&machine, second));
        machine.finish(second);
        assert!(!dismiss_should_cancel(&machine, second));
    }

    #[test]
    fn stale_generation_cannot_clear_new_recording_tray_activity() {
        let now = Instant::now();
        let mut machine = DictationMachine::default();
        machine.toggle(now);
        let old_generation = machine.status(now).generation;
        machine.started(old_generation, now + Duration::from_millis(10));
        machine.cancel();
        machine.toggle(now + Duration::from_secs(1));
        let current_generation = machine.status(now + Duration::from_secs(1)).generation;

        assert_ne!(old_generation, current_generation);
        assert!(!activity_is_current(&machine, old_generation, false));
        assert!(!activity_is_current(&machine, old_generation, true));
        assert!(activity_is_current(&machine, current_generation, true));
    }
}
