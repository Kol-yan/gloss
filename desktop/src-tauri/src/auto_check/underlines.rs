//! Underlines under the suggestions found while typing.
//!
//! Each suggestion covers a range of the field's text (UTF-16). The macOS side
//! asks Accessibility for the screen rectangle of each visual line of that
//! range; this module decides where the 2 point lines go, clips them to the
//! visible part of the field, turns them into overlay window coordinates and
//! answers which line a point hits. Everything here is pure data so it can be
//! tested without AppKit.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

/// Thickness of the line, in points (the extension draws 2 px).
pub const THICKNESS: f64 = 2.0;
/// Shortest line, so a mark under a single period stays visible (the
/// extension uses the same minimum).
pub const MIN_WIDTH: f64 = 6.0;
/// Most fixes measured in one redraw.
pub const MAX_FIXES: usize = 60;
/// A long fix is cut into at most this many visual lines.
pub const MAX_LINES_PER_FIX: usize = 12;
/// How far from a line a point still counts as a hit, in points.
pub const HIT_SLOP: f64 = 3.0;

/// The colour of an underline, matching the extension: red for errors and
/// everything else, blue for style, dotted teal for a word to learn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Tone {
    #[default]
    Error,
    Style,
    Word,
}

impl Tone {
    /// sRGB of `.line` (#b8402a), `.is-ai` (#3b78b5) and `.is-learning` (#0d7a72) in the
    /// extension's stylesheet.
    pub fn rgb(self) -> (u8, u8, u8) {
        match self {
            Tone::Error => (0xb8, 0x40, 0x2a),
            Tone::Style => (0x3b, 0x78, 0xb5),
            Tone::Word => (0x0d, 0x7a, 0x72),
        }
    }
}

/// One text range that should be underlined, in UTF-16 units of the text the
/// app exposes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fix {
    pub start: usize,
    pub end: usize,
    pub tone: Tone,
    /// Which suggestion the range belongs to. Not every suggestion has a
    /// line and not every line is on screen, so the place in a list of
    /// ranges says nothing about it.
    pub suggestion: Option<usize>,
}

impl Fix {
    pub fn new(start: usize, end: usize) -> Option<Self> {
        (end > start).then_some(Self { start, end, tone: Tone::Error, suggestion: None })
    }

    pub fn with_tone(self, tone: Tone) -> Self {
        Self { tone, ..self }
    }

    pub fn of(self, suggestion: usize) -> Self {
        Self { suggestion: Some(suggestion), ..self }
    }
}

/// A rectangle on screen in points. Accessibility rectangles have their
/// origin at the top left of the main screen with y growing down; AppKit
/// rectangles (after `to_appkit`) have it at the bottom left with y up.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// One visual line of a fix, on screen (Accessibility coordinates).
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    pub fix: usize,
    pub tone: Tone,
    pub rect: Rect,
    /// The visible word bounds measured with this underline.
    pub word: Rect,
}

/// The lines to draw, and their bounding box.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Layout {
    pub lines: Vec<Line>,
    pub bounds: Option<Rect>,
    /// Line rectangles the app answered that made no sense (zero, outside the
    /// visible part); several redraws of only such answers demote the app.
    pub rejected: usize,
}

/// Everything the lines depend on besides the text: where the visible part
/// is and which text is on screen. A change means the lines must be measured
/// again.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameKey {
    pub field_token: u64,
    pub visible: Option<(f64, f64, f64, f64)>,
    pub visible_range: Option<(usize, usize)>,
    pub text_hash: u64,
}

