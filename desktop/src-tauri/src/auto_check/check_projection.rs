//! The shared check webview owns suggestion policy. The native reader only
//! resolves its result against the current field for drawing and writing.

use std::collections::HashMap;
#[cfg(not(test))]
use std::time::Instant;

use serde::Deserialize;
use serde_json::Value;

use super::write_back::changed_span;
use crate::api::Suggestion;

/// Fences transport at the native permission/configuration boundary. A
/// service pause survives that boundary, independently of editor text, and
/// is dropped only by an explicit clear: a writing key/model change, or the
/// person's "Try again".
#[cfg(not(test))]
#[derive(Default)]
pub struct ModelFence {
    generation: u64,
    provider_pause_until: Option<Instant>,
    /// Bumped by every explicit clear, so a pause reported by a request
    /// that left before the clear cannot park the pause again when it lands.
    provider_pause_epoch: u64,
}

#[cfg(not(test))]
impl ModelFence {
    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
    }

    pub fn provider_pause_until(&self) -> Option<Instant> {
        self.provider_pause_until
    }

    pub fn pause_provider_until(&mut self, until: Instant) {
        self.provider_pause_until = Some(self.provider_pause_until.map_or(until, |current| current.max(until)));
    }

    pub fn clear_provider_pause(&mut self) {
        self.provider_pause_until = None;
        self.provider_pause_epoch = self.provider_pause_epoch.wrapping_add(1);
    }

    pub fn provider_pause_epoch(&self) -> u64 {
        self.provider_pause_epoch
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRow {
    pub id: String,
    pub tab: String,
    pub group: bool,
    pub suggestion: Value,
    pub member_ids: Vec<String>,
    pub sentence_start: usize,
}

#[derive(Debug, Default)]
pub struct CheckProjection {
    pub rows: Vec<CheckRow>,
    pub fixable_ids: Vec<String>,
    pub pending: bool,
    /// A sentence stayed out of AI because it has a key or a card number.
    pub held_back: bool,
    /// AI has not looked at a part of the text: the window offers "Check with AI".
    pub ai_waits: bool,
    /// Why a part of the text stays unchecked, in words for the person.
    pub not_checked: Option<String>,
    /// UTF-16 ranges the shared core leaves alone: code, data, quoted words
    /// and other languages. A word typed there is no use of a learned word.
    pub skipped: Vec<(usize, usize)>,
    original_starts: HashMap<String, usize>,
}

pub struct ResolvedRow<'a> {
    pub row: &'a CheckRow,
    pub members: Vec<usize>,
    pub start: usize,
    pub end: usize,
}

impl ResolvedRow<'_> {
    pub fn checking(&self) -> bool {
        self.row.suggestion["checking"].as_bool().unwrap_or(false)
    }

    pub fn view(&self, token: usize) -> Value {
        let mut view = self.row.suggestion.clone();
        view["id"] = Value::String(self.row.id.clone());
        view["tab"] = Value::String(self.row.tab.clone());
        view["token"] = serde_json::json!(token);
        view
    }
}

impl CheckProjection {
    pub fn new(rows: Vec<CheckRow>, fixable_ids: Vec<String>, pending: bool, suggestions: &[Suggestion]) -> Self {
        let original_starts = suggestions.iter().map(|suggestion| (suggestion.id.clone(), suggestion.start)).collect();
        Self {
            rows,
            fixable_ids,
            pending,
            held_back: false,
            ai_waits: false,
            not_checked: None,
            skipped: Vec::new(),
            original_starts,
        }
    }

    /// Keep already checked rows whose ranges still describe this field.
    /// A mark touching the edit boundary is retired too: inserting at the
    /// end of an underlined word can change that word without overlapping it.
    pub fn retain_after_edit(&self, before: &str, after: &str, suggestions: &mut Vec<Suggestion>) {
        if let Some((start, old_end, new_end)) = changed_span(before, after) {
            suggestions.retain_mut(|suggestion| {
                if suggestion.start > old_end {
                    suggestion.start = new_end + (suggestion.start - old_end);
                    suggestion.end = new_end + (suggestion.end - old_end);
                    true
                } else {
                    suggestion.end < start
                }
            });
        }
        // A grouped rewrite depends on the whole original sentence. The
        // member ranges alone do not establish that the rewrite is current.
        let retained: std::collections::HashSet<_> =
            self.resolve(after, suggestions).into_iter().flat_map(|row| row.members).collect();
        let mut index = 0;
        suggestions.retain(|_| {
            let keep = retained.contains(&index);
            index += 1;
            keep
        });
    }

