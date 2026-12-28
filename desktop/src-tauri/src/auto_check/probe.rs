//! Probing Accessibility for trustworthy text positions (layer A/B/C).
//!
//! When a person first focuses a text field of a Mac app, the app asks
//! Accessibility for the screen rectangles of a caret character and of the
//! first visible word. Some apps answer with correct points, some with
//! missing or garbage rectangles, and some cannot be read at all. The probe
//! turns those answers into a level per app and version, so later redraws know
//! whether underlines can be drawn, only a badge fits, or the app is
//! unsupported. Rectangles are in Accessibility screen coordinates: points,
//! origin at the top left of the main screen, y grows down.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

use super::text_runs::letters;
use super::underlines::{EDGE_TOLERANCE, MAX_LINE_HEIGHT, MIN_LINE_HEIGHT, Rect, scrolled_away};

/// How well Accessibility works for one app version. Ordered C < B < A so
/// `max` picks the better reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Level {
    /// The field looks like a typing place but its text cannot be read.
    C,
    /// The text is readable but positions are missing or garbage.
    B,
    /// The text and its screen positions are fine.
    A,
}

impl Level {
    pub fn letter(self) -> &'static str {
        match self {
            Level::A => "A",
            Level::B => "B",
            Level::C => "C",
        }
    }
}

/// The answer of one AXBoundsForRange request.
#[derive(Debug, Clone, Copy, PartialEq)]
#[expect(clippy::enum_variant_names, reason = "NotAsked mirrors the probe states")]
pub enum Asked {
    NotAsked,
    Missing,
    Got(Rect),
}

/// One read of the focused field.
#[derive(Debug, Clone, PartialEq)]
pub struct Reading {
    /// The focused element is a text role or editable.
    pub text_role: bool,
    /// UTF-16 length of the readable text; None means the value was unreadable.
    pub text_units: Option<usize>,
    /// Visible part of the field on screen.
    pub visible: Option<Rect>,
    /// Bounds of the character next to the caret.
    pub caret: Asked,
    /// Bounds of the first visible word.
    pub word: Asked,
    /// Frames of all screens, in the same coordinates.
    pub screens: Vec<Rect>,
}

/// What the probe decided, or that nothing can be decided yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Level(Level),
    /// Nothing to decide yet; probe again on a later read.
    Retry,
}

/// Bounded warmup retries on app activation for delayed Electron trees:
/// a Chromium tree may need time after `AXManualAccessibility` is accepted
/// (see Electron docs `docs/tutorial/accessibility.md`), so an early read
/// can see an empty or unreadable field even when the level cache already
/// holds B or C. Retries run only on activation, never in background.
pub const WARMUP_RETRY_DELAYS: [Duration; 3] =
    [Duration::from_millis(300), Duration::from_millis(600), Duration::from_millis(1200)];
/// Maximum warmup attempts after the initial read.
pub const WARMUP_RETRY_MAX: usize = WARMUP_RETRY_DELAYS.len();

/// Delay before warmup attempt `attempt` (0-based); None when exhausted.
pub fn warmup_retry_delay(attempt: usize) -> Option<Duration> {
    WARMUP_RETRY_DELAYS.get(attempt).copied()
}

