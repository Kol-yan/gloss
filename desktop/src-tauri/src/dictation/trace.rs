//! One short log line per dictation step, so a failed take leaves a trace.
//!
//! Lines carry counts, routes, HTTP-level classes and the time since the key
//! press. They never carry spoken text and never carry server messages.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

use crate::api::ApiError;
use crate::audio::AudioError;
use crate::dictation_state::{Effect, Phase};
use crate::selection::DeliveryOutcome;

const MAX_CODE_CHARS: usize = 48;

#[derive(Default)]
struct TraceState {
    first_frame: bool,
    first_partial: bool,
    /// A failure, a result or a cancellation was logged for this take.
    outcome_logged: bool,
    cancelled: bool,
    ended: bool,
    failure_classes: Vec<String>,
}

pub(crate) struct DictationTrace {
    generation: u64,
    started: Instant,
    state: Mutex<TraceState>,
    write: Arc<dyn Fn(&str) + Send + Sync>,
}

impl DictationTrace {
    pub(crate) fn new(generation: u64, started: Instant) -> Self {
        Self::with_writer(generation, started, Arc::new(|line: &str| log::info!("{line}")))
    }

    fn with_writer(generation: u64, started: Instant, write: Arc<dyn Fn(&str) + Send + Sync>) -> Self {
        Self { generation, started, state: Mutex::new(TraceState::default()), write }
    }

    #[cfg(test)]
    pub(crate) fn capturing(generation: u64, started: Instant) -> (Self, Arc<Mutex<Vec<String>>>) {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let sink = lines.clone();
        let write: Arc<dyn Fn(&str) + Send + Sync> = Arc::new(move |line: &str| {
            sink.lock().unwrap_or_else(PoisonError::into_inner).push(line.to_owned());
        });
        (Self::with_writer(generation, started, write), lines)
    }

    fn state(&self) -> std::sync::MutexGuard<'_, TraceState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn emit(&self, what: &str) {
        let ms = self.started.elapsed().as_millis();
        (self.write)(&format!("[gloss] dictation {}: {what} at {ms} ms", self.generation));
    }

    pub(crate) fn step(&self, what: &str) {
        self.emit(what);
    }

    pub(crate) fn first_audio_frame(&self) {
        if !std::mem::replace(&mut self.state().first_frame, true) {
            self.emit("first audio frame");
        }
    }

    pub(crate) fn first_partial(&self, chars: usize) {
        if !std::mem::replace(&mut self.state().first_partial, true) {
            self.emit(&format!("first partial, {chars} chars"));
        }
    }

    /// Logs each failure class once per take, so the caller that knows the
    /// cause and the sink that reports it to the learner never double-log.
    pub(crate) fn failed(&self, class: &str) {
        {
            let mut state = self.state();
            state.outcome_logged = true;
            if state.failure_classes.iter().any(|logged| logged == class) {
                return;
            }
            state.failure_classes.push(class.to_owned());
        }
        self.emit(&format!("failed: {class}"));
    }

    /// Used by the learner-facing error path: logs only when no caller has
    /// classified the failure yet.
    pub(crate) fn failed_unclassified(&self) {
        let logged = self.state().outcome_logged;
        if !logged {
            self.failed("unclassified");
        }
    }

    pub(crate) fn result(&self, what: &str) {
        self.state().outcome_logged = true;
        self.emit(what);
    }

    pub(crate) fn cancelled(&self) {
        {
            let mut state = self.state();
            state.outcome_logged = true;
            if std::mem::replace(&mut state.cancelled, true) {
                return;
            }
        }
        self.emit("cancelled");
    }

    /// The last line of a take. Ending without any failure, result or
    /// cancellation line is the marker of a silent failure.
    pub(crate) fn finished(&self) {
        let (first, silent) = {
            let mut state = self.state();
            (!std::mem::replace(&mut state.ended, true), !state.outcome_logged)
        };
        if first {
            self.emit(if silent { "ended without a result" } else { "ended" });
        }
    }
}

/// Keeps only [a-z0-9_] so a code can never smuggle free text into the log.
fn sanitize_code(raw: &str) -> String {
    raw.chars()
        .take(MAX_CODE_CHARS)
        .map(|c| {
            let c = c.to_ascii_lowercase();
            if c.is_ascii_lowercase() || c.is_ascii_digit() { c } else { '_' }
        })
        .collect()
}

