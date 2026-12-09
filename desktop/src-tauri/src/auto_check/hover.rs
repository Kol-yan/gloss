//! Hover-to-card state machine for the Mac card-under-word.
//!
//! Hovering an underlined word for a short delay opens the shared card in
//! its own window under the word. The card stays while the pointer moves
//! into it and closes when the pointer leaves both the word and the card,
//! or immediately on Esc, text changes and app switches. The macOS reader
//! feeds it pointer positions and performs the side effects.

use std::time::{Duration, Instant};

use super::underlines::Rect;

/// How long the pointer must rest on an underlined word before the card
/// opens. Mirrors the extension's hover intent delay.
pub const OPEN_DELAY: Duration = Duration::from_millis(300);
/// How long a pointer outside the word, card and their gap can return.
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
    Open { token: u64 },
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
            (Some(token), Phase::Open { token: current }) if token == current => Vec::new(),
            (Some(token), Phase::Closing { token: current, .. }) if token == current => {
                self.pointer_entered_card()
            }
            (_, Phase::Open { token }) => {
                self.phase = Phase::Closing { token, close_at: now + CLOSE_GRACE };
                vec![Effect::StartCloseTimer(CLOSE_GRACE)]
            }
            (None, Phase::Waiting { .. }) => {
                self.phase = Phase::Idle;
                vec![Effect::CancelTimer]
            }
            (None, Phase::Idle) | (_, Phase::Closing { .. }) => Vec::new(),
        }
    }

    /// A pointer sample is inside the current card or the gap leading to it.
    pub fn pointer_entered_card(&mut self) -> Vec<Effect> {
        if let Phase::Closing { token, .. } = self.phase {
            self.phase = Phase::Open { token };
            vec![Effect::CancelTimer]
        } else {
            Vec::new()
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

    /// Fire the armed timer: opens the card after the open delay, closes it
    /// after the grace period. Returns `None` when nothing is due.
    pub fn poll(&mut self, now: Instant) -> Option<Effect> {
        match self.phase {
            Phase::Waiting { token, open_at } if now >= open_at => {
                self.phase = Phase::Open { token };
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

    fn close_now(&mut self) -> Vec<Effect> {
        match self.phase {
            Phase::Idle => Vec::new(),
            _ => {
                self.phase = Phase::Idle;
                vec![Effect::CancelTimer, Effect::CloseCard]
            }
        }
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

/// The open card owns its frame and the short path between its near edge
/// and the underline. The path widens toward the card so a diagonal move
/// reaches its controls even when the screen edge forced it sideways.
pub fn over_card_or_gap(word: Rect, card: Rect, x: f64, y: f64) -> bool {
    if x >= card.x && x <= card.x + card.width && y >= card.y && y <= card.y + card.height {
        return true;
    }
    let (near_word, near_card) = if card.y > word.y + word.height {
        (word.y + word.height, card.y)
    } else if card.y + card.height < word.y {
        (word.y, card.y + card.height)
    } else {
        return false;
    };
    let along = (y - near_word) / (near_card - near_word);
    if !(0.0..=1.0).contains(&along) {
        return false;
    }
    let left = word.x + (card.x - word.x) * along;
    let right = word.x + word.width + (card.x + card.width - word.x - word.width) * along;
    x >= left && x <= right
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
        assert_eq!(hover.poll(start + Duration::from_millis(299)), None);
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
            hover.pointer_moved(None, left),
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
    fn escape_typing_and_app_switch_close_at_once() {
        for close in [
            Hover::escaped as fn(&mut Hover) -> Vec<Effect>,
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
        assert!(hover.app_deactivated().is_empty());
        assert!(hover.pointer_entered_card().is_empty());
        let start = t0();
        assert!(hover.pointer_moved(None, start).is_empty());
    }

    #[test]
    fn crossing_another_underline_does_not_replace_the_open_card() {
        let mut hover = Hover::default();
        let start = t0();
        hover.pointer_moved(Some(7), start);
        let open = start + OPEN_DELAY;
        assert_eq!(hover.poll(open), Some(Effect::OpenCard(7)));
        hover.pointer_moved(None, open + Duration::from_millis(12));
        let crossing = hover.pointer_moved(Some(8), open + Duration::from_millis(29));
        assert!(!crossing.iter().any(|effect| matches!(effect, Effect::OpenCard(_))));
        hover.pointer_entered_card();
        assert_eq!(hover.open_token(), Some(7));
        assert_eq!(hover.poll(open + CLOSE_GRACE + Duration::from_millis(30)), None);
    }
}
