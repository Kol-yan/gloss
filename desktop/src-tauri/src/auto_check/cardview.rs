//! Pure state for the card-under-word and compact windows.
//!
//! The Rust side owns which suggestion is open, the compact index, the tab
//! and the dismissed ids. The check webview supplies the suggestion rows;
//! effects below tell the native surfaces what to show or hide.

use std::collections::HashSet;

#[cfg(test)]
use crate::api::Suggestion;

#[cfg(test)]
use super::ai_schedule::split_sentences;

/// One piece of the sentence a card shows: kept text, a struck original or
/// an inserted replacement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg(test)]
pub enum PartKind {
    Same,
    Removed,
    Inserted,
}

#[cfg(test)]
impl PartKind {
    /// The name the shared card renderer reads (`sentenceParts[].kind`).
    pub fn as_str(self) -> &'static str {
        match self {
            PartKind::Same => "same",
            PartKind::Removed => "removed",
            PartKind::Inserted => "inserted",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg(test)]
pub struct SentencePart {
    pub kind: PartKind,
    pub text: String,
}

/// The sentence one card or one compact row shows, as Grammarly's "Correct
/// the sentence" card does: its UTF-16 range in the checked text, the
/// suggestion indices it groups (in text order) and the sentence with every
/// fix marked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SentenceGroup {
    pub start: usize,
    pub end: usize,
    pub fixes: Vec<usize>,
    #[cfg(test)]
    pub parts: Vec<SentencePart>,
    pub corrected: String,
}

#[cfg(test)]
fn utf16_at(text: &str, byte: usize) -> usize {
    text.get(..byte).map(crate::text::utf16_len).unwrap_or(0)
}

/// The full-list tab that owns one actionable sentence group. A sentence
/// containing any model fix is an AI suggestion; otherwise it is a Checks
/// suggestion. This keeps every group in exactly one tab, so the tab counts
/// add up to the compact total.
#[cfg(test)]
pub fn group_tab(suggestions: &[Suggestion], group: &SentenceGroup) -> &'static str {
    let has_model_fix =
        group.fixes.iter().filter_map(|&fix| suggestions.get(fix)).any(|suggestion| suggestion.source != "local");
    if has_model_fix { "ai" } else { "checks" }
}

/// Shared inline-check predicate for the card JSON and the Rust Accept
/// guard. A local-only sentence is still waiting for the model and must not
/// be accepted; a sentence that already carries a model fix is confirmed and
/// stays actionable while other sentences are still checked.
#[cfg(test)]
pub fn sentence_checking(model_pending: bool, tab: &str) -> bool {
    model_pending && tab != "ai"
}

/// Whether the sentence group includes a rewrite the person should see: a
/// model style/expression edit, with or without a grammar fix. Neither a
/// local style suggestion nor plain model grammar claims a model rewrite.
#[cfg(test)]
pub fn group_is_rewrite(suggestions: &[Suggestion], group: &SentenceGroup) -> bool {
    let fixes: Vec<&Suggestion> = group.fixes.iter().filter_map(|&fix| suggestions.get(fix)).collect();
    if fixes.is_empty() {
        return false;
    }
    fixes
        .iter()
        .any(|suggestion| suggestion.source != "local" && suggestion.category != crate::api::SuggestionCategory::Error)
}

/// Whether accepting the group changes the meaning: any fix in it says so.
#[cfg(test)]
pub fn group_meaning_change(suggestions: &[Suggestion], group: &SentenceGroup) -> bool {
    group.fixes.iter().filter_map(|&fix| suggestions.get(fix)).any(|suggestion| suggestion.meaning_change)
}

/// Actionable-group counts for the Checks and AI tabs, in that order.
#[cfg(test)]
pub fn group_tab_counts(suggestions: &[Suggestion], groups: &[SentenceGroup]) -> (usize, usize) {
    let mut checks = 0;
    let mut ai = 0;
    for group in groups {
        if group_tab(suggestions, group) == "ai" {
            ai += 1;
        } else {
            checks += 1;
        }
    }
    (checks, ai)
}

