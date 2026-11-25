//! Hover-to-card state machine for the Mac card-under-word.
//!
//! Hovering an underlined word for a short delay opens the shared card in
//! its own window under the word. The card stays while the pointer moves
//! into it and closes when the pointer leaves both the word and the card,
//! or immediately on Esc, caret moves, typing and app switches. This module
//! is pure data over `Instant` (the Watcher pattern in `super`): the macOS
//! side feeds it pointer and caret events and performs the side effects.

use std::time::{Duration, Instant};

/// How long the pointer must rest on an underlined word before the card
/// opens. Mirrors the extension's hover intent delay.
pub const OPEN_DELAY: Duration = Duration::from_millis(300);
/// How long the pointer may be outside both the word and the card before
/// the card closes. Covers the word-to-card travel.
pub const CLOSE_GRACE: Duration = Duration::from_millis(200);

/// What the macOS side should do. Timers are armed by returning a delay;
/// firing is reported back through `poll`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    /// Arm (or re-arm) the open timer for this long.
    StartOpenTimer(Duration),
    /// Show the card for this word token.
    OpenCard(u64),
    /// Arm (or re-arm) the close timer for this long.
    StartCloseTimer(Duration),
    /// Hide the card.
    CloseCard,
    /// Drop any armed timer.
    CancelTimer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Idle,
    Waiting { token: u64, open_at: Instant },
    Open { token: u64, in_card: bool },
    Closing { token: u64, close_at: Instant },
}

impl Default for Phase {
    fn default() -> Self {
        Phase::Idle
    }
}

/// Hover state for one underlined word at a time.
#[derive(Debug, Default)]
pub struct Hover {
    phase: Phase,
}

impl Hover {
    /// The pointer is over `word` (`Some` token) or over no word (`None`).
    pub fn pointer_moved(&mut self, word: Option<u64>, now: Instant) -> Vec<Effect> {
        match (word, self.phase) {
            (Some(token), Phase::Idle) => {
                self.phase = Phase::Waiting { token, open_at: now + OPEN_DELAY };
                vec![Effect::StartOpenTimer(OPEN_DELAY)]
            }
            (Some(token), Phase::Waiting { token: current, .. }) if token == current => Vec::new(),
            (Some(token), Phase::Waiting { .. }) => {
                self.phase = Phase::Waiting { token, open_at: now + OPEN_DELAY };
                vec![Effect::StartOpenTimer(OPEN_DELAY)]
            }
            (Some(token), Phase::Open { token: current, .. }) if token == current => {
                // Back on the word while open: never schedule a close.
                if let Phase::Open { in_card, .. } = &mut self.phase {
                    *in_card = false;
                }
                vec![Effect::CancelTimer]
            }
            (Some(token), Phase::Open { .. }) => {
                // Moved to another word while a card is open: swap now.
                self.phase = Phase::Open { token, in_card: false };
                vec![Effect::CancelTimer, Effect::OpenCard(token)]
            }
            (Some(token), Phase::Closing { .. }) if self.closing_token() == Some(token) => {
                // Back on the word inside the grace period: keep the card.
                self.phase = Phase::Open { token, in_card: false };
                vec![Effect::CancelTimer]
            }
            (Some(token), Phase::Closing { .. }) => {
                self.phase = Phase::Open { token, in_card: false };
                vec![Effect::CancelTimer, Effect::OpenCard(token)]
            }
            (None, Phase::Idle) => Vec::new(),
            (None, Phase::Waiting { .. }) => {
                self.phase = Phase::Idle;
                vec![Effect::CancelTimer]
            }
            (None, Phase::Open { token, in_card: true }) => {
                // Left the card while the card still shows: grace period.
                let _ = token;
                self.phase = Phase::Closing { token, close_at: now + CLOSE_GRACE };
                vec![Effect::StartCloseTimer(CLOSE_GRACE)]
            }
            (None, Phase::Open { token, in_card: false }) => {
                self.phase = Phase::Closing { token, close_at: now + CLOSE_GRACE };
                vec![Effect::StartCloseTimer(CLOSE_GRACE)]
            }
            (None, Phase::Closing { .. }) => Vec::new(),
        }
    }

