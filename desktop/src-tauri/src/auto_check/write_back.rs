//! Platform-free logic for writing an accepted sentence back into a field.
//!
//! The command path computes fixes on the normalized check text; this module
//! turns them back into raw field offsets, writes only the changed units
//! through a small field interface, verifies every step by reading the field
//! again, and keeps the caret where it was.
//!
//! All offsets here are UTF-16 code units relative to the start of
//! `Request::checked`; the caller adds any slice offset. A position is never
//! allowed to split a surrogate pair.

// The platform side that calls this module is wired in separately.
#![allow(dead_code)]

use crate::text::utf16_len;

use super::positions::PositionMap;

/// One replacement: UTF-16 `[start, end)`, the text that must be there now, and the new text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Span {
    pub start: usize,
    pub end: usize,
    pub expected: String,
    pub replacement: String,
}

/// One fix of the accepted sentence, in normalized UTF-16 offsets of the checked text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fix {
    pub start: usize,
    pub end: usize,
    pub replacement: String,
}

/// What a write needs, taken from the text the fixes were computed on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    /// Raw field text the fixes were computed on.
    pub checked: String,
    /// Normalized UTF-16 `[start, end)` of the sentence.
    pub sentence: (usize, usize),
    /// The sentence's fixes (any order; overlapping later ones are skipped).
    pub fixes: Vec<Fix>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The field cannot be read any more (closed, moved to another part of a long text).
    FieldGone,
    /// The sentence itself changed since the check; nothing is written.
    SentenceChanged,
    /// A position of the normalized text has no single place in the raw text.
    Ambiguous,
    /// The selection could not be set and read back, or the app took neither
    /// the Accessibility write nor the clipboard paste. Nothing was changed.
    AppRefused,
    /// After a write the field holds something other than expected; gloss stops.
    Unverified,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    Accessibility,
    Clipboard,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The fix is in the field and was read back: `text` is the field text
    /// now, `spans` were written in this order (in the coordinates of the
    /// text at the time of each write), `selection` is where the caret went.
    Written {
        route: Route,
        text: String,
        spans: Vec<Span>,
        selection: Option<(usize, usize)>,
    },
    Refused(Refusal),
}