/// Whether an activated Electron app should read the focus again after
/// `attempt` warmup reads. Pure: no I/O, no timers. `current` is the verdict
/// of the read just taken: only a fresh `Level::A` stops the retries. Cached
/// levels are history, not proof — a cached A never blocks a retry when the
/// current read sees nothing. Non-Electron and non-activation reads never
/// retry.
pub fn warmup_needs_retry(current: Verdict, electron: bool, activated: bool, attempt: usize) -> bool {
    if !electron || !activated {
        return false;
    }
    if current == Verdict::Level(Level::A) {
        return false;
    }
    attempt < WARMUP_RETRY_MAX
}
/// The cached level an Electron activation warmup must not lower. Only a
/// stored A is history worth trusting through a delayed accessibility tree;
/// a stored B or C stays ordinary history so a fresh read can still change
/// it and the separate redraw garbage policy can still demote it.
pub fn warmup_floor(stored: Option<Level>) -> Option<Level> {
    match stored {
        Some(Level::A) => Some(Level::A),
        _ => None,
    }
}
/// Applies the warmup floor from above to a fresh read. A seeded level wins
/// over a fresh B, C or Retry, so a saved A survives an empty or unreadable
/// tree until the bounded series ends. Without a seed the read is unchanged:
/// warmup retries and redraw garbage demotion keep working as before.
pub fn warmup_verdict(floor: Option<Level>, current: Verdict) -> Verdict {
    match floor {
        Some(level) => combine(Verdict::Level(level), current),
        None => current,
    }
}
/// Honest fallback when `AXFocusedUIElement` stays empty after the bounded
/// warmup retries: no readable focused target means no badge, no check and
/// no window badge, and no scan of siblings or unfocused fields (the window
/// fallback belongs to the privacy lane). The gray "unavailable" mark stays
/// reserved for a text-role frame that exists but cannot be read.
pub fn empty_focus_has_no_target(electron: bool, attempt: usize) -> bool {
    electron && attempt >= WARMUP_RETRY_MAX
}
/// An app without lines is asked again this long after the last question: one
/// field without positions must not decide for the app until it restarts.
pub const NO_LINES_RECHECK: Duration = Duration::from_secs(10);
/// Unusable redraws in a row before a good app is demoted to B.
pub const GARBAGE_STRIKES: u32 = 3;

/// Decides the level from one reading.
pub fn judge(reading: &Reading) -> Verdict {
    let Some(text_units) = reading.text_units else {
        return if reading.text_role { Verdict::Level(Level::C) } else { Verdict::Retry };
    };
    // An empty field has nothing to measure. A rich web editor reports its
    // empty paragraph as one line break, so the length alone does not tell.
    if text_units == 0 || (reading.caret == Asked::NotAsked && reading.word == Asked::NotAsked) {
        return Verdict::Retry;
    }
    let Some(visible) = reading.visible else {
        return Verdict::Level(Level::B);
    };
    let mut measured = false;
    for asked in [reading.caret, reading.word] {
        match asked {
            Asked::Missing => return Verdict::Level(Level::B),
            // A place above or below the visible part proves nothing.
            Asked::Got(rect) if scrolled_away(rect, visible) => {}
            Asked::Got(rect) => {
                measured = true;
                if !is_sane(rect, visible, &reading.screens) {
                    return Verdict::Level(Level::B);
                }
            }
            Asked::NotAsked => {}
        }
    }
    if measured { Verdict::Level(Level::A) } else { Verdict::Retry }
}

/// Static diagnostic for a level-B reading that must stay badge-only.
///
/// Derived from [`judge`] plus which geometry answer is missing or unusable;
/// carries attribute names only, never text. `None` means no badge-only
/// reason applies (the reading is not level B). Production log call-sites
/// append the returned code next to `log_line`, e.g.
/// `reason=word-bounds-missing attribute=AXBoundsForRange mode=badge-only`.
pub fn reason_for(reading: &Reading) -> Option<&'static str> {
    if judge(reading) != Verdict::Level(Level::B) {
        return None;
    }
    if reading.word == Asked::Missing {
        return Some("reason=word-bounds-missing attribute=AXBoundsForRange mode=badge-only");
    }
    if reading.caret == Asked::Missing {
        return Some("reason=caret-bounds-missing attribute=AXBoundsForRange mode=badge-only");
    }
    if reading.visible.is_none() {
        return Some("reason=visible-frame-missing attribute=AXPosition,AXSize mode=badge-only");
    }
    Some("reason=geometry-unusable attribute=AXBoundsForRange mode=badge-only")
}

