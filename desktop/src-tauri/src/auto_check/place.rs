//! Window placement for the card-under-word and the compact window.
//!
//! Pure port of the extension's `place(panel, anchor, avoid)` in
//! `extension/content/ui.js`: a panel goes below its anchor when there is
//! room (above otherwise), stays inside the screen with a margin, and moves
//! aside when it would cover the avoid rectangle (the caret line for the
//! compact window). Coordinates are Accessibility points (origin at the top
//! left of the main screen, y growing down); all inputs and outputs share
//! the same frame.

use super::underlines::Rect;

/// Gap between the anchor and the panel, in points.
pub const GAP: f64 = 6.0;
/// Smallest distance from the panel to the screen edge, in points.
pub const MARGIN: f64 = 8.0;
/// Approximate height of two default macOS text lines, in points. A field
/// shorter than this is treated as one line for badge placement.
pub const TWO_LINE_HEIGHT: f64 = 48.0;

/// Clamp `value` into `[low, high]`; when the range is inverted (the panel
/// is wider than the screen) prefer `low`.
fn clamp(value: f64, low: f64, high: f64) -> f64 {
    if high <= low {
        return low;
    }
    value.max(low).min(high)
}

/// The lowest field that still gets a badge, in points. Some chat apps report
/// only the text line itself (21 points, for example), which is lower
/// than the badge circle; the circle is then centred on that line.
const MIN_FIELD_HEIGHT: f64 = 14.0;

/// Places the native badge window at a field's lower-right corner. The
/// badge circle is centered inside `badge_size` and stays on the screen. It
/// stays inside the field too, unless the field is lower than the circle.
pub fn badge_window_frame(
    field: Rect,
    badge_size: (f64, f64),
    badge_dot: (f64, f64),
    screen: Rect,
    gap: f64,
) -> Option<Rect> {
    let (width, height) = badge_size;
    let (dot_width, dot_height) = badge_dot;
    if ![
        field.x,
        field.y,
        field.width,
        field.height,
        width,
        height,
        dot_width,
        dot_height,
        screen.x,
        screen.y,
        screen.width,
        screen.height,
        gap,
    ]
    .into_iter()
    .all(f64::is_finite)
        || field.width <= 0.0
        || field.height < MIN_FIELD_HEIGHT
        || width < dot_width
        || height < dot_height
        || screen.width < dot_width
        || screen.height < dot_height
    {
        return None;
    }
    // The round badge is inset from its window by half of the transparent
    // chrome. Keep its right edge one such inset inside the field.
    let horizontal_inset = (width - dot_width) / 2.0;
    if field.width < dot_width + horizontal_inset {
        return None;
    }
    let vertical_inset = (height - dot_height) / 2.0;
    let dot_left =
        clamp(field.x + field.width - horizontal_inset - dot_width, screen.x, screen.x + screen.width - dot_width);
    let dot_top = if field.height < TWO_LINE_HEIGHT {
        field.y + (field.height - dot_height) / 2.0
    } else {
        field.y + field.height - height - gap + vertical_inset
    };
    let dot_top = clamp(dot_top, screen.y, screen.y + screen.height - dot_height);
    let left = dot_left - horizontal_inset;
    let top = dot_top - vertical_inset;
    Some(Rect { x: left, y: top, width, height })
}

/// The part of a screen a window may use, without the menu bar and the Dock.
/// `screens` holds each screen as `(whole, usable)`; the one under the middle
/// of `anchor` counts, else the first.
pub fn usable_area(anchor: Rect, screens: &[(Rect, Rect)]) -> Option<Rect> {
    let (x, y) = (anchor.x + anchor.width / 2.0, anchor.y + anchor.height / 2.0);
    let holds = |whole: &Rect| x >= whole.x && x < whole.x + whole.width && y >= whole.y && y < whole.y + whole.height;
    screens.iter().find(|(whole, _)| holds(whole)).or_else(|| screens.first()).map(|(_, usable)| *usable)
}

fn overlaps(left: f64, top: f64, width: f64, height: f64, avoid: Rect) -> bool {
    left < avoid.x + avoid.width && left + width > avoid.x && top < avoid.y + avoid.height && top + height > avoid.y
}