/// The app side of a write, so every step can be tested without the platform.
pub trait FieldAccess {
    /// The field's text now, in the coordinates of `Request::checked`; None when unreadable.
    fn read(&mut self) -> Option<String>;
    /// The selection `(location, length)` now.
    fn selection(&mut self) -> Option<(usize, usize)>;
    /// Sets the selection. True when the app accepted the request.
    fn select(&mut self, start: usize, length: usize) -> bool;
    /// Replaces the selection with `text`. True when the app reported success (still verified by reading back).
    fn replace_selection(&mut self, text: &str) -> bool;
    /// Whether `[start, end)` has a single formatting run; None when the app does not say (plain text).
    fn uniform_format(&mut self, start: usize, end: usize) -> Option<bool>;
    /// Pastes `text` over the current selection through the clipboard, restoring the clipboard. True when the paste was sent.
    fn paste(&mut self, text: &str) -> bool;
    /// A short pause before reading again (the app may apply a write a moment later). No-op in tests.
    fn settle(&mut self);
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn string_at(text: &str, start: usize, end: usize) -> Option<String> {
    let all = units(text);
    if start > end || end > all.len() {
        return None;
    }
    String::from_utf16(&all[start..end]).ok()
}

fn slice_units(all: &[u16], start: usize, end: usize) -> String {
    String::from_utf16(&all[start..end]).unwrap_or_default()
}

fn replace_range(text: &str, start: usize, end: usize, replacement: &str) -> String {
    let mut all = units(text);
    let mut out = units(replacement);
    all.splice(start..end, out.drain(..));
    String::from_utf16(&all).unwrap_or_default()
}

fn is_high_surrogate(unit: u16) -> bool {
    (0xD800..=0xDBFF).contains(&unit)
}

fn is_low_surrogate(unit: u16) -> bool {
    (0xDC00..=0xDFFF).contains(&unit)
}

fn common_prefix(left: &[u16], right: &[u16]) -> usize {
    let max = left.len().min(right.len());
    let mut prefix = 0;
    while prefix < max && left[prefix] == right[prefix] {
        prefix += 1;
    }
    // Never end a prefix in the middle of a surrogate pair.
    if prefix > 0 && is_high_surrogate(left[prefix - 1]) {
        prefix -= 1;
    }
    prefix
}

fn common_suffix(left: &[u16], right: &[u16], prefix: usize) -> usize {
    let max = left.len().min(right.len()).saturating_sub(prefix);
    let mut suffix = 0;
    while suffix < max && left[left.len() - 1 - suffix] == right[right.len() - 1 - suffix] {
        suffix += 1;
    }
    // Never start a suffix in the middle of a surrogate pair.
    if suffix > 0 && is_low_surrogate(left[left.len() - suffix]) {
        suffix -= 1;
    }
    suffix
}

/// Shortest changed part between `before` and `after`: `(start, before_end, after_end)` in UTF-16 units, so
/// `before[start..before_end]` became `after[start..after_end]`. None when equal. Common prefix first,
/// then the common suffix of what is left; never splits a surrogate pair.
pub fn changed_span(before: &str, after: &str) -> Option<(usize, usize, usize)> {
    if before == after {
        return None;
    }
    let left = units(before);
    let right = units(after);
    let prefix = common_prefix(&left, &right);
    let suffix = common_suffix(&left, &right, prefix);
    Some((prefix, left.len() - suffix, right.len() - suffix))
}

/// `[start, end)` of `old` moved into `new` when the edit between them lies wholly outside the range
/// (an edit that ends at or before `start` shifts it; one that starts at or after `end` leaves it).
/// None when the edit touches the range. Equal texts return the range unchanged.
pub fn shift_range(old: &str, new: &str, start: usize, end: usize) -> Option<(usize, usize)> {
    let Some((edit_start, old_edit_end, new_edit_end)) = changed_span(old, new) else {
        return Some((start, end));
    };
    if old_edit_end <= start {
        let delta = new_edit_end as isize - old_edit_end as isize;
        Some(((start as isize + delta) as usize, (end as isize + delta) as usize))
    } else if edit_start >= end {
        Some((start, end))
    } else {
        None
    }
}

/// Where a selection goes after `[span_start, span_end)` was replaced by `new_len` units: before the span
/// it stays, after the span it moves by the length difference, touching the span it collapses to the end of the new text.
pub fn caret_after(selection: (usize, usize), span_start: usize, span_end: usize, new_len: usize) -> (usize, usize) {
    let (position, length) = selection;
    if position + length <= span_start {
        return selection;
    }
    if position >= span_end {
        let delta = new_len as isize - (span_end - span_start) as isize;
        return ((position as isize + delta) as usize, length);
    }
    (span_start + new_len, 0)
}

/// The spans of one sentence in `current`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    /// One span per fix, the shortest changed part of each, in text order.
    pub pieces: Vec<Span>,
    /// One span from the first to the last changed unit of the sentence (None when `pieces` is empty).
    pub merged: Option<Span>,
}

struct RawFix {
    start: usize,
    end: usize,
    replacement: String,
}

