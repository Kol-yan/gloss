//! Audio and event pump shared by live capture, saved recordings, and stub tests.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender, TryRecvError, TrySendError};
use std::thread;
use std::time::{Duration, Instant};

use crate::api::{
    ApiError, DictationWordUse, SpeechStreamControlStatus, SpeechStreamEvent, SpeechStreamEventsResponse,
};
use crate::audio::{AudioError, Pcm16Frame, StreamRead, StreamingRecorder};
use crate::selection::DeliveryOutcome;

use super::trace::{DictationTrace, api_error_class, audio_error_class, cleanup_answer_line, sanitize_class};

const AUDIO_FRAMES_PER_POST: usize = 4;
const MAX_AUDIO_POST_BYTES: usize = 16 * 1024;
const STREAM_SAMPLE_RATE: u64 = 16_000;
const CAPTURE_POLL: Duration = Duration::from_millis(20);
const EVENT_POLL: Duration = Duration::from_millis(20);

pub(crate) trait AudioInput {
    fn recv_timeout(&mut self, timeout: Duration) -> Result<StreamRead, AudioError>;
    fn request_stop(&self);
    fn transport_failed(&self) {
        self.request_stop();
    }
}

impl AudioInput for StreamingRecorder {
    fn recv_timeout(&mut self, timeout: Duration) -> Result<StreamRead, AudioError> {
        StreamingRecorder::recv_timeout(self, timeout)
    }

    fn request_stop(&self) {
        self.stop();
    }
}

/// Keeps every frame locally while the live pump sends a copy over HTTP.
pub(crate) struct RecordingInput<T> {
    input: T,
    samples: Vec<i16>,
    sample_limit: usize,
}

impl<T: AudioInput> RecordingInput<T> {
    pub(crate) fn new(input: T, duration_seconds: u32) -> Self {
        Self { input, samples: Vec::new(), sample_limit: duration_seconds as usize * STREAM_SAMPLE_RATE as usize }
    }

    pub(crate) fn into_samples(self) -> Vec<i16> {
        self.samples
    }
}

impl<T: AudioInput> AudioInput for &mut RecordingInput<T> {
    fn recv_timeout(&mut self, timeout: Duration) -> Result<StreamRead, AudioError> {
        let mut read = self.input.recv_timeout(timeout)?;
        if let StreamRead::Frame(frame) = &mut read {
            frame.samples.truncate(self.sample_limit.saturating_sub(self.samples.len()));
            self.samples.extend_from_slice(&frame.samples);
            if self.samples.len() == self.sample_limit {
                self.request_stop();
            }
        }
        Ok(read)
    }

    fn request_stop(&self) {
        self.input.request_stop();
    }

    fn transport_failed(&self) {
        // The microphone can finish locally even if this provider cannot.
    }
}

pub(crate) struct ReplayInput<'a> {
    frames: std::slice::Chunks<'a, i16>,
}

impl<'a> ReplayInput<'a> {
    pub(crate) fn new(samples: &'a [i16]) -> Self {
        Self { frames: samples.chunks(320) }
    }
}

impl AudioInput for ReplayInput<'_> {
    fn recv_timeout(&mut self, _timeout: Duration) -> Result<StreamRead, AudioError> {
        Ok(match self.frames.next() {
            Some(samples) => StreamRead::Frame(Pcm16Frame { samples: samples.to_vec(), level: 0.0 }),
            None => StreamRead::End(crate::audio::StreamEndReason::Stopped),
        })
    }

    fn request_stop(&self) {}
}

pub(crate) trait StreamTransport: Send + Sync + 'static {
    fn send_audio(&self, sequence: u64, bytes: &[u8]) -> Result<u64, ApiError>;
    fn poll_events(&self, after: u64) -> Result<SpeechStreamEventsResponse, ApiError>;
    /// The stop request also asks the server for the final, cleaned transcript.
    /// Returns the HTTP status of the answer (`None` without an HTTP answer)
    /// beside the result, for the dictation log.
    fn stop(&self, last_audio_sequence: i64) -> (Option<u16>, Result<SpeechStreamControlStatus, ApiError>);
    /// Must return immediately; the HTTP implementation dispatches cancellation
    /// on a separate worker so it can interrupt an in-flight send or poll.
    fn request_cancel(&self);
}

