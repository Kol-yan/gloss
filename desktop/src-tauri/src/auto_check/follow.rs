//! Keeps what is drawn for a field at the field.
//!
//! A side panel, a sidebar or a new line can move or resize a field without
//! any notification: web apps send none for their elements. So while
//! something is drawn the field is asked where it is: rarely at rest,
//! together with the check of its window, and at every other frame while it
//! moves or right after a click that may move it. Pure timing and
//! comparison logic.

use std::time::{Duration, Instant};

use super::underlines::Rect;

/// The time between two looks while the field moves or is about to.
pub const CLOSE_LOOK: Duration = Duration::from_millis(33);
/// A click is followed this closely for this long: a panel opens after it.
pub const AFTER_CLICK: Duration = Duration::from_millis(1_000);
/// The field counts as still when it kept its place for this long.
pub const STILL: Duration = Duration::from_millis(200);
/// The next look when the app did not say where the field is.
pub const UNKNOWN_LOOK: Duration = Duration::from_millis(250);
/// Unanswered looks in a row before the place counts as unknown: a busy app
/// can miss one.
const UNKNOWN_AFTER: u32 = 2;
/// Smaller differences are rounding.
const SAME_PLACE: f64 = 0.5;

/// Where the field is now, from a few cheap attributes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Glance {
    pub frame: Rect,
    /// The first character on screen, when the app says.
    pub top: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// The field is where it was.
    Same,
    /// The text moved inside the field.
    Scrolled,
    /// The field has another place or size.
    Moved,
    /// The app does not say where the field is.
    Lost,
}

#[derive(Debug, Default)]
pub struct Follow {
    /// The field followed now.
    token: Option<u64>,
    /// Its place when its text was last read.
    read: Option<Rect>,
    seen: Option<Glance>,
    look_at: Option<Instant>,
    close_until: Option<Instant>,
    unanswered: u32,
}

impl Follow {
    /// Follows this field from the place it had when its text was read. The
    /// same field at another place is looked at again now.
    pub fn field(&mut self, token: u64, frame: Option<Rect>, now: Instant) {
        if self.token != Some(token) {
            *self = Self {
                token: Some(token),
                read: frame,
                seen: frame.map(|frame| Glance { frame, top: None }),
                ..Self::default()
            };
        } else if self.read != frame {
            self.read = frame;
            if let (Some(seen), Some(frame)) = (self.seen, frame)
                && !same_place(seen.frame, frame)
            {
                self.look_at = Some(now);
            }
        }
    }

    /// Keeps looking at rest too, for a badge that waits for its place.
    pub fn keep_looking(&mut self, now: Instant) {
        self.look_at.get_or_insert(now + UNKNOWN_LOOK);
    }

    pub fn stop(&mut self) {
        *self = Self::default();
    }

    /// Something happened that often moves a field.
    pub fn expect_move(&mut self, now: Instant) {
        self.stay_close(now, AFTER_CLICK);
    }

    fn stay_close(&mut self, now: Instant, time: Duration) {
        if self.token.is_none() {
            return;
        }
        self.close_until = self.close_until.max(Some(now + time));
        let next = now + CLOSE_LOOK;
        self.look_at = Some(self.look_at.map_or(next, |at| at.min(next)));
    }

    /// The next look of its own. At rest there is none: the check of the
    /// source window carries the look with it.
    pub fn due_at(&self) -> Option<Instant> {
        self.look_at
    }

    pub fn look(&mut self, seen: Option<Glance>, now: Instant) -> Step {
        self.look_at = None;
        let Some(seen) = seen else {
            self.unanswered = self.unanswered.saturating_add(1);
            let known = self.unanswered < UNKNOWN_AFTER;
            self.look_at = Some(now + if known { CLOSE_LOOK } else { UNKNOWN_LOOK });
            return if known { Step::Same } else { Step::Lost };
        };
        self.unanswered = 0;
        let step = match self.seen {
            Some(last) if same_place(last.frame, seen.frame) => match (last.top, seen.top) {
                (Some(before), Some(after)) if before != after => Step::Scrolled,
                _ => Step::Same,
            },
            _ => Step::Moved,
        };
        self.seen = Some(seen);
        if step == Step::Moved {
            self.stay_close(now, STILL);
        } else if self.close_until.is_some_and(|until| now < until) {
            self.look_at = Some(now + CLOSE_LOOK);
        } else {
            self.close_until = None;
        }
        step
    }

    /// The field moved a moment ago and may move on.
    pub fn is_moving(&self) -> bool {
        self.close_until.is_some()
    }
}

