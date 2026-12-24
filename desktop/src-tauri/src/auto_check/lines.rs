//! When the underlines are on screen.
//!
//! Lines are only right for the text and the window position they were
//! measured for. They hide the moment the text changes, the window moves or
//! the text scrolls, and come back after the recount or once things settle:
//! a line under the wrong word is worse than no line. While lines can be on
//! screen a cheap safety check runs once a second, because Accessibility
//! notifications are not always delivered; with nothing to underline there
//! is no timer at all, so gloss stays idle at rest. Pure timing logic.

use std::time::{Duration, Instant};

/// Lines come back this long after the last window move or resize.
pub const MOVE_SETTLE: Duration = Duration::from_millis(150);
/// Lines come back this long after the last scroll step.
pub const SCROLL_SETTLE: Duration = Duration::from_millis(120);
/// The safety check runs this often while lines can be on screen.
pub const SAFETY_TICK: Duration = Duration::from_secs(1);
/// A refused draw is retried once after this short wait (one frame). Repeated
/// refusals wait for the safety check, so a persistent refusal never spins.
pub const DRAW_RETRY: Duration = Duration::from_millis(16);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineAction {
    /// Take the lines off screen.
    Hide,
    /// Ask the app where the marked words are and draw the lines.
    Measure,
    /// Read the two cheap attributes and compare with the last measurement.
    Check,
}

#[derive(Debug, Default)]
pub struct Lines {
    /// The current text has marks to underline at this app's level.
    marks: bool,
    /// The field's app is in front.
    front: bool,
    /// Lines are on screen.
    shown: bool,
    measure_at: Option<Instant>,
    safety_at: Option<Instant>,
    /// Draws the window refused in a row since the last accepted one.
    refusals: u32,
}

impl Lines {
    /// A new field has focus in the app in front; its marks are not known.
    pub fn focused(&mut self) -> Vec<LineAction> {
        *self = Self { front: true, ..Self::default() };
        vec![LineAction::Hide]
    }

    /// The text changed: the old marks are stale until the recount.
    #[cfg(test)]
    pub fn typed(&mut self) -> Vec<LineAction> {
        self.marks = false;
        self.measure_at = None;
        self.safety_at = None;
        self.shown = false;
        self.refusals = 0;
        vec![LineAction::Hide]
    }

    /// The recount finished; `marks` says whether anything is underlined.
    pub fn counted(&mut self, marks: bool) -> Vec<LineAction> {
        self.marks = marks;
        self.measure_at = None;
        if marks && self.front {
            vec![LineAction::Measure]
        } else {
            self.shown = false;
            self.safety_at = None;
            vec![LineAction::Hide]
        }
    }

    /// A window moved or changed size.
    pub fn moved(&mut self, now: Instant) -> Vec<LineAction> {
        self.settle(now + MOVE_SETTLE)
    }

    /// The text scrolled (wheel, trackpad, or a caret move that changed the
    /// visible text).
    pub fn scrolled(&mut self, now: Instant) -> Vec<LineAction> {
        self.settle(now + SCROLL_SETTLE)
    }

    fn settle(&mut self, at: Instant) -> Vec<LineAction> {
        if !self.marks || !self.front {
            return Vec::new();
        }
        self.measure_at = Some(at);
        self.safety_at = None;
        self.shown = false;
        self.refusals = 0;
        vec![LineAction::Hide]
    }

    /// Another app (or gloss itself) came to the front.
    pub fn left(&mut self) -> Vec<LineAction> {
        self.front = false;
        self.shown = false;
        self.measure_at = None;
        self.safety_at = None;
        self.refusals = 0;
        vec![LineAction::Hide]
    }

    /// The field's app is in front again.
    pub fn back(&mut self) -> Vec<LineAction> {
        self.front = true;
        if self.marks { vec![LineAction::Measure] } else { Vec::new() }
    }

    /// No field to underline any more.
    pub fn cleared(&mut self) -> Vec<LineAction> {
        *self = Self::default();
        vec![LineAction::Hide]
    }

    /// The native draw was accepted: the refusal streak ends.
    pub fn accepted(&mut self) {
        self.refusals = 0;
    }

    /// The native draw was refused (lock, secure prompt, the window was not
    /// ordered front). The lines are not on screen, so they are not counted
    /// as shown. The first refusal of a streak retries after `DRAW_RETRY`;
    /// later ones wait for the safety check. The retry is a timer, and
    /// timers pass the privacy gate before they run.
    pub fn refused(&mut self, now: Instant) {
        self.shown = false;
        self.refusals = self.refusals.saturating_add(1);
        if !self.marks || !self.front {
            return;
        }
        self.measure_at = (self.refusals == 1).then(|| now + DRAW_RETRY);
        self.safety_at = Some(now + SAFETY_TICK);
    }

    /// The field was read again with the same text while its marks are not
    /// on screen: measure now, without taking anything down first.
    pub fn refocused(&mut self) -> Vec<LineAction> {
        if self.marks && self.front && self.refusals > 0 && !self.shown {
            self.measure_at = None;
            vec![LineAction::Measure]
        } else {
            Vec::new()
        }
    }

    /// A measurement drew `count` lines.
    pub fn drawn(&mut self, count: usize, now: Instant) {
        self.shown = count > 0;
        self.safety_at = (self.marks && self.front).then(|| now + SAFETY_TICK);
    }