/// Formats one diagnostics line from parameterized attribute names only.
/// Names are restricted to the public AX identifier alphabet so an
/// unexpected provider response cannot add field content or log control text.
pub fn parameterized_attribute_names_line(names: &[String]) -> String {
    let names = names
        .iter()
        .map(String::as_str)
        .filter(|name| name.starts_with("AX") && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'))
        .collect::<BTreeSet<_>>();
    format!("[gloss] probe-parameterized-attributes names={}", names.into_iter().collect::<Vec<_>>().join(","))
}

/// Claims the one parameterized-attribute diagnostic for this field token.
/// The caller invokes it only after `reason_for` confirms a level-B reading.
pub fn should_log_parameterized_names_once(reported: &mut HashSet<u64>, token: u64) -> bool {
    reported.insert(token)
}

/// Whether a rectangle returned for a text range can be trusted on screen.
pub fn is_sane(rect: Rect, visible: Rect, screens: &[Rect]) -> bool {
    let values = [rect.x, rect.y, rect.width, rect.height];
    if values.iter().any(|value| !value.is_finite()) {
        return false;
    }
    if rect.height < MIN_LINE_HEIGHT || rect.height > MAX_LINE_HEIGHT {
        return false;
    }
    if rect.width < 0.0 || rect.width > visible.width + EDGE_TOLERANCE {
        return false;
    }
    // Known garbage: everything zero, x 0 and y 0, or the Electron answer with
    // x 0 and y at the bottom of a screen.
    if rect.x == 0.0 && rect.y == 0.0 {
        return false;
    }
    if rect.x == 0.0 && screens.iter().any(|screen| (rect.y - screen.height).abs() <= 1.0) {
        return false;
    }
    // The line must lie inside the visible part of the field.
    let slack = EDGE_TOLERANCE;
    let inside = rect.x >= visible.x - slack
        && rect.y >= visible.y - slack
        && rect.x + rect.width <= visible.x + visible.width + slack
        && rect.y + rect.height <= visible.y + visible.height + slack;
    if !inside {
        return false;
    }
    // It must also touch a screen; an empty list skips the check.
    screens.is_empty() || screens.iter().any(|screen| intersects(rect, *screen))
}

fn intersects(a: Rect, b: Rect) -> bool {
    a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y
}

/// The first word (UTF-16 range) that starts at or after `from` and ends at or
/// before `to`, clamped to the text length. An apostrophe between two letters
/// stays inside the word.
pub fn first_word(text: &str, from: usize, to: usize) -> Option<(usize, usize)> {
    let len = text.encode_utf16().count();
    let to = to.min(len);
    if from >= to {
        return None;
    }
    let mut chars = Vec::new();
    let mut unit = 0;
    for ch in text.chars() {
        let next = unit + ch.len_utf16();
        chars.push((ch, unit, next));
        unit = next;
    }
    let mut index = 0;
    while index < chars.len() {
        if !chars[index].0.is_alphanumeric() {
            index += 1;
            continue;
        }
        let start = chars[index].1;
        let mut end = chars[index].2;
        let mut next = index + 1;
        while next < chars.len() {
            let (ch, _, char_end) = chars[next];
            if ch.is_alphanumeric() {
                end = char_end;
                next += 1;
            } else if (ch == '\'' || ch == '\u{2019}')
                && next + 1 < chars.len()
                && chars[next - 1].0.is_alphanumeric()
                && chars[next + 1].0.is_alphanumeric()
            {
                next += 1;
            } else {
                break;
            }
        }
        if start >= from && end <= to {
            return Some((start, end));
        }
        index = next.max(index + 1);
    }
    None
}

/// UTF-16 range of the one visible character next to the caret: the one before
/// it, else the one after it. A space, a line break or half of an emoji has no
/// box of its own, so none of them is asked for.
pub fn caret_probe_range(text: &str, caret: usize) -> Option<(usize, usize)> {
    let before = letters(text, 0, caret).last().copied().filter(|(start, length)| start + length == caret);
    let after = || letters(text, caret, usize::MAX).first().copied().filter(|(start, _)| *start == caret);
    before.or_else(after).map(|(start, length)| (start, start + length))
}

/// How far before the caret the measured word may start, in UTF-16 units.
const WORD_NEAR_CARET: usize = 60;

/// The word to measure in `[from, to)`. The first word of a long message may
/// be scrolled away, the caret is where the person looks.
pub fn probe_word(text: &str, caret: Option<usize>, from: usize, to: usize) -> Option<(usize, usize)> {
    let near = caret.map_or(from, |caret| caret.saturating_sub(WORD_NEAR_CARET).max(from));
    first_word(text, near, to).or_else(|| first_word(text, from, to))
}

/// The better of two verdicts; a level beats a retry.
pub fn combine(first: Verdict, second: Verdict) -> Verdict {
    match (first, second) {
        (Verdict::Level(a), Verdict::Level(b)) => Verdict::Level(a.max(b)),
        (Verdict::Level(level), Verdict::Retry) | (Verdict::Retry, Verdict::Level(level)) => Verdict::Level(level),
        (Verdict::Retry, Verdict::Retry) => Verdict::Retry,
    }
}

/// One line for the log, with timings in the given order.
pub fn log_line(app: &str, version: &str, level: Level, timings: &[(&str, Duration)]) -> String {
    let version = if version.is_empty() { "unknown" } else { version };
    let mut line = format!("[gloss] probe {app} {version}: level {}", level.letter());
    for (what, duration) in timings {
        let ms = duration.as_secs_f64() * 1000.0;
        line.push_str(&format!(", {what} {ms:.1} ms"));
    }
    line
}

/// An app identity: a new version probes again.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AppKey {
    pub bundle: String,
    pub version: String,
}