/// Every suggestion to forget when the compact window dismisses the sentence
/// containing `index`: the visible group fixes plus any valid suggestion that
/// starts in the same sentence, including an overlapping fix that grouping
/// suppressed. Returns an empty list for a stale fix.
#[cfg(test)]
pub fn group_dismissal_indices(suggestions: &[Suggestion], groups: &[SentenceGroup], index: usize) -> Vec<usize> {
    let Some(group) = groups.iter().find(|group| group.fixes.contains(&index)) else {
        return Vec::new();
    };
    (0..suggestions.len())
        .filter(|&candidate| {
            let suggestion = &suggestions[candidate];
            suggestion.start <= suggestion.end && suggestion.start >= group.start && suggestion.start < group.end
        })
        .collect()
}

/// Groups suggestions by the sentence they start in. `text` is the checked
/// (normalized) text the suggestion ranges index in UTF-16 units; `skip`
/// leaves out dismissed suggestions. Overlapping fixes keep the first one,
/// and a fix that runs past the end of its sentence keeps its whole range.
#[cfg(test)]
pub fn sentence_groups(
    text: &str,
    suggestions: &[Suggestion],
    skip: impl Fn(&Suggestion) -> bool,
) -> Vec<SentenceGroup> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let sentences = split_sentences(text);
    let bounds: Vec<(usize, usize)> =
        sentences.iter().map(|sentence| (utf16_at(text, sentence.start), utf16_at(text, sentence.end))).collect();
    let trailing_context = sentences
        .last()
        .filter(|sentence| text[sentence.end..].chars().all(char::is_whitespace))
        .and_then(|_| bounds.last().copied());
    let mut order: Vec<usize> = (0..suggestions.len())
        .filter(|&index| {
            let suggestion = &suggestions[index];
            suggestion.start <= suggestion.end && suggestion.end <= units.len() && !skip(suggestion)
        })
        .collect();
    order.sort_by_key(|&index| (suggestions[index].start, suggestions[index].end));
    let mut groups: Vec<SentenceGroup> = Vec::new();
    for index in order {
        let suggestion = &suggestions[index];
        let (start, end) = bounds
            .iter()
            .copied()
            .find(|&(_, end)| suggestion.start < end)
            // Sentence boundaries omit trailing spaces. Give a spacing
            // fix there the last sentence as context for its preview.
            .or_else(|| {
                trailing_context.filter(|&(_, end)| {
                    end <= suggestion.start
                        && suggestion.original.chars().all(char::is_whitespace)
                        && suggestion.replacement.chars().all(char::is_whitespace)
                })
            })
            .map(|(start, end)| (start.min(suggestion.start), end.max(suggestion.end)))
            .unwrap_or((suggestion.start, suggestion.end));
        match groups.last_mut() {
            Some(group) if suggestion.start < group.end || start == group.start => {
                let last_end = group.fixes.last().map(|&fix| suggestions[fix].end).unwrap_or(group.start);
                if suggestion.start < last_end {
                    continue;
                }
                group.end = group.end.max(end);
                group.fixes.push(index);
            }
            _ => groups.push(SentenceGroup {
                start,
                end,
                fixes: vec![index],
                parts: Vec::new(),
                corrected: String::new(),
            }),
        }
    }
    for group in &mut groups {
        let slice = |from: usize, to: usize| String::from_utf16_lossy(&units[from..to]);
        let mut parts = Vec::new();
        let mut cursor = group.start;
        for &fix in &group.fixes {
            let suggestion = &suggestions[fix];
            if suggestion.start > cursor {
                parts.push(SentencePart { kind: PartKind::Same, text: slice(cursor, suggestion.start) });
            }
            let original = slice(suggestion.start, suggestion.end);
            if !original.is_empty() {
                parts.push(SentencePart { kind: PartKind::Removed, text: original });
            }
            if !suggestion.replacement.is_empty() {
                parts.push(SentencePart { kind: PartKind::Inserted, text: suggestion.replacement.clone() });
            }
            cursor = suggestion.end;
        }
        if group.end > cursor {
            parts.push(SentencePart { kind: PartKind::Same, text: slice(cursor, group.end) });
        }
        group.corrected =
            parts.iter().filter(|part| part.kind != PartKind::Removed).map(|part| part.text.as_str()).collect();
        group.parts = parts;
    }
    groups
}

