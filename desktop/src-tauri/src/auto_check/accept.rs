//! Applies an accepted sentence suggestion to the focused field (design 3.5).
//!
//! The card and the compact window only decide; this module builds the
//! write from the accepted sentence group and runs it through the
//! platform-free [`write_back`] logic, so every step is re-read and
//! verified. The Accessibility write comes first; when the app does not
//! take it, the current selection is replaced through the clipboard with
//! its content restored, as in the panel path. Nothing is typed blindly
//! and apps are never switched.

use std::time::Duration;

use crate::api::Suggestion;
use crate::platform::{Platform, TextField};

#[cfg(test)]
use super::cardview::sentence_groups;
use super::write_back::{self, FieldAccess, Fix, Outcome, Refusal, Request};

/// Settles the app between setting a selection and reading it back.
const SETTLE: Duration = Duration::from_millis(60);

/// One accepted sentence: its write request, the corrected sentence for
/// Copy fix and the replacements for the learning journal.
#[derive(Debug, Clone)]
pub struct PendingAccept {
    pub request: Request,
    /// Indices into the suggestions slice, for removing the accepted fixes.
    pub indices: Vec<usize>,
    pub corrected: String,
    pub replacements: Vec<String>,
}

/// Builds the write for `accepted` (an index into `suggestions`) from the
/// sentence group that holds it. `checked` is the field text the check ran
/// on, in raw form; fixes stay in normalized offsets for [`write_back`].
/// Dismissed suggestions never reach here: the caller filters them out of
/// `suggestions` first. None when the suggestion is not in any group.
#[cfg(test)]
pub fn request_for(
    checked: &str,
    suggestions: &[Suggestion],
    accepted: usize,
    skip: impl Fn(&Suggestion) -> bool,
) -> Option<PendingAccept> {
    let normalized = crate::text::normalize(checked);
    let groups = sentence_groups(&normalized, suggestions, skip);
    let group = groups.into_iter().find(|group| group.fixes.contains(&accepted))?;
    request_for_members(checked, suggestions, group.fixes, (group.start, group.end), group.corrected)
}

/// The shared webview already chose the exact findings in this action. The
/// native writer receives their span and verifies it against the live field.
pub fn request_for_members(
    checked: &str,
    suggestions: &[Suggestion],
    indices: Vec<usize>,
    scope: (usize, usize),
    corrected: String,
) -> Option<PendingAccept> {
    if indices.is_empty() {
        return None;
    }
    let fixes: Vec<Fix> = indices
        .iter()
        .map(|index| {
            let suggestion = suggestions.get(*index)?;
            Some(Fix { start: suggestion.start, end: suggestion.end, replacement: suggestion.replacement.clone() })
        })
        .collect::<Option<_>>()?;
    let replacements = fixes.iter().map(|fix| fix.replacement.clone()).collect();
    Some(PendingAccept {
        request: Request { checked: checked.to_owned(), sentence: scope, fixes },
        indices,
        corrected,
        replacements,
    })
}

/// The write that takes an accepted fix back: the text between the common
/// start and end of `after` and `before` is replaced by what `before` had
/// there. Same verified path as the accept itself; the sentence range covers
/// only that span, so an edit elsewhere in the field does not block it and
/// an edit inside it refuses. None when nothing differs.
pub fn undo_request(before: &str, after: &str) -> Option<PendingAccept> {
    let before_n: Vec<char> = crate::text::normalize(before).chars().collect();
    let after_n: Vec<char> = crate::text::normalize(after).chars().collect();
    let max = before_n.len().min(after_n.len());
    let prefix = (0..max).take_while(|&i| before_n[i] == after_n[i]).count();
    let suffix =
        (0..max - prefix).take_while(|&i| before_n[before_n.len() - 1 - i] == after_n[after_n.len() - 1 - i]).count();
    if prefix == before_n.len() && prefix == after_n.len() {
        return None;
    }
    let units = |chars: &[char]| chars.iter().map(|c| c.len_utf16()).sum::<usize>();
    let start = units(&after_n[..prefix]);
    let end = units(&after_n[..after_n.len() - suffix]);
    let restored: String = before_n[prefix..before_n.len() - suffix].iter().collect();
    Some(PendingAccept {
        request: Request {
            checked: after.to_owned(),
            sentence: (start, end),
            fixes: vec![Fix { start, end, replacement: restored }],
        },
        indices: Vec::new(),
        corrected: before.to_owned(),
        replacements: Vec::new(),
    })
}

