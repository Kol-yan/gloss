//! Microphone capture on a thread of its own: some platforms do not allow an
//! audio stream to move between threads, so the stream lives and dies there.
//! Audio stays in memory and is never written to disk.

use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, Stream, StreamConfig};

#[path = "audio/conversion.rs"]
mod conversion;
#[cfg(test)]
use conversion::FRAME_SAMPLES;
pub use conversion::{Pcm16Frame, StreamingPcm16Converter};

const STREAM_MAX_SECONDS: u64 = 30 * 60;
// A 20 ms frame for the full 30 minute capture limit, so a slow connection
// cannot fail a recording merely because startup took more than 30 seconds.
const STREAM_QUEUE_FRAMES: usize = STREAM_MAX_SECONDS as usize * 50;
const SILENCE_LIMIT: Duration = Duration::from_secs(120);
const STREAM_WATCH_INTERVAL: Duration = Duration::from_millis(250);
const VOICE_LEVEL_THRESHOLD: f32 = 0.01;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AudioError {
    #[error("no microphone is available")]
    NoDevice,
    #[error("the microphone could not be opened")]
    Unavailable,
    #[error("the microphone stopped working")]
    DeviceError,
    #[error("audio arrived faster than the stream could send it")]
    QueueOverflow,
    #[error("the audio format could not be converted")]
    Conversion,
    #[error("the recording limit is not supported")]
    InvalidDuration,
    #[error("the system does not allow the microphone")]
    NotAllowed,
    #[error("recording was cancelled")]
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamEndReason {
    Stopped,
    SilenceTimeout,
    TimeLimit,
}

#[derive(Debug, PartialEq)]
pub enum StreamRead {
    Frame(Pcm16Frame),
    Timeout,
    End(StreamEndReason),
}

/// Speech detected for one dictation generation. Clones let EarlyAudio and
/// the active recorder share one signal without allowing an old capture to
/// mark a newer take as spoken.
#[derive(Clone)]
pub struct VoiceActivity {
    generation: u64,
    detected: Arc<AtomicBool>,
}

impl VoiceActivity {
    pub fn new(generation: u64) -> Self {
        Self { generation, detected: Arc::new(AtomicBool::new(false)) }
    }

    pub fn detected_for(&self, generation: u64) -> bool {
        self.generation == generation && self.detected.load(Ordering::Acquire)
    }

    fn observe(&self, level: f32) {
        if level >= VOICE_LEVEL_THRESHOLD {
            self.detected.store(true, Ordering::Release);
        }
    }
}

/// Bounded streaming capture. Each frame contains 20 ms of mono PCM16 at
/// 16 kHz, except the final frame, which may be shorter.
pub struct StreamingRecorder {
    frames: mpsc::Receiver<Pcm16Frame>,
    stop: mpsc::Sender<()>,
    worker: Option<JoinHandle<()>>,
    error: Arc<AtomicU8>,
    end_reason: Arc<AtomicU8>,
}

/// A cloneable stop signal that can interrupt capture while another worker is
/// waiting on HTTP. It does not join the microphone worker.
#[derive(Clone)]
pub struct AudioStopHandle {
    stop: mpsc::Sender<()>,
}

impl AudioStopHandle {
    pub fn stop(&self) {
        let _ = self.stop.send(());
    }
}

impl StreamingRecorder {
    /// Starts streaming capture. The limit comes from the server's Start
    /// response and is enforced locally as a second boundary.
    #[cfg(test)]
    pub fn start(limit: Duration) -> Result<Self, AudioError> {
        Self::start_inner(limit, None, VoiceActivity::new(0))
    }

    /// Opens the microphone on its worker thread and checks cancellation while
    /// waiting for the device to become ready.
    #[cfg(test)]
    pub fn start_cancellable(limit: Duration, cancelled: &AtomicBool) -> Result<Self, AudioError> {
        Self::start_cancellable_with_voice_activity(limit, cancelled, VoiceActivity::new(0))
    }

    pub fn start_cancellable_with_voice_activity(
        limit: Duration,
        cancelled: &AtomicBool,
        voice_activity: VoiceActivity,
    ) -> Result<Self, AudioError> {
        if cancelled.load(Ordering::Acquire) {
            return Err(AudioError::Cancelled);
        }
        Self::start_inner(limit, Some(cancelled), voice_activity)
    }

    fn start_inner(
        limit: Duration,
        cancelled: Option<&AtomicBool>,
        voice_activity: VoiceActivity,
    ) -> Result<Self, AudioError> {
        if limit.is_zero() || limit > Duration::from_secs(STREAM_MAX_SECONDS) {
            return Err(AudioError::InvalidDuration);
        }

        let (frame_tx, frames) = mpsc::sync_channel(STREAM_QUEUE_FRAMES);
        let (stop, stop_rx) = mpsc::channel();
        let callback_stop = stop.clone();
        let (ready_tx, ready_rx) = mpsc::sync_channel(1);
        let error = Arc::new(AtomicU8::new(0));
        let end_reason = Arc::new(AtomicU8::new(0));
        let worker_error = error.clone();
        let worker_end_reason = end_reason.clone();
        let worker = thread::Builder::new()
            .name("gloss-microphone-stream".into())
            .spawn(move || {
                record_stream(
                    stop_rx,
                    ready_tx,
                    frame_tx,
                    callback_stop,
                    worker_error,
                    worker_end_reason,
                    limit,
                    voice_activity,
                    crate::platform::microphone_refused,
                )
            })
            .map_err(|_| AudioError::Unavailable)?;

        if cancelled.is_none() {
            return match ready_rx.recv() {
                Ok(Ok(())) => Ok(Self { frames, stop, worker: Some(worker), error, end_reason }),
                Ok(Err(error)) => {
                    let _ = worker.join();
                    Err(error)
                }
                Err(_) => {
                    let _ = worker.join();
                    Err(AudioError::Unavailable)
                }
            };
        }

        loop {
            if cancelled.is_some_and(|cancelled| cancelled.load(Ordering::Acquire)) {
                let _ = stop.send(());
                let _ = worker.join();
                return Err(AudioError::Cancelled);
            }
            match ready_rx.recv_timeout(Duration::from_millis(25)) {
                Ok(Ok(())) => {
                    if cancelled.is_some_and(|cancelled| cancelled.load(Ordering::Acquire)) {
                        let _ = stop.send(());
                        let _ = worker.join();
                        return Err(AudioError::Cancelled);
                    }
                    return Ok(Self { frames, stop, worker: Some(worker), error, end_reason });
                }
                Ok(Err(error)) => {
                    let _ = worker.join();
                    return Err(error);
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    let _ = worker.join();
                    return Err(AudioError::Unavailable);
                }
            }
        }
    }

    /// Stops capture. Continue calling `recv_timeout` until it returns `End`
    /// to drain frames captured before the stop and the short final frame.
    pub fn stop(&self) {
        let _ = self.stop.send(());
    }

    pub fn stop_handle(&self) -> AudioStopHandle {
        AudioStopHandle { stop: self.stop.clone() }
    }

    pub fn recv_timeout(&mut self, timeout: Duration) -> Result<StreamRead, AudioError> {
        match self.frames.recv_timeout(timeout) {
            Ok(frame) => Ok(StreamRead::Frame(frame)),
            Err(RecvTimeoutError::Timeout) => self.capture_error().map_or(Ok(StreamRead::Timeout), Err),
            Err(RecvTimeoutError::Disconnected) => {
                self.join_worker();
                if let Some(error) = self.capture_error() {
                    return Err(error);
                }
                Ok(StreamRead::End(match self.end_reason.load(Ordering::Acquire) {
                    2 => StreamEndReason::SilenceTimeout,
                    3 => StreamEndReason::TimeLimit,
                    _ => StreamEndReason::Stopped,
                }))
            }
        }
    }

    fn capture_error(&self) -> Option<AudioError> {
        match self.error.load(Ordering::Acquire) {
            1 => Some(AudioError::DeviceError),
            2 => Some(AudioError::QueueOverflow),
            3 => Some(AudioError::Conversion),
            4 => Some(AudioError::NotAllowed),
            _ => None,
        }
    }

    fn join_worker(&mut self) {
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

impl Drop for StreamingRecorder {
    fn drop(&mut self) {
        self.stop();
        self.join_worker();
    }
}

/// `refused` is asked before the device opens and while it records: without
/// access macOS goes on delivering silence instead of an error.
#[expect(clippy::too_many_arguments, reason = "the worker owns every end of the stream")]
fn record_stream(
    stop: mpsc::Receiver<()>,
    ready: mpsc::SyncSender<Result<(), AudioError>>,
    frames: mpsc::SyncSender<Pcm16Frame>,
    callback_stop: mpsc::Sender<()>,
    error: Arc<AtomicU8>,
    end_reason: Arc<AtomicU8>,
    limit: Duration,
    voice_activity: VoiceActivity,
    refused: impl Fn() -> bool,
) {
    if refused() {
        let _ = ready.send(Err(AudioError::NotAllowed));
        return;
    }
    let host = cpal::default_host();
    let Some(device) = host.default_input_device() else {
        let _ = ready.send(Err(AudioError::NoDevice));
        return;
    };
    let supported = match device.default_input_config() {
        Ok(supported) => supported,
        Err(_) => {
            let _ = ready.send(Err(AudioError::Unavailable));
            return;
        }
    };
    let sample_rate = supported.sample_rate();
    let channels = usize::from(supported.channels().max(1));
    let format = supported.sample_format();
    let config: StreamConfig = supported.into();
    let converter = match StreamingPcm16Converter::new(sample_rate, channels) {
        Ok(converter) => Arc::new(Mutex::new(converter)),
        Err(_) => {
            let _ = ready.send(Err(AudioError::Conversion));
            return;
        }
    };
    let started = Arc::new(Instant::now());
    let last_voice_ms = Arc::new(AtomicU64::new(0));

    let built_stream = match format {
        SampleFormat::F32 => build_stream::<f32>(
            &device,
            &config,
            converter.clone(),
            frames.clone(),
            callback_stop.clone(),
            error.clone(),
            started.clone(),
            last_voice_ms.clone(),
            voice_activity.clone(),
        ),
        SampleFormat::I16 => build_stream::<i16>(
            &device,
            &config,
            converter.clone(),
            frames.clone(),
            callback_stop.clone(),
            error.clone(),
            started.clone(),
            last_voice_ms.clone(),
            voice_activity.clone(),
        ),
        SampleFormat::U16 => build_stream::<u16>(
            &device,
            &config,
            converter.clone(),
            frames.clone(),
            callback_stop.clone(),
            error.clone(),
            started.clone(),
            last_voice_ms.clone(),
            voice_activity.clone(),
        ),
        SampleFormat::I32 => build_stream::<i32>(
            &device,
            &config,
            converter.clone(),
            frames.clone(),
            callback_stop.clone(),
            error.clone(),
            started.clone(),
            last_voice_ms.clone(),
            voice_activity.clone(),
        ),
        SampleFormat::F64 => build_stream::<f64>(
            &device,
            &config,
            converter.clone(),
            frames.clone(),
            callback_stop.clone(),
            error.clone(),
            started.clone(),
            last_voice_ms.clone(),
            voice_activity.clone(),
        ),
        _ => Err(AudioError::Unavailable),
    };
    let stream = match built_stream {
        Ok(stream) => stream,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };

    if stream.play().is_err() {
        let _ = ready.send(Err(AudioError::Unavailable));
        return;
    }
    let _ = ready.send(Ok(()));

    let reason = loop {
        if refused() {
            mark_stream_error(&error, &callback_stop, 4);
        }
        if error.load(Ordering::Acquire) != 0 {
            break StreamEndReason::Stopped;
        }
        let elapsed = started.elapsed();
        let last_voice = Duration::from_millis(last_voice_ms.load(Ordering::Acquire));
        if let Some(reason) = expired_end_reason(elapsed, limit, last_voice) {
            break reason;
        }
        match stop.recv_timeout(STREAM_WATCH_INTERVAL.min(limit - elapsed)) {
            Ok(()) | Err(RecvTimeoutError::Disconnected) => break StreamEndReason::Stopped,
            Err(RecvTimeoutError::Timeout) => {}
        }
    };
    end_reason.store(
        match reason {
            StreamEndReason::Stopped => 1,
            StreamEndReason::SilenceTimeout => 2,
            StreamEndReason::TimeLimit => 3,
        },
        Ordering::Release,
    );

    drop(stream);
    if error.load(Ordering::Acquire) == 0 {
        match converter.lock() {
            Ok(mut converter) => match converter.finish() {
                Ok(tail) => send_final_frames(tail, &frames, &error, &callback_stop),
                Err(_) => mark_stream_error(&error, &callback_stop, 3),
            },
            Err(_) => mark_stream_error(&error, &callback_stop, 3),
        }
    }
}

fn expired_end_reason(elapsed: Duration, limit: Duration, last_voice: Duration) -> Option<StreamEndReason> {
    if elapsed >= limit {
        Some(StreamEndReason::TimeLimit)
    } else if elapsed.saturating_sub(last_voice) >= SILENCE_LIMIT {
        Some(StreamEndReason::SilenceTimeout)
    } else {
        None
    }
}

/// The stream goes on after these: a late buffer (macOS reports one when the
/// Mac is busy as the microphone opens), a new audio route, normal priority.
fn ends_capture(kind: cpal::ErrorKind) -> bool {
    !matches!(kind, cpal::ErrorKind::Xrun | cpal::ErrorKind::DeviceChanged | cpal::ErrorKind::RealtimeDenied)
}

#[expect(clippy::too_many_arguments, reason = "stream builder takes many device pieces")]
fn build_stream<T>(
    device: &cpal::Device,
    config: &StreamConfig,
    converter: Arc<Mutex<StreamingPcm16Converter>>,
    frames: mpsc::SyncSender<Pcm16Frame>,
    stop: mpsc::Sender<()>,
    error: Arc<AtomicU8>,
    started: Arc<Instant>,
    last_voice_ms: Arc<AtomicU64>,
    voice_activity: VoiceActivity,
) -> Result<Stream, AudioError>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let data_error = error.clone();
    let data_stop = stop.clone();
    let callback = device.build_input_stream(
        *config,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            if data_error.load(Ordering::Acquire) != 0 {
                return;
            }
            let Ok(mut converter) = converter.try_lock() else {
                mark_stream_error(&data_error, &data_stop, 3);
                return;
            };
            let samples: Vec<f32> = data.iter().map(|sample| sample.to_sample::<f32>()).collect();
            let converted = match converter.push_interleaved(&samples) {
                Ok(converted) => converted,
                Err(_) => {
                    mark_stream_error(&data_error, &data_stop, 3);
                    return;
                }
            };
            drop(converter);
            for frame in converted {
                voice_activity.observe(frame.level);
                if frame.level >= VOICE_LEVEL_THRESHOLD {
                    last_voice_ms.store(started.elapsed().as_millis() as u64, Ordering::Release);
                }
                if !enqueue_frame(frame, &frames, &data_error, &data_stop) {
                    return;
                }
            }
        },
        move |problem: cpal::Error| {
            log::warn!("microphone stream reported {:?}", problem.kind());
            if ends_capture(problem.kind()) {
                mark_stream_error(&error, &stop, 1);
            }
        },
        None,
    );
    callback.map_err(|_| AudioError::Unavailable)
}

fn send_final_frames(
    frames: Vec<Pcm16Frame>,
    sender: &mpsc::SyncSender<Pcm16Frame>,
    error: &AtomicU8,
    stop: &mpsc::Sender<()>,
) {
    for frame in frames {
        if !enqueue_frame(frame, sender, error, stop) {
            return;
        }
    }
}

fn enqueue_frame(
    frame: Pcm16Frame,
    sender: &mpsc::SyncSender<Pcm16Frame>,
    error: &AtomicU8,
    stop: &mpsc::Sender<()>,
) -> bool {
    match sender.try_send(frame) {
        Ok(()) => true,
        Err(mpsc::TrySendError::Full(_)) => {
            mark_stream_error(error, stop, 2);
            false
        }
        Err(mpsc::TrySendError::Disconnected(_)) => {
            let _ = stop.send(());
            false
        }
    }
}

fn mark_stream_error(error: &AtomicU8, stop: &mpsc::Sender<()>, kind: u8) {
    let _ = error.compare_exchange(0, kind, Ordering::AcqRel, Ordering::Acquire);
    let _ = stop.send(());
}

#[cfg(test)]
mod stream_tests {
    use super::*;

    fn frame(value: i16) -> Pcm16Frame {
        Pcm16Frame { samples: vec![value; FRAME_SAMPLES], level: 0.5 }
    }

    #[test]
    fn a_refused_microphone_never_opens() {
        let (_stop, stopped) = mpsc::channel();
        let (ready, opened) = mpsc::sync_channel(1);
        let (frames, _received) = mpsc::sync_channel(1);
        let (again, _) = mpsc::channel();
        let zero = || Arc::new(AtomicU8::new(0));
        record_stream(
            stopped,
            ready,
            frames,
            again,
            zero(),
            zero(),
            Duration::from_secs(60),
            VoiceActivity::new(1),
            || true,
        );
        assert_eq!(opened.recv(), Ok(Err(AudioError::NotAllowed)));
    }

    #[test]
    fn access_taken_away_ends_the_recording_with_its_own_reason() {
        let (_frame_tx, frames) = mpsc::sync_channel(1);
        let (stop, _stopped) = mpsc::channel();
        let error = Arc::new(AtomicU8::new(0));
        mark_stream_error(&error, &stop, 4);
        let mut recorder =
            StreamingRecorder { frames, stop, worker: None, error, end_reason: Arc::new(AtomicU8::new(0)) };
        assert_eq!(recorder.recv_timeout(Duration::from_millis(1)), Err(AudioError::NotAllowed));
    }

    #[test]
    fn enforces_the_server_limit_and_stops_after_120_seconds_of_silence() {
        assert!(matches!(StreamingRecorder::start(Duration::ZERO), Err(AudioError::InvalidDuration)));
        assert!(matches!(
            StreamingRecorder::start(Duration::from_secs(STREAM_MAX_SECONDS + 1)),
            Err(AudioError::InvalidDuration)
        ));
        assert_eq!(expired_end_reason(Duration::from_secs(119), Duration::from_secs(300), Duration::ZERO), None);
        assert_eq!(
            expired_end_reason(Duration::from_secs(120), Duration::from_secs(300), Duration::ZERO),
            Some(StreamEndReason::SilenceTimeout)
        );
        assert_eq!(
            expired_end_reason(Duration::from_secs(300), Duration::from_secs(300), Duration::from_secs(299)),
            Some(StreamEndReason::TimeLimit)
        );
    }

    #[test]
    fn cancellation_before_microphone_open_returns_without_touching_a_device() {
        let cancelled = AtomicBool::new(true);
        assert!(matches!(
            StreamingRecorder::start_cancellable(Duration::from_secs(1), &cancelled),
            Err(AudioError::Cancelled)
        ));
    }

    #[test]
    fn early_and_active_capture_share_voice_activity_only_for_their_generation() {
        let early = VoiceActivity::new(17);
        let active_recorder = early.clone();
        active_recorder.observe(VOICE_LEVEL_THRESHOLD - f32::EPSILON);
        assert!(!early.detected_for(17));
        active_recorder.observe(VOICE_LEVEL_THRESHOLD);
        assert!(early.detected_for(17));
        assert!(!early.detected_for(18));

        let later_take = VoiceActivity::new(18);
        later_take.observe(VOICE_LEVEL_THRESHOLD);
        assert!(later_take.detected_for(18));
        assert!(early.detected_for(17));
    }

    fn reader(
        frames: mpsc::Receiver<Pcm16Frame>,
        error: Arc<AtomicU8>,
        end_reason: Arc<AtomicU8>,
    ) -> StreamingRecorder {
        let (stop, _stop_rx) = mpsc::channel();
        StreamingRecorder { frames, stop, worker: Some(thread::spawn(|| {})), error, end_reason }
    }

    #[test]
    fn bounded_queue_delivers_frames_and_fails_closed_on_overflow() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let (stop, _stop_rx) = mpsc::channel();
        let error = Arc::new(AtomicU8::new(0));
        assert!(enqueue_frame(frame(1), &sender, &error, &stop));
        assert!(!enqueue_frame(frame(2), &sender, &error, &stop));
        assert_eq!(error.load(Ordering::Acquire), 2);
        assert_eq!(receiver.try_recv().unwrap().samples[0], 1);

        let mut reader = reader(receiver, error, Arc::new(AtomicU8::new(1)));
        assert_eq!(reader.recv_timeout(Duration::ZERO), Err(AudioError::QueueOverflow));
    }

    #[test]
    fn captured_frames_are_drained_before_a_device_error_is_returned() {
        let (sender, receiver) = mpsc::sync_channel(2);
        sender.try_send(frame(7)).unwrap();
        drop(sender);
        let mut reader = reader(receiver, Arc::new(AtomicU8::new(1)), Arc::new(AtomicU8::new(1)));

        assert!(matches!(reader.recv_timeout(Duration::ZERO), Ok(StreamRead::Frame(frame)) if frame.samples[0] == 7));
        assert_eq!(reader.recv_timeout(Duration::ZERO), Err(AudioError::DeviceError));
    }

    #[test]
    fn queue_keeps_audio_beyond_the_old_thirty_second_limit() {
        let (sender, _receiver) = mpsc::sync_channel(STREAM_QUEUE_FRAMES);
        let (stop, _stop_rx) = mpsc::channel();
        let error = Arc::new(AtomicU8::new(0));

        for index in 0..=1500 {
            assert!(enqueue_frame(frame(index as i16), &sender, &error, &stop));
        }
        assert_eq!(error.load(Ordering::Acquire), 0);
    }

    #[test]
    fn only_a_lost_microphone_ends_the_capture() {
        use cpal::ErrorKind;
        for kind in [ErrorKind::Xrun, ErrorKind::DeviceChanged, ErrorKind::RealtimeDenied] {
            assert!(!ends_capture(kind), "{kind:?}");
        }
        for kind in [ErrorKind::DeviceNotAvailable, ErrorKind::StreamInvalidated, ErrorKind::BackendError] {
            assert!(ends_capture(kind), "{kind:?}");
        }
    }

    #[test]
    fn device_error_is_reported_and_stops_the_capture_worker() {
        let (stop, stopped) = mpsc::channel();
        let error = Arc::new(AtomicU8::new(0));
        mark_stream_error(&error, &stop, 1);
        assert_eq!(error.load(Ordering::Acquire), 1);
        assert_eq!(stopped.recv_timeout(Duration::from_millis(10)), Ok(()));
        let (_sender, frames) = mpsc::sync_channel(1);
        let reader = reader(frames, error, Arc::new(AtomicU8::new(1)));
        assert_eq!(reader.capture_error(), Some(AudioError::DeviceError));
    }

    #[test]
    fn stop_drains_queued_frames_before_reporting_the_end_reason() {
        let (sender, receiver) = mpsc::sync_channel(2);
        sender.try_send(frame(7)).unwrap();
        drop(sender);
        let mut reader = reader(receiver, Arc::new(AtomicU8::new(0)), Arc::new(AtomicU8::new(2)));
        assert!(
            matches!(reader.recv_timeout(Duration::from_millis(1)), Ok(StreamRead::Frame(frame)) if frame.samples[0] == 7)
        );
        assert_eq!(reader.recv_timeout(Duration::from_millis(1)), Ok(StreamRead::End(StreamEndReason::SilenceTimeout)));
    }
}