/// Merges a model answer over the current suggestions atomically: local
/// fixes overlapped by a model fix leave together with it, unresolved local
/// fixes elsewhere stay, and the result is sorted. No row disappears and
/// comes back.
#[cfg(test)]
pub fn merge_model_answer(existing: &[Suggestion], model: &[Suggestion]) -> Vec<Suggestion> {
    let overlaps = |known: &Suggestion| {
        model.iter().any(|fix| fix.id != known.id && known.start < fix.end && fix.start < known.end)
    };
    let mut merged: Vec<Suggestion> =
        existing.iter().filter(|known| known.source != "local" || !overlaps(known)).cloned().collect();
    for suggestion in model {
        if !merged.iter().any(|known| known.id == suggestion.id) {
            merged.push(suggestion.clone());
        }
    }
    merged.sort_by_key(|suggestion| (suggestion.start, suggestion.end));
    merged
}

/// What the macOS side should do after an intent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CardEffect {
    /// Show the card window for this token.
    ShowCard(u64),
    /// Hide the card window.
    HideCard,
    /// Show the compact window at this index.
    ShowCompact(usize),
    /// Hide the compact window.
    HideCompact,
    /// The text changed: both windows must close.
    HideAll,
}

/// Which suggestion token is open in the card, which compact index, which
/// tab, and which suggestion ids were dismissed (never shown again for the
/// same text).
#[derive(Debug, Default)]
pub struct CardView {
    open_token: Option<u64>,
    compact_index: usize,
    compact_total: usize,
    tab: String,
    dismissed: HashSet<String>,
}

impl CardView {
    /// The card opened for `token`.
    pub fn opened(&mut self, token: u64) -> Vec<CardEffect> {
        self.open_token = Some(token);
        vec![CardEffect::ShowCard(token)]
    }

    /// Accept or Esc closed the card.
    pub fn closed(&mut self) -> Vec<CardEffect> {
        self.open_token = None;
        vec![CardEffect::HideCard]
    }

    /// The compact window opened with `total` suggestions.
    pub fn compact_opened(&mut self, total: usize) -> Vec<CardEffect> {
        self.compact_total = total;
        self.compact_index = 0;
        vec![CardEffect::ShowCompact(0)]
    }

    /// Step through the compact list; clamps at the ends.
    #[cfg(test)]
    pub fn compact_step(&mut self, delta: isize) -> Vec<CardEffect> {
        if self.compact_total == 0 {
            return Vec::new();
        }
        let next = (self.compact_index as isize + delta).clamp(0, self.compact_total as isize - 1) as usize;
        if next == self.compact_index {
            return Vec::new();
        }
        self.compact_index = next;
        vec![CardEffect::ShowCompact(next)]
    }

    /// The compact window closed.
    pub fn compact_closed(&mut self) -> Vec<CardEffect> {
        vec![CardEffect::HideCompact]
    }

    /// Switch the detail tab (correction, meaning, examples).
    #[cfg(test)]
    pub fn tab_selected(&mut self, tab: &str) {
        self.tab = tab.to_owned();
    }

    /// Dismiss a suggestion id: it never returns for the same text.
    pub fn dismissed(&mut self, id: &str) -> Vec<CardEffect> {
        self.dismissed.insert(id.to_owned());
        vec![CardEffect::HideCard]
    }

    /// Takes a dismissal back (the Undo link).
    pub fn undismissed(&mut self, id: &str) {
        self.dismissed.remove(id);
    }

    /// Whether the suggestion id was dismissed.
    pub fn is_dismissed(&self, id: &str) -> bool {
        self.dismissed.contains(id)
    }

    /// The open card token, if any.
    pub fn open_token(&self) -> Option<u64> {
        self.open_token
    }

    /// The compact index and total.
    #[cfg(test)]
    pub fn compact_position(&self) -> (usize, usize) {
        (self.compact_index, self.compact_total)
    }

    /// The selected tab.
    #[cfg(test)]
    pub fn tab(&self) -> &str {
        &self.tab
    }