fn fits(left: f64, top: f64, width: f64, height: f64, screen: Rect) -> bool {
    left >= screen.x + MARGIN
        && top >= screen.y + MARGIN
        && left + width <= screen.x + screen.width - MARGIN
        && top + height <= screen.y + screen.height - MARGIN
}

/// Place a `card_size` panel next to `word`: below it when there is room,
/// above it otherwise, clamped inside `screen`. Mirrors the first half of
/// the extension's `place` (no avoid rectangle).
pub fn card_frame(word: Rect, card_size: (f64, f64), screen: Rect) -> Rect {
    let (width, height) = card_size;
    let below = word.y + word.height + GAP;
    let above = word.y - height - GAP;
    let fits_below = below + height + MARGIN <= screen.y + screen.height;
    let fits_above = above >= screen.y + MARGIN;
    let top = if fits_below {
        below
    } else if fits_above {
        above
    } else {
        screen.y + MARGIN
    };
    let left = if fits_below || fits_above {
        clamp(word.x, screen.x + MARGIN, screen.x + screen.width - width - MARGIN)
    } else {
        screen.x + MARGIN
    };
    Rect { x: left, y: top, width, height }
}

/// Largest difference, in points, between two anchor rectangles that still
/// counts as the same anchor: measurement noise must not move a live card.
pub const SAME_ANCHOR_TOLERANCE: f64 = 0.5;

/// The side of its word a hover card sits on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardSide {
    Below,
    Above,
}

/// Chooses the side of `word` for a hover card of `max_height`: below when
/// the full-height card fits there, above when it fits there, otherwise the
/// side with more room inside `screen`. Meant to run once per anchor, at its
/// first show, with the card's largest height, so a fitted card keeps its side.
pub fn card_side(word: Rect, max_height: f64, screen: Rect) -> CardSide {
    let room_below = screen.y + screen.height - MARGIN - (word.y + word.height + GAP);
    let room_above = word.y - GAP - (screen.y + MARGIN);
    if room_below >= max_height {
        CardSide::Below
    } else if room_above >= max_height {
        CardSide::Above
    } else if room_below >= room_above {
        CardSide::Below
    } else {
        CardSide::Above
    }
}

/// Places a `card_size` panel on `side` of `word`, keeping the edge that
/// touches the word fixed: the top edge below it, the bottom edge above it.
/// A fitted card therefore grows or shrinks away from its word. Only a side
/// without room for the card is clamped into `screen`.
pub fn card_frame_on_side(word: Rect, card_size: (f64, f64), side: CardSide, screen: Rect) -> Rect {
    let (width, height) = card_size;
    let top = match side {
        CardSide::Below => word.y + word.height + GAP,
        CardSide::Above => word.y - height - GAP,
    };
    let top = clamp(top, screen.y + MARGIN, screen.y + screen.height - height - MARGIN);
    let left = clamp(word.x, screen.x + MARGIN, screen.x + screen.width - width - MARGIN);
    Rect { x: left, y: top, width, height }
}

/// Whether a word and its screen are the same anchor as another word and
/// screen: every edge agrees within `SAME_ANCHOR_TOLERANCE`.
pub fn same_anchor(word: Rect, screen: Rect, other_word: Rect, other_screen: Rect) -> bool {
    same_rect(word, other_word) && same_rect(screen, other_screen)
}

fn same_rect(a: Rect, b: Rect) -> bool {
    let close = |a: f64, b: f64| (a - b).abs() <= SAME_ANCHOR_TOLERANCE;
    close(a.x, b.x) && close(a.y, b.y) && close(a.width, b.width) && close(a.height, b.height)
}