/// Plans the write of `request` into the field text `current`.
pub fn plan(request: &Request, current: &str) -> Result<Plan, Refusal> {
    let map = PositionMap::new(&request.checked);

    let (norm_start, norm_end) = request.sentence;
    let (raw_start, raw_end) = match (map.to_raw(norm_start), map.to_raw(norm_end)) {
        (Some(start), Some(end)) => (start, end),
        _ => return Err(Refusal::Ambiguous),
    };

    let mut fixes = Vec::with_capacity(request.fixes.len());
    for fix in &request.fixes {
        let start = map.to_raw(fix.start).ok_or(Refusal::Ambiguous)?;
        let end = map.to_raw(fix.end).ok_or(Refusal::Ambiguous)?;
        fixes.push(RawFix { start, end, replacement: fix.replacement.clone() });
    }
    fixes.sort_by_key(|fix| (fix.start, fix.end));

    let mut kept: Vec<RawFix> = Vec::with_capacity(fixes.len());
    for fix in fixes {
        if let Some(last) = kept.last() {
            if fix.start < last.end {
                continue;
            }
        }
        kept.push(fix);
    }

    let mut delta: isize = 0;
    if current != request.checked {
        let (shifted_start, shifted_end) =
            shift_range(&request.checked, current, raw_start, raw_end).ok_or(Refusal::SentenceChanged)?;
        let expected = string_at(&request.checked, raw_start, raw_end).ok_or(Refusal::SentenceChanged)?;
        let found = string_at(current, shifted_start, shifted_end).ok_or(Refusal::SentenceChanged)?;
        if expected != found {
            return Err(Refusal::SentenceChanged);
        }
        delta = shifted_start as isize - raw_start as isize;
    }

    let current_len = utf16_len(current);
    let current_units = units(current);
    let mut pieces = Vec::with_capacity(kept.len());
    for fix in kept {
        let start = (fix.start as isize + delta) as usize;
        let end = (fix.end as isize + delta) as usize;
        if start > end || end > current_len {
            return Err(Refusal::SentenceChanged);
        }
        let expected = slice_units(&current_units, start, end);
        let expected_units = units(&expected);
        let replacement_units = units(&fix.replacement);
        let prefix = common_prefix(&expected_units, &replacement_units);
        let suffix = common_suffix(&expected_units, &replacement_units, prefix);
        let trimmed_expected = slice_units(&expected_units, prefix, expected_units.len() - suffix);
        let trimmed_replacement = slice_units(&replacement_units, prefix, replacement_units.len() - suffix);
        if trimmed_expected == trimmed_replacement {
            continue;
        }
        pieces.push(Span {
            start: start + prefix,
            end: end - suffix,
            expected: trimmed_expected,
            replacement: trimmed_replacement,
        });
    }

    let merged = pieces.first().map(|first| {
        let last = pieces.last().expect("a first piece implies a last piece");
        let expected = slice_units(&current_units, first.start, last.end);
        let mut replacement = String::new();
        for (index, piece) in pieces.iter().enumerate() {
            replacement.push_str(&piece.replacement);
            if let Some(next) = pieces.get(index + 1) {
                replacement.push_str(&slice_units(&current_units, piece.end, next.start));
            }
        }
        Span { start: first.start, end: last.end, expected, replacement }
    });

    Ok(Plan { pieces, merged })
}

fn refuse(written: &[Span]) -> Outcome {
    if written.is_empty() { Outcome::Refused(Refusal::AppRefused) } else { Outcome::Refused(Refusal::Unverified) }
}

fn selection_matches(access: &mut dyn FieldAccess, start: usize, length: usize) -> bool {
    access.select(start, length) && access.selection() == Some((start, length))
}

/// Re-reads, plans, writes and verifies.
pub fn write(access: &mut dyn FieldAccess, request: &Request) -> Outcome {
    let Some(current) = access.read() else {
        return Outcome::Refused(Refusal::FieldGone);
    };
    let plan = match plan(request, &current) {
        Ok(plan) => plan,
        Err(refusal) => return Outcome::Refused(refusal),
    };

    write_plan(access, current, plan)
}

/// Writes a checked slice at its captured field offset. Planning uses the
/// slice's raw coordinates; the app writes and reads back the whole field.
/// The outcome returns to slice coordinates for the current marks and Undo.
pub fn write_slice(access: &mut dyn FieldAccess, request: &Request, offset: usize) -> Outcome {
    let Some(current) = access.read() else { return Outcome::Refused(Refusal::FieldGone) };
    let length = utf16_len(&request.checked);
    let Some(end) = offset.checked_add(length) else { return Outcome::Refused(Refusal::FieldGone) };
    if string_at(&current, offset, end).as_deref() != Some(request.checked.as_str()) {
        return Outcome::Refused(Refusal::SentenceChanged);
    }
    let mut plan = match plan(request, &request.checked) {
        Ok(plan) => plan,
        Err(refusal) => return Outcome::Refused(refusal),
    };
    for span in plan.pieces.iter_mut().chain(plan.merged.iter_mut()) {
        span.start += offset;
        span.end += offset;
    }
    let outside = utf16_len(&current) - length;
    match write_plan(access, current, plan) {
        Outcome::Written { route, text, mut spans, selection } => {
            let new_length = utf16_len(&text) - outside;
            let Some(local) = string_at(&text, offset, offset + new_length) else {
                return Outcome::Refused(Refusal::Unverified);
            };
            for span in &mut spans {
                span.start -= offset;
                span.end -= offset;
            }
            let selection = selection.and_then(|(start, length)| {
                let start = start.checked_sub(offset)?;
                (start.checked_add(length)? <= new_length).then_some((start, length))
            });
            Outcome::Written { route, text: local, spans, selection }
        }
        refused => refused,
    }
}

