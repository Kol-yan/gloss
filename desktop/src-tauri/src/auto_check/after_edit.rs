//! What happens to the suggestion state after an accepted fix or a
//! dismissal, kept free of AppKit so it can be tested.
//!
//! After gloss wrote a fix into the field, the other suggestions move with
//! the edit instead of waiting for the next check, so the badge count drops
//! and the next sentence is ready at once. A dismissed suggestion is
//! remembered by its content (the sentence text, its place in it and the
//! fix), so it does not come back for the same sentence even after edits
//! elsewhere in the field.

use std::collections::{HashSet, VecDeque};
use std::hash::{BuildHasher, RandomState};
use std::sync::LazyLock;

use crate::api::Suggestion;

use super::ai_schedule::split_sentences;
use super::write_back::shift_range;

/// The most dismissals remembered for one run of gloss; the oldest go first.
pub const MAX_DISMISSALS: usize = 512;

/// Suggestions left after gloss changed the field from `before` to `after`
/// (both normalized): the ones in `removed` (indices into `suggestions`) go,
/// a suggestion the edit touched goes too, and the rest move with the edit.
pub fn shift_after_write(before: &str, after: &str, suggestions: &[Suggestion], removed: &[usize]) -> Vec<Suggestion> {
    suggestions
        .iter()
        .enumerate()
        .filter(|(index, _)| !removed.contains(index))
        .filter_map(|(_, suggestion)| {
            let (start, end) = shift_range(before, after, suggestion.start, suggestion.end)?;
            Some(Suggestion { start, end, ..suggestion.clone() })
        })
        .collect()
}

/// Dismissed suggestions, remembered by content.
#[derive(Debug, Default)]
pub struct Dismissals {
    order: VecDeque<u64>,
    keys: HashSet<u64>,
}

impl Dismissals {
    /// The content key of `suggestion` in the normalized `text`: the
    /// sentence it starts in, its offset in that sentence, the text it
    /// covers and its replacement. None when its range is not in `text`.
    pub fn key(text: &str, suggestion: &Suggestion) -> Option<u64> {
        let units: Vec<u16> = text.encode_utf16().collect();
        if suggestion.start > suggestion.end || suggestion.end > units.len() {
            return None;
        }
        let covered = String::from_utf16(&units[suggestion.start..suggestion.end]).ok()?;
        let (sentence, sentence_start) = split_sentences(text)
            .into_iter()
            .map(|sentence| {
                let start = crate::text::utf16_len(&text[..sentence.start]);
                let end = crate::text::utf16_len(&text[..sentence.end]);
                (sentence.text, start, end)
            })
            .find(|(_, start, end)| suggestion.start >= *start && suggestion.start < *end)
            .map(|(sentence, start, _)| (sentence, start))
            .unwrap_or_default();
        let offset = suggestion.start - sentence_start.min(suggestion.start);
        static KEYS: LazyLock<RandomState> = LazyLock::new(RandomState::new);
        Some(KEYS.hash_one((sentence, offset, covered, &suggestion.replacement)))
    }

    /// Remembers that the person dismissed `suggestion` in `text`.
    pub fn dismiss(&mut self, text: &str, suggestion: &Suggestion) {
        let Some(key) = Self::key(text, suggestion) else { return };
        if !self.keys.insert(key) {
            return;
        }
        self.order.push_back(key);
        while self.order.len() > MAX_DISMISSALS {
            if let Some(oldest) = self.order.pop_front() {
                self.keys.remove(&oldest);
            }
        }
    }

    /// Takes a dismissal back (the Undo link).
    pub fn forget(&mut self, text: &str, suggestion: &Suggestion) {
        let Some(key) = Self::key(text, suggestion) else { return };
        if self.keys.remove(&key) {
            self.order.retain(|kept| *kept != key);
        }
    }

    /// Whether `suggestion` in `text` was dismissed before.
    pub fn is_dismissed(&self, text: &str, suggestion: &Suggestion) -> bool {
        Self::key(text, suggestion).is_some_and(|key| self.keys.contains(&key))
    }

    /// `suggestions` without the dismissed ones.
    pub fn keep(&self, text: &str, suggestions: Vec<Suggestion>) -> Vec<Suggestion> {
        suggestions.into_iter().filter(|suggestion| !self.is_dismissed(text, suggestion)).collect()
    }

