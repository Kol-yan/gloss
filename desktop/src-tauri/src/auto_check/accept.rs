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
pub fn request_for(
    checked: &str,
    suggestions: &[Suggestion],
    accepted: usize,
    skip: impl Fn(&Suggestion) -> bool,
) -> Option<PendingAccept> {
    let normalized = crate::text::normalize(checked);
    let groups = sentence_groups(&normalized, suggestions, skip);
    let group = groups.into_iter().find(|group| group.fixes.contains(&accepted))?;
    let fixes: Vec<Fix> = group
        .fixes
        .iter()
        .filter_map(|index| suggestions.get(*index))
        .map(|suggestion| Fix {
            start: suggestion.start,
            end: suggestion.end,
            replacement: suggestion.replacement.clone(),
        })
        .collect();
    let replacements = fixes.iter().map(|fix| fix.replacement.clone()).collect();
    Some(PendingAccept {
        request: Request { checked: checked.to_owned(), sentence: (group.start, group.end), fixes },
        indices: group.fixes,
        corrected: group.corrected,
        replacements,
    })
}

/// The live field behind a [`FieldAccess`]: every step goes to the app and
/// is read back, so the [`write_back`] tests cover the same order.
pub struct LiveField<'a> {
    platform: &'a dyn Platform,
    field: TextField,
}

impl<'a> LiveField<'a> {
    pub fn new(platform: &'a dyn Platform, field: &TextField) -> Self {
        Self { platform, field: field.clone() }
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
        if !self.platform.writing_target_allowed(&self.field) {
            return false;
        }
        crate::selection::insert(self.platform, text).is_ok()
    }

    fn settle(&mut self) {
        std::thread::sleep(SETTLE);
    }
}

/// The applied fix: the field text now and the corrected sentence.
#[derive(Debug)]
pub enum Applied {
    Written { text: String, corrected: String, replacements: Vec<String> },
    Refused(Refusal),
}

/// Marks the program write as gloss's own (never learned as typing) and
/// runs `pending` against the live field.
pub fn apply(platform: &dyn Platform, field: &TextField, pending: &PendingAccept) -> Applied {
    crate::writing::suppress_program_write(field.token);
    let mut live = LiveField::new(platform, field);
    match write_back::write(&mut live, &pending.request) {
        Outcome::Written { text, .. } => {
            Applied::Written { text, corrected: pending.corrected.clone(), replacements: pending.replacements.clone() }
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
            ipa: None,
        }
    }

    fn reference() -> Vec<Suggestion> {
        vec![suggestion("go", "go", "went"), suggestion("buyed a", "buyed a", "bought an")]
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
            ipa: None,
        };
        let text = "All is well here.";
        let pending = request_for(text, &[clean], 0, |_| false).expect("a group still forms");
        let plan = write_back::plan(&pending.request, text).expect("a plan still forms");
        assert!(plan.pieces.is_empty(), "nothing is written for identical text");
        assert!(plan.merged.is_none());
    }
}
