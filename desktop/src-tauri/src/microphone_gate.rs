//! Whether a dictation may open the microphone. Without access macOS does not
//! fail the recording, it delivers silence: the time would run while nobody
//! hears the person. So the answer of macOS is known before anything starts.

use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

use crate::dictation_state::Phase;
use crate::platform::MicrophoneAccess;

/// How often the answer in the macOS window is looked for.
pub const ANSWER_POLL: Duration = Duration::from_millis(100);
/// The dictation key works again after this, should macOS never answer.
pub const ANSWER_LIMIT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Start {
    Record,
    /// macOS has not asked the person yet. Nothing runs until they answer.
    Ask,
    Refuse,
}

pub fn start(access: MicrophoneAccess) -> Start {
    match access {
        MicrophoneAccess::Granted | MicrophoneAccess::NotRequired => Start::Record,
        MicrophoneAccess::NotAsked => Start::Ask,
        MicrophoneAccess::Missing => Start::Refuse,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Answer {
    Wait,
    Record,
    Refuse,
    /// Allowed, but the person let go of the key to press Allow, or stopped
    /// the dictation. The next press records.
    End,
    /// Another dictation, or none: this one was cancelled.
    Gone,
}

/// What to do while the macOS window is open, and once it is answered.
pub fn answer(access: MicrophoneAccess, phase: Phase, generation: u64, waited: Duration) -> Answer {
    let Phase::Starting { generation: current, stop_after_start, .. } = phase else { return Answer::Gone };
    if current != generation {
        return Answer::Gone;
    }
    match start(access) {
        Start::Refuse => Answer::Refuse,
        Start::Record if stop_after_start => Answer::End,
        Start::Record => Answer::Record,
        Start::Ask if waited >= ANSWER_LIMIT => Answer::End,
        Start::Ask => Answer::Wait,
    }
}

/// The answer to the last question gloss asked, for the moment before the
/// stored decision of macOS says the same: 0 none, 1 allowed, 2 refused.
static LAST_ANSWER: AtomicU8 = AtomicU8::new(0);

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn answered(allowed: bool) {
    LAST_ANSWER.store(if allowed { 1 } else { 2 }, Ordering::Release);
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn with_last_answer(stored: MicrophoneAccess) -> MicrophoneAccess {
    known(stored, LAST_ANSWER.load(Ordering::Acquire))
}

fn known(stored: MicrophoneAccess, last: u8) -> MicrophoneAccess {
    match (stored, last) {
        (MicrophoneAccess::NotAsked, 1) => MicrophoneAccess::Granted,
        (MicrophoneAccess::NotAsked, 2) => MicrophoneAccess::Missing,
        _ => stored,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: Duration = Duration::ZERO;

    fn starting(stop_after_start: bool) -> Phase {
        Phase::Starting { generation: 4, latched: !stop_after_start, stop_after_start }
    }

    #[test]
    fn only_an_allowed_microphone_records_at_once() {
        assert_eq!(start(MicrophoneAccess::Granted), Start::Record);
        assert_eq!(start(MicrophoneAccess::NotRequired), Start::Record);
        assert_eq!(start(MicrophoneAccess::NotAsked), Start::Ask);
        assert_eq!(start(MicrophoneAccess::Missing), Start::Refuse);
    }

    #[test]
    fn nothing_starts_before_the_person_answers() {
        assert_eq!(answer(MicrophoneAccess::NotAsked, starting(false), 4, NOW), Answer::Wait);
        assert_eq!(answer(MicrophoneAccess::NotAsked, starting(true), 4, NOW), Answer::Wait);
        assert_eq!(answer(MicrophoneAccess::Granted, starting(false), 4, NOW), Answer::Record);
        assert_eq!(answer(MicrophoneAccess::Missing, starting(false), 4, NOW), Answer::Refuse);
    }

    #[test]
    fn a_key_let_go_to_press_allow_does_not_send_an_empty_take() {
        assert_eq!(answer(MicrophoneAccess::Granted, starting(true), 4, NOW), Answer::End);
        assert_eq!(
            answer(MicrophoneAccess::Missing, starting(true), 4, NOW),
            Answer::Refuse,
            "a refusal is said anyway"
        );
    }

    #[test]
    fn a_cancelled_or_newer_dictation_ends_the_wait() {
        for phase in [Phase::Idle, Phase::Sending { generation: 4 }] {
            assert_eq!(answer(MicrophoneAccess::Granted, phase, 4, NOW), Answer::Gone);
        }
        assert_eq!(answer(MicrophoneAccess::Missing, starting(false), 3, NOW), Answer::Gone);
        assert_eq!(answer(MicrophoneAccess::NotAsked, starting(false), 4, ANSWER_LIMIT), Answer::End);
    }

    #[test]
    fn the_answer_counts_before_macos_stores_it_and_never_after() {
        use MicrophoneAccess::{Granted, Missing, NotAsked};
        assert_eq!(known(NotAsked, 0), NotAsked);
        assert_eq!(known(NotAsked, 1), Granted);
        assert_eq!(known(NotAsked, 2), Missing);
        assert_eq!(known(Missing, 1), Missing, "taken away later in System Settings");
        assert_eq!(known(Granted, 2), Granted, "allowed later in System Settings");
    }
}