    /// How many dismissals are remembered.
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.order.len()
    }

    /// True when nothing was dismissed.
    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::SuggestionCategory;
    use crate::auto_check::cardview::sentence_groups;

    const TEXT: &str = "She go to work yesterday and buyed a apple. I want to explain you the situation. \
Their is many reasons why we should of left earlier.";

    fn fix(text: &str, original: &str, replacement: &str) -> Suggestion {
        let byte = text.find(original).expect("fragment in the test text");
        let start = crate::text::utf16_len(&text[..byte]);
        Suggestion {
            id: format!("{original}-{start}"),
            source: "local".into(),
            category: SuggestionCategory::Error,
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

    fn reference(text: &str) -> Vec<Suggestion> {
        vec![
            fix(text, "go", "went"),
            fix(text, "buyed a", "bought an"),
            fix(text, "explain you", "explain to you"),
            fix(text, "Their is", "There are"),
            fix(text, "should of", "should have"),
        ]
    }

    fn count(text: &str, suggestions: &[Suggestion]) -> usize {
        sentence_groups(text, suggestions, |_| false).len()
    }

    #[test]
    fn a_forgotten_dismissal_lets_the_suggestion_back() {
        let mut dismissals = Dismissals::default();
        let go = fix(TEXT, "go", "went");
        dismissals.dismiss(TEXT, &go);
        assert!(dismissals.is_dismissed(TEXT, &go));
        dismissals.forget(TEXT, &go);
        assert!(!dismissals.is_dismissed(TEXT, &go));
        assert!(dismissals.is_empty());
    }

    #[test]
    fn accepting_the_first_sentence_moves_the_others_and_drops_the_count() {
        let suggestions = reference(TEXT);
        assert_eq!(count(TEXT, &suggestions), 3);
        let after = TEXT.replacen(
            "She go to work yesterday and buyed a apple.",
            "She went to work yesterday and bought an apple.",
            1,
        );
        let left = shift_after_write(TEXT, &after, &suggestions, &[0, 1]);
        assert_eq!(left.len(), 3);
        for suggestion in &left {
            let units: Vec<u16> = after.encode_utf16().collect();
            assert_eq!(String::from_utf16(&units[suggestion.start..suggestion.end]).unwrap(), suggestion.original);
        }
        assert_eq!(count(&after, &left), 2);
        // The next sentence is the first one left, as the compact window shows it.
        let groups = sentence_groups(&after, &left, |_| false);
        assert_eq!(groups[0].fixes, vec![0]);
        assert!(groups[0].corrected.starts_with("I want to explain to you"));
    }

    #[test]
    fn a_suggestion_the_write_touched_is_dropped() {
        let text = "She go to work.";
        let suggestions = vec![fix(text, "go", "went"), fix(text, "go to", "went to")];
        let after = "She went to work.";
        let left = shift_after_write(text, after, &suggestions, &[0]);
        assert!(left.is_empty());
    }

    #[test]
    fn a_dismissed_suggestion_does_not_come_back_for_the_same_sentence() {
        let mut dismissals = Dismissals::default();
        let suggestions = reference(TEXT);
        dismissals.dismiss(TEXT, &suggestions[0]);
        dismissals.dismiss(TEXT, &suggestions[1]);
        let kept = dismissals.keep(TEXT, reference(TEXT));
        assert_eq!(kept.len(), 3);
        assert_eq!(count(TEXT, &kept), 2);
        // An edit in another sentence moves the offsets; the dismissal stays.
        let edited = format!("Hello there. {TEXT}");
        let kept = dismissals.keep(&edited, reference(&edited));
        assert_eq!(kept.len(), 3);
        assert!(kept.iter().all(|suggestion| suggestion.original != "go" && suggestion.original != "buyed a"));
    }

    #[test]
    fn a_dismissal_ends_when_the_sentence_itself_changes() {
        let mut dismissals = Dismissals::default();
        dismissals.dismiss(TEXT, &reference(TEXT)[0]);
        let edited = TEXT.replacen("She go to work yesterday", "She go to the office yesterday", 1);
        let kept = dismissals.keep(&edited, reference(&edited));
        assert_eq!(kept.len(), 5);
    }

    #[test]
    fn dismissals_are_bounded() {
        let mut dismissals = Dismissals::default();
        for index in 0..(MAX_DISMISSALS + 10) {
            let text = format!("Sentence number {index} go there.");
            dismissals.dismiss(&text, &fix(&text, "go", "goes"));
        }
        assert_eq!(dismissals.len(), MAX_DISMISSALS);
        let first = "Sentence number 0 go there.";
        assert!(!dismissals.is_dismissed(first, &fix(first, "go", "goes")));
        let last = format!("Sentence number {} go there.", MAX_DISMISSALS + 9);
        assert!(dismissals.is_dismissed(&last, &fix(&last, "go", "goes")));
    }
}