pub(crate) fn sanitize_class(raw: &str) -> String {
    sanitize_code(raw)
}

/// The server's own message is never part of the class.
pub(crate) fn api_error_class(error: &ApiError) -> String {
    match error {
        ApiError::Network => "network".into(),
        ApiError::BadResponse => "bad_response".into(),
        ApiError::Unauthorized => "unauthorized".into(),
        ApiError::ProviderPaused { .. } => "provider_paused".into(),
        ApiError::Server { code, .. } => format!("server:{}", sanitize_code(code)),
        ApiError::TextsForgotten { .. } => "server:texts_forgotten".into(),
        #[cfg(test)]
        ApiError::InvalidInvite => "invalid_invite".into(),
    }
}

pub(crate) fn audio_error_class(error: &AudioError) -> &'static str {
    match error {
        AudioError::NoDevice => "no_device",
        AudioError::Unavailable => "unavailable",
        AudioError::DeviceError => "device_error",
        AudioError::QueueOverflow => "queue_overflow",
        AudioError::Conversion => "conversion",
        AudioError::InvalidDuration => "invalid_duration",
        AudioError::Cancelled => "cancelled",
    }
}

pub(crate) fn delivery_line(route: &str, outcome: &DeliveryOutcome) -> String {
    match outcome {
        DeliveryOutcome::Inserted => format!("insert route {route}: pasted"),
        DeliveryOutcome::Copied { reason } => format!("insert route {route}: copied ({reason:?})"),
        DeliveryOutcome::CopyFailed { reason } => format!("insert route {route}: copy failed ({reason:?})"),
        DeliveryOutcome::Suppressed { reason } => format!("insert route {route}: refused ({reason:?})"),
    }
}

/// The answer to the stop request, which asks the server for the final,
/// cleaned transcript: the HTTP status, or `unavailable` when no HTTP answer
/// arrived, and what it meant. Never the server's message.
pub(crate) fn cleanup_answer_line(http_status: Option<u16>, meaning: &str) -> String {
    match http_status {
        Some(status) => format!("cleanup request: HTTP status={status}, {meaning}"),
        None => format!("cleanup request: HTTP status=unavailable, {meaning}"),
    }
}

