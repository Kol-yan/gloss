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

/// Clamp `value` into `[low, high]`; when the range is inverted (the panel
/// is wider than the screen) prefer `low`.
fn clamp(value: f64, low: f64, high: f64) -> f64 {
    if high <= low {
        return low;
    }
    value.max(low).min(high)
}

fn overlaps(left: f64, top: f64, width: f64, height: f64, avoid: Rect) -> bool {
    left < avoid.x + avoid.width
        && left + width > avoid.x
        && top < avoid.y + avoid.height
        && top + height > avoid.y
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
        let covered = frame.y < caret.y + caret.height && frame.y + frame.height > caret.y
            && frame.x < caret.x + caret.width && frame.x + frame.width > caret.x;
        assert!(!covered);
    }
}