/// Place a compact `window_size` window next to `badge`: below it when
/// there is room, above it otherwise, clamped inside `screen`, and never
/// covering the caret line `caret`. When the first choice overlaps the
/// caret line, the same fallbacks as the extension's `place` are tried in
/// order: right of the caret line, left of it, below it, above it.
pub fn compact_frame(badge: Rect, window_size: (f64, f64), caret: Rect, screen: Rect) -> Rect {
    let (width, height) = window_size;
    let mut frame = card_frame(badge, window_size, screen);
    if !overlaps(frame.x, frame.y, width, height, caret) {
        return frame;
    }
    let candidates = [
        Rect { x: caret.x + caret.width + MARGIN, y: frame.y, width, height },
        Rect { x: caret.x - width - MARGIN, y: frame.y, width, height },
        Rect { x: frame.x, y: caret.y + caret.height + MARGIN, width, height },
        Rect { x: frame.x, y: caret.y - height - MARGIN, width, height },
    ];
    for candidate in candidates {
        if fits(candidate.x, candidate.y, width, height, screen)
            && !overlaps(candidate.x, candidate.y, width, height, caret)
        {
            return candidate;
        }
    }
    frame.y = clamp(frame.y, screen.y + MARGIN, screen.y + screen.height - height - MARGIN);
    frame.x = clamp(frame.x, screen.x + MARGIN, screen.x + screen.width - width - MARGIN);
    frame
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen() -> Rect {
        Rect { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 }
    }

    #[test]
    fn card_sits_below_the_word_when_there_is_room() {
        let word = Rect { x: 200.0, y: 300.0, width: 40.0, height: 16.0 };
        let frame = card_frame(word, (260.0, 150.0), screen());
        assert_eq!(frame, Rect { x: 200.0, y: 322.0, width: 260.0, height: 150.0 });
    }

    #[test]
    fn card_goes_above_the_word_near_the_bottom_edge() {
        let word = Rect { x: 200.0, y: 800.0, width: 40.0, height: 16.0 };
        let frame = card_frame(word, (260.0, 150.0), screen());
        assert_eq!(frame.y, 800.0 - 150.0 - GAP);
        assert_eq!(frame.x, 200.0);
    }

    #[test]
    fn card_stays_inside_the_screen_edges() {
        // Near the right edge: clamped left with a margin.
        let word = Rect { x: 1400.0, y: 100.0, width: 30.0, height: 16.0 };
        let frame = card_frame(word, (260.0, 150.0), screen());
        assert_eq!(frame.x + frame.width, 1440.0 - MARGIN);
        // Near the left edge: clamped to the margin.
        let word = Rect { x: 2.0, y: 100.0, width: 30.0, height: 16.0 };
        let frame = card_frame(word, (260.0, 150.0), screen());
        assert_eq!(frame.x, MARGIN);
    }

    /// A word in a chat field at the bottom of the screen shows its whole card.
    #[test]
    fn windows_stay_above_the_dock_and_below_the_menu_bar() {
        let whole = Rect { x: 0.0, y: 0.0, width: 1728.0, height: 1117.0 };
        let usable = Rect { x: 0.0, y: 38.0, width: 1728.0, height: 999.0 };
        let side = Rect { x: 1728.0, y: 0.0, width: 1920.0, height: 1080.0 };
        let screens = [(whole, usable), (side, side)];
        let caret = Rect { x: 922.0, y: 985.0, width: 654.0, height: 21.0 };
        for y in [40.0, 500.0, 760.0, 985.0, 1030.0, 1084.0] {
            let word = Rect { x: 940.0, y, width: 50.0, height: 21.0 };
            let area = usable_area(word, &screens).expect("a screen");
            assert_eq!(area, usable);
            for height in [100.0, 320.0, 560.0] {
                let card = card_frame_on_side(word, (320.0, height), card_side(word, 320.0, area), area);
                let compact = compact_frame(word, (320.0, height), caret, area);
                for frame in [card, compact] {
                    assert!(fits(frame.x, frame.y, frame.width, frame.height, usable), "{y} {height}: {frame:?}");
                }
            }
        }
        assert_eq!(usable_area(Rect { x: 2000.0, y: 900.0, width: 40.0, height: 16.0 }, &screens), Some(side));
        assert_eq!(usable_area(Rect { x: -900.0, y: 0.0, width: 40.0, height: 16.0 }, &screens), Some(usable));
        assert_eq!(usable_area(caret, &[]), None);
    }

    #[test]
    fn compact_window_keeps_clear_of_the_caret_line() {
        let badge = Rect { x: 200.0, y: 300.0, width: 60.0, height: 20.0 };
        // The caret line sits right where the window would open below.
        let caret = Rect { x: 0.0, y: 326.0, width: 1440.0, height: 20.0 };
        let frame = compact_frame(badge, (260.0, 150.0), caret, screen());
        let covered = frame.x < caret.x + caret.width
            && frame.x + frame.width > caret.x
            && frame.y < caret.y + caret.height
            && frame.y + frame.height > caret.y;
        assert!(!covered, "the caret line stays visible: {frame:?}");
    }

    #[test]
    fn compact_window_stays_put_when_the_caret_is_far_away() {
        let badge = Rect { x: 200.0, y: 300.0, width: 60.0, height: 20.0 };
        let caret = Rect { x: 200.0, y: 700.0, width: 300.0, height: 18.0 };
        let plain = card_frame(badge, (260.0, 150.0), screen());
        assert_eq!(compact_frame(badge, (260.0, 150.0), caret, screen()), plain);
    }

    #[test]
    fn compact_window_slides_beside_a_tall_caret_block() {
        let badge = Rect { x: 400.0, y: 400.0, width: 60.0, height: 20.0 };
        // A tall block under the badge: below and left fail, right wins.
        let caret = Rect { x: 0.0, y: 426.0, width: 405.0, height: 400.0 };
        let frame = compact_frame(badge, (200.0, 120.0), caret, screen());
        assert_eq!(frame.x, caret.x + caret.width + MARGIN);
        let covered = frame.y < caret.y + caret.height
            && frame.y + frame.height > caret.y
            && frame.x < caret.x + caret.width
            && frame.x + frame.width > caret.x;
        assert!(!covered);
    }

    #[test]
    fn one_line_badge_circle_is_centered_inside_the_field() {
        let field = Rect { x: 100.0, y: 0.0, width: 420.0, height: 42.0 };
        let frame = badge_window_frame(field, (64.0, 40.0), (28.0, 28.0), screen(), 6.0).unwrap();
        let dot_top = frame.y + (40.0 - 28.0) / 2.0;
        let dot_center = dot_top + 14.0;
        let dot_left = frame.x + (64.0 - 28.0) / 2.0;
        assert!((dot_center - (field.y + field.height / 2.0)).abs() <= 0.5);
        assert!(dot_top >= field.y, "the circle stays below the top border");
        assert!(dot_top + 28.0 <= field.y + field.height, "the circle stays inside the field");
        assert_eq!(dot_left + 28.0, field.x + field.width - 18.0, "the right inset stays fixed");
    }

    #[test]
    fn multiline_badge_keeps_its_existing_bottom_inset() {
        let field = Rect { x: 100.0, y: 200.0, width: 420.0, height: 120.0 };
        let frame = badge_window_frame(field, (64.0, 40.0), (28.0, 28.0), screen(), 6.0).unwrap();
        assert_eq!(frame.x, field.x + field.width - 64.0);
        assert_eq!(frame.y, field.y + field.height - 40.0 - 6.0);
    }

    #[test]
    fn a_one_line_field_lower_than_the_circle_still_gets_a_centred_badge() {
        // A chat message field that reports only its one 21-point line.
        let field = Rect { x: 922.0, y: 700.0, width: 654.0, height: 21.0 };
        let screen = Rect { x: 0.0, y: 34.0, width: 2240.0, height: 1130.0 };
        let frame = badge_window_frame(field, (64.0, 40.0), (28.0, 28.0), screen, 6.0).unwrap();
        assert_eq!(frame.y + 20.0, field.y + field.height / 2.0);
        assert!(frame.x + 64.0 <= field.x + field.width);
    }

    #[test]
    fn badge_hides_when_a_tiny_field_cannot_contain_its_circle() {
        let too_narrow = Rect { x: 100.0, y: 200.0, width: 40.0, height: 80.0 };
        let too_short = Rect { x: 100.0, y: 200.0, width: 120.0, height: 10.0 };
        assert!(badge_window_frame(too_narrow, (64.0, 40.0), (28.0, 28.0), screen(), 6.0).is_none());
        assert!(badge_window_frame(too_short, (64.0, 40.0), (28.0, 28.0), screen(), 6.0).is_none());
    }

    #[test]
    fn badge_circle_stays_inside_screen_at_both_monitor_edges() {
        let screen = Rect { x: -1920.0, y: 0.0, width: 1920.0, height: 1080.0 };
        let left_field = Rect { x: -1918.0, y: 0.0, width: 420.0, height: 120.0 };
        let left = badge_window_frame(left_field, (64.0, 40.0), (28.0, 28.0), screen, 6.0).unwrap();
        let left_dot = Rect { x: left.x + 18.0, y: left.y + 6.0, width: 28.0, height: 28.0 };
        assert!(left_dot.x >= screen.x && left_dot.y >= screen.y);
        assert!(left_dot.x + left_dot.width <= screen.x + screen.width);
        assert!(left_dot.y + left_dot.height <= screen.y + screen.height);

        let bottom_right_field = Rect { x: -320.0, y: 970.0, width: 320.0, height: 120.0 };
        let right = badge_window_frame(bottom_right_field, (64.0, 40.0), (28.0, 28.0), screen, 6.0).unwrap();
        let right_dot = Rect { x: right.x + 18.0, y: right.y + 6.0, width: 28.0, height: 28.0 };
        assert_eq!(right_dot.x + right_dot.width, screen.x + screen.width - 18.0);
        assert!(right_dot.y >= screen.y);
        assert!(right_dot.y + right_dot.height <= screen.y + screen.height);
    }

    #[test]
    fn card_side_is_below_when_the_full_height_card_fits_there() {
        let word = Rect { x: 200.0, y: 300.0, width: 40.0, height: 16.0 };
        assert_eq!(card_side(word, 320.0, screen()), CardSide::Below);
    }

    #[test]
    fn card_side_turns_above_near_the_bottom_or_takes_the_side_with_more_room() {
        let word = Rect { x: 200.0, y: 800.0, width: 40.0, height: 16.0 };
        assert_eq!(card_side(word, 320.0, screen()), CardSide::Above);
        // Neither side holds 320 points on this short screen: more room wins.
        let short = Rect { x: 0.0, y: 0.0, width: 1440.0, height: 300.0 };
        let middle = Rect { x: 200.0, y: 150.0, width: 40.0, height: 16.0 };
        assert_eq!(card_side(middle, 320.0, short), CardSide::Above);
    }

    #[test]
    fn fitted_card_keeps_the_edge_that_touches_its_word() {
        let word = Rect { x: 200.0, y: 300.0, width: 40.0, height: 16.0 };
        let small = card_frame_on_side(word, (260.0, 96.0), CardSide::Below, screen());
        let fitted = card_frame_on_side(word, (260.0, 240.0), CardSide::Below, screen());
        assert_eq!(small.y, 322.0);
        assert_eq!(fitted.y, 322.0);
        let small = card_frame_on_side(word, (260.0, 96.0), CardSide::Above, screen());
        let fitted = card_frame_on_side(word, (260.0, 240.0), CardSide::Above, screen());
        assert_eq!(small.y + small.height, 300.0 - GAP);
        assert_eq!(fitted.y + fitted.height, 300.0 - GAP);
    }

    #[test]
    fn card_on_a_side_without_room_is_clamped_into_the_screen() {
        let word = Rect { x: 200.0, y: 850.0, width: 40.0, height: 16.0 };
        let frame = card_frame_on_side(word, (260.0, 320.0), CardSide::Below, screen());
        assert_eq!(frame.y + frame.height, 900.0 - MARGIN);
    }

    #[test]
    fn same_anchor_ignores_sub_point_noise_only() {
        let word = Rect { x: 200.0, y: 300.0, width: 40.0, height: 16.0 };
        let noisy = Rect { x: 200.2, y: 299.8, width: 40.0, height: 16.0 };
        let moved = Rect { x: 200.0, y: 306.0, width: 40.0, height: 16.0 };
        assert!(same_anchor(word, screen(), noisy, screen()));
        assert!(!same_anchor(word, screen(), moved, screen()));
        assert!(!same_anchor(word, screen(), word, Rect { x: 1440.0, ..screen() }));
    }
}
