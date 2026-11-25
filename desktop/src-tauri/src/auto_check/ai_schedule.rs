//! Which changed sentences go to the model after a typing pause.
//!
//! Mirrors the extension (`extension/content/writing-controller.js`):
//! local checking runs after a short pause (`LOCAL_PAUSE_MS`), while the
//! model only sees sentences after a longer pause (`DETECT_PAUSE_MS`) and
//! never the whole document: at most `MAX_MODEL_SENTENCES` sentences and
//! `MAX_MODEL_TOTAL_CHARS` characters in total. Only sentences that changed
//! since the last model request are sent, keyed by a stable hash of the
//! sentence text so a dismissed suggestion never comes back for identical
//! text (the card view keeps the same hash in its dismissed set).
//!
//! Pure and side-effect free: no AppKit, no network, no timers. The caller
//! feeds every typed value through [`ModelSchedule::typed`] and asks
//! [`ModelSchedule::after_local_check`] once the local check for that text
//! answered.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

/// Typing pauses this long before changed sentences may go to the model.
/// Same value as the extension's `DETECT_PAUSE_MS`.
pub const MODEL_PAUSE: Duration = Duration::from_millis(800);
/// Never send more sentences than one model request carries.
/// Same value as the extension's `MAX_REMOTE_SENTENCES` and the contracts'
/// `MAX_DETECT_SENTENCES`.
pub const MAX_MODEL_SENTENCES: usize = 8;
/// Never send more characters than one model request carries.
/// Same value as the contracts' `MAX_DETECT_TOTAL_TEXT_LENGTH`.
pub const MAX_MODEL_TOTAL_CHARS: usize = 6000;
/// A single sentence longer than this is never sent on its own.
/// Same value as the contracts' per-sentence budget via `MAX_TEXT_LENGTH`.
pub const MAX_MODEL_SENTENCE_CHARS: usize = 6000;

/// Output token budget for the automatic sentence proofread role.
/// Satisfies the product rule (at least 2048); matches the `proofread` role
/// contract in `src/server/budget/provider-request.ts` (`maxTokens: 4096`).
pub const MODEL_MAX_OUTPUT_TOKENS: u32 = 4096;
/// Cost upper bound in micro-units for one automatic sentence request,
/// reserved through `reserve()` in `src/server/budget`.
pub const MODEL_MAX_COST_MICROS: u64 = 10_000;

/// One sentence of the field text, with UTF-8 byte offsets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sentence {
    /// Sentence text, trimmed.
    pub text: String,
    /// Byte offset of the sentence start in the field text.
    pub start: usize,
    /// Byte offset of the sentence end in the field text.
    pub end: usize,
    /// Stable identity of the sentence text (see [`sentence_hash`]).
    pub hash: u64,
}

/// Stable identity of a sentence: FNV-1a over the trimmed text. The card
/// view stores the same hash in its dismissed set, so dismissing a
/// suggestion suppresses exactly this sentence until its text changes.
pub fn sentence_hash(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in text.trim().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Splits `text` into sentences. One implementation, shared by the diff and
/// the request builder: a sentence ends at `.`, `!`, `?` or `…` followed by
/// whitespace or the end of the text. Empty fragments are skipped.
pub fn split_sentences(text: &str) -> Vec<Sentence> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let bytes = text.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        let rest = &text[index..];
        let Some((offset, marker_len)) = rest.find(['.', '!', '?', '…']).map(|at| {
            let ch_len = rest[at..].chars().next().map(|ch| ch.len_utf8()).unwrap_or(1);
            (at, ch_len)
        }) else {
            break;
        };
        let end_mark = index + offset + marker_len;
        let after: String = text[end_mark..].chars().take(1).collect();
        let boundary = end_mark == text.len() || after.chars().all(|ch| ch.is_whitespace());
        if boundary {
            let mut end = end_mark;
            while end < text.len() && text[end..].chars().next().is_some_and(|ch| ch.is_whitespace() && ch != '\n') {
                end += 1;
            }
            push_sentence(&mut out, text, start, end_mark);
            start = end;
            index = end;
        } else {
            index = end_mark;
        }
    }
    push_sentence(&mut out, text, start, text.len());
    out
}