    /// The text changed: forget dismissals and close everything.
    pub fn text_changed(&mut self) -> Vec<CardEffect> {
        self.open_token = None;
        self.compact_index = 0;
        self.compact_total = 0;
        self.tab.clear();
        self.dismissed.clear();
        vec![CardEffect::HideAll]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checking_blocks_local_rows_only() {
        assert!(sentence_checking(true, "checks"), "a local sentence waits for the model");
        assert!(!sentence_checking(true, "ai"), "a confirmed model sentence applies while another waits");
        assert!(!sentence_checking(false, "checks"), "nothing pending, nothing checking");
        assert!(!sentence_checking(false, "ai"));
    }

    #[test]
    fn card_opens_and_closes() {
        let mut view = CardView::default();
        assert_eq!(view.opened(7), vec![CardEffect::ShowCard(7)]);
        assert_eq!(view.open_token(), Some(7));
        assert_eq!(view.closed(), vec![CardEffect::HideCard]);
        assert_eq!(view.open_token(), None);
    }

    #[test]
    fn compact_steps_clamp_at_the_ends() {
        let mut view = CardView::default();
        assert!(view.compact_step(1).is_empty());
        assert_eq!(view.compact_opened(3), vec![CardEffect::ShowCompact(0)]);
        assert_eq!(view.compact_step(1), vec![CardEffect::ShowCompact(1)]);
        assert_eq!(view.compact_step(1), vec![CardEffect::ShowCompact(2)]);
        assert!(view.compact_step(1).is_empty(), "no step past the last item");
        assert_eq!(view.compact_step(-2), vec![CardEffect::ShowCompact(0)]);
        assert_eq!(view.compact_position(), (0, 3));
    }

    #[test]
    fn dismissed_ids_never_return_until_the_text_changes() {
        let mut view = CardView::default();
        view.dismissed("fix-1");
        assert!(view.is_dismissed("fix-1"));
        assert!(!view.is_dismissed("fix-2"));
        view.text_changed();
        assert!(!view.is_dismissed("fix-1"), "new text clears dismissals");
    }

    #[test]
    fn tab_selection_is_remembered() {
        let mut view = CardView::default();
        view.tab_selected("meaning");
        assert_eq!(view.tab(), "meaning");
    }

    fn fix(text: &str, original: &str, nth: usize, replacement: &str) -> Suggestion {
        fix_source(text, original, nth, replacement, "local")
    }

    #[test]
    fn trailing_space_fix_shows_the_last_sentence_without_reaching_the_previous_one() {
        let text = "First. We are done.  ";
        let suggestions = [fix(text, "  ", 0, " ")];
        let groups = sentence_groups(text, &suggestions, |_| false);
        assert_eq!(groups.len(), 1);
        let group = &groups[0];
        assert_eq!((group.start, group.end), ("First. ".len(), text.len()));
        assert_eq!(group.fixes, vec![0]);
        assert_eq!(group.corrected, "We are done. ");
        let original: String =
            group.parts.iter().filter(|part| part.kind != PartKind::Inserted).map(|part| part.text.as_str()).collect();
        assert_eq!(original, "We are done.  ");
    }

    fn fix_source(text: &str, original: &str, nth: usize, replacement: &str, source: &str) -> Suggestion {
        let byte = text.match_indices(original).nth(nth).map(|(at, _)| at).expect("fragment in the test text");
        let start = crate::text::utf16_len(&text[..byte]);
        Suggestion {
            id: format!("{original}-{nth}-{source}"),
            source: source.into(),
            category: crate::api::SuggestionCategory::Error,
            start,
            end: start + crate::text::utf16_len(original),
            original: original.into(),
            replacement: replacement.into(),
            reason: "Correct the sentence".into(),
            meaning_change: false,
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        }
    }

    fn fix_source_style(text: &str, original: &str, nth: usize, replacement: &str, source: &str) -> Suggestion {
        let mut suggestion = fix_source(text, original, nth, replacement, source);
        suggestion.category = crate::api::SuggestionCategory::Style;
        suggestion
    }

    const TEXT: &str = "She go to work yesterday and buyed a apple. I want to explain you the situation. \
Their is many reasons why we should of left earlier.";

    const COUNT_TEXT: &str = "I go to school yesterday and buyed a apple. Their is a problem. We should of known.";

    #[test]
    fn rewrite_means_model_style_only() {
        // A plain model grammar fix is NOT a rewrite.
        let grammar = [fix_source(COUNT_TEXT, "go", 0, "went", "model")];
        let groups = sentence_groups(COUNT_TEXT, &grammar, |_| false);
        assert!(!group_is_rewrite(&grammar, &groups[0]), "go -> went claims no rewrite");
        // A model style edit on top of grammar IS a rewrite.
        let mixed = [
            fix_source(COUNT_TEXT, "go", 0, "went", "model"),
            fix_source_style(COUNT_TEXT, "buyed a", 0, "bought an", "model"),
        ];
        let groups = sentence_groups(COUNT_TEXT, &mixed, |_| false);
        assert!(group_is_rewrite(&mixed, &groups[0]), "a model style edit flags the rewrite");
        // Local style never claims model involvement.
        let local_style = [fix_source_style(COUNT_TEXT, "buyed a", 0, "bought an", "local")];
        let groups = sentence_groups(COUNT_TEXT, &local_style, |_| false);
        assert!(!group_is_rewrite(&local_style, &groups[0]), "local style is no model rewrite");
        // Mixed local grammar plus local style is no model rewrite.
        let local_mixed = [
            fix_source(COUNT_TEXT, "go", 0, "goes", "local"),
            fix_source_style(COUNT_TEXT, "buyed a", 0, "bought an", "local"),
        ];
        let groups = sentence_groups(COUNT_TEXT, &local_mixed, |_| false);
        assert!(!group_is_rewrite(&local_mixed, &groups[0]), "local style is not a model rewrite");
        // Meaning change still aggregates across the group.
        let mut meaning = local_mixed.to_vec();
        meaning[1].meaning_change = true;
        assert!(group_meaning_change(&meaning, &groups[0]));
        assert!(!group_meaning_change(&local_mixed, &groups[0]));
    }

    #[test]
    fn mixed_source_sentences_count_once_in_exactly_one_tab() {
        let units = COUNT_TEXT.encode_utf16().count();
        let mut suggestions = vec![
            fix_source(COUNT_TEXT, "go", 0, "went", "local"),
            fix_source(COUNT_TEXT, "go to", 0, "went to", "model"),
            fix_source(COUNT_TEXT, "buyed a", 0, "bought an", "local"),
            fix_source(COUNT_TEXT, "Their", 0, "There", "local"),
            fix_source(COUNT_TEXT, "a problem", 0, "an issue", "model"),
            fix_source(COUNT_TEXT, "should of", 0, "should have", "local"),
        ];
        suggestions.push(Suggestion {
            id: "invalid-local".into(),
            source: "local".into(),
            category: crate::api::SuggestionCategory::Error,
            start: units + 10,
            end: units + 11,
            original: "missing".into(),
            replacement: "found".into(),
            reason: "Correct the sentence".into(),
            meaning_change: false,
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        });
        let groups = sentence_groups(COUNT_TEXT, &suggestions, |_| false);
        assert_eq!(groups.len(), 3, "five fixes are three actionable sentences");
        assert_eq!(groups[0].fixes, vec![0, 2], "the overlapping fix adds no new action");
        assert_eq!(group_tab(&suggestions, &groups[0]), "checks");
        assert_eq!(group_tab(&suggestions, &groups[1]), "ai", "any model fix makes the sentence an AI suggestion");
        assert_eq!(group_tab(&suggestions, &groups[2]), "checks");
        assert_eq!(group_tab_counts(&suggestions, &groups), (2, 1));
        let dismissed = group_dismissal_indices(&suggestions, &groups, 0);
        assert_eq!(dismissed, vec![0, 1, 2], "dismissing the visible sentence also forgets its suppressed overlap");
        let dismissed: Vec<String> = dismissed.into_iter().map(|fix| suggestions[fix].id.clone()).collect();
        let groups =
            sentence_groups(COUNT_TEXT, &suggestions, |suggestion| dismissed.iter().any(|id| id == &suggestion.id));
        assert_eq!(groups.len(), 2, "dismissing the whole first sentence removes one action");
        assert_eq!(group_tab_counts(&suggestions, &groups), (1, 1));
    }

    #[test]
    fn fixes_group_by_sentence_with_the_sentence_marked() {
        let suggestions = vec![
            fix(TEXT, "Their is", 0, "There are"),
            fix(TEXT, "go", 0, "went"),
            fix(TEXT, "buyed a", 0, "bought an"),
            fix(TEXT, "you ", 0, ""),
        ];
        let groups = sentence_groups(TEXT, &suggestions, |_| false);
        assert_eq!(groups.len(), 3, "one group per sentence with fixes");
        let first = &groups[0];
        assert_eq!(first.fixes, vec![1, 2], "text order, not answer order");
        let parts: Vec<(&str, &str)> =
            first.parts.iter().map(|part| (part.kind.as_str(), part.text.as_str())).collect();
        assert_eq!(
            parts,
            vec![
                ("same", "She "),
                ("removed", "go"),
                ("inserted", "went"),
                ("same", " to work yesterday and "),
                ("removed", "buyed a"),
                ("inserted", "bought an"),
                ("same", " apple."),
            ]
        );
        assert_eq!(first.corrected, "She went to work yesterday and bought an apple.");
        assert_eq!(groups[1].corrected, "I want to explain the situation.");
        assert_eq!(groups[2].corrected, "There are many reasons why we should of left earlier.");
    }

    #[test]
    fn dismissed_and_overlapping_fixes_stay_out_of_the_sentence() {
        let suggestions =
            vec![fix(TEXT, "go", 0, "went"), fix(TEXT, "go to", 0, "went to"), fix(TEXT, "buyed a", 0, "bought an")];
        let groups = sentence_groups(TEXT, &suggestions, |suggestion| suggestion.original == "buyed a");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].fixes, vec![0], "the overlapping second fix and the dismissed one are left out");
        assert_eq!(groups[0].corrected, "She went to work yesterday and buyed a apple.");
        assert!(sentence_groups(TEXT, &suggestions, |_| true).is_empty());
    }

    #[test]
    fn style_groups_read_as_rewrites_with_aggregated_meaning() {
        // A model grammar fix alone claims no rewrite.
        let suggestions =
            vec![fix_source(TEXT, "go", 0, "went", "model"), fix_source(TEXT, "buyed a", 0, "bought an", "model")];
        let groups = sentence_groups(TEXT, &suggestions, |_| false);
        assert_eq!(groups.len(), 1);
        assert!(!group_is_rewrite(&suggestions, &groups[0]), "plain model grammar claims no rewrite");
        assert!(!group_meaning_change(&suggestions, &groups[0]), "no fix changes the meaning");
        // A style-only group reads as a rewrite.
        let styled = vec![fix_source_style(TEXT, "buyed a", 0, "bought an", "model")];
        let styled_groups = sentence_groups(TEXT, &styled, |_| false);
        assert!(group_is_rewrite(&styled, &styled_groups[0]), "a style-only group reads as a rewrite");
        let mut meaning = styled.clone();
        meaning[0].meaning_change = true;
        assert!(group_meaning_change(&meaning, &styled_groups[0]), "one meaning-changing fix flags the group");
        let local = vec![fix_source(TEXT, "go", 0, "goes", "local")];
        let local_groups = sentence_groups(TEXT, &local, |_| false);
        assert!(!group_is_rewrite(&local, &local_groups[0]), "a plain grammar fix is no rewrite");
    }

    /// The recorded deterministic mock for the compact-window text: one JSON
    /// object with per-sentence local and model hunks. Provenance is in the
    /// file itself: hand-recorded, no live model.
    /// Path is from this file's directory to the repository root.
    const SENTENCE_FIXTURE: &str = include_str!("../../../../tests/fixtures/sentence-proofread-response.json");

    fn hunk_suggestion(hunk: &serde_json::Value, id: &str, source: &str) -> Suggestion {
        let category = match hunk["category"].as_str().unwrap_or("error") {
            "style" => crate::api::SuggestionCategory::Style,
            "expression" => crate::api::SuggestionCategory::Expression,
            _ => crate::api::SuggestionCategory::Error,
        };
        Suggestion {
            id: format!("{source}-{id}"),
            source: source.into(),
            category,
            start: hunk["start"].as_u64().expect("hunk start") as usize,
            end: hunk["end"].as_u64().expect("hunk end") as usize,
            original: hunk["original"].as_str().expect("hunk original").into(),
            replacement: hunk["replacement"].as_str().expect("hunk replacement").into(),
            reason: hunk["reason"].as_str().unwrap_or("").into(),
            meaning_change: hunk["meaningChange"].as_bool().unwrap_or(false),
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        }
    }

    #[test]
    fn the_recorded_fixture_corrects_three_sentences_through_local_then_model() {
        let fixture: serde_json::Value = serde_json::from_str(SENTENCE_FIXTURE).expect("fixture parses");
        let text = fixture["text"].as_str().expect("fixture text");
        let sentences = fixture["sentences"].as_array().expect("fixture sentences");
        assert_eq!(sentences.len(), 3, "three wrong sentences");
        // Exact ranges: every hunk slices its original out of the text, and
        // every fix lands inside the corrected text.
        let mut local_all = Vec::new();
        let mut model_all = Vec::new();
        for (nth, entry) in sentences.iter().enumerate() {
            let sentence = entry["sentence"].as_str().expect("sentence text");
            let start = entry["start"].as_u64().expect("sentence start") as usize;
            let end = entry["end"].as_u64().expect("sentence end") as usize;
            assert_eq!(&text[start..end], sentence, "sentence {nth} sits at its range");
            for (path, target) in [("local", &mut local_all), ("model", &mut model_all)] {
                for (fix, hunk) in entry[path].as_array().expect("hunks").iter().enumerate() {
                    let suggestion = hunk_suggestion(hunk, &format!("{nth}-{fix}"), path);
                    let units: Vec<u16> = text.encode_utf16().collect();
                    assert_eq!(
                        String::from_utf16_lossy(&units[suggestion.start..suggestion.end]),
                        suggestion.original,
                        "{path} hunk {fix} of sentence {nth} slices its original"
                    );
                    target.push(suggestion);
                }
            }
        }
        // The local pass alone: one group per sentence, local-only tabs.
        let local_groups = sentence_groups(text, &local_all, |_| false);
        assert_eq!(local_groups.len(), 3, "local finds all three sentences");
        // The model answer merges atomically: overlapped local fixes leave
        // with the model rewrite, nothing flickers, three rows stay three.
        let merged = merge_model_answer(&local_all, &model_all);
        let groups = sentence_groups(text, &merged, |_| false);
        assert_eq!(groups.len(), 3, "the merged answer is still one row per sentence");
        let corrected = [
            "She went to work yesterday and bought an apple.",
            "I want to explain the situation to you.",
            "There are many reasons why we should have left earlier.",
        ];
        for (nth, group) in groups.iter().enumerate() {
            assert_eq!(group.corrected, corrected[nth], "sentence {nth} reads corrected");
        }
        // A late local answer for the same text never restores the replaced
        // local fix: model results win.
        let relocal = merge_model_answer(&local_all, &model_all);
        let regrouped = sentence_groups(text, &relocal, |_| false);
        assert_eq!(regrouped.len(), 3);
        for (nth, group) in regrouped.iter().enumerate() {
            assert_eq!(group.corrected, corrected[nth], "no `goes` comes back over `went`");
            assert!(!group.corrected.contains("goes"), "the wrong local fix stays replaced");
        }
        // Meaning change aggregates per group.
        assert!(!groups.iter().any(|group| group_meaning_change(&merged, group)));
    }

    #[test]
    fn text_change_closes_everything() {
        let mut view = CardView::default();
        view.opened(7);
        view.compact_opened(2);
        assert_eq!(view.text_changed(), vec![CardEffect::HideAll]);
        assert_eq!(view.open_token(), None);
        assert_eq!(view.compact_position(), (0, 0));
    }
}