/// Levels and garbage strike counts per app version.
#[derive(Debug, Default)]
pub struct LevelStore {
    levels: HashMap<AppKey, Level>,
    strikes: HashMap<AppKey, u32>,
}

impl LevelStore {
    pub fn get(&self, key: &AppKey) -> Option<Level> {
        self.levels.get(key).copied()
    }

    pub fn record(&mut self, key: AppKey, level: Level) {
        self.levels.insert(key.clone(), level);
        self.strikes.remove(&key);
    }

    /// A redraw got only unusable rectangles. After `GARBAGE_STRIKES` in a row
    /// an A app drops to B; returns the new level only when it changed.
    pub fn garbage(&mut self, key: &AppKey) -> Option<Level> {
        if self.levels.get(key) != Some(&Level::A) {
            return None;
        }
        let count = self.strikes.entry(key.clone()).or_insert(0);
        *count += 1;
        if *count >= GARBAGE_STRIKES {
            self.strikes.remove(key);
            self.levels.insert(key.clone(), Level::B);
            return Some(Level::B);
        }
        None
    }

    /// A redraw got usable rectangles: the strike count resets.
    pub fn good(&mut self, key: &AppKey) {
        self.strikes.remove(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    fn screen() -> Rect {
        rect(0.0, 0.0, 1440.0, 900.0)
    }

    fn visible() -> Rect {
        rect(100.0, 200.0, 400.0, 80.0)
    }

    fn sane_word() -> Rect {
        rect(110.0, 220.0, 30.0, 18.0)
    }

    fn sane_caret() -> Rect {
        rect(140.0, 220.0, 1.0, 18.0)
    }

    fn reading() -> Reading {
        Reading {
            text_role: true,
            text_units: Some(12),
            visible: Some(visible()),
            caret: Asked::Got(sane_caret()),
            word: Asked::Got(sane_word()),
            screens: vec![screen()],
        }
    }

    #[test]
    fn a_text_edit_like_answer_is_level_a() {
        assert_eq!(judge(&reading()), Verdict::Level(Level::A));
    }

    #[test]
    fn a_slack_electron_answer_at_the_screen_bottom_is_level_b() {
        let mut reading = reading();
        let garbage = rect(0.0, 1117.0, 40.0, 18.0);
        reading.caret = Asked::Got(garbage);
        reading.screens = vec![rect(0.0, 0.0, 1440.0, 1117.0)];
        assert!(!is_sane(garbage, visible(), &reading.screens));
        assert_eq!(judge(&reading), Verdict::Level(Level::B));
    }

    #[test]
    fn an_all_zero_rectangle_is_level_b() {
        let mut reading = reading();
        let zero = rect(0.0, 0.0, 0.0, 0.0);
        reading.word = Asked::Got(zero);
        assert!(!is_sane(zero, visible(), &reading.screens));
        assert_eq!(judge(&reading), Verdict::Level(Level::B));
    }

    #[test]
    fn a_rectangle_outside_the_visible_part_is_level_b() {
        let mut reading = reading();
        let outside = rect(600.0, 220.0, 20.0, 18.0);
        reading.word = Asked::Got(outside);
        assert!(!is_sane(outside, visible(), &reading.screens));
        assert_eq!(judge(&reading), Verdict::Level(Level::B));
    }

    #[test]
    fn a_missing_caret_request_is_level_b() {
        let mut reading = reading();
        reading.caret = Asked::Missing;
        assert_eq!(judge(&reading), Verdict::Level(Level::B));
    }

    #[test]
    fn unreadable_text_is_level_c_in_a_text_role_and_retry_otherwise() {
        let mut reading = reading();
        reading.text_units = None;
        assert_eq!(judge(&reading), Verdict::Level(Level::C));
        reading.text_role = false;
        assert_eq!(judge(&reading), Verdict::Retry);
    }

    #[test]
    fn empty_text_is_retry() {
        let mut reading = reading();
        reading.text_units = Some(0);
        assert_eq!(judge(&reading), Verdict::Retry);
    }

    #[test]
    fn no_visible_frame_is_level_b() {
        let mut reading = reading();
        reading.visible = None;
        assert_eq!(judge(&reading), Verdict::Level(Level::B));
    }

    /// An empty rich editor answers its text with one line break: nothing can
    /// be measured there, and that says nothing about the app.
    #[test]
    fn a_field_with_nothing_to_measure_is_retry() {
        assert_eq!((caret_probe_range("\n", 0), probe_word("\n", Some(0), 0, 1)), (None, None));
        let mut blank = reading();
        blank.text_units = Some(1);
        (blank.caret, blank.word) = (Asked::NotAsked, Asked::NotAsked);
        assert_eq!(judge(&blank), Verdict::Retry);
        assert_eq!(reason_for(&blank), None);
    }

    #[test]
    fn a_word_scrolled_out_of_sight_does_not_judge_the_app() {
        let mut reading = reading();
        reading.word = Asked::Got(rect(110.0, -340.0, 30.0, 18.0));
        assert_eq!(judge(&reading), Verdict::Level(Level::A), "the caret is on screen");
        reading.caret = Asked::Got(rect(110.0, 640.0, 8.0, 18.0));
        assert_eq!(judge(&reading), Verdict::Retry);
        assert!(!scrolled_away(rect(0.0, 1117.0, 40.0, 18.0), rect(0.0, 200.0, 400.0, 80.0)), "a known wrong answer");
        assert!(!scrolled_away(rect(110.0, 1117.0, 0.0, 0.0), visible()));
    }

    #[test]
    fn a_long_text_is_measured_near_the_caret() {
        let text = "word ".repeat(100);
        assert_eq!(probe_word(&text, Some(500), 0, 500), Some((440, 444)));
        assert_eq!(probe_word(&text, None, 0, 500), Some((0, 4)));
        assert_eq!(probe_word("word .......", Some(12), 0, 12), Some((0, 4)));
        let dots = format!("word {}", ".".repeat(80));
        assert_eq!(probe_word(&dots, Some(85), 0, 85), Some((0, 4)), "no word near the caret");
    }

    #[test]
    fn a_tall_multi_line_union_is_not_sane() {
        let tall = rect(110.0, 220.0, 200.0, 400.0);
        assert!(!is_sane(tall, rect(100.0, 200.0, 400.0, 500.0), &[screen()]));
    }

    #[test]
    fn first_word_skips_leading_spaces_and_punctuation() {
        assert_eq!(first_word("  ..hello world", 0, 100), Some((4, 9)));
    }

    #[test]
    fn first_word_respects_the_from_and_to_offsets() {
        let text = "hello world";
        assert_eq!(first_word(text, 0, 5), Some((0, 5)));
        assert_eq!(first_word(text, 3, 100), Some((6, 11)));
        assert_eq!(first_word(text, 0, 3), None);
    }

    #[test]
    fn first_word_counts_an_emoji_as_two_utf16_units() {
        assert_eq!(first_word("\u{1F600} hi", 0, 100), Some((3, 5)));
    }

    #[test]
    fn first_word_keeps_dont_as_one_word() {
        assert_eq!(first_word("don't stop", 0, 100), Some((0, 5)));
        assert_eq!(first_word("don\u{2019}t stop", 0, 100), Some((0, 5)));
    }

    #[test]
    fn caret_probe_range_at_the_end_and_at_the_start() {
        assert_eq!(caret_probe_range("abc", 3), Some((2, 3)));
        assert_eq!(caret_probe_range("abc", 0), Some((0, 1)));
    }

    #[test]
    fn caret_probe_range_after_a_newline_uses_the_next_character() {
        assert_eq!(caret_probe_range("ab\ncd", 3), Some((3, 4)));
    }

    #[test]
    fn caret_probe_range_around_an_emoji() {
        let text = "a\u{1F600}b";
        assert_eq!(caret_probe_range(text, 1), Some((0, 1)));
        assert_eq!(caret_probe_range(text, 3), Some((1, 3)));
        assert_eq!(caret_probe_range(text, 2), None, "inside the surrogate pair");
        let waving = "a\u{1F44B}\u{1F3FD}";
        assert_eq!(caret_probe_range(waving, 5), Some((1, 5)), "a skin tone belongs to its emoji");
    }

    #[test]
    fn caret_probe_range_never_asks_for_a_space() {
        assert_eq!(caret_probe_range("ab ", 3), None);
        assert_eq!(caret_probe_range("ab cd", 3), Some((3, 4)));
        assert_eq!(caret_probe_range("ab  cd", 3), None);
    }

    #[test]
    fn caret_probe_range_on_empty_text_is_none() {
        assert_eq!(caret_probe_range("", 0), None);
    }

    #[test]
    fn combine_keeps_the_better_verdict() {
        assert_eq!(combine(Verdict::Level(Level::B), Verdict::Level(Level::A)), Verdict::Level(Level::A));
        assert_eq!(combine(Verdict::Level(Level::C), Verdict::Level(Level::B)), Verdict::Level(Level::B));
        assert_eq!(combine(Verdict::Level(Level::C), Verdict::Retry), Verdict::Level(Level::C));
        assert_eq!(combine(Verdict::Retry, Verdict::Level(Level::B)), Verdict::Level(Level::B));
        assert_eq!(combine(Verdict::Retry, Verdict::Retry), Verdict::Retry);
    }

    #[test]
    fn log_line_lists_timings_in_order() {
        let timings = [
            ("text", Duration::from_micros(400)),
            ("caret", Duration::from_micros(1200)),
            ("word", Duration::from_micros(900)),
        ];
        assert_eq!(
            log_line("TextEdit", "1.19", Level::A, &timings),
            "[gloss] probe TextEdit 1.19: level A, text 0.4 ms, caret 1.2 ms, word 0.9 ms"
        );
    }

    #[test]
    fn log_line_without_timings_and_with_an_empty_version() {
        assert_eq!(log_line("TextEdit", "", Level::A, &[]), "[gloss] probe TextEdit unknown: level A");
    }

    #[test]
    fn level_store_records_and_reads_a_level() {
        let mut store = LevelStore::default();
        let key = AppKey { bundle: "com.apple.TextEdit".into(), version: "1.19".into() };
        assert_eq!(store.get(&key), None);
        store.record(key.clone(), Level::A);
        assert_eq!(store.get(&key), Some(Level::A));
    }

    #[test]
    fn a_new_version_needs_a_new_probe() {
        let mut store = LevelStore::default();
        let key = AppKey { bundle: "com.apple.TextEdit".into(), version: "1.19".into() };
        store.record(key.clone(), Level::A);
        let updated = AppKey { version: "1.20".into(), ..key };
        assert_eq!(store.get(&updated), None);
    }

    #[test]
    fn three_garbage_strikes_demote_a_to_b() {
        let mut store = LevelStore::default();
        let key = AppKey { bundle: "com.example.App".into(), version: "2.0".into() };
        store.record(key.clone(), Level::A);
        assert_eq!(store.garbage(&key), None);
        assert_eq!(store.garbage(&key), None);
        assert_eq!(store.garbage(&key), Some(Level::B));
        assert_eq!(store.get(&key), Some(Level::B));
        assert_eq!(store.garbage(&key), None, "garbage on B changes nothing");
    }

    #[test]
    fn a_good_redraw_resets_the_strike_count() {
        let mut store = LevelStore::default();
        let key = AppKey { bundle: "com.example.App".into(), version: "2.0".into() };
        store.record(key.clone(), Level::A);
        assert_eq!(store.garbage(&key), None);
        assert_eq!(store.garbage(&key), None);
        store.good(&key);
        assert_eq!(store.garbage(&key), None);
        assert_eq!(store.garbage(&key), None);
        assert_eq!(store.garbage(&key), Some(Level::B));
    }

    #[test]
    fn warmup_retries_any_non_a_verdict_on_activation_only() {
        // The policy keys on the verdict just read, never on the cache: a
        // cached A must not block a retry when the current read sees
        // nothing (Retry), an unreadable field (C) or garbage bounds (B).
        for current in [Verdict::Retry, Verdict::Level(Level::B), Verdict::Level(Level::C)] {
            assert!(warmup_needs_retry(current, true, true, 0));
            assert!(warmup_needs_retry(current, true, true, WARMUP_RETRY_MAX - 1));
            assert!(!warmup_needs_retry(current, true, true, WARMUP_RETRY_MAX));
        }
        assert!(!warmup_needs_retry(Verdict::Level(Level::A), true, true, 0), "a fresh A stops");
        assert!(!warmup_needs_retry(Verdict::Retry, false, true, 0), "native apps never retry");
        assert!(!warmup_needs_retry(Verdict::Retry, true, false, 0), "background reads never retry");
    }

    #[test]
    fn warmup_delays_are_bounded_and_increasing() {
        let delays: Vec<Duration> = (0..WARMUP_RETRY_MAX).filter_map(warmup_retry_delay).collect();
        assert_eq!(delays.len(), WARMUP_RETRY_MAX, "exactly three warmup reads");
        assert_eq!(delays, vec![Duration::from_millis(300), Duration::from_millis(600), Duration::from_millis(1200)]);
        assert_eq!(warmup_retry_delay(WARMUP_RETRY_MAX), None, "no fourth read");
    }

    #[test]
    fn only_a_cached_a_floors_an_electron_warmup() {
        assert_eq!(warmup_floor(Some(Level::A)), Some(Level::A));
        assert_eq!(warmup_floor(Some(Level::B)), None, "a stored B is not sticky");
        assert_eq!(warmup_floor(Some(Level::C)), None, "a stored C is not sticky");
        assert_eq!(warmup_floor(None), None);
    }

    #[test]
    fn a_seeded_a_survives_fresh_b_c_and_retry() {
        for current in [Verdict::Retry, Verdict::Level(Level::B), Verdict::Level(Level::C)] {
            assert_eq!(
                warmup_verdict(Some(Level::A), current),
                Verdict::Level(Level::A),
                "a saved A must not be lowered by a warmup read"
            );
        }
        assert_eq!(warmup_verdict(Some(Level::A), Verdict::Level(Level::A)), Verdict::Level(Level::A));
    }

    #[test]
    fn without_a_seed_warmup_reads_and_garbage_stay_unchanged() {
        for current in [Verdict::Retry, Verdict::Level(Level::A), Verdict::Level(Level::B), Verdict::Level(Level::C)] {
            assert_eq!(warmup_verdict(None, current), current);
        }
    }

    #[test]
    fn reason_names_word_bounds_when_word_missing_but_caret_present() {
        let mut b = reading();
        b.word = Asked::Missing;
        assert_eq!(judge(&b), Verdict::Level(Level::B));
        assert_eq!(reason_for(&b), Some("reason=word-bounds-missing attribute=AXBoundsForRange mode=badge-only"));
    }

    #[test]
    fn reason_is_none_when_not_level_b() {
        assert_eq!(reason_for(&reading()), None, "level A needs no badge-only reason");
        let mut empty = reading();
        empty.text_units = Some(0);
        assert_eq!(judge(&empty), Verdict::Retry);
        assert_eq!(reason_for(&empty), None);
    }

    #[test]
    fn parameterized_attribute_diagnostic_is_names_only_and_sorted() {
        let names = vec![
            "AXTextMarkerForIndex".to_owned(),
            "AXBoundsForTextMarkerRange".to_owned(),
            "arbitrary text".to_owned(),
            "AXInvalid\nvalue".to_owned(),
        ];
        assert_eq!(
            parameterized_attribute_names_line(&names),
            "[gloss] probe-parameterized-attributes names=AXBoundsForTextMarkerRange,AXTextMarkerForIndex"
        );
    }

    #[test]
    fn parameterized_attribute_diagnostic_is_claimed_once_per_field() {
        let mut reported = HashSet::new();
        assert!(should_log_parameterized_names_once(&mut reported, 17));
        assert!(!should_log_parameterized_names_once(&mut reported, 17));
        assert!(should_log_parameterized_names_once(&mut reported, 18));
    }

    #[test]
    fn reason_covers_long_text_word_missing() {
        let mut b = reading();
        b.text_units = Some(2_500);
        b.word = Asked::Missing;
        assert_eq!(judge(&b), Verdict::Level(Level::B));
        let reason = reason_for(&b).expect("long-text B has a reason");
        assert!(reason.contains("AXBoundsForRange"), "attribute name, never text");
        assert!(reason.contains("badge-only"), "honest fallback is badge-only");
    }

    #[test]
    fn delayed_electron_tree_recovers_to_a() {
        // First activation read sees an empty field (Retry); the delayed
        // tree then reads sane bounds, and the combined verdict is A.
        let mut empty = reading();
        empty.text_units = Some(0);
        assert_eq!(judge(&empty), Verdict::Retry);
        assert_eq!(combine(judge(&empty), judge(&reading())), Verdict::Level(Level::A));
    }

    #[test]
    fn exhausted_empty_focus_has_no_target_and_hides_the_badge() {
        use super::super::{Action, Watcher};
        // Every warmup read sees nothing measurable: judge never
        // manufactures a level from empty reads.
        let mut empty = reading();
        empty.text_units = Some(0);
        let mut verdict = judge(&empty);
        for _ in 1..WARMUP_RETRY_MAX {
            verdict = combine(verdict, judge(&empty));
        }
        assert_eq!(verdict, Verdict::Retry, "empty reads stay Retry, never a level");
        // Retries are still due while attempts remain, then stop. A fresh
        // Retry retries even where the cache holds A: the cache is
        // history, not proof the current tree is readable.
        assert!(warmup_needs_retry(Verdict::Retry, true, true, WARMUP_RETRY_MAX - 1));
        assert!(!warmup_needs_retry(Verdict::Retry, true, true, WARMUP_RETRY_MAX));
        // Exhausted: honest fallback, no manufactured window badge.
        assert!(empty_focus_has_no_target(true, WARMUP_RETRY_MAX));
        assert!(!empty_focus_has_no_target(true, WARMUP_RETRY_MAX - 1));
        assert!(!empty_focus_has_no_target(false, WARMUP_RETRY_MAX));
        // The watcher path for "no readable focused target": focus to
        // nothing hides the badge and arms no check.
        let mut watcher = Watcher::default();
        let actions = watcher.focus(None, std::time::Instant::now());
        assert_eq!(actions, vec![Action::HideBadge]);
        assert_eq!(watcher.badge_text(), None);
        assert_eq!(watcher.due_at(), None);
    }

    #[test]
    fn runtime_wires_warmup_retries_beyond_the_single_300ms_probe() {
        // Baseline-red until the runtime lane lands: the event loop must
        // schedule the bounded warmup policy, not just the one 300 ms
        // second probe that a Retry verdict silently ends. This guards the
        // shipped wiring textually; the behaviour itself is verified by the
        // pure-policy tests above. Native delivery is checked separately.
        let runtime = include_str!("runtime.rs");
        assert!(runtime.contains("warmup_retry_delay"), "the loop schedules warmup delays");
        assert!(runtime.contains("warmup_needs_retry"), "the loop asks the warmup policy");
        assert!(runtime.contains("empty_focus_has_no_target"), "exhaustion falls back honestly");
    }
}