    /// The pointer entered the card window.
    pub fn pointer_entered_card(&mut self) -> Vec<Effect> {
        match self.phase {
            Phase::Open { token, .. } => {
                self.phase = Phase::Open { token, in_card: true };
                vec![Effect::CancelTimer]
            }
            Phase::Closing { token, .. } => {
                // Caught the pointer inside the grace period.
                self.phase = Phase::Open { token, in_card: true };
                vec![Effect::CancelTimer]
            }
            _ => Vec::new(),
        }
    }

    /// The pointer left the card window.
    pub fn pointer_left_card(&mut self, now: Instant) -> Vec<Effect> {
        match self.phase {
            Phase::Open { token, in_card: true } => {
                self.phase = Phase::Closing { token, close_at: now + CLOSE_GRACE };
                vec![Effect::StartCloseTimer(CLOSE_GRACE)]
            }
            _ => Vec::new(),
        }
    }

    /// When the armed timer (if any) fires.
    pub fn due_at(&self) -> Option<Instant> {
        match self.phase {
            Phase::Waiting { open_at, .. } => Some(open_at),
            Phase::Closing { close_at, .. } => Some(close_at),
            _ => None,
        }
    }

    /// True once the armed timer has passed.
    pub fn due(&self, now: Instant) -> bool {
        self.due_at().is_some_and(|due| now >= due)
    }

    /// Fire the armed timer: opens the card after the open delay, closes it
    /// after the grace period. Returns `None` when nothing is due.
    pub fn poll(&mut self, now: Instant) -> Option<Effect> {
        match self.phase {
            Phase::Waiting { token, open_at } if now >= open_at => {
                self.phase = Phase::Open { token, in_card: false };
                Some(Effect::OpenCard(token))
            }
            Phase::Closing { close_at, .. } if now >= close_at => {
                self.phase = Phase::Idle;
                Some(Effect::CloseCard)
            }
            _ => None,
        }
    }

    /// Whether a card is currently shown.
    pub fn open_token(&self) -> Option<u64> {
        match self.phase {
            Phase::Open { token, .. } | Phase::Closing { token, .. } => Some(token),
            _ => None,
        }
    }

    fn closing_token(&self) -> Option<u64> {
        match self.phase {
            Phase::Closing { token, .. } => Some(token),
            _ => None,
        }
    }

    fn close_now(&mut self) -> Vec<Effect> {
        match self.phase {
            Phase::Idle => Vec::new(),
            _ => {
                self.phase = Phase::Idle;
                vec![Effect::CancelTimer, Effect::CloseCard]
            }
        }
    }

    /// The caret moved: underlines moved with the text, the card would point
    /// at the wrong place.
    pub fn caret_moved(&mut self) -> Vec<Effect> {
        self.close_now()
    }

    /// The learner typed: the text (and the fixes) changed.
    pub fn typed(&mut self) -> Vec<Effect> {
        self.close_now()
    }

    /// Escape was pressed.
    pub fn escaped(&mut self) -> Vec<Effect> {
        self.close_now()
    }