fn same_place(a: Rect, b: Rect) -> bool {
    [(a.x, b.x), (a.y, b.y), (a.width, b.width), (a.height, b.height)]
        .into_iter()
        .all(|(a, b)| (a - b).abs() <= SAME_PLACE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(value: u64) -> Duration {
        Duration::from_millis(value)
    }

    fn at(x: f64, width: f64) -> Option<Glance> {
        Some(Glance { frame: Rect { x, y: 10.0, width, height: 40.0 }, top: Some(0) })
    }

    fn following(now: Instant) -> Follow {
        let mut follow = Follow::default();
        follow.field(7, at(10.0, 400.0).map(|seen| seen.frame), now);
        follow
    }

    #[test]
    fn a_field_at_rest_has_no_timer_of_its_own() {
        let t0 = Instant::now();
        let mut follow = following(t0);
        assert_eq!(follow.due_at(), None);
        for tick in 1..20 {
            assert_eq!(follow.look(at(10.2, 400.0), t0 + ms(250 * tick)), Step::Same);
            assert_eq!(follow.due_at(), None, "rounding is no move");
        }
    }

    #[test]
    fn a_moving_field_is_followed_until_it_is_still() {
        let t0 = Instant::now();
        let mut follow = following(t0);
        // A side panel opens: the field gets narrower frame by frame.
        let mut now = t0;
        for width in [380.0, 350.0, 300.0, 280.0] {
            assert_eq!(follow.look(at(10.0, width), now), Step::Moved);
            assert_eq!(follow.due_at(), Some(now + CLOSE_LOOK));
            now += CLOSE_LOOK;
        }
        let mut looks = 0;
        while let Some(next) = follow.due_at() {
            assert_eq!(follow.look(at(10.0, 280.0), next), Step::Same);
            looks += 1;
        }
        assert!((1..=8).contains(&looks), "then it is left alone: {looks}");
        assert!(!follow.is_moving());
    }

    #[test]
    fn a_click_is_followed_for_a_moment() {
        let t0 = Instant::now();
        let mut follow = following(t0);
        follow.expect_move(t0);
        assert_eq!(follow.due_at(), Some(t0 + CLOSE_LOOK));
        assert_eq!(follow.look(at(10.0, 400.0), t0 + AFTER_CLICK), Step::Same);
        assert_eq!(follow.due_at(), None);
        let mut nobody = Follow::default();
        nobody.expect_move(t0);
        assert_eq!(nobody.due_at(), None, "without a field there is nothing to look at");
    }

    #[test]
    fn one_missed_answer_is_not_a_lost_place() {
        let t0 = Instant::now();
        let mut follow = following(t0);
        assert_eq!(follow.look(None, t0), Step::Same);
        assert_eq!(follow.look(at(10.0, 400.0), t0 + ms(33)), Step::Same);
        assert_eq!(follow.look(None, t0 + ms(66)), Step::Same);
        assert_eq!(follow.look(None, t0 + ms(99)), Step::Lost);
        assert_eq!(follow.due_at(), Some(t0 + ms(99) + UNKNOWN_LOOK), "it is asked again");
    }

    #[test]
    fn text_that_scrolls_inside_the_field_is_not_a_moved_field() {
        let t0 = Instant::now();
        let mut follow = following(t0);
        let top = |top| at(10.0, 400.0).map(|seen| Glance { top, ..seen });
        assert_eq!(follow.look(top(Some(0)), t0), Step::Same, "the first answer is only remembered");
        assert_eq!(follow.look(top(Some(120)), t0), Step::Scrolled);
        assert_eq!(follow.look(top(None), t0), Step::Same);
    }

    #[test]
    fn a_new_read_at_another_place_is_looked_at_now() {
        let t0 = Instant::now();
        let mut follow = following(t0);
        let grown = Rect { x: 10.0, y: -10.0, width: 400.0, height: 60.0 };
        follow.field(7, Some(Rect { x: 10.0, y: 10.0, width: 400.0, height: 40.0 }), t0);
        assert_eq!(follow.due_at(), None);
        follow.field(7, Some(grown), t0);
        assert_eq!(follow.due_at(), Some(t0));
        assert_eq!(follow.look(Some(Glance { frame: grown, top: None }), t0), Step::Moved);
        // The text is not read again when only the place changes: the old
        // read says nothing new.
        let later = Rect { y: -30.0, ..grown };
        assert_eq!(follow.look(Some(Glance { frame: later, top: None }), t0 + ms(33)), Step::Moved);
        follow.field(7, Some(grown), t0 + ms(40));
        assert_eq!(follow.due_at(), Some(t0 + ms(33) + CLOSE_LOOK), "no look out of turn");
    }
}