/// One line for a key or menu event: what the machine did with it and why a
/// press may have done nothing.
pub(crate) fn key_line(event: &str, phase: Phase, effect: Effect) -> String {
    let what = match (effect, phase) {
        (Effect::Start { generation, latched: true }, _) => format!("take {generation} starts hands-free"),
        (Effect::Start { generation, latched: false }, _) => format!("take {generation} starts"),
        (Effect::StartAndStop { generation }, _) => format!("take {generation} starts and stops at once"),
        (Effect::Stop { generation }, _) => format!("take {generation} stops, sending"),
        (Effect::Cancel { generation }, _) => format!("take {generation} cancelled"),
        (Effect::None, Phase::Idle) => "ignored, idle".into(),
        (Effect::None, Phase::Pending { generation, suppressed: true, .. }) => {
            format!("take {generation} is a chord, no recording")
        }
        (Effect::None, Phase::Pending { generation, .. }) => format!("take {generation} waits for the hold"),
        (Effect::None, Phase::Starting { generation, .. }) => format!("ignored, take {generation} is starting"),
        (Effect::None, Phase::Recording { generation, .. }) => format!("ignored, take {generation} is recording"),
        (Effect::None, Phase::Sending { generation }) => format!("ignored, take {generation} is sending"),
    };
    format!("[gloss] dictation key {event}: {what}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn lines(captured: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
        captured.lock().unwrap().clone()
    }

    #[test]
    fn lines_carry_generation_step_and_milliseconds() {
        let (trace, captured) = DictationTrace::capturing(7, Instant::now() - Duration::from_millis(250));
        trace.step("recording starts");
        let lines = lines(&captured);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with("[gloss] dictation 7: recording starts at "), "{}", lines[0]);
        let ms: u128 = lines[0].trim_end_matches(" ms").rsplit(' ').next().unwrap().parse().unwrap();
        assert!(ms >= 250);
        assert!(lines[0].len() < 120);
    }

    #[test]
    fn first_frame_and_first_partial_log_once() {
        let (trace, captured) = DictationTrace::capturing(1, Instant::now());
        trace.first_audio_frame();
        trace.first_audio_frame();
        trace.first_partial(5);
        trace.first_partial(9);
        let lines = lines(&captured);
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("first audio frame"));
        assert!(lines[1].contains("first partial, 5 chars"));
    }

    #[test]
    fn finished_marks_a_silent_failure_only_when_nothing_was_logged() {
        let (silent, captured) = DictationTrace::capturing(1, Instant::now());
        silent.finished();
        silent.finished();
        let silent_lines = lines(&captured);
        assert_eq!(silent_lines.len(), 1);
        assert!(silent_lines[0].contains("ended without a result"));

        for mark in [
            (|t: &DictationTrace| t.failed("network")) as fn(&DictationTrace),
            |t| t.result("final transcript, 3 chars"),
            |t| t.cancelled(),
        ] {
            let (trace, captured) = DictationTrace::capturing(2, Instant::now());
            mark(&trace);
            trace.finished();
            let lines = lines(&captured);
            let last = lines.last().unwrap();
            assert!(last.contains(": ended at "), "{last}");
        }
    }

    #[test]
    fn failures_log_once_per_class_and_the_sink_does_not_double_log() {
        let (trace, captured) = DictationTrace::capturing(3, Instant::now());
        trace.failed("network");
        trace.failed("network");
        trace.failed_unclassified();
        assert_eq!(lines(&captured).len(), 1);
        let (bare, captured) = DictationTrace::capturing(4, Instant::now());
        bare.failed_unclassified();
        assert!(lines(&captured)[0].contains("failed: unclassified"));
    }

    #[test]
    fn api_error_class_never_contains_the_server_message() {
        let error = ApiError::Server { code: "Rate Limited!/x".into(), message: "secret spoken words".into() };
        let class = api_error_class(&error);
        assert_eq!(class, "server:rate_limited__x");
        assert!(!class.contains("secret"));
        let long = ApiError::Server { code: "a".repeat(200), message: String::new() };
        assert_eq!(api_error_class(&long).len(), "server:".len() + MAX_CODE_CHARS);
        assert_eq!(api_error_class(&ApiError::Network), "network");
        assert_eq!(api_error_class(&ApiError::BadResponse), "bad_response");
        assert_eq!(api_error_class(&ApiError::Unauthorized), "unauthorized");
        assert_eq!(
            api_error_class(&ApiError::ProviderPaused { retry_at_ms: 5, fallback_configured: None }),
            "provider_paused"
        );
    }

    #[test]
    fn delivery_line_covers_the_four_outcomes() {
        use crate::selection::CopyReason;
        let route = "paste into the app";
        assert_eq!(delivery_line(route, &DeliveryOutcome::Inserted), "insert route paste into the app: pasted");
        assert!(
            delivery_line(route, &DeliveryOutcome::Copied { reason: CopyReason::TargetChanged })
                .ends_with("copied (TargetChanged)")
        );
        assert!(
            delivery_line(route, &DeliveryOutcome::CopyFailed { reason: CopyReason::ClipboardUnavailable })
                .ends_with("copy failed (ClipboardUnavailable)")
        );
        assert!(
            delivery_line(route, &DeliveryOutcome::Suppressed { reason: CopyReason::Cancelled })
                .ends_with("refused (Cancelled)")
        );
    }

    #[test]
    fn key_line_names_an_ignored_press_while_the_previous_take_is_sending() {
        let line = key_line("down", Phase::Sending { generation: 6 }, Effect::None);
        assert_eq!(line, "[gloss] dictation key down: ignored, take 6 is sending");
        let waiting = key_line(
            "down",
            Phase::Pending { generation: 7, started: Instant::now(), suppressed: false },
            Effect::None,
        );
        assert_eq!(waiting, "[gloss] dictation key down: take 7 waits for the hold");
        assert!(
            key_line(
                "up",
                Phase::Starting { generation: 7, latched: true, stop_after_start: false },
                Effect::Start { generation: 7, latched: true }
            )
            .contains("take 7 starts hands-free")
        );
    }

    #[test]
    fn audio_classes_are_snake_case() {
        assert_eq!(audio_error_class(&AudioError::NoDevice), "no_device");
        assert_eq!(audio_error_class(&AudioError::QueueOverflow), "queue_overflow");
    }
}