pub fn text_hash(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

/// Cuts `[start, end)` into one piece per visual line. Apps answer a single
/// union rectangle for a range that wraps, so each line is asked separately.
/// `line_of` answers `AXLineForIndex`, `range_of` answers `AXRangeForLine`;
/// when the app does not answer them, the range stays one piece.
pub fn split_by_lines(
    start: usize,
    end: usize,
    mut line_of: impl FnMut(usize) -> Option<usize>,
    mut range_of: impl FnMut(usize) -> Option<(usize, usize)>,
) -> Vec<(usize, usize)> {
    if end <= start {
        return Vec::new();
    }
    let (Some(first), Some(last)) = (line_of(start), line_of(end - 1)) else {
        return vec![(start, end)];
    };
    if last <= first {
        return vec![(start, end)];
    }
    let mut pieces = Vec::new();
    for line in first..=last.min(first + MAX_LINES_PER_FIX - 1) {
        let Some((location, length)) = range_of(line) else {
            return vec![(start, end)];
        };
        let from = start.max(location);
        let to = end.min(location + length);
        if to > from {
            pieces.push((from, to));
        }
    }
    if pieces.is_empty() { vec![(start, end)] } else { pieces }
}

/// Underlines for `fixes` inside the text of `units` UTF-16 units. `line_box`
/// maps a fix to the rectangles of its visual lines; every line is clipped to
/// `visible` (the part of the field on screen), sits on the bottom edge of
/// its line box like the extension's lines, and is at least `MIN_WIDTH` wide.
/// Ranges outside the text and rectangles that make no sense are skipped.
pub fn layout(
    fixes: &[Fix],
    units: usize,
    visible: Option<Rect>,
    mut line_box: impl FnMut(Fix) -> Vec<Rect>,
) -> Layout {
    let Some(visible) = visible else {
        return Layout::default();
    };
    let mut lines: Vec<Line> = Vec::new();
    let mut rejected = 0;
    // One underline layer per word: overlapping fixes (local plus model for
    // the same sentence) share the same geometry, so identical rects
    // collapse into a single line whatever their tone. An error keeps its red
    // over a style blue on the same word.
    let mut seen: std::collections::HashMap<(u64, u64, u64, u64), usize> = std::collections::HashMap::new();
    for (index, fix) in fixes.iter().enumerate() {
        if fix.end > units || fix.start >= fix.end {
            continue;
        }
        let index = fix.suggestion.unwrap_or(index);
        for rect in line_box(*fix) {
            if !rect.x.is_finite() || !rect.y.is_finite() || rect.width < 0.0 || rect.height <= 0.0 {
                rejected += 1;
                continue;
            }
            let width = rect.width.max(MIN_WIDTH);
            let line = Rect { x: rect.x, y: rect.y + rect.height - THICKNESS, width, height: THICKNESS };
            // Only the part inside the visible frame is drawn; a line box
            // entirely outside it is scrolled away or a wrong answer; only
            // the wrong answer counts against the app.
            let Some(clipped) = intersect(line, visible) else {
                if intersect(rect, visible).is_none() && !scrolled_away(rect, visible) {
                    rejected += 1;
                }
                continue;
            };
            let word = intersect(Rect { width, ..rect }, visible).unwrap_or(clipped);
            let key = (clipped.x.to_bits(), clipped.y.to_bits(), clipped.width.to_bits(), clipped.height.to_bits());
            if let Some(&at) = seen.get(&key) {
                // Same word underlined twice (local plus model): one layer.
                // An error wins over a style tone on the same geometry.
                if fix.tone == Tone::Error && lines[at].tone != Tone::Error {
                    lines[at] = Line { fix: index, tone: fix.tone, rect: clipped, word };
                }
                continue;
            }
            seen.insert(key, lines.len());
            lines.push(Line { fix: index, tone: fix.tone, rect: clipped, word });
        }
    }
    let bounds = bounding_box(&lines);
    Layout { lines, bounds, rejected }
}

/// A line box smaller than this is not a plausible piece of text.
pub const MIN_LINE_HEIGHT: f64 = 4.0;
/// Larger boxes are multi-line unions, not a single character or word.
pub const MAX_LINE_HEIGHT: f64 = 200.0;
/// Slack for edges that land just outside the field or screen.
pub const EDGE_TOLERANCE: f64 = 2.0;

/// Whether a rectangle looks like a line of this field that is scrolled out
/// of sight: the size of text, in the column of the field, above or below its
/// visible part. The left edge of the screen is where wrong answers land.
pub fn scrolled_away(rect: Rect, visible: Rect) -> bool {
    let slack = EDGE_TOLERANCE;
    [rect.x, rect.y, rect.width, rect.height].iter().all(|value| value.is_finite())
        && rect.x != 0.0
        && (MIN_LINE_HEIGHT..=MAX_LINE_HEIGHT).contains(&rect.height)
        && rect.width > 0.0
        && rect.x >= visible.x - slack
        && rect.x + rect.width <= visible.x + visible.width + slack
        && (rect.y + rect.height <= visible.y + slack || rect.y >= visible.y + visible.height - slack)
}

/// The overlap of two rectangles, if they overlap by more than half a point.
pub fn intersect(a: Rect, b: Rect) -> Option<Rect> {
    let left = a.x.max(b.x);
    let right = (a.x + a.width).min(b.x + b.width);
    let top = a.y.max(b.y);
    let bottom = (a.y + a.height).min(b.y + b.height);
    if right - left <= 0.5 || bottom - top <= 0.5 {
        return None;
    }
    Some(Rect { x: left, y: top, width: right - left, height: bottom - top })
}

/// An Accessibility rectangle (top-left origin) in AppKit screen
/// coordinates (bottom-left origin of the main screen).
pub fn to_appkit(rect: Rect, main_screen_height: f64) -> Rect {
    Rect { y: main_screen_height - (rect.y + rect.height), ..rect }
}

/// A line inside the overlay window placed at `window`; both are
/// Accessibility rectangles, the result is in the window's own AppKit
/// coordinates (origin at its bottom left).
pub fn in_window(window: Rect, rect: Rect) -> Rect {
    Rect {
        x: rect.x - window.x,
        y: (window.y + window.height) - (rect.y + rect.height),
        width: rect.width,
        height: rect.height,
    }
}

fn bounding_box(lines: &[Line]) -> Option<Rect> {
    let first = lines.first()?.rect;
    let mut left = first.x;
    let mut top = first.y;
    let mut right = first.x + first.width;
    let mut bottom = first.y + first.height;
    for line in &lines[1..] {
        left = left.min(line.rect.x);
        top = top.min(line.rect.y);
        right = right.max(line.rect.x + line.rect.width);
        bottom = bottom.max(line.rect.y + line.rect.height);
    }
    Some(Rect { x: left, y: top, width: right - left, height: bottom - top })
}

/// The underlined word under a point on screen.
pub fn hit_test(layout: &Layout, x: f64, y: f64) -> Option<&Line> {
    layout.lines.iter().filter(|line| word_contains(line.word, x, y)).min_by_key(|line| line.tone != Tone::Error)
}

pub fn word_contains(word: Rect, x: f64, y: f64) -> bool {
    x >= word.x - HIT_SLOP
        && x <= word.x + word.width + HIT_SLOP
        && y >= word.y - HIT_SLOP
        && y <= word.y + word.height + HIT_SLOP
}

#[cfg(test)]
mod tests {
    use super::*;

    fn visible() -> Rect {
        Rect { x: 100.0, y: 200.0, width: 400.0, height: 80.0 }
    }

    #[test]
    fn one_line_under_each_fix_on_the_bottom_of_its_line_box() {
        let fixes = [Fix::new(3, 5).unwrap(), Fix::new(6, 8).unwrap().with_tone(Tone::Style)];
        // "go" and "to" on the same line, 20 pt tall line box at the top.
        let rects = [
            Rect { x: 100.0, y: 200.0, width: 18.0, height: 20.0 },
            Rect { x: 123.0, y: 200.0, width: 14.0, height: 20.0 },
        ];
        let mut index = 0;
        let layout = layout(&fixes, 26, Some(visible()), |_| {
            let rect = rects[index];
            index += 1;
            vec![rect]
        });
        assert_eq!(layout.lines.len(), 2);
        assert_eq!(layout.lines[0].rect, Rect { x: 100.0, y: 218.0, width: 18.0, height: THICKNESS });
        assert_eq!(layout.lines[0].tone, Tone::Error);
        assert_eq!(layout.lines[1].fix, 1);
        assert_eq!(layout.lines[1].tone, Tone::Style);
        assert_eq!(layout.bounds, Some(Rect { x: 100.0, y: 218.0, width: 37.0, height: 2.0 }));
        assert_eq!(layout.rejected, 0);
    }

    #[test]
    fn a_mark_under_a_period_is_at_least_six_points_wide() {
        let fixes = [Fix::new(0, 1).unwrap()];
        let layout =
            layout(&fixes, 1, Some(visible()), |_| vec![Rect { x: 120.0, y: 200.0, width: 3.0, height: 20.0 }]);
        assert_eq!(layout.lines[0].rect.width, MIN_WIDTH);
    }

    #[test]
    fn a_wrapped_fix_gets_one_line_per_visual_line() {
        let fix = [Fix::new(2, 30).unwrap()];
        let layout = layout(&fix, 46, Some(visible()), |_| {
            vec![
                Rect { x: 100.0, y: 200.0, width: 400.0, height: 20.0 },
                Rect { x: 100.0, y: 220.0, width: 120.0, height: 20.0 },
            ]
        });
        assert_eq!(layout.lines.len(), 2, "both visual lines");
        assert!(layout.lines[1].rect.y > layout.lines[0].rect.y, "the second line is below");
    }

    #[test]
    fn a_wrapped_range_is_asked_line_by_line() {
        // Line 0 holds 0..20, line 1 holds 20..40, line 2 holds 40..55.
        let line_of = |index: usize| Some(index / 20);
        let range_of = |line: usize| Some((line * 20, if line == 2 { 15 } else { 20 }));
        assert_eq!(split_by_lines(15, 45, line_of, range_of), vec![(15, 20), (20, 40), (40, 45)]);
        assert_eq!(split_by_lines(3, 8, line_of, range_of), vec![(3, 8)], "one line, one piece");
        // An app that does not answer line questions gets one request.
        assert_eq!(split_by_lines(15, 45, |_| None, range_of), vec![(15, 45)]);
        assert_eq!(split_by_lines(15, 45, line_of, |_| None), vec![(15, 45)]);
        assert!(split_by_lines(5, 5, line_of, range_of).is_empty());
    }

    #[test]
    fn nothing_is_drawn_without_a_visible_part_or_for_empty_bounds() {
        let fixes = [Fix::new(0, 2).unwrap()];
        assert!(layout(&fixes, 3, None, |_| vec![]).lines.is_empty());
        // Zero rectangles, the shape apps return when unsupported.
        let zero = layout(&fixes, 3, Some(visible()), |_| vec![Rect { x: 0.0, y: 0.0, width: 0.0, height: 0.0 }]);
        assert!(zero.lines.is_empty());
        assert_eq!(zero.bounds, None);
        assert_eq!(zero.rejected, 1, "a wrong answer counts against the app");
        // A line box entirely outside the visible part is scrolled away.
        let outside =
            layout(&fixes, 3, Some(visible()), |_| vec![Rect { x: 100.0, y: 150.0, width: 10.0, height: 20.0 }]);
        assert!(outside.lines.is_empty());
    }

    #[test]
    fn part_of_a_line_outside_the_visible_part_is_clipped() {
        let fixes = [Fix::new(0, 3).unwrap()];
        let layout =
            layout(&fixes, 3, Some(visible()), |_| vec![Rect { x: 450.0, y: 200.0, width: 100.0, height: 20.0 }]);
        let rect = layout.lines[0].rect;
        assert_eq!(rect.x, 450.0);
        assert_eq!(rect.width, 50.0, "clipped at the visible part's right edge");
    }

    #[test]
    fn ranges_outside_the_text_are_skipped() {
        let fixes = [Fix::new(0, 10).unwrap()];
        let layout =
            layout(&fixes, 3, Some(visible()), |_| vec![Rect { x: 100.0, y: 200.0, width: 10.0, height: 20.0 }]);
        assert!(layout.lines.is_empty());
    }

    #[test]
    fn accessibility_rectangles_flip_into_appkit_points() {
        // A 1117 pt tall main screen; a word 100 pt from its top.
        let word = Rect { x: 40.0, y: 100.0, width: 30.0, height: 16.0 };
        assert_eq!(to_appkit(word, 1117.0), Rect { x: 40.0, y: 1001.0, width: 30.0, height: 16.0 });
        // A screen above the main one has negative Accessibility y.
        let above = Rect { x: 0.0, y: -500.0, width: 10.0, height: 20.0 };
        assert_eq!(to_appkit(above, 1117.0).y, 1597.0);
    }

    #[test]
    fn lines_are_placed_inside_the_overlay_window_from_its_bottom_left() {
        let window = Rect { x: 100.0, y: 200.0, width: 400.0, height: 80.0 };
        // A line 18 pt below the top of the window: 60 pt above its bottom.
        let line = Rect { x: 130.0, y: 218.0, width: 20.0, height: 2.0 };
        assert_eq!(in_window(window, line), Rect { x: 30.0, y: 60.0, width: 20.0, height: 2.0 });
    }

    #[test]
    fn the_test_sentence_lines_keep_their_colours() {
        assert_eq!(Tone::Error.rgb(), (184, 64, 42));
        assert_eq!(Tone::Style.rgb(), (59, 120, 181));
        assert_eq!(Tone::default(), Tone::Error);
    }

    #[test]
    fn overlapping_fixes_draw_one_underline_layer() {
        // The local "go" fix and the model "go" fix share one word: two
        // fixes, one identical rect, one drawn line.
        let fixes = [Fix::new(3, 5).unwrap(), Fix::new(3, 5).unwrap()];
        let doubled =
            layout(&fixes, 26, Some(visible()), |_| vec![Rect { x: 100.0, y: 200.0, width: 18.0, height: 20.0 }]);
        assert_eq!(doubled.lines.len(), 1, "no doubled red lines under one word");
        // One layer per word whatever the tone: the error red wins over the
        // style blue on the same geometry.
        let mixed = [Fix::new(3, 5).unwrap().with_tone(Tone::Style), Fix::new(3, 5).unwrap()];
        let single =
            layout(&mixed, 26, Some(visible()), |_| vec![Rect { x: 100.0, y: 200.0, width: 18.0, height: 20.0 }]);
        assert_eq!(single.lines.len(), 1, "one layer for one word");
        assert_eq!(single.lines[0].tone, Tone::Error, "the error red wins");
    }

    #[test]
    fn a_point_hits_the_underline_under_it() {
        let fixes = [Fix::new(3, 5).unwrap(), Fix::new(6, 10).unwrap()];
        let index = std::cell::Cell::new(0);
        let rects = [(100.0, 40.0), (200.0, 60.0)];
        let layout = layout(&fixes, 11, Some(visible()), |_| {
            let (x, width) = rects[index.get()];
            index.set(index.get() + 1);
            vec![Rect { x, y: 200.0, width, height: 20.0 }]
        });
        assert_eq!(hit_test(&layout, 110.0, 208.0).map(|line| line.fix), Some(0));
        assert_eq!(hit_test(&layout, 220.0, 219.0).map(|line| line.fix), Some(1));
        assert_eq!(hit_test(&layout, 180.0, 219.0), None, "between the two words");
        assert_eq!(hit_test(&layout, 110.0, 260.0), None, "far below");
    }

    #[test]
    fn the_frame_key_changes_when_the_text_scrolls() {
        let key = FrameKey {
            field_token: 1,
            visible: Some((0.0, 0.0, 10.0, 10.0)),
            visible_range: Some((0, 400)),
            text_hash: text_hash("He go."),
        };
        assert_eq!(key, FrameKey { ..key });
        assert_ne!(key, FrameKey { visible_range: Some((380, 400)), ..key }, "scrolled");
        assert_ne!(key, FrameKey { visible: Some((0.0, 5.0, 10.0, 10.0)), ..key }, "moved");
        assert_ne!(text_hash("He go."), text_hash("He goes."));
    }
}