fn write_plan(access: &mut dyn FieldAccess, current: String, plan: Plan) -> Outcome {
    if plan.pieces.is_empty() {
        return Outcome::Written {
            route: Route::Accessibility,
            text: current,
            spans: Vec::new(),
            selection: access.selection(),
        };
    }

    let selection_before = access.selection();
    let mut moved = selection_before;

    let pieces_last_first = plan.pieces.len() > 1
        && plan.merged.as_ref().is_some_and(|merged| access.uniform_format(merged.start, merged.end) == Some(false));

    let spans: Vec<Span> = if pieces_last_first {
        plan.pieces.iter().rev().cloned().collect()
    } else {
        vec![plan.merged.clone().expect("a non-empty plan has a merged span")]
    };

    let mut text = current;
    let mut route = Route::Accessibility;
    let mut written: Vec<Span> = Vec::new();

    for span in spans {
        let length = span.end - span.start;
        if !selection_matches(access, span.start, length) {
            return refuse(&written);
        }

        let want = replace_range(&text, span.start, span.end, &span.replacement);
        let reported = access.replace_selection(&span.replacement);
        let mut read = access.read();
        if read.as_deref() == Some(text.as_str()) && reported {
            let mut reads = 1;
            while read.as_deref() == Some(text.as_str()) && reads < 3 {
                access.settle();
                read = access.read();
                reads += 1;
            }
        }

        match read {
            Some(found) if found == want => {
                text = want;
            }
            Some(found) if found == text => {
                if !selection_matches(access, span.start, length) {
                    return refuse(&written);
                }
                if !access.paste(&span.replacement) {
                    return refuse(&written);
                }
                let mut pasted = access.read();
                let mut reads = 1;
                while pasted.as_deref() == Some(text.as_str()) && reads < 3 {
                    access.settle();
                    pasted = access.read();
                    reads += 1;
                }
                match pasted {
                    Some(found) if found == want => {
                        route = Route::Clipboard;
                        text = want;
                    }
                    Some(found) if found == text => return refuse(&written),
                    _ => return Outcome::Refused(Refusal::Unverified),
                }
            }
            _ => return Outcome::Refused(Refusal::Unverified),
        }

        let new_len = utf16_len(&span.replacement);
        if let Some(selection) = moved {
            moved = Some(caret_after(selection, span.start, span.end, new_len));
        }
        written.push(span);
    }

    if let Some((location, length)) = moved {
        access.select(location, length);
    }

    Outcome::Written { route, text, spans: written, selection: moved }
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: &str = "She go to work yesterday and buyed a apple. I want to explain you the situation. Their is many reasons why we should of left earlier.";

    fn request(fixes: Vec<Fix>) -> Request {
        Request { checked: S.to_owned(), sentence: (0, 43), fixes }
    }

    fn two_fixes() -> Vec<Fix> {
        vec![
            Fix { start: 4, end: 6, replacement: "went".into() },
            Fix { start: 29, end: 36, replacement: "bought an".into() },
        ]
    }

    fn corrected(sentence_one: &str) -> String {
        let rest = &S[43..];
        format!("{sentence_one}{rest}")
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum ReplaceMode {
        Apply,
        ReportFailureNoop,
        ReportSuccessNoop,
        WriteWrong,
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum PasteMode {
        Apply,
        SuccessNoop,
    }

    struct FakeField {
        units: Vec<u16>,
        selection: (usize, usize),
        gone: bool,
        select_ok: bool,
        wrong_readback: bool,
        replace: ReplaceMode,
        paste: PasteMode,
        uniform: Option<bool>,
        calls: Vec<String>,
    }

    impl FakeField {
        fn new(text: &str) -> Self {
            Self {
                units: units(text),
                selection: (0, 0),
                gone: false,
                select_ok: true,
                wrong_readback: false,
                replace: ReplaceMode::Apply,
                paste: PasteMode::Apply,
                uniform: None,
                calls: Vec::new(),
            }
        }

        fn at_end(mut self) -> Self {
            self.selection = (self.units.len(), 0);
            self
        }

        fn text(&self) -> String {
            String::from_utf16(&self.units).unwrap()
        }
    }

    impl FieldAccess for FakeField {
        fn read(&mut self) -> Option<String> {
            if self.gone { None } else { Some(self.text()) }
        }

        fn selection(&mut self) -> Option<(usize, usize)> {
            if self.wrong_readback { Some((self.selection.0, self.selection.1 + 1)) } else { Some(self.selection) }
        }

        fn select(&mut self, start: usize, length: usize) -> bool {
            self.calls.push(format!("select:{start}:{length}"));
            if !self.select_ok {
                return false;
            }
            self.selection = (start, length);
            true
        }

        fn replace_selection(&mut self, text: &str) -> bool {
            self.calls.push("replace_selection".into());
            let (start, length) = self.selection;
            match self.replace {
                ReplaceMode::Apply => {
                    let mut replacement = units(text);
                    self.units.splice(start..start + length, replacement.drain(..));
                    self.selection = (start, utf16_len(text));
                    true
                }
                ReplaceMode::ReportFailureNoop => false,
                ReplaceMode::ReportSuccessNoop => true,
                ReplaceMode::WriteWrong => {
                    let mut wrong = units("wrong");
                    self.units.splice(start..start + length, wrong.drain(..));
                    true
                }
            }
        }

        fn uniform_format(&mut self, _start: usize, _end: usize) -> Option<bool> {
            self.uniform
        }

        fn paste(&mut self, text: &str) -> bool {
            self.calls.push("paste".into());
            let (start, length) = self.selection;
            match self.paste {
                PasteMode::Apply => {
                    let mut replacement = units(text);
                    self.units.splice(start..start + length, replacement.drain(..));
                    true
                }
                PasteMode::SuccessNoop => true,
            }
        }

        fn settle(&mut self) {
            self.calls.push("settle".into());
        }
    }

    fn calls_include(field: &FakeField, name: &str) -> bool {
        field.calls.iter().any(|call| call == name)
    }

    #[test]
    fn changed_span_is_shortest_and_keeps_pairs_whole() {
        assert_eq!(changed_span("same", "same"), None);
        assert_eq!(changed_span("She go to", "She went to"), Some((4, 6, 8)));
        assert_eq!(changed_span("a\u{1F600}b", "a\u{1F603}b"), Some((1, 3, 3)));
    }

    #[test]
    fn shift_range_moves_only_for_edits_outside() {
        let inserted = format!("Oh. {S}");
        assert_eq!(shift_range(S, &inserted, 4, 6), Some((8, 10)));
        let changed_below = format!("{}!", S);
        assert_eq!(shift_range(S, &changed_below, 4, 6), Some((4, 6)));
        let changed_inside = S.replacen("go", "gi", 1);
        assert_eq!(shift_range(S, &changed_inside, 4, 6), None);
    }

    #[test]
    fn caret_after_keeps_before_moves_after_and_collapses_touching() {
        assert_eq!(caret_after((2, 0), 4, 6, 5), (2, 0));
        assert_eq!(caret_after((10, 0), 4, 6, 5), (13, 0));
        assert_eq!(caret_after((5, 3), 4, 6, 5), (9, 0));
    }

    #[test]
    fn plan_trims_shared_units_and_merges_sentence_one() {
        let plan = plan(&request(two_fixes()), S).unwrap();
        assert_eq!(
            plan.pieces,
            vec![
                Span { start: 4, end: 6, expected: "go".into(), replacement: "went".into() },
                Span { start: 30, end: 36, expected: "uyed a".into(), replacement: "ought an".into() },
            ]
        );
        assert_eq!(
            plan.merged,
            Some(Span {
                start: 4,
                end: 36,
                expected: "go to work yesterday and buyed a".into(),
                replacement: "went to work yesterday and bought an".into(),
            })
        );
    }

    #[test]
    fn plan_after_an_edit_above_shifts_every_span() {
        let current = format!("Hello. {S}");
        let plan = plan(&request(two_fixes()), &current).unwrap();
        let starts: Vec<(usize, usize)> = plan.pieces.iter().map(|piece| (piece.start, piece.end)).collect();
        assert_eq!(starts, vec![(11, 13), (37, 43)]);
    }

    #[test]
    fn plan_refuses_when_the_sentence_itself_changed() {
        let current = S.replacen("go", "goes", 1);
        assert_eq!(plan(&request(two_fixes()), &current), Err(Refusal::SentenceChanged));
    }

    #[test]
    fn plan_maps_windows_line_ending_to_one_later_raw_unit() {
        let raw = format!("Hi.\r\n{S}");
        let map = PositionMap::new(&raw);
        assert_eq!(map.to_raw(4), Some(5));
        let request = Request {
            checked: raw.clone(),
            sentence: (4, 47),
            fixes: vec![
                Fix { start: 8, end: 10, replacement: "went".into() },
                Fix { start: 33, end: 40, replacement: "bought an".into() },
            ],
        };
        let plan = plan(&request, &raw).unwrap();
        let starts: Vec<(usize, usize)> = plan.pieces.iter().map(|piece| (piece.start, piece.end)).collect();
        assert_eq!(starts, vec![(9, 11), (35, 41)]);
    }

    #[test]
    fn plan_refuses_a_position_inside_a_changed_normalization_cluster() {
        let raw = "Cafe\u{323}\u{301} go.";
        assert_eq!(PositionMap::new(raw).to_raw(4), None);
        let request = Request {
            checked: raw.to_owned(),
            sentence: (0, 10),
            fixes: vec![Fix { start: 4, end: 5, replacement: "x".into() }],
        };
        assert_eq!(plan(&request, raw), Err(Refusal::Ambiguous));
    }

    #[test]
    fn write_merges_one_accessibility_span_and_moves_the_caret() {
        let mut field = FakeField::new(S).at_end();
        let outcome = write(&mut field, &request(two_fixes()));
        let expected = corrected("She went to work yesterday and bought an apple.");
        let end = utf16_len(&expected);
        assert_eq!(
            outcome,
            Outcome::Written {
                route: Route::Accessibility,
                text: expected.clone(),
                spans: vec![Span {
                    start: 4,
                    end: 36,
                    expected: "go to work yesterday and buyed a".into(),
                    replacement: "went to work yesterday and bought an".into(),
                }],
                selection: Some((end, 0)),
            }
        );
        assert_eq!(field.text(), expected);
        assert_eq!(field.calls.last().map(String::as_str), Some(format!("select:{end}:0").as_str()));
    }

    #[test]
    fn write_uses_pieces_last_first_when_formatting_differs() {
        let mut field = FakeField::new(S);
        field.uniform = Some(false);
        let outcome = write(&mut field, &request(two_fixes()));
        let expected = corrected("She went to work yesterday and bought an apple.");
        match outcome {
            Outcome::Written { ref spans, ref text, .. } => {
                assert_eq!(text, &expected);
                let order: Vec<(usize, usize)> = spans.iter().map(|span| (span.start, span.end)).collect();
                assert_eq!(order, vec![(30, 36), (4, 6)]);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert_eq!(field.text(), expected);
    }

    #[test]
    fn write_falls_back_to_clipboard_when_the_write_reports_failure() {
        let mut field = FakeField::new(S);
        field.replace = ReplaceMode::ReportFailureNoop;
        let outcome = write(&mut field, &request(two_fixes()));
        let expected = corrected("She went to work yesterday and bought an apple.");
        match outcome {
            Outcome::Written { route, ref text, .. } => {
                assert_eq!(route, Route::Clipboard);
                assert_eq!(text, &expected);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert_eq!(field.text(), expected);
        assert!(calls_include(&field, "paste"));
    }

    #[test]
    fn write_settles_then_uses_clipboard_when_the_write_is_ignored() {
        let mut field = FakeField::new(S);
        field.replace = ReplaceMode::ReportSuccessNoop;
        let outcome = write(&mut field, &request(two_fixes()));
        let expected = corrected("She went to work yesterday and bought an apple.");
        match outcome {
            Outcome::Written { route, ref text, .. } => {
                assert_eq!(route, Route::Clipboard);
                assert_eq!(text, &expected);
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert_eq!(field.text(), expected);
        assert!(calls_include(&field, "settle"));
    }

    #[test]
    fn a_slice_verifies_full_readback_when_the_accessibility_write_is_ignored() {
        let local = "She typed an extra X";
        let prefix = "A longer text with an emoji \u{1f642}. ".repeat(700);
        let suffix = " Beyond this slice.";
        let offset = utf16_len(&prefix);
        assert!(offset > 20_000);
        let full = format!("{prefix}{local}{suffix}");
        let mut field = FakeField::new(&full);
        field.replace = ReplaceMode::ReportSuccessNoop;
        let length = utf16_len(local);
        let request = Request {
            checked: local.into(),
            sentence: (0, length),
            fixes: vec![Fix { start: length - 1, end: length, replacement: String::new() }],
        };
        let outcome = write_slice(&mut field, &request, offset);
        let Outcome::Written { route, text, .. } = outcome else { panic!("expected a verified write: {outcome:?}") };
        assert_eq!(route, Route::Clipboard);
        assert_eq!(text, "She typed an extra ");
        assert_eq!(field.text(), format!("{prefix}{text}{suffix}"));
        assert!(calls_include(&field, "paste"));
        assert_eq!(write_slice(&mut field, &request, offset), Outcome::Refused(Refusal::SentenceChanged));
    }

    #[test]
    fn write_refuses_when_neither_write_path_changes_anything() {
        let mut field = FakeField::new(S);
        field.replace = ReplaceMode::ReportSuccessNoop;
        field.paste = PasteMode::SuccessNoop;
        let outcome = write(&mut field, &request(two_fixes()));
        assert_eq!(outcome, Outcome::Refused(Refusal::AppRefused));
        assert_eq!(field.text(), S);
        assert!(calls_include(&field, "replace_selection"));
        assert!(calls_include(&field, "paste"));
    }

    #[test]
    fn write_refuses_without_writing_when_the_selection_reads_back_wrong() {
        let mut field = FakeField::new(S);
        field.wrong_readback = true;
        let outcome = write(&mut field, &request(two_fixes()));
        assert_eq!(outcome, Outcome::Refused(Refusal::AppRefused));
        assert_eq!(field.text(), S);
        assert!(!calls_include(&field, "replace_selection"));
        assert!(!calls_include(&field, "paste"));
    }

    #[test]
    fn write_refuses_when_the_field_is_gone() {
        let mut field = FakeField::new(S);
        field.gone = true;
        let outcome = write(&mut field, &request(two_fixes()));
        assert_eq!(outcome, Outcome::Refused(Refusal::FieldGone));
        assert!(!calls_include(&field, "replace_selection"));
        assert!(!calls_include(&field, "paste"));
    }

    #[test]
    fn write_refuses_unverified_when_the_write_produces_other_text() {
        let mut field = FakeField::new(S);
        field.replace = ReplaceMode::WriteWrong;
        let outcome = write(&mut field, &request(two_fixes()));
        assert_eq!(outcome, Outcome::Refused(Refusal::Unverified));
        assert!(!calls_include(&field, "paste"));
    }

    #[test]
    fn write_lands_at_the_shifted_place_after_text_above() {
        let current = format!("Hello. {S}");
        let mut field = FakeField::new(&current).at_end();
        let outcome = write(&mut field, &request(two_fixes()));
        let expected = format!("Hello. {}", corrected("She went to work yesterday and bought an apple."));
        match outcome {
            Outcome::Written { ref text, .. } => assert_eq!(text, &expected),
            other => panic!("unexpected outcome: {other:?}"),
        }
        assert_eq!(field.text(), expected);
    }
}