    /// The safety check compared the field with the last measurement.
    pub fn checked(&mut self, changed: bool, now: Instant) -> Vec<LineAction> {
        if changed && self.marks && self.front {
            self.shown = false;
            self.safety_at = None;
            return vec![LineAction::Hide, LineAction::Measure];
        }
        self.safety_at = (self.marks && self.front).then(|| now + SAFETY_TICK);
        Vec::new()
    }

    /// What is due at `now`.
    pub fn tick(&mut self, now: Instant) -> Vec<LineAction> {
        if self.measure_at.is_some_and(|at| now >= at) {
            self.measure_at = None;
            return vec![LineAction::Measure];
        }
        if self.safety_at.is_some_and(|at| now >= at) {
            self.safety_at = None;
            return vec![LineAction::Check];
        }
        Vec::new()
    }

    /// The next moment `tick` has work, if any.
    pub fn next_deadline(&self) -> Option<Instant> {
        match (self.measure_at, self.safety_at) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    /// Scrolling matters only while there is something to underline.
    pub fn wants_scroll(&self) -> bool {
        self.marks && self.front
    }

    pub fn has_marks(&self) -> bool {
        self.marks
    }

    pub fn is_front(&self) -> bool {
        self.front
    }

    #[cfg(test)]
    pub fn shown(&self) -> bool {
        self.shown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(value: u64) -> Duration {
        Duration::from_millis(value)
    }

    #[test]
    fn lines_hide_while_typing_and_come_back_after_the_recount() {
        let mut lines = Lines::default();
        let t0 = Instant::now();
        lines.focused();
        assert_eq!(lines.counted(true), vec![LineAction::Measure]);
        lines.drawn(6, t0);
        assert!(lines.shown());
        assert_eq!(lines.typed(), vec![LineAction::Hide]);
        assert!(!lines.shown());
        assert_eq!(lines.next_deadline(), None, "no measurement until the recount answers");
        assert!(lines.tick(t0 + ms(5_000)).is_empty());
        assert_eq!(lines.counted(true), vec![LineAction::Measure]);
    }

    #[test]
    fn a_moving_window_hides_lines_until_it_rests() {
        let mut lines = Lines::default();
        let t0 = Instant::now();
        lines.focused();
        lines.counted(true);
        lines.drawn(3, t0);
        assert_eq!(lines.moved(t0), vec![LineAction::Hide]);
        assert_eq!(lines.moved(t0 + ms(100)), vec![LineAction::Hide], "every step restarts the wait");
        assert_eq!(lines.next_deadline(), Some(t0 + ms(100) + MOVE_SETTLE));
        assert!(lines.tick(t0 + ms(200)).is_empty());
        assert_eq!(lines.tick(t0 + ms(250)), vec![LineAction::Measure]);
    }

    #[test]
    fn scrolling_hides_lines_and_measures_after_the_last_step() {
        let mut lines = Lines::default();
        let t0 = Instant::now();
        lines.focused();
        lines.counted(true);
        lines.drawn(3, t0);
        assert!(lines.wants_scroll());
        assert_eq!(lines.scrolled(t0), vec![LineAction::Hide]);
        lines.scrolled(t0 + ms(50));
        assert!(lines.tick(t0 + ms(160)).is_empty());
        assert_eq!(lines.tick(t0 + ms(170)), vec![LineAction::Measure]);
    }

    #[test]
    fn another_app_in_front_hides_lines_until_the_field_is_back() {
        let mut lines = Lines::default();
        let t0 = Instant::now();
        lines.focused();
        lines.counted(true);
        lines.drawn(2, t0);
        assert_eq!(lines.left(), vec![LineAction::Hide]);
        assert!(!lines.wants_scroll());
        assert!(lines.moved(t0).is_empty(), "nothing is measured for an app in the back");
        assert!(lines.counted(true).contains(&LineAction::Hide), "a late recount draws nothing either");
        assert_eq!(lines.next_deadline(), None);
        assert_eq!(lines.back(), vec![LineAction::Measure]);
    }

    #[test]
    fn the_safety_check_runs_only_while_there_is_something_to_underline() {
        let mut lines = Lines::default();
        let t0 = Instant::now();
        lines.focused();
        lines.counted(true);
        lines.drawn(2, t0);
        assert_eq!(lines.next_deadline(), Some(t0 + SAFETY_TICK));
        assert_eq!(lines.tick(t0 + SAFETY_TICK), vec![LineAction::Check]);
        assert!(lines.checked(false, t0 + SAFETY_TICK).is_empty());
        assert_eq!(lines.next_deadline(), Some(t0 + SAFETY_TICK * 2), "re-armed");
        assert_eq!(lines.checked(true, t0 + SAFETY_TICK * 2), vec![LineAction::Hide, LineAction::Measure]);
        // A clean text has no timer at all.
        lines.counted(false);
        lines.drawn(0, t0 + SAFETY_TICK * 3);
        assert_eq!(lines.next_deadline(), None);
    }

    #[test]
    fn at_rest_without_marks_nothing_is_scheduled() {
        let mut lines = Lines::default();
        let t0 = Instant::now();
        assert_eq!(lines.next_deadline(), None);
        lines.focused();
        assert!(lines.moved(t0).is_empty());
        assert!(lines.scrolled(t0).is_empty());
        assert_eq!(lines.next_deadline(), None);
        assert_eq!(lines.cleared(), vec![LineAction::Hide]);
        assert!(!lines.is_front() && !lines.has_marks());
    }
}