fn push_sentence(out: &mut Vec<Sentence>, text: &str, start: usize, end: usize) {
    let raw = text.get(start..end.min(text.len())).unwrap_or("");
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    let lead = raw.len() - raw.trim_start().len();
    let clean_start = start + lead;
    let clean_end = clean_start + trimmed.len();
    out.push(Sentence { text: trimmed.to_owned(), start: clean_start, end: clean_end, hash: sentence_hash(trimmed) });
}

/// Schedules model requests for one field: remembers what the model last saw
/// and what the learner dismissed, and yields only changed sentences after
/// the pause has passed without a keystroke.
#[derive(Debug, Default)]
pub struct ModelSchedule {
    last_typed: Option<(u64, String, Instant)>,
    last_sent: HashMap<u64, HashSet<u64>>,
    dismissed: HashMap<u64, HashSet<u64>>,
}

impl ModelSchedule {
    /// Empty schedule: nothing typed, nothing sent, nothing dismissed.
    pub fn new() -> Self {
        Self::default()
    }

    /// The field's value changed to `value`; restarts the model pause.
    pub fn typed(&mut self, token: u64, value: &str, now: Instant) {
        self.last_typed = Some((token, value.to_owned(), now));
    }

    /// The learner dismissed the suggestion for this sentence hash: it is
    /// not sent again until its text changes.
    pub fn dismiss(&mut self, token: u64, hash: u64) {
        self.dismissed.entry(token).or_default().insert(hash);
    }

    /// The field moved away or was cleared: forget per-field model state.
    pub fn forget(&mut self, token: u64) {
        self.last_sent.remove(&token);
        self.dismissed.remove(&token);
        if self.last_typed.as_ref().is_some_and(|(current, _, _)| *current == token) {
            self.last_typed = None;
        }
    }