    /// A position can move after a verified native write. The member IDs
    /// remain attached to the same findings, and a rewrite is usable only
    /// while its entire sentence matches the one prepared by the webview.
    pub fn resolve<'a>(&'a self, text: &str, suggestions: &[Suggestion]) -> Vec<ResolvedRow<'a>> {
        let units: Vec<u16> = text.encode_utf16().collect();
        self.rows
            .iter()
            .filter_map(|row| {
                let view = row.suggestion.as_object()?;
                let original = view.get("original")?.as_str()?;
                let members = row
                    .member_ids
                    .iter()
                    .map(|id| suggestions.iter().position(|suggestion| suggestion.id == *id))
                    .collect::<Option<Vec<_>>>()?;
                let anchor = suggestions.get(*members.first()?)?;
                let (start, end) = if row.group {
                    let original_start = *self.original_starts.get(&anchor.id)?;
                    let start = anchor.start.checked_sub(original_start.checked_sub(row.sentence_start)?)?;
                    (start, start.checked_add(original.encode_utf16().count())?)
                } else {
                    (anchor.start, anchor.end)
                };
                if !units.get(start..end)?.iter().copied().eq(original.encode_utf16())
                    || members.iter().any(|index| {
                        let suggestion = &suggestions[*index];
                        suggestion.start < start || suggestion.end > end
                    })
                {
                    return None;
                }
                Some(ResolvedRow { row, members, start, end })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::SuggestionCategory;

    #[test]
    fn draws_and_writes_only_the_members_of_a_shared_row() {
        let text = "She go yesterday. I want to explain you the situation.  ";
        let finding = |id: &str, original: &str, replacement: &str| {
            let start = text.find(original).unwrap();
            Suggestion {
                id: id.into(),
                source: "ai".into(),
                category: SuggestionCategory::Error,
                start,
                end: start + original.len(),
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
        };
        let mut suggestions = vec![
            finding("tense", "go", "went"),
            finding("rewrite", "you the situation", "the situation to you"),
            finding("space", "  ", ""),
        ];
        suggestions[2].source = "local".into();
        let rows = serde_json::from_value(serde_json::json!([
            { "id": "tense", "tab": "checks", "group": false, "memberIds": ["tense"], "sentenceStart": 0,
              "suggestion": { "original": "go", "replacement": "went", "checking": false } },
            { "id": "sentence-18-54", "tab": "checks", "group": true, "memberIds": ["rewrite"], "sentenceStart": 18,
              "suggestion": { "original": "I want to explain you the situation.", "replacement": "I want to explain the situation to you.", "checking": false } },
            { "id": "space", "tab": "checks", "group": false, "memberIds": ["space"], "sentenceStart": 54,
              "suggestion": { "original": "  ", "replacement": "", "checking": false } }
        ])).unwrap();
        let projection = CheckProjection::new(rows, vec!["space".into()], false, &suggestions);
        let rows = projection.resolve(text, &suggestions);
        assert_eq!(rows.iter().map(|row| row.members.clone()).collect::<Vec<_>>(), [vec![0], vec![1], vec![2]]);
        assert_eq!(rows.iter().map(|row| (row.start, row.end)).collect::<Vec<_>>(), [(4, 6), (18, 54), (54, 56)]);

        let changed_elsewhere = format!("\u{1f642} {text}");
        for suggestion in &mut suggestions {
            suggestion.start += 3;
            suggestion.end += 3;
        }
        let moved = projection.resolve(&changed_elsewhere, &suggestions);
        assert_eq!((moved[1].start, moved[1].end), (21, 57));
        let moved_text = changed_elsewhere.replace("want", "need");
        assert_eq!(projection.resolve(&moved_text, &suggestions).len(), 2);
    }
}
