//! Every place the reader turns a byte offset, a character index or a UTF-16
//! offset into another must survive spaces of several widths, emoji, Cyrillic
//! and combining marks without a panic. A panic there used to quit the app.

use crate::api::{Suggestion, SuggestionCategory};
use crate::auto_check::after_edit::Dismissals;
use crate::auto_check::ai_schedule::{ModelSchedule, split_sentences};
use crate::auto_check::cardview::sentence_groups;
use crate::auto_check::positions::PositionMap;
use crate::text::corpus::texts;

fn suggestion(start: usize, end: usize, original: &str) -> Suggestion {
    Suggestion {
        id: format!("s-{start}-{end}"),
        source: "local".to_owned(),
        category: SuggestionCategory::Error,
        start,
        end,
        original: original.to_owned(),
        replacement: "x".to_owned(),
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

/// Every range that starts and ends on a UTF-16 unit that is not inside a
/// surrogate pair, as a server would send it.
fn char_ranges(text: &str) -> Vec<(usize, usize, String)> {
    let mut bounds = vec![0usize];
    let mut at = 0;
    for ch in text.chars() {
        at += ch.len_utf16();
        bounds.push(at);
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut ranges = Vec::new();
    for (i, &start) in bounds.iter().enumerate() {
        for &end in bounds.iter().skip(i).take(4) {
            ranges.push((start, end, String::from_utf16(&units[start..end]).unwrap()));
        }
    }
    ranges
}

#[test]
fn sentences_split_on_whole_characters_for_every_space_width() {
    for text in texts() {
        for sentence in split_sentences(&text) {
            assert!(text.is_char_boundary(sentence.start) && text.is_char_boundary(sentence.end));
            assert_eq!(&text[sentence.start..sentence.end], sentence.text, "in {text:?}");
        }
    }
}

#[test]
fn sentence_lookup_by_utf16_offset_never_panics() {
    for text in texts() {
        let normalized = crate::text::normalize(&text);
        for offset in 0..=crate::text::utf16_len(&normalized) + 1 {
            let _ = ModelSchedule::sentence_text_at(&text, offset);
        }
    }
}

#[test]
fn position_maps_answer_every_offset() {
    for text in texts() {
        let map = PositionMap::new(&text);
        for offset in 0..=map.raw_len() + 1 {
            let _ = map.to_normalized(offset);
        }
        for offset in 0..=map.normalized_len() + 1 {
            let _ = map.to_raw(offset);
        }
        for (start, end, _) in char_ranges(map.normalized()) {
            let _ = map.raw_range(start, end);
        }
    }
}

#[test]
fn sentence_groups_and_dismissals_accept_every_character_range() {
    for text in texts() {
        let text = crate::text::normalize(&text);
        for (start, end, original) in char_ranges(&text) {
            let fix = suggestion(start, end, &original);
            let groups = sentence_groups(&text, std::slice::from_ref(&fix), |_| false);
            for group in &groups {
                assert!(group.start <= group.end);
            }
            let mut dismissals = Dismissals::default();
            dismissals.dismiss(&text, &fix);
            let _ = dismissals.is_dismissed(&text, &fix);
        }
    }
}