/// The live field behind a [`FieldAccess`]: every step goes to the app and
/// is read back, so the [`write_back`] tests cover the same order.
pub struct LiveField<'a> {
    platform: &'a dyn Platform,
    field: TextField,
    allow_clipboard_fallback: bool,
}

impl<'a> LiveField<'a> {
    pub fn new(platform: &'a dyn Platform, field: &TextField, allow_clipboard_fallback: bool) -> Self {
        Self { platform, field: field.clone(), allow_clipboard_fallback }
    }
}

impl FieldAccess for LiveField<'_> {
    fn read(&mut self) -> Option<String> {
        if !self.platform.writing_target_allowed(&self.field) {
            return None;
        }
        self.platform.reread_text_field(&self.field).map(|(value, _)| value)
    }

    fn selection(&mut self) -> Option<(usize, usize)> {
        if !self.platform.writing_target_allowed(&self.field) {
            return None;
        }
        self.platform.reread_text_field(&self.field).and_then(|(_, selection)| selection)
    }

    fn select(&mut self, start: usize, length: usize) -> bool {
        if !self.platform.writing_target_allowed(&self.field) {
            return false;
        }
        self.platform.select_field_range(&self.field, start, length)
    }

    fn replace_selection(&mut self, text: &str) -> bool {
        if !self.platform.writing_target_allowed(&self.field) {
            return false;
        }
        self.platform.replace_field_selection(&self.field, text)
    }

    fn uniform_format(&mut self, _start: usize, _end: usize) -> Option<bool> {
        // No format runs are queried: the merged single-span write keeps
        // every neighbouring run untouched by construction.
        None
    }

    fn paste(&mut self, text: &str) -> bool {
        // The selection was just set and read back, so the paste replaces
        // exactly the refused span; the clipboard is restored afterwards.
        // Manual checks must never use this global keystroke route: the panel
        // can be open while a different app owns the foreground focus.
        if !self.allow_clipboard_fallback || !self.platform.writing_target_allowed(&self.field) {
            return false;
        }
        crate::selection::insert(self.platform, text).is_ok()
    }

    fn settle(&mut self) {
        std::thread::sleep(SETTLE);
    }
}

/// The applied fix: the field text now and the text before the write.
#[derive(Debug)]
pub enum Applied {
    Written { text: String, before: String, replacements: Vec<String> },
    Refused(Refusal),
}

/// The field text as it was just before gloss wrote `spans`, rebuilt from the
/// text read back after the write by taking only gloss's own spans back (last
/// write first). Anything the person changed elsewhere stays as it is, so an
/// Undo built from this never touches it.
pub fn preimage(text: &str, spans: &[write_back::Span]) -> String {
    let mut units: Vec<u16> = text.encode_utf16().collect();
    for span in spans.iter().rev() {
        let start = span.start.min(units.len());
        let end = (start + span.replacement.encode_utf16().count()).min(units.len());
        units.splice(start..end, span.expected.encode_utf16());
    }
    String::from_utf16_lossy(&units)
}

/// Marks the program write as gloss's own (never learned as typing) and
/// runs `pending` against the live field.
pub fn apply(platform: &dyn Platform, field: &TextField, pending: &PendingAccept) -> Applied {
    apply_with_clipboard_fallback(platform, field, pending, true)
}

/// Applies a manual selection through Accessibility and readback only.
/// Its clipboard fallback would send a global keystroke to whichever app is
/// foreground, which may no longer be the field captured by the shortcut.
pub fn apply_manual_selection(platform: &dyn Platform, field: &TextField, pending: &PendingAccept) -> Applied {
    apply_with_clipboard_fallback(platform, field, pending, false)
}

