//! Pure, generation-scoped state transitions for push-to-talk dictation.

use std::time::{Duration, Instant};

use serde::Serialize;

pub const TAP_THRESHOLD: Duration = Duration::from_millis(350);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Idle,
    Pending { generation: u64, started: Instant, suppressed: bool },
    Starting { generation: u64, latched: bool, stop_after_start: bool },
    Recording { generation: u64, started: Instant, latched: bool },
    Sending { generation: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    None,
    Start { generation: u64, latched: bool },
    Stop { generation: u64 },
    StartAndStop { generation: u64 },
    Cancel { generation: u64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PublicPhase {
    Idle,
    Pending,
    Starting,
    Recording,
    Sending,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictationStatus {
    pub generation: u64,
    pub phase: PublicPhase,
    pub elapsed_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DictationMachine {
    generation: u64,
    phase: Phase,
}

impl Default for DictationMachine {
    fn default() -> Self {
        Self { generation: 0, phase: Phase::Idle }
    }
}

impl DictationMachine {
    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn key_down(&mut self, now: Instant, modifier_chord: bool) -> Effect {
        match self.phase {
            Phase::Idle => {
                self.generation = self.generation.wrapping_add(1).max(1);
                self.phase = Phase::Pending { generation: self.generation, started: now, suppressed: modifier_chord };
                Effect::None
            }
            Phase::Recording { generation, latched: true, .. } => {
                self.phase = Phase::Sending { generation };
                Effect::Stop { generation }
            }
            Phase::Starting { generation, latched: true, stop_after_start: false } => {
                self.phase = Phase::Starting { generation, latched: true, stop_after_start: true };
                Effect::None
            }
            Phase::Pending { .. } | Phase::Starting { .. } | Phase::Recording { .. } | Phase::Sending { .. } => {
                Effect::None
            }
        }
    }

    pub fn toggle(&mut self, _now: Instant) -> Effect {
        match self.phase {
            Phase::Idle => {
                self.generation = self.generation.wrapping_add(1).max(1);
                self.phase = Phase::Starting { generation: self.generation, latched: true, stop_after_start: false };
                Effect::Start { generation: self.generation, latched: true }
            }
            Phase::Pending { generation, .. } => {
                self.phase = Phase::Idle;
                Effect::Cancel { generation }
            }
            Phase::Starting { generation, latched, .. } => {
                self.phase = Phase::Starting { generation, latched, stop_after_start: true };
                Effect::None
            }
            Phase::Recording { generation, .. } => {
                self.phase = Phase::Sending { generation };
                Effect::Stop { generation }
            }
            Phase::Sending { .. } => Effect::None,
        }
    }

    pub fn key_up(&mut self, now: Instant) -> Effect {
        match self.phase {
            Phase::Pending { generation, started, suppressed } => {
                if suppressed {
                    self.phase = Phase::Idle;
                    return Effect::None;
                }
                if now.saturating_duration_since(started) < TAP_THRESHOLD {
                    self.phase = Phase::Starting { generation, latched: true, stop_after_start: false };
                    Effect::Start { generation, latched: true }
                } else {
                    self.phase = Phase::Starting { generation, latched: false, stop_after_start: true };
                    Effect::StartAndStop { generation }
                }
            }
            Phase::Starting { generation, latched: false, stop_after_start: false } => {
                self.phase = Phase::Starting { generation, latched: false, stop_after_start: true };
                Effect::None
            }
            Phase::Recording { generation, latched: false, .. } => {
                self.phase = Phase::Sending { generation };
                Effect::Stop { generation }
            }
            Phase::Idle
            | Phase::Starting { latched: true, .. }
            | Phase::Starting { stop_after_start: true, .. }
            | Phase::Recording { latched: true, .. }
            | Phase::Sending { .. } => Effect::None,
        }
    }

    pub fn chord(&mut self) -> Effect {
        match self.phase {
            Phase::Pending { generation, started, .. } => {
                self.phase = Phase::Pending { generation, started, suppressed: true };
                Effect::None
            }
            Phase::Starting { generation, latched: false, .. }
            | Phase::Recording { generation, latched: false, .. } => {
                self.phase = Phase::Idle;
                Effect::Cancel { generation }
            }
            Phase::Sending { generation } => {
                self.phase = Phase::Idle;
                Effect::Cancel { generation }
            }
            Phase::Idle | Phase::Starting { latched: true, .. } | Phase::Recording { latched: true, .. } => {
                Effect::None
            }
        }
    }

    /// A chord cancels a silent hold, but speech already captured belongs to
    /// the person. Generation fencing prevents stale audio from committing a
    /// newer shortcut or recording.
    pub fn chord_after_voice(&mut self, generation: u64, voice_detected: bool) -> Effect {
        let current_generation = match self.phase {
            Phase::Pending { generation, .. }
            | Phase::Starting { generation, .. }
            | Phase::Recording { generation, .. }
            | Phase::Sending { generation } => generation,
            Phase::Idle => return Effect::None,
        };
        if current_generation != generation {
            return Effect::None;
        }
        if !voice_detected {
            return self.chord();
        }

        match self.phase {
            Phase::Pending { generation, suppressed: false, .. } => {
                self.phase = Phase::Starting { generation, latched: false, stop_after_start: true };
                Effect::StartAndStop { generation }
            }
            Phase::Pending { .. } => self.chord(),
            Phase::Starting { latched: false, .. } | Phase::Recording { latched: false, .. } => self.stop(),
            Phase::Sending { .. }
            | Phase::Idle
            | Phase::Starting { latched: true, .. }
            | Phase::Recording { latched: true, .. } => Effect::None,
        }
    }

    pub fn hold_threshold(&mut self, generation: u64, now: Instant) -> Effect {
        match self.phase {
            Phase::Pending { generation: current, started, suppressed: false }
                if current == generation && now.saturating_duration_since(started) >= TAP_THRESHOLD =>
            {
                self.phase = Phase::Starting { generation, latched: false, stop_after_start: false };
                Effect::Start { generation, latched: false }
            }
            _ => Effect::None,
        }
    }

    pub fn stop(&mut self) -> Effect {
        match self.phase {
            Phase::Starting { generation, latched, .. } => {
                self.phase = Phase::Starting { generation, latched, stop_after_start: true };
                Effect::None
            }
            Phase::Recording { generation, .. } => {
                self.phase = Phase::Sending { generation };
                Effect::Stop { generation }
            }
            _ => Effect::None,
        }
    }

    pub fn stop_generation(&mut self, generation: u64) -> Effect {
        if matches!(self.phase, Phase::Recording { generation: current, .. } if current == generation) {
            self.phase = Phase::Sending { generation };
            Effect::Stop { generation }
        } else {
            Effect::None
        }
    }

    pub fn started(&mut self, generation: u64, now: Instant) -> bool {
        match self.phase {
            Phase::Starting { generation: current, latched, stop_after_start } if current == generation => {
                if stop_after_start {
                    self.phase = Phase::Sending { generation };
                    true
                } else {
                    self.phase = Phase::Recording { generation, started: now, latched };
                    false
                }
            }
            _ => false,
        }
    }

    pub fn cancel(&mut self) -> Effect {
        match self.phase {
            Phase::Pending { generation, .. }
            | Phase::Starting { generation, .. }
            | Phase::Recording { generation, .. }
            | Phase::Sending { generation } => {
                self.phase = Phase::Idle;
                Effect::Cancel { generation }
            }
            Phase::Idle => Effect::None,
        }
    }

    pub fn failed_to_start(&mut self, generation: u64) -> bool {
        if matches!(self.phase, Phase::Starting { generation: current, .. } | Phase::Recording { generation: current, .. } | Phase::Sending { generation: current } if current == generation)
        {
            self.phase = Phase::Idle;
            true
        } else {
            false
        }
    }

    pub fn finish(&mut self, generation: u64) -> bool {
        if matches!(self.phase, Phase::Sending { generation: current } if current == generation) {
            self.phase = Phase::Idle;
            true
        } else {
            false
        }
    }

    pub fn is_recording(&self, generation: u64) -> bool {
        matches!(self.phase, Phase::Recording { generation: current, .. } if current == generation)
    }

    pub fn is_starting(&self, generation: u64) -> bool {
        matches!(self.phase, Phase::Starting { generation: current, .. } if current == generation)
    }

    pub fn is_sending(&self, generation: u64) -> bool {
        matches!(self.phase, Phase::Sending { generation: current } if current == generation)
    }

    pub fn status(&self, now: Instant) -> DictationStatus {
        let (phase, since) = match self.phase {
            Phase::Idle => (PublicPhase::Idle, None),
            Phase::Pending { started, .. } => (PublicPhase::Pending, Some(started)),
            Phase::Starting { .. } => (PublicPhase::Starting, None),
            Phase::Recording { started, .. } => (PublicPhase::Recording, Some(started)),
            Phase::Sending { .. } => (PublicPhase::Sending, None),
        };
        DictationStatus {
            generation: self.generation,
            phase,
            elapsed_ms: since
                .map(|started| now.saturating_duration_since(started).as_millis().min(u128::from(u64::MAX)) as u64),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_349_ms_tap_starts_one_latched_take_and_the_next_tap_stops_it() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        assert_eq!(machine.key_down(start, false), Effect::None);
        let generation = machine.status(start).generation;
        assert_eq!(machine.key_up(start + Duration::from_millis(349)), Effect::Start { generation, latched: true });
        assert!(!machine.started(generation, start + Duration::from_millis(500)));
        assert_eq!(machine.key_down(start + Duration::from_secs(1), false), Effect::Stop { generation });
        assert_eq!(machine.phase(), Phase::Sending { generation });
    }

    #[test]
    fn the_350_ms_boundary_starts_hold_recording_and_release_sends() {
        for elapsed_ms in [350, 351] {
            let start = Instant::now();
            let mut machine = DictationMachine::default();
            assert_eq!(machine.key_down(start, false), Effect::None);
            let generation = machine.status(start).generation;
            assert_eq!(
                machine.hold_threshold(generation, start + Duration::from_millis(elapsed_ms)),
                Effect::Start { generation, latched: false }
            );
            assert!(!machine.started(generation, start + Duration::from_millis(elapsed_ms + 1)));
            assert_eq!(machine.key_up(start + Duration::from_millis(elapsed_ms + 2)), Effect::Stop { generation });
        }
    }

    #[test]
    fn release_at_or_after_threshold_without_a_timer_still_starts_once_and_stops() {
        for elapsed_ms in [350, 351] {
            let start = Instant::now();
            let mut machine = DictationMachine::default();
            machine.key_down(start, false);
            let generation = machine.status(start).generation;
            assert_eq!(machine.key_up(start + Duration::from_millis(elapsed_ms)), Effect::StartAndStop { generation });
            assert!(machine.is_starting(generation));
            assert!(machine.started(generation, start + Duration::from_millis(elapsed_ms + 10)));
            assert_eq!(machine.phase(), Phase::Sending { generation });
        }
    }

    #[test]
    fn repeated_down_and_stale_hold_timers_do_not_start_an_extra_take() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        assert_eq!(machine.key_down(start + Duration::from_millis(5), false), Effect::None);
        assert_eq!(machine.hold_threshold(generation, start + Duration::from_millis(349)), Effect::None);
        assert_eq!(
            machine.hold_threshold(generation, start + Duration::from_millis(350)),
            Effect::Start { generation, latched: false }
        );
        assert_eq!(machine.hold_threshold(generation, start + Duration::from_millis(351)), Effect::None);

        machine.cancel();
        machine.key_down(start + Duration::from_secs(1), false);
        let next = machine.status(start).generation;
        assert_ne!(generation, next);
        assert_eq!(machine.hold_threshold(generation, start + Duration::from_secs(2)), Effect::None);
    }

    #[test]
    fn a_chord_before_activation_suppresses_the_take() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        assert_eq!(machine.chord(), Effect::None);
        assert_eq!(machine.hold_threshold(generation, start + Duration::from_secs(1)), Effect::None);
        assert_eq!(machine.key_up(start + Duration::from_secs(1)), Effect::None);
        assert_eq!(machine.phase(), Phase::Idle);
    }

    #[test]
    fn voice_seen_during_pending_starts_and_stops_the_same_take() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;

        assert_eq!(machine.chord_after_voice(generation, true), Effect::StartAndStop { generation });
        assert!(machine.is_starting(generation));
        assert!(machine.started(generation, start + Duration::from_millis(10)));
        assert!(machine.is_sending(generation));
    }

    #[test]
    fn a_pending_chord_without_voice_remains_suppressed() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;

        assert_eq!(machine.chord_after_voice(generation, false), Effect::None);
        assert_eq!(machine.hold_threshold(generation, start + TAP_THRESHOLD), Effect::None);
        assert!(matches!(machine.phase(), Phase::Pending { suppressed: true, .. }));
        assert_eq!(machine.key_up(start + TAP_THRESHOLD), Effect::None);
        assert_eq!(machine.phase(), Phase::Idle);
    }

    #[test]
    fn voice_does_not_revive_a_shortcut_already_suppressed_in_pending() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, true);
        let generation = machine.status(start).generation;

        assert_eq!(machine.chord_after_voice(generation, true), Effect::None);
        assert_eq!(machine.key_up(start + TAP_THRESHOLD), Effect::None);
        assert_eq!(machine.phase(), Phase::Idle);
    }

    #[test]
    fn a_chord_after_hold_activation_cancels_before_delivery() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        assert_eq!(
            machine.hold_threshold(generation, start + TAP_THRESHOLD),
            Effect::Start { generation, latched: false }
        );
        assert_eq!(machine.chord(), Effect::Cancel { generation });
        assert!(!machine.is_recording(generation));
        assert!(!machine.is_sending(generation));
    }

    #[test]
    fn voice_seen_while_starting_stops_after_the_microphone_opens() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        machine.hold_threshold(generation, start + TAP_THRESHOLD);

        assert_eq!(machine.chord_after_voice(generation, true), Effect::None);
        assert!(machine.started(generation, start + TAP_THRESHOLD + Duration::from_millis(1)));
        assert!(machine.is_sending(generation));
    }

    #[test]
    fn voice_seen_while_recording_commits_stop_and_keeps_sending() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        machine.hold_threshold(generation, start + TAP_THRESHOLD);
        assert!(!machine.started(generation, start + TAP_THRESHOLD + Duration::from_millis(1)));

        assert_eq!(machine.chord_after_voice(generation, true), Effect::Stop { generation });
        assert_eq!(machine.chord_after_voice(generation, true), Effect::None);
        assert!(machine.is_sending(generation));
    }

    #[test]
    fn voice_from_an_old_generation_cannot_stop_the_current_take() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let old_generation = machine.status(start).generation;
        machine.cancel();
        machine.key_down(start + Duration::from_secs(1), false);
        let current_generation = machine.status(start + Duration::from_secs(1)).generation;
        machine.hold_threshold(current_generation, start + Duration::from_secs(2));

        assert_eq!(machine.chord_after_voice(old_generation, true), Effect::None);
        assert!(machine.is_starting(current_generation));
    }

    #[test]
    fn chords_do_not_cancel_a_hands_free_take_after_the_shortcut_was_released() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        assert_eq!(machine.toggle(start), Effect::Start { generation: 1, latched: true });
        assert_eq!(machine.chord(), Effect::None);
        assert!(!machine.started(1, start + Duration::from_millis(10)));
        assert_eq!(machine.chord(), Effect::None);
        assert!(machine.is_recording(1));
    }

    #[test]
    fn cancellation_and_late_finish_are_generation_scoped() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let first = machine.status(start).generation;
        assert_eq!(machine.cancel(), Effect::Cancel { generation: first });
        assert!(!machine.finish(first));

        machine.key_down(start + Duration::from_secs(1), false);
        let second = machine.status(start).generation;
        assert_ne!(first, second);
        assert_eq!(
            machine.hold_threshold(second, start + Duration::from_secs(2)),
            Effect::Start { generation: second, latched: false }
        );
        assert!(!machine.started(second, start + Duration::from_secs(2)));
        assert_eq!(machine.key_up(start + Duration::from_secs(3)), Effect::Stop { generation: second });
        assert!(!machine.finish(first));
        assert!(machine.finish(second));
    }

    #[test]
    fn escape_before_microphone_start_invalidates_the_pending_timer() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        assert_eq!(machine.cancel(), Effect::Cancel { generation });
        assert_eq!(machine.hold_threshold(generation, start + Duration::from_secs(1)), Effect::None);
        assert_eq!(machine.phase(), Phase::Idle);
    }

    #[test]
    fn microphone_start_is_cancelable_and_failed_start_returns_to_idle() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        assert_eq!(
            machine.hold_threshold(generation, start + TAP_THRESHOLD),
            Effect::Start { generation, latched: false }
        );
        assert!(machine.is_starting(generation));
        assert_eq!(machine.cancel(), Effect::Cancel { generation });
        assert!(!machine.started(generation, start + Duration::from_secs(1)));
        assert!(!machine.failed_to_start(generation));

        machine.toggle(start + Duration::from_secs(2));
        let second = machine.status(start).generation;
        assert!(machine.failed_to_start(second));
        assert_eq!(machine.phase(), Phase::Idle);
    }

    #[test]
    fn a_second_tap_before_microphone_ready_starts_then_stops_only_one_take() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        assert_eq!(machine.key_up(start + Duration::from_millis(100)), Effect::Start { generation, latched: true });
        assert_eq!(machine.key_down(start + Duration::from_millis(200), false), Effect::None);
        assert!(machine.started(generation, start + Duration::from_millis(500)));
        assert!(machine.is_sending(generation));
        assert_eq!(machine.key_up(start + Duration::from_millis(600)), Effect::None);
    }

    #[test]
    fn a_start_and_stop_that_cannot_open_the_microphone_does_not_leave_sending_busy() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        assert_eq!(machine.key_up(start + TAP_THRESHOLD), Effect::StartAndStop { generation });
        assert!(machine.is_starting(generation));
        assert!(machine.failed_to_start(generation));
        assert_eq!(machine.phase(), Phase::Idle);
    }

    #[test]
    fn cancelling_a_response_prevents_its_late_result_from_finishing_or_delivering() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        machine.key_down(start, false);
        let generation = machine.status(start).generation;
        machine.hold_threshold(generation, start + TAP_THRESHOLD);
        assert!(!machine.started(generation, start + Duration::from_millis(400)));
        assert_eq!(machine.key_up(start + Duration::from_secs(1)), Effect::Stop { generation });
        assert!(machine.is_sending(generation));
        assert_eq!(machine.cancel(), Effect::Cancel { generation });
        assert!(!machine.finish(generation));
    }

    #[test]
    fn starting_a_modifier_chord_never_enters_a_pending_take() {
        let start = Instant::now();
        let mut machine = DictationMachine::default();
        assert_eq!(machine.key_down(start, true), Effect::None);
        let generation = machine.status(start).generation;
        assert_eq!(machine.hold_threshold(generation, start + Duration::from_secs(1)), Effect::None);
        assert_eq!(machine.key_up(start + Duration::from_secs(1)), Effect::None);
        assert_eq!(machine.phase(), Phase::Idle);
    }
}