pub(crate) trait StreamSink {
    fn audio_level(&mut self, level: f32, elapsed_ms: u64);
    fn partial(&mut self, text: &str);
    fn processing(&mut self);
    fn deliver_final(&mut self, text: &str, counted_words: &[DictationWordUse], unedited: bool) -> DeliveryOutcome;
    fn error(&mut self, message: &str);
    fn cancelled(&mut self);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuntimeOutcome {
    Inserted,
    Copied,
    Suppressed,
    Failed,
    Cancelled,
}

#[expect(clippy::too_many_arguments, reason = "internal helper keeps its call shape")]
pub(crate) fn run_stream_session(
    mut audio: impl AudioInput,
    transport: Arc<dyn StreamTransport>,
    sink: &mut dyn StreamSink,
    cancelled: Arc<AtomicBool>,
    max_duration_seconds: u32,
    origin: &str,
    recording_started: Instant,
    trace: &DictationTrace,
) -> RuntimeOutcome {
    let sample_limit = u64::from(max_duration_seconds) * STREAM_SAMPLE_RATE;
    if sample_limit == 0 {
        audio.request_stop();
        transport.request_cancel();
        trace.failed("time_limit");
        sink.error("This dictation time limit is not supported.");
        return RuntimeOutcome::Failed;
    }
    let (event_tx, event_rx) = mpsc::sync_channel(4);
    let poll_cancelled = cancelled.clone();
    let poll_transport = transport.clone();
    thread::spawn(move || poll_events(poll_transport, poll_cancelled, event_tx));

    let mut audio_batch = Vec::with_capacity(AUDIO_FRAMES_PER_POST);
    let mut audio_sequence = 0_u64;
    let mut captured_samples = 0_u64;
    let mut latest_level = 0.0_f32;
    let mut stop_sent = false;
    let mut cap_reached = false;

    loop {
        if cancelled.load(Ordering::Acquire) {
            audio.request_stop();
            transport.request_cancel();
            trace.cancelled();
            sink.cancelled();
            return RuntimeOutcome::Cancelled;
        }

        loop {
            match event_rx.try_recv() {
                Ok(Ok(events)) => {
                    if let Some(outcome) =
                        handle_events(&events, stop_sent, cap_reached, sink, &cancelled, &mut audio, &transport, trace)
                    {
                        return outcome;
                    }
                }
                Ok(Err(error)) => {
                    if cancelled.load(Ordering::Acquire) {
                        trace.cancelled();
                        sink.cancelled();
                        return RuntimeOutcome::Cancelled;
                    }
                    audio.transport_failed();
                    transport.request_cancel();
                    trace.failed(&api_error_class(&error));
                    sink.error(&error.learner_message(origin));
                    return RuntimeOutcome::Failed;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    if cancelled.load(Ordering::Acquire) {
                        trace.cancelled();
                        sink.cancelled();
                        return RuntimeOutcome::Cancelled;
                    }
                    audio.transport_failed();
                    transport.request_cancel();
                    trace.failed("events_disconnected");
                    sink.error("Live dictation stopped unexpectedly. Please try again.");
                    return RuntimeOutcome::Failed;
                }
            }
        }

        if cancelled.load(Ordering::Acquire) {
            continue;
        }

        if stop_sent {
            match event_rx.recv_timeout(EVENT_POLL) {
                Ok(Ok(events)) => {
                    if let Some(outcome) =
                        handle_events(&events, true, cap_reached, sink, &cancelled, &mut audio, &transport, trace)
                    {
                        return outcome;
                    }
                }
                Ok(Err(error)) => {
                    if cancelled.load(Ordering::Acquire) {
                        trace.cancelled();
                        sink.cancelled();
                        return RuntimeOutcome::Cancelled;
                    }
                    transport.request_cancel();
                    trace.failed(&api_error_class(&error));
                    sink.error(&error.learner_message(origin));
                    return RuntimeOutcome::Failed;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    if cancelled.load(Ordering::Acquire) {
                        trace.cancelled();
                        sink.cancelled();
                        return RuntimeOutcome::Cancelled;
                    }
                    transport.request_cancel();
                    trace.failed("events_disconnected");
                    sink.error("Live dictation stopped unexpectedly. Please try again.");
                    return RuntimeOutcome::Failed;
                }
            }
            continue;
        }

        match audio.recv_timeout(CAPTURE_POLL) {
            Ok(StreamRead::Frame(mut frame)) => {
                trace.first_audio_frame();
                let remaining = sample_limit.saturating_sub(captured_samples);
                if remaining == 0 {
                    cap_reached = true;
                    audio.request_stop();
                    if !audio_batch.is_empty()
                        && let Err(error) = send_audio_batch(&transport, &mut audio_batch, &mut audio_sequence)
                    {
                        if cancelled.load(Ordering::Acquire) {
                            transport.request_cancel();
                            trace.cancelled();
                            sink.cancelled();
                            return RuntimeOutcome::Cancelled;
                        }
                        transport.request_cancel();
                        trace.failed(&api_error_class(&error));
                        sink.error(&error.learner_message(origin));
                        return RuntimeOutcome::Failed;
                    }
                    if let Err(outcome) = stop_after_audio(&transport, sink, &cancelled, audio_sequence, origin, trace)
                    {
                        return outcome;
                    }
                    stop_sent = true;
                    continue;
                }
                let accepted_samples = frame.samples.len().min(remaining as usize);
                frame.samples.truncate(accepted_samples);
                frame.level = sample_level(&frame.samples);
                latest_level = frame.level;
                sink.audio_level(latest_level, elapsed_ms(recording_started));
                captured_samples += accepted_samples as u64;
                audio_batch.push(frame);
                if captured_samples == sample_limit {
                    cap_reached = true;
                    audio.request_stop();
                }
                if audio_batch.len() >= AUDIO_FRAMES_PER_POST || cap_reached {
                    if let Err(error) = send_audio_batch(&transport, &mut audio_batch, &mut audio_sequence) {
                        if cancelled.load(Ordering::Acquire) {
                            audio.request_stop();
                            transport.request_cancel();
                            trace.cancelled();
                            sink.cancelled();
                            return RuntimeOutcome::Cancelled;
                        }
                        audio.transport_failed();
                        transport.request_cancel();
                        trace.failed(&api_error_class(&error));
                        sink.error(&error.learner_message(origin));
                        return RuntimeOutcome::Failed;
                    }
                    if cap_reached {
                        if let Err(outcome) =
                            stop_after_audio(&transport, sink, &cancelled, audio_sequence, origin, trace)
                        {
                            return outcome;
                        }
                        stop_sent = true;
                    }
                }
            }
            Ok(StreamRead::Timeout) => sink.audio_level(latest_level, elapsed_ms(recording_started)),
            Ok(StreamRead::End(_reason)) => {
                if cancelled.load(Ordering::Acquire) {
                    audio.request_stop();
                    transport.request_cancel();
                    trace.cancelled();
                    sink.cancelled();
                    return RuntimeOutcome::Cancelled;
                }
                if !audio_batch.is_empty()
                    && let Err(error) = send_audio_batch(&transport, &mut audio_batch, &mut audio_sequence)
                {
                    if cancelled.load(Ordering::Acquire) {
                        trace.cancelled();
                        sink.cancelled();
                        transport.request_cancel();
                        return RuntimeOutcome::Cancelled;
                    }
                    transport.request_cancel();
                    trace.failed(&api_error_class(&error));
                    sink.error(&error.learner_message(origin));
                    return RuntimeOutcome::Failed;
                }
                if let Err(outcome) = stop_after_audio(&transport, sink, &cancelled, audio_sequence, origin, trace) {
                    return outcome;
                }
                stop_sent = true;
            }
            Err(error) => {
                if cancelled.load(Ordering::Acquire) || error == AudioError::Cancelled {
                    audio.request_stop();
                    transport.request_cancel();
                    trace.cancelled();
                    sink.cancelled();
                    return RuntimeOutcome::Cancelled;
                }
                audio.request_stop();
                transport.request_cancel();
                trace.failed(audio_error_class(&error));
                sink.error(&audio_error_message(&error));
                return RuntimeOutcome::Failed;
            }
        }
    }
}

fn send_audio_batch(
    transport: &Arc<dyn StreamTransport>,
    frames: &mut Vec<Pcm16Frame>,
    sequence: &mut u64,
) -> Result<(), ApiError> {
    let bytes_len = frames.iter().map(|frame| frame.samples.len() * 2).sum::<usize>();
    if bytes_len == 0 || bytes_len > MAX_AUDIO_POST_BYTES {
        return Err(ApiError::BadResponse);
    }
    let mut bytes = Vec::with_capacity(bytes_len);
    for frame in frames.iter() {
        bytes.extend_from_slice(&frame.bytes_le());
    }
    let accepted = transport.send_audio(*sequence, &bytes)?;
    if accepted != *sequence {
        return Err(ApiError::BadResponse);
    }
    *sequence = sequence.checked_add(1).ok_or(ApiError::BadResponse)?;
    frames.clear();
    Ok(())
}

fn stop_after_audio(
    transport: &Arc<dyn StreamTransport>,
    sink: &mut dyn StreamSink,
    cancelled: &AtomicBool,
    audio_sequence: u64,
    origin: &str,
    trace: &DictationTrace,
) -> Result<(), RuntimeOutcome> {
    if cancelled.load(Ordering::Acquire) {
        transport.request_cancel();
        trace.cancelled();
        sink.cancelled();
        return Err(RuntimeOutcome::Cancelled);
    }
    sink.processing();
    let last_sequence = audio_sequence.checked_sub(1).map_or(-1, |sequence| sequence as i64);
    trace.step(&format!("cleanup requested: stop after {audio_sequence} audio posts"));
    let (http_status, result) = transport.stop(last_sequence);
    match result {
        Ok(SpeechStreamControlStatus::Stopping) => {
            trace.step(&cleanup_answer_line(http_status, "accepted"));
            Ok(())
        }
        Ok(SpeechStreamControlStatus::Cancelled) => {
            trace.step(&cleanup_answer_line(http_status, "stream already cancelled"));
            trace.cancelled();
            sink.cancelled();
            Err(RuntimeOutcome::Cancelled)
        }
        Err(error) => {
            let class = api_error_class(&error);
            trace.step(&cleanup_answer_line(http_status, &format!("failed ({class})")));
            if cancelled.load(Ordering::Acquire) {
                transport.request_cancel();
                trace.cancelled();
                sink.cancelled();
                return Err(RuntimeOutcome::Cancelled);
            }
            transport.request_cancel();
            trace.failed(&class);
            sink.error(&error.learner_message(origin));
            Err(RuntimeOutcome::Failed)
        }
    }
}

fn poll_events(
    transport: Arc<dyn StreamTransport>,
    cancelled: Arc<AtomicBool>,
    sender: SyncSender<Result<SpeechStreamEventsResponse, ApiError>>,
) {
    let mut cursor = 0_u64;
    while !cancelled.load(Ordering::Acquire) {
        let response = match transport.poll_events(cursor) {
            Ok(response) => response,
            Err(error) => {
                send_cancellable(&sender, Err(error), &cancelled);
                return;
            }
        };
        let terminal = response
            .events
            .iter()
            .any(|event| matches!(event, SpeechStreamEvent::Final { .. } | SpeechStreamEvent::Error { .. }));
        let empty = response.events.is_empty();
        cursor = response.next_event_id;
        if !send_cancellable(&sender, Ok(response), &cancelled) || terminal {
            return;
        }
        if empty {
            thread::sleep(Duration::from_millis(5));
        }
    }
}

fn send_cancellable<T>(sender: &SyncSender<T>, mut value: T, cancelled: &AtomicBool) -> bool {
    loop {
        if cancelled.load(Ordering::Acquire) {
            return false;
        }
        match sender.try_send(value) {
            Ok(()) => return true,
            Err(TrySendError::Full(returned)) => {
                value = returned;
                thread::sleep(Duration::from_millis(5));
            }
            Err(TrySendError::Disconnected(_)) => return false,
        }
    }
}

#[expect(clippy::too_many_arguments, reason = "internal helper keeps its call shape")]
fn handle_events(
    response: &SpeechStreamEventsResponse,
    stopped: bool,
    cap_reached: bool,
    sink: &mut dyn StreamSink,
    cancelled: &AtomicBool,
    audio: &mut impl AudioInput,
    transport: &Arc<dyn StreamTransport>,
    trace: &DictationTrace,
) -> Option<RuntimeOutcome> {
    for event in &response.events {
        if cancelled.load(Ordering::Acquire) {
            audio.request_stop();
            transport.request_cancel();
            trace.cancelled();
            sink.cancelled();
            return Some(RuntimeOutcome::Cancelled);
        }
        match event {
            SpeechStreamEvent::Ready { .. } => {}
            SpeechStreamEvent::Partial { text, .. } => {
                trace.first_partial(text.chars().count());
                sink.partial(text);
            }
            SpeechStreamEvent::Final { text, counted_words, cleaned, unedited, .. } if stopped || cap_reached => {
                if cancelled.load(Ordering::Acquire) {
                    trace.cancelled();
                    sink.cancelled();
                    return Some(RuntimeOutcome::Cancelled);
                }
                if text.trim().is_empty() {
                    trace.failed("empty_final");
                    sink.error("Nothing was recognized. Try again.");
                    return Some(RuntimeOutcome::Failed);
                }
                let cleanup = if *cleaned { "applied" } else { "not applied" };
                trace.result(&format!("final transcript, {} chars, cleanup {cleanup}", text.chars().count()));
                return Some(match sink.deliver_final(text, counted_words, *unedited) {
                    DeliveryOutcome::Inserted => RuntimeOutcome::Inserted,
                    DeliveryOutcome::Copied { .. } => RuntimeOutcome::Copied,
                    DeliveryOutcome::CopyFailed { .. } => RuntimeOutcome::Failed,
                    DeliveryOutcome::Suppressed { .. } => RuntimeOutcome::Suppressed,
                });
            }
            SpeechStreamEvent::Final { .. } => {
                audio.transport_failed();
                transport.request_cancel();
                trace.failed("final_before_stop");
                sink.error("Live dictation finished before the recording stopped. Please try again.");
                return Some(RuntimeOutcome::Failed);
            }
            SpeechStreamEvent::Error { message, code, .. } => {
                audio.transport_failed();
                transport.request_cancel();
                // Same shape as "server:<code>": a fixed prefix and a sanitized code.
                trace.failed(&format!("stream_error:{}", sanitize_class(&format!("{code:?}"))));
                sink.error(message);
                return Some(RuntimeOutcome::Failed);
            }
        }
    }
    None
}

pub(crate) fn generation_is_current(machine: &crate::dictation_state::DictationMachine, generation: u64) -> bool {
    machine.status(Instant::now()).generation == generation
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
}

fn sample_level(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let mean_square = samples
        .iter()
        .map(|sample| {
            let sample = f64::from(*sample) / f64::from(i16::MAX);
            sample * sample
        })
        .sum::<f64>()
        / samples.len() as f64;
    mean_square.sqrt() as f32
}

/// The pill turns this into "Microphone off" with Allow.
pub(crate) const MICROPHONE_OFF: &str = "The microphone is off for gloss.";

pub(crate) fn audio_error_message(error: &AudioError) -> String {
    match error {
        AudioError::NoDevice => "No microphone was found. Connect one and try again.".into(),
        AudioError::QueueOverflow => "Audio could not keep up with the connection. Please try again.".into(),
        AudioError::DeviceError => "The microphone stopped working. Please try again.".into(),
        AudioError::InvalidDuration => "This dictation time limit is not supported.".into(),
        AudioError::NotAllowed => MICROPHONE_OFF.into(),
        AudioError::Cancelled => "Dictation was cancelled.".into(),
        AudioError::Unavailable | AudioError::Conversion => {
            "The microphone could not be used. Check its privacy permission and try again.".into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;
    use std::sync::atomic::Ordering;

    struct FakeAudio {
        steps: VecDeque<Result<StreamRead, AudioError>>,
        stop_flag: Arc<AtomicBool>,
    }

    impl AudioInput for FakeAudio {
        fn recv_timeout(&mut self, _timeout: Duration) -> Result<StreamRead, AudioError> {
            thread::sleep(Duration::from_millis(10));
            if self.stop_flag.load(Ordering::Acquire) && self.steps.is_empty() {
                return Ok(StreamRead::End(crate::audio::StreamEndReason::Stopped));
            }
            self.steps.pop_front().unwrap_or(Ok(StreamRead::End(crate::audio::StreamEndReason::Stopped)))
        }

        fn request_stop(&self) {
            self.stop_flag.store(true, Ordering::Release);
        }
    }

    struct FakeTransport {
        before_stop: Mutex<VecDeque<SpeechStreamEventsResponse>>,
        after_stop: Mutex<VecDeque<SpeechStreamEventsResponse>>,
        sends: Mutex<Vec<(u64, Vec<u8>)>>,
        order: Mutex<Vec<String>>,
        stopped: AtomicBool,
        cancelled: AtomicBool,
        block_sends: bool,
        send_started: AtomicBool,
        final_after_posts: Option<usize>,
        final_sent: AtomicBool,
        hold_events_until_posts: usize,
        stop_answer: (Option<u16>, Result<SpeechStreamControlStatus, ApiError>),
    }

    impl FakeTransport {
        fn new(before_stop: Vec<SpeechStreamEventsResponse>, after_stop: Vec<SpeechStreamEventsResponse>) -> Self {
            Self {
                before_stop: Mutex::new(before_stop.into()),
                after_stop: Mutex::new(after_stop.into()),
                sends: Mutex::new(Vec::new()),
                order: Mutex::new(Vec::new()),
                stopped: AtomicBool::new(false),
                cancelled: AtomicBool::new(false),
                block_sends: false,
                send_started: AtomicBool::new(false),
                final_after_posts: None,
                final_sent: AtomicBool::new(false),
                hold_events_until_posts: 0,
                stop_answer: (Some(202), Ok(SpeechStreamControlStatus::Stopping)),
            }
        }

        fn blocking() -> Self {
            let mut value = Self::new(Vec::new(), Vec::new());
            value.block_sends = true;
            value
        }

        fn final_after_posts(mut self, count: usize) -> Self {
            self.final_after_posts = Some(count);
            self
        }
    }

    impl StreamTransport for FakeTransport {
        fn send_audio(&self, sequence: u64, bytes: &[u8]) -> Result<u64, ApiError> {
            self.send_started.store(true, Ordering::Release);
            if self.block_sends {
                while !self.cancelled.load(Ordering::Acquire) {
                    thread::sleep(Duration::from_millis(2));
                }
                return Err(ApiError::Network);
            }
            self.order.lock().unwrap().push(format!("send:{sequence}"));
            self.sends.lock().unwrap().push((sequence, bytes.to_vec()));
            Ok(sequence)
        }

        fn poll_events(&self, after: u64) -> Result<SpeechStreamEventsResponse, ApiError> {
            if self.sends.lock().unwrap().len() >= self.hold_events_until_posts
                && let Some(events) = self.before_stop.lock().unwrap().pop_front()
            {
                return Ok(events);
            }
            if self.final_after_posts.is_some_and(|count| self.sends.lock().unwrap().len() >= count)
                && !self.final_sent.swap(true, Ordering::AcqRel)
            {
                return Ok(events(
                    vec![SpeechStreamEvent::Final {
                        id: after + 1,
                        text: "at the limit".into(),
                        raw_text: "at the limit".into(),
                        cleaned: false,
                        duration_seconds: 1.0,
                        counted_words: Vec::new(),
                        unedited: false,
                    }],
                    after + 1,
                ));
            }
            if self.stopped.load(Ordering::Acquire)
                && let Some(events) = self.after_stop.lock().unwrap().pop_front()
            {
                return Ok(events);
            }
            Ok(SpeechStreamEventsResponse { events: Vec::new(), next_event_id: after })
        }

        fn stop(&self, last_audio_sequence: i64) -> (Option<u16>, Result<SpeechStreamControlStatus, ApiError>) {
            self.order.lock().unwrap().push(format!("stop:{last_audio_sequence}"));
            self.stopped.store(true, Ordering::Release);
            self.stop_answer.clone()
        }

        fn request_cancel(&self) {
            self.cancelled.store(true, Ordering::Release);
        }
    }

    #[derive(Default)]
    struct FakeSink {
        phase: &'static str,
        text: String,
        level: f32,
        delivery_count: usize,
        delivery: Option<DeliveryOutcome>,
        text_at_level: Vec<String>,
        phase_before_partial: Vec<&'static str>,
    }

    impl StreamSink for FakeSink {
        fn audio_level(&mut self, level: f32, _elapsed_ms: u64) {
            self.level = level;
            self.text_at_level.push(self.text.clone());
        }
        fn partial(&mut self, text: &str) {
            self.phase_before_partial.push(self.phase);
            if self.phase != "processing" {
                self.phase = "recording";
            }
            self.text = text.into();
        }
        fn processing(&mut self) {
            self.phase = "processing";
        }
        fn deliver_final(
            &mut self,
            text: &str,
            _counted_words: &[DictationWordUse],
            _unedited: bool,
        ) -> DeliveryOutcome {
            self.delivery_count += 1;
            self.text = text.into();
            self.phase = "copied";
            self.delivery.clone().unwrap_or(DeliveryOutcome::Inserted)
        }
        fn error(&mut self, message: &str) {
            self.phase = "error";
            self.text = message.into();
        }
        fn cancelled(&mut self) {
            self.phase = "cancelled";
        }
    }

    fn frame(samples: &[i16]) -> Pcm16Frame {
        Pcm16Frame { samples: samples.to_vec(), level: 0.2 }
    }

    fn events(values: Vec<SpeechStreamEvent>, next_event_id: u64) -> SpeechStreamEventsResponse {
        SpeechStreamEventsResponse { events: values, next_event_id }
    }

    #[test]
    fn provider_error_leaves_the_microphone_open_for_the_rest_of_the_take() {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let audio = FakeAudio {
            steps: (1..=8).map(|sample| Ok(StreamRead::Frame(frame(&[sample])))).collect(),
            stop_flag: stop_flag.clone(),
        };
        let mut recording = RecordingInput::new(audio, 300);
        let transport = Arc::new(FakeTransport::new(
            vec![events(
                vec![SpeechStreamEvent::Error {
                    id: 1,
                    code: crate::api::SpeechStreamErrorCode::ProviderUnavailable,
                    message: "Connection failed".into(),
                }],
                1,
            )],
            Vec::new(),
        ));
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut sink = FakeSink::default();
        let outcome = run_stream_session(
            &mut recording,
            transport,
            &mut sink,
            cancelled.clone(),
            300,
            "http://localhost",
            Instant::now(),
            &DictationTrace::new(1, Instant::now()),
        );
        assert_eq!(outcome, RuntimeOutcome::Failed);
        assert!(!stop_flag.load(Ordering::Acquire), "a network error stopped capture");
        assert_eq!(sink.delivery_count, 0);

        while matches!((&mut recording).recv_timeout(Duration::ZERO).unwrap(), StreamRead::Frame(_)) {}
        let samples = recording.into_samples();
        assert_eq!(samples, (1..=8).collect::<Vec<_>>());
        let replay = Arc::new(FakeTransport::new(
            Vec::new(),
            vec![events(
                vec![SpeechStreamEvent::Final {
                    id: 1,
                    text: "Full recovered sentence.".into(),
                    raw_text: "Full recovered sentence.".into(),
                    cleaned: false,
                    duration_seconds: 1.0,
                    counted_words: Vec::new(),
                    unedited: false,
                }],
                1,
            )],
        ));
        let outcome = run_stream_session(
            ReplayInput::new(&samples),
            replay.clone(),
            &mut sink,
            cancelled,
            300,
            "http://localhost",
            Instant::now(),
            &DictationTrace::new(1, Instant::now()),
        );
        assert_eq!(outcome, RuntimeOutcome::Inserted);
        assert_eq!(sink.delivery_count, 1);
        let wave_bytes = samples.iter().flat_map(|sample| sample.to_le_bytes()).collect::<Vec<_>>();
        assert_eq!(*replay.sends.lock().unwrap(), vec![(0, wave_bytes)]);
    }

    #[test]
    fn pump_coalesces_audio_flushes_short_tail_replaces_partials_and_claims_one_final() {
        let target = "e1c3df74-c8af-4ea4-9358-a3ab417729c0";
        let transport = Arc::new(FakeTransport::new(
            vec![
                events(
                    vec![
                        SpeechStreamEvent::Ready {
                            id: 1,
                            recording_id: target.into(),
                            audio_encoding: crate::api::SpeechStreamAudioEncoding::Pcm16Khz,
                            max_duration_seconds: 300,
                        },
                        SpeechStreamEvent::Partial { id: 2, text: "first".into() },
                    ],
                    2,
                ),
                events(vec![SpeechStreamEvent::Partial { id: 3, text: "revised".into() }], 3),
            ],
            vec![events(
                vec![
                    SpeechStreamEvent::Partial { id: 4, text: "finishing words".into() },
                    SpeechStreamEvent::Final {
                        id: 5,
                        text: "final".into(),
                        raw_text: "raw".into(),
                        cleaned: true,
                        duration_seconds: 1.0,
                        counted_words: Vec::new(),
                        unedited: false,
                    },
                    SpeechStreamEvent::Final {
                        id: 6,
                        text: "duplicate".into(),
                        raw_text: "duplicate".into(),
                        cleaned: false,
                        duration_seconds: 1.0,
                        counted_words: Vec::new(),
                        unedited: false,
                    },
                ],
                6,
            )],
        ));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let frames = (0..4)
            .map(|value| Ok(StreamRead::Frame(frame(&[value + 1]))))
            .chain([
                Ok(StreamRead::Frame(frame(&[5, 6, 7]))),
                Ok(StreamRead::End(crate::audio::StreamEndReason::Stopped)),
            ])
            .collect();
        let audio = FakeAudio { steps: frames, stop_flag };
        let mut sink = FakeSink {
            delivery: Some(DeliveryOutcome::Copied { reason: crate::selection::CopyReason::TargetChanged }),
            ..FakeSink::default()
        };
        let outcome = run_stream_session(
            audio,
            transport.clone(),
            &mut sink,
            Arc::new(AtomicBool::new(false)),
            300,
            "https://gloss.li",
            Instant::now(),
            &DictationTrace::new(1, Instant::now()),
        );
        assert_eq!(outcome, RuntimeOutcome::Copied);
        assert_eq!(sink.delivery_count, 1);
        assert_eq!(sink.text, "final");
        assert_eq!(sink.phase, "copied");
        assert_eq!(sink.phase_before_partial.last(), Some(&"processing"));
        assert!(sink.text_at_level.iter().any(|text| text == "revised"), "level update replaced the latest partial");
        let sends = transport.sends.lock().unwrap();
        assert_eq!(sends.len(), 2);
        assert_eq!(sends[0], (0, [1i16, 2, 3, 4].into_iter().flat_map(i16::to_le_bytes).collect()));
        assert_eq!(sends[1], (1, [5i16, 6, 7].into_iter().flat_map(i16::to_le_bytes).collect()));
        let order = transport.order.lock().unwrap();
        assert_eq!(&order[..], &["send:0", "send:1", "stop:1"]);
    }

    #[test]
    fn exact_duration_cap_trims_queued_oversample_and_accepts_final_at_the_boundary() {
        let ready = events(
            vec![SpeechStreamEvent::Ready {
                id: 1,
                recording_id: "e1c3df74-c8af-4ea4-9358-a3ab417729c0".into(),
                audio_encoding: crate::api::SpeechStreamAudioEncoding::Pcm16Khz,
                max_duration_seconds: 1,
            }],
            1,
        );
        let transport = Arc::new(FakeTransport::new(vec![ready], Vec::new()).final_after_posts(13));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let full_frame = || Ok(StreamRead::Frame(frame(&vec![100; 320])));
        let steps = (0..49).map(|_| full_frame()).chain([Ok(StreamRead::Frame(frame(&vec![200; 640])))]).collect();
        let audio = FakeAudio { steps, stop_flag: stop_flag.clone() };
        let mut sink = FakeSink::default();

        let outcome = run_stream_session(
            audio,
            transport.clone(),
            &mut sink,
            Arc::new(AtomicBool::new(false)),
            1,
            "https://gloss.li",
            Instant::now(),
            &DictationTrace::new(1, Instant::now()),
        );

        assert_eq!(outcome, RuntimeOutcome::Inserted);
        assert_eq!(sink.delivery_count, 1);
        assert_eq!(sink.text, "at the limit");
        assert!(stop_flag.load(Ordering::Acquire));
        let sends = transport.sends.lock().unwrap();
        assert_eq!(sends.len(), 13);
        assert_eq!(sends.iter().map(|(_, bytes)| bytes.len()).sum::<usize>(), 16_000 * 2);
        assert_eq!(sends[12].1.len(), 2 * 320 * 2);
        let order = transport.order.lock().unwrap();
        assert_eq!(order.last().map(String::as_str), Some("stop:12"));
    }

    #[test]
    fn whitespace_only_final_is_reported_without_delivery() {
        let transport = Arc::new(FakeTransport::new(
            Vec::new(),
            vec![events(
                vec![SpeechStreamEvent::Final {
                    id: 1,
                    text: " \n\t ".into(),
                    raw_text: "".into(),
                    cleaned: false,
                    duration_seconds: 0.5,
                    counted_words: Vec::new(),
                    unedited: false,
                }],
                1,
            )],
        ));
        let audio = FakeAudio { steps: VecDeque::new(), stop_flag: Arc::new(AtomicBool::new(false)) };
        let mut sink = FakeSink::default();

        let outcome = run_stream_session(
            audio,
            transport,
            &mut sink,
            Arc::new(AtomicBool::new(false)),
            300,
            "https://gloss.li",
            Instant::now(),
            &DictationTrace::new(1, Instant::now()),
        );

        assert_eq!(outcome, RuntimeOutcome::Failed);
        assert_eq!(sink.text, "Nothing was recognized. Try again.");
        assert_eq!(sink.delivery_count, 0);
    }

    #[test]
    fn cancellation_during_audio_http_wait_interrupts_the_pump_and_suppresses_delivery() {
        let transport = Arc::new(FakeTransport::blocking());
        let cancelled = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::new(AtomicBool::new(false));
        let audio = FakeAudio {
            steps: (0..4).map(|_| Ok(StreamRead::Frame(frame(&[1])))).collect(),
            stop_flag: stop_flag.clone(),
        };
        let worker_transport = transport.clone();
        let worker_cancelled = cancelled.clone();
        let worker = thread::spawn(move || {
            let mut sink = FakeSink::default();
            run_stream_session(
                audio,
                worker_transport,
                &mut sink,
                worker_cancelled,
                300,
                "https://gloss.li",
                Instant::now(),
                &DictationTrace::new(1, Instant::now()),
            )
        });
        for _ in 0..500 {
            if transport.send_started.load(Ordering::Acquire) {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        assert!(transport.send_started.load(Ordering::Acquire));
        cancelled.store(true, Ordering::Release);
        stop_flag.store(true, Ordering::Release);
        transport.request_cancel();
        assert_eq!(worker.join().unwrap(), RuntimeOutcome::Cancelled);
        assert!(transport.cancelled.load(Ordering::Acquire));
        assert!(stop_flag.load(Ordering::Acquire));
    }

    #[test]
    fn stale_generation_is_not_current_after_a_new_recording_starts() {
        let now = Instant::now();
        let mut machine = crate::dictation_state::DictationMachine::default();
        machine.key_down(now, false);
        let old_generation = machine.status(now).generation;
        machine.key_up(now + Duration::from_millis(10));
        machine.started(old_generation, now + Duration::from_millis(20));
        machine.cancel();
        machine.key_down(now + Duration::from_secs(1), false);
        let next_generation = machine.status(now + Duration::from_secs(1)).generation;
        assert_ne!(old_generation, next_generation);
        assert!(generation_is_current(&machine, next_generation));
        assert!(!generation_is_current(&machine, old_generation));
    }

    fn spoken_final() -> SpeechStreamEventsResponse {
        events(
            vec![SpeechStreamEvent::Final {
                id: 2,
                text: "secret spoken words".into(),
                raw_text: "secret spoken words".into(),
                cleaned: true,
                duration_seconds: 1.0,
                counted_words: Vec::new(),
                unedited: false,
            }],
            2,
        )
    }

    #[test]
    fn a_full_stream_run_logs_every_step_in_order_and_never_the_spoken_text() {
        let partial = events(vec![SpeechStreamEvent::Partial { id: 1, text: "secret spoken".into() }], 1);
        let mut fake = FakeTransport::new(vec![partial], vec![spoken_final()]);
        // The partial is released only after the first audio post, so the log
        // order does not depend on thread timing.
        fake.hold_events_until_posts = 1;
        let transport = Arc::new(fake);
        let steps = (0..4)
            .map(|value| Ok(StreamRead::Frame(frame(&[value + 1]))))
            .chain((0..5).map(|_| Ok(StreamRead::Timeout)))
            .chain([Ok(StreamRead::End(crate::audio::StreamEndReason::Stopped))])
            .collect();
        let audio = FakeAudio { steps, stop_flag: Arc::new(AtomicBool::new(false)) };
        let mut sink = FakeSink::default();
        let (trace, captured) = DictationTrace::capturing(4, Instant::now());

        let outcome = run_stream_session(
            audio,
            transport,
            &mut sink,
            Arc::new(AtomicBool::new(false)),
            300,
            "https://gloss.li",
            Instant::now(),
            &trace,
        );

        assert_eq!(outcome, RuntimeOutcome::Inserted);
        let lines = captured.lock().unwrap().clone();
        let expected = [
            "first audio frame",
            "first partial, 13 chars",
            "cleanup requested: stop after 1 audio posts",
            "cleanup request: HTTP status=202, accepted",
            "final transcript, 19 chars, cleanup applied",
        ];
        assert_eq!(lines.len(), expected.len(), "{lines:?}");
        for (line, step) in lines.iter().zip(expected) {
            assert!(line.starts_with(&format!("[gloss] dictation 4: {step} at ")), "{line}");
            assert!(line.len() < 120);
        }
        for line in &lines {
            for word in ["secret", "spoken", "words"] {
                assert!(!line.contains(word), "{line}");
            }
        }
    }

    #[test]
    fn a_stream_error_event_and_a_poll_failure_log_their_class() {
        let transport = Arc::new(FakeTransport::new(
            vec![events(
                vec![SpeechStreamEvent::Error {
                    id: 1,
                    code: crate::api::SpeechStreamErrorCode::RateLimited,
                    message: "secret spoken words".into(),
                }],
                1,
            )],
            Vec::new(),
        ));
        let audio = FakeAudio { steps: VecDeque::new(), stop_flag: Arc::new(AtomicBool::new(false)) };
        let mut sink = FakeSink::default();
        let (trace, captured) = DictationTrace::capturing(5, Instant::now());
        let outcome = run_stream_session(
            audio,
            transport,
            &mut sink,
            Arc::new(AtomicBool::new(false)),
            300,
            "https://gloss.li",
            Instant::now(),
            &trace,
        );
        assert_eq!(outcome, RuntimeOutcome::Failed);
        let lines = captured.lock().unwrap().clone();
        assert!(lines.iter().any(|line| line.contains("failed: stream_error:ratelimited at ")), "{lines:?}");
        assert!(lines.iter().all(|line| !line.contains("secret")));

        struct FailingPoll;
        impl StreamTransport for FailingPoll {
            fn send_audio(&self, sequence: u64, _bytes: &[u8]) -> Result<u64, ApiError> {
                Ok(sequence)
            }
            fn poll_events(&self, _after: u64) -> Result<SpeechStreamEventsResponse, ApiError> {
                Err(ApiError::Network)
            }
            fn stop(&self, _last: i64) -> (Option<u16>, Result<SpeechStreamControlStatus, ApiError>) {
                (Some(202), Ok(SpeechStreamControlStatus::Stopping))
            }
            fn request_cancel(&self) {}
        }
        let audio = FakeAudio { steps: VecDeque::new(), stop_flag: Arc::new(AtomicBool::new(false)) };
        let mut sink = FakeSink::default();
        let (trace, captured) = DictationTrace::capturing(6, Instant::now());
        let outcome = run_stream_session(
            audio,
            Arc::new(FailingPoll),
            &mut sink,
            Arc::new(AtomicBool::new(false)),
            300,
            "https://gloss.li",
            Instant::now(),
            &trace,
        );
        assert_eq!(outcome, RuntimeOutcome::Failed);
        let lines = captured.lock().unwrap().clone();
        assert!(lines.iter().any(|line| line.contains("failed: network at ")), "{lines:?}");
    }

    #[test]
    fn the_cleanup_request_logs_its_attempt_then_the_http_status_or_unavailable() {
        type StopAnswer = (Option<u16>, Result<SpeechStreamControlStatus, ApiError>);
        let refusal = ApiError::Server { code: "unauthorized".into(), message: "secret server words".into() };
        let cases: [(StopAnswer, Result<(), RuntimeOutcome>, &[&str]); 3] = [
            (
                (Some(202), Ok(SpeechStreamControlStatus::Stopping)),
                Ok(()),
                &["cleanup requested: stop after 3 audio posts", "cleanup request: HTTP status=202, accepted"],
            ),
            (
                (Some(401), Err(refusal)),
                Err(RuntimeOutcome::Failed),
                &[
                    "cleanup requested: stop after 3 audio posts",
                    "cleanup request: HTTP status=401, failed (server:unauthorized)",
                    "failed: server:unauthorized",
                ],
            ),
            (
                (None, Err(ApiError::Network)),
                Err(RuntimeOutcome::Failed),
                &[
                    "cleanup requested: stop after 3 audio posts",
                    "cleanup request: HTTP status=unavailable, failed (network)",
                    "failed: network",
                ],
            ),
        ];
        for (stop_answer, expected_outcome, expected_lines) in cases {
            let mut fake = FakeTransport::new(Vec::new(), Vec::new());
            fake.stop_answer = stop_answer;
            let fake = Arc::new(fake);
            let transport: Arc<dyn StreamTransport> = fake.clone();
            let mut sink = FakeSink::default();
            let (trace, captured) = DictationTrace::capturing(7, Instant::now());

            let outcome =
                stop_after_audio(&transport, &mut sink, &AtomicBool::new(false), 3, "https://gloss.li", &trace);

            assert_eq!(outcome, expected_outcome);
            assert_eq!(&fake.order.lock().unwrap()[..], &["stop:2"]);
            let lines = captured.lock().unwrap().clone();
            assert_eq!(lines.len(), expected_lines.len(), "{lines:?}");
            for (line, step) in lines.iter().zip(expected_lines) {
                let timed =
                    line.strip_prefix(&format!("[gloss] dictation 7: {step} at ")).unwrap_or_else(|| panic!("{line}"));
                assert!(timed.strip_suffix(" ms").is_some_and(|ms| ms.parse::<u128>().is_ok()), "{line}");
                assert!(!line.contains("secret"), "{line}");
            }
            if expected_outcome.is_err() {
                assert_eq!(sink.phase, "error");
                assert!(fake.cancelled.load(Ordering::Acquire), "a failed stop cancels the stream");
            }
        }
    }
}
