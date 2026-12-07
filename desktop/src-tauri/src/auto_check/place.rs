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

/// Places the native badge window at a field's lower-right corner. The
/// badge circle is centered inside `badge_size` and must remain inside the
/// field and the screen.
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
        || field.height < dot_height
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
    let dot_left = clamp(
        field.x + field.width - horizontal_inset - dot_width,
        screen.x,
        screen.x + screen.width - dot_width,
    );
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
    fn badge_hides_when_a_tiny_field_cannot_contain_its_circle() {
        let too_narrow = Rect { x: 100.0, y: 200.0, width: 40.0, height: 80.0 };
        let too_short = Rect { x: 100.0, y: 200.0, width: 120.0, height: 24.0 };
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
}