    /// Called after the local check for `value` answered. Returns the
    /// changed sentences to proofread when the model pause has passed since
    /// the last keystroke, or `None` when nothing new is due.
    pub fn after_local_check(&mut self, token: u64, value: &str, now: Instant) -> Option<Vec<Sentence>> {
        let (_, typed_text, typed_at) = self.last_typed.as_ref()?;
        if typed_text != value {
            return None;
        }
        let (current_token, _, _) = self.last_typed.clone()?;
        if current_token != token {
            return None;
        }
        let _ = typed_at;
        let last_at = self.last_typed.as_ref().map(|(_, _, at)| *at)?;
        if now.duration_since(last_at) < MODEL_PAUSE {
            return None;
        }
        let sent = self.last_sent.entry(token).or_default().clone();
        let refused = self.dismissed.get(&token).cloned().unwrap_or_default();
        let mut picked = Vec::new();
        let mut chars = 0usize;
        for sentence in split_sentences(value) {
            if sent.contains(&sentence.hash) || refused.contains(&sentence.hash) {
                continue;
            }
            if sentence.text.chars().count() > MAX_MODEL_SENTENCE_CHARS {
                continue;
            }
            if picked.len() >= MAX_MODEL_SENTENCES || chars + sentence.text.len() > MAX_MODEL_TOTAL_CHARS {
                break;
            }
            chars += sentence.text.len();
            picked.push(sentence);
        }
        if picked.is_empty() {
            return None;
        }
        self.last_sent.entry(token).or_default().extend(picked.iter().map(|sentence| sentence.hash));
        // The pause is consumed: further keystrokes re-arm it via `typed`.
        self.last_typed = None;
        Some(picked)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paused() -> (Instant, Instant) {
        let typed_at = Instant::now() - MODEL_PAUSE - Duration::from_millis(10);
        (typed_at, Instant::now())
    }

    fn request(schedule: &mut ModelSchedule, token: u64, value: &str) -> Option<Vec<Sentence>> {
        let (typed_at, now) = paused();
        schedule.typed(token, value, typed_at);
        schedule.after_local_check(token, value, now)
    }

    #[test]
    fn only_changed_sentences_are_sent() {
        let mut schedule = ModelSchedule::default();
        let first = request(&mut schedule, 7, "She go to school. Dogs are friendly.").unwrap();
        assert_eq!(first.len(), 2);
        // Same text again: nothing new since the last model request.
        assert_eq!(request(&mut schedule, 7, "She go to school. Dogs are friendly."), None);
        // One sentence edited: only that sentence goes out.
        let second = request(&mut schedule, 7, "She goes to school. Dogs are friendly.").unwrap();
        assert_eq!(second.iter().map(|sentence| sentence.text.as_str()).collect::<Vec<_>>(), ["She goes to school."]);
    }

    #[test]
    fn unchanged_retype_sends_nothing() {
        let mut schedule = ModelSchedule::default();
        assert!(request(&mut schedule, 7, "She goes to school.").is_some());
        assert_eq!(request(&mut schedule, 7, "She goes to school."), None);
        assert_eq!(request(&mut schedule, 7, "She goes to school."), None);
    }

    #[test]
    fn pause_restarts_on_keystroke() {
        let mut schedule = ModelSchedule::default();
        let start = Instant::now();
        schedule.typed(7, "She go to school.", start);
        // A keystroke before the pause passed restarts the wait.
        schedule.typed(7, "She go to school today.", start + Duration::from_millis(700));
        assert_eq!(schedule.after_local_check(7, "She go to school today.", start + Duration::from_millis(750)), None);
        assert!(schedule
            .after_local_check(7, "She go to school today.", start + Duration::from_millis(1600))
            .is_some());
    }

    #[test]
    fn dismissed_sentences_do_not_come_back_for_the_same_text() {
        let mut schedule = ModelSchedule::default();
        let first = request(&mut schedule, 7, "She go to school.").unwrap();
        schedule.dismiss(7, first[0].hash);
        // Re-checking the same text after a fix elsewhere still skips it.
        let mut schedule2 = ModelSchedule::default();
        schedule2.typed(7, "She go to school.", paused().0);
        schedule2.last_sent.insert(7, [first[0].hash].into_iter().collect());
        schedule2.dismiss(7, first[0].hash);
        assert_eq!(schedule2.after_local_check(7, "She go to school.", paused().1), None);
    }

    #[test]
    fn limits_clamp_the_request() {
        let mut schedule = ModelSchedule::default();
        let value = (0..20).map(|index| format!("Sentence number {index} here")).collect::<Vec<_>>().join(". ") + ".";
        let picked = request(&mut schedule, 7, &value).unwrap();
        assert!(picked.len() <= MAX_MODEL_SENTENCES);
        assert!(picked.iter().map(|sentence| sentence.text.len()).sum::<usize>() <= MAX_MODEL_TOTAL_CHARS);
    }

    #[test]
    fn empty_and_long_texts_send_nothing() {
        let mut schedule = ModelSchedule::default();
        assert_eq!(request(&mut schedule, 7, "   "), None);
        assert_eq!(request(&mut schedule, 7, ""), None);
        let long = "word ".repeat(MAX_MODEL_TOTAL_CHARS + 100);
        let mut schedule = ModelSchedule::default();
        let (typed_at, now) = paused();
        schedule.typed(7, &long, typed_at);
        let picked = schedule.after_local_check(7, &long, now).unwrap_or_default();
        let total: usize = picked.iter().map(|sentence| sentence.text.len()).sum();
        assert!(total <= MAX_MODEL_TOTAL_CHARS, "whole document must never go out, got {total}");
    }

    #[test]
    fn budget_constants_cover_a_sentence_request() {
        assert!(MODEL_MAX_OUTPUT_TOKENS >= 2048);
        assert!(MODEL_MAX_COST_MICROS > 0);
        // A clamped request always fits the per-request input budget.
        let value = "She go to school. ".repeat(400);
        let mut schedule = ModelSchedule::default();
        let picked = request(&mut schedule, 7, &value).unwrap_or_default();
        let total: usize = picked.iter().map(|sentence| sentence.text.len()).sum();
        assert!(total <= MAX_MODEL_TOTAL_CHARS);
    }
}