fn apply_with_clipboard_fallback(
    platform: &dyn Platform,
    field: &TextField,
    pending: &PendingAccept,
    allow_clipboard_fallback: bool,
) -> Applied {
    crate::writing::suppress_program_write(field.token);
    let mut live = LiveField::new(platform, field, allow_clipboard_fallback);
    let outcome = match field.slice {
        Some(offset) => write_back::write_slice(&mut live, &pending.request, offset),
        None => write_back::write(&mut live, &pending.request),
    };
    match outcome {
        Outcome::Written { text, spans, .. } => {
            let before = preimage(&text, &spans);
            Applied::Written { text, before, replacements: pending.replacements.clone() }
        }
        Outcome::Refused(refusal) => Applied::Refused(refusal),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &str = "She go to work yesterday and buyed a apple. I want to explain you the situation.";

    fn suggestion(id: &str, original: &str, replacement: &str) -> Suggestion {
        let byte = TEXT.find(original).expect("fragment in the test text");
        let start = crate::text::utf16_len(&TEXT[..byte]);
        Suggestion {
            id: id.into(),
            source: "local".into(),
            category: crate::api::SuggestionCategory::Error,
            start,
            end: start + crate::text::utf16_len(original),
            original: original.into(),
            replacement: replacement.into(),
            reason: String::new(),
            meaning_change: false,
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        }
    }

    fn reference() -> Vec<Suggestion> {
        vec![suggestion("go", "go", "went"), suggestion("buyed a", "buyed a", "bought an")]
    }

    #[test]
    fn undo_request_restores_only_the_changed_span() {
        let before = "She go to work. I am here.";
        let after = "She went to work. I am here.";
        let pending = undo_request(before, after).expect("a difference");
        assert_eq!(pending.request.checked, after);
        assert_eq!(pending.request.fixes.len(), 1);
        let fix = &pending.request.fixes[0];
        assert_eq!((fix.start, fix.end, fix.replacement.as_str()), (4, 8, "go"));
        assert!(undo_request(before, before).is_none());
        // Multi-byte text keeps UTF-16 offsets.
        let pending = undo_request("a 😀 go b", "a 😀 went b").unwrap();
        assert_eq!(pending.request.fixes[0].start, 5);
    }

    #[test]
    fn undo_keeps_a_neighbouring_edit_made_before_the_accept_write() {
        // Checked "Alice", but the person already typed "Bob" in sentence two.
        let live = "She go home. Bob is here.";
        let span = write_back::Span { start: 4, end: 6, expected: "go".into(), replacement: "went".into() };
        let after = "She went home. Bob is here.";
        let before = preimage(after, &[span]);
        assert_eq!(before, live);
        let pending = undo_request(&before, after).unwrap();
        let fix = &pending.request.fixes[0];
        assert_eq!(fix.replacement, "go");
        // Restoring touches only the accepted span, so "Bob" survives.
        let mut restored: Vec<u16> = after.encode_utf16().collect();
        restored.splice(fix.start..fix.end, fix.replacement.encode_utf16());
        assert_eq!(String::from_utf16_lossy(&restored), live);
    }

    #[test]
    fn builds_one_request_for_the_accepted_sentence() {
        let pending = request_for(TEXT, &reference(), 0, |_| false).expect("first sentence group");
        assert_eq!(pending.request.sentence, (0, 43));
        assert_eq!(pending.request.fixes.len(), 2);
        assert_eq!(pending.corrected, "She went to work yesterday and bought an apple.");
        assert_eq!(pending.replacements, vec!["went".to_string(), "bought an".to_string()]);
    }

    #[test]
    fn unknown_and_dismissed_suggestions_build_nothing() {
        assert!(request_for(TEXT, &reference(), 9, |_| false).is_none());
        assert!(request_for(TEXT, &reference(), 0, |suggestion| suggestion.id == "go").is_none());
    }

    #[test]
    fn an_identical_replacement_plans_no_spans() {
        let clean = Suggestion {
            id: "all".into(),
            source: "local".into(),
            category: crate::api::SuggestionCategory::Error,
            start: 0,
            end: 3,
            original: "All".into(),
            replacement: "All".into(),
            reason: String::new(),
            meaning_change: false,
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        };
        let text = "All is well here.";
        let pending = request_for(text, &[clean], 0, |_| false).expect("a group still forms");
        let plan = write_back::plan(&pending.request, text).expect("a plan still forms");
        assert!(plan.pieces.is_empty(), "nothing is written for identical text");
        assert!(plan.merged.is_none());
    }
}