    /// The app left the front.
    pub fn app_deactivated(&mut self) -> Vec<Effect> {
        self.close_now()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t0() -> Instant {
        Instant::now()
    }

    #[test]
    fn card_opens_after_resting_on_a_word() {
        let mut hover = Hover::default();
        let start = t0();
        assert_eq!(hover.pointer_moved(Some(7), start), vec![Effect::StartOpenTimer(OPEN_DELAY)]);
        assert_eq!(hover.due_at(), Some(start + OPEN_DELAY));
        assert!(!hover.due(start + Duration::from_millis(299)));
        assert!(hover.due(start + OPEN_DELAY));
        assert_eq!(hover.poll(start + OPEN_DELAY), Some(Effect::OpenCard(7)));
        assert_eq!(hover.open_token(), Some(7));
        assert_eq!(hover.due_at(), None);
    }

    #[test]
    fn leaving_before_the_delay_opens_nothing() {
        let mut hover = Hover::default();
        let start = t0();
        hover.pointer_moved(Some(7), start);
        assert_eq!(hover.pointer_moved(None, start + Duration::from_millis(100)), vec![Effect::CancelTimer]);
        assert_eq!(hover.due_at(), None);
        assert_eq!(hover.poll(start + OPEN_DELAY), None);
        assert_eq!(hover.open_token(), None);
    }

    #[test]
    fn moving_between_words_restarts_the_open_wait() {
        let mut hover = Hover::default();
        let start = t0();
        hover.pointer_moved(Some(1), start);
        assert_eq!(
            hover.pointer_moved(Some(2), start + Duration::from_millis(200)),
            vec![Effect::StartOpenTimer(OPEN_DELAY)]
        );
        assert_eq!(hover.poll(start + OPEN_DELAY), None, "old word timer is gone");
        assert_eq!(hover.poll(start + Duration::from_millis(200) + OPEN_DELAY), Some(Effect::OpenCard(2)));
    }

    #[test]
    fn pointer_may_travel_from_word_into_card() {
        let mut hover = Hover::default();
        let start = t0();
        hover.pointer_moved(Some(7), start);
        hover.poll(start + OPEN_DELAY);
        // Leaving the word starts the grace period, not a close.
        assert_eq!(
            hover.pointer_moved(None, start + OPEN_DELAY),
            vec![Effect::StartCloseTimer(CLOSE_GRACE)]
        );
        // Entering the card inside the grace period keeps it open.
        assert_eq!(hover.pointer_entered_card(), vec![Effect::CancelTimer]);
        assert_eq!(hover.open_token(), Some(7));
    }

    #[test]
    fn leaving_both_word_and_card_closes_after_grace() {
        let mut hover = Hover::default();
        let start = t0();
        hover.pointer_moved(Some(7), start);
        let opened = start + OPEN_DELAY;
        hover.poll(opened);
        hover.pointer_moved(None, opened);
        hover.pointer_entered_card();
        let left = opened + Duration::from_millis(50);
        assert_eq!(
            hover.pointer_left_card(left),
            vec![Effect::StartCloseTimer(CLOSE_GRACE)]
        );
        assert_eq!(hover.poll(left + Duration::from_millis(199)), None);
        assert_eq!(hover.poll(left + CLOSE_GRACE), Some(Effect::CloseCard));
        assert_eq!(hover.open_token(), None);
    }

    #[test]
    fn returning_to_the_word_inside_grace_keeps_the_card() {
        let mut hover = Hover::default();
        let start = t0();
        hover.pointer_moved(Some(7), start);
        hover.poll(start + OPEN_DELAY);
        hover.pointer_moved(None, start + OPEN_DELAY);
        assert_eq!(
            hover.pointer_moved(Some(7), start + OPEN_DELAY + Duration::from_millis(100)),
            vec![Effect::CancelTimer]
        );
        assert_eq!(hover.open_token(), Some(7));
        assert_eq!(hover.due_at(), None);
    }

    #[test]
    fn escape_caret_typing_and_app_switch_close_at_once() {
        for close in [
            Hover::escaped as fn(&mut Hover) -> Vec<Effect>,
            Hover::caret_moved,
            Hover::typed,
            Hover::app_deactivated,
        ] {
            let mut hover = Hover::default();
            let start = t0();
            hover.pointer_moved(Some(7), start);
            hover.poll(start + OPEN_DELAY);
            assert_eq!(close(&mut hover), vec![Effect::CancelTimer, Effect::CloseCard]);
            assert_eq!(hover.open_token(), None);
            assert_eq!(hover.due_at(), None);
        }
    }

    #[test]
    fn immediate_close_also_cancels_a_pending_open() {
        let mut hover = Hover::default();
        let start = t0();
        hover.pointer_moved(Some(7), start);
        assert_eq!(hover.escaped(), vec![Effect::CancelTimer, Effect::CloseCard]);
        assert_eq!(hover.poll(start + OPEN_DELAY), None);
    }

    #[test]
    fn closing_in_idle_is_silent() {
        let mut hover = Hover::default();
        assert!(hover.escaped().is_empty());
        assert!(hover.typed().is_empty());
        assert!(hover.caret_moved().is_empty());
        assert!(hover.app_deactivated().is_empty());
        assert!(hover.pointer_entered_card().is_empty());
        let start = t0();
        assert!(hover.pointer_left_card(start).is_empty());
    }

    #[test]
    fn moving_to_another_word_while_open_swaps_the_card() {
        let mut hover = Hover::default();
        let start = t0();
        hover.pointer_moved(Some(1), start);
        hover.poll(start + OPEN_DELAY);
        assert_eq!(
            hover.pointer_moved(Some(2), start + OPEN_DELAY),
            vec![Effect::CancelTimer, Effect::OpenCard(2)]
        );
        assert_eq!(hover.open_token(), Some(2));
    }
}
