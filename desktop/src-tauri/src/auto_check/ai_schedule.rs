//! Which changed sentences go to the model after a typing pause.
//!
//! Mirrors the extension (`extension/content/writing-controller.js`):
//! local checking runs after a short pause (`LOCAL_PAUSE_MS`), while the
//! model only sees sentences after a longer pause (`DETECT_PAUSE_MS`) and
//! never the whole document: at most `MAX_MODEL_SENTENCES` sentences and
//! `MAX_MODEL_TOTAL_CHARS` characters in total. Only sentences that changed
//! since the last model request are sent, keyed by the normalized sentence
//! text so an unchanged sentence is never sent twice in one app session, no
//! matter which field, offset or window it appears in, and a dismissed
//! suggestion never comes back for identical text.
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
/// Fixed writing context of the model answer. The desktop writing role is
/// English-only today, so there is no learner language setting; a change to
/// the model, prompt or language bumps this version and with it the cache
/// identity. Successful writing-model and provider-key writes invalidate the
/// whole session cache directly.
pub const MODEL_CONTEXT_VERSION: u64 = 1;

/// What a focus or typing observation means for the model pause.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusPause {
    /// Arm (or restart) the pause for the current field text.
    Arm,
    /// Drop the pause for this field; there is nothing to check.
    Detach,
    /// Same field and same text: keep whatever pause is already there.
    Keep,
}

/// Pure policy for the model pause on a focus, keystroke or restore. Empty,
/// blank-only and over-limit text never arms; changed text in the same field
/// and any checkable new field do; a refocus on the same text does not. The
/// cache, dismissals and in-flight requests decide separately whether an
/// armed pause actually sends anything, so a restore never re-sends a
/// sentence whose answer is already in session memory.
pub fn focus_pause(same_field: bool, text_changed: bool, value: &str, max_chars: usize) -> FocusPause {
    let checkable = !value.trim().is_empty() && value.chars().count() <= max_chars;
    if !checkable {
        FocusPause::Detach
    } else if !same_field || text_changed {
        FocusPause::Arm
    } else {
        FocusPause::Keep
    }
}

/// Pure policy for an expired model wait. The local debounce (350ms)
/// always fires before the model pause (800ms) and marks the checked text at
/// dispatch, so an expired pause with no current checked text and no local
/// debounce armed can never send: disarm it instead of spinning the loop.
pub fn disarm_expired_model_wait(has_current: bool, local_due: bool) -> bool {
    !has_current && !local_due
}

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

/// One model fix relative to its sentence: offsets are UTF-16 units from the
/// sentence start, so the hunk rebases onto any text that still contains the
/// same sentence (for example after an edit elsewhere in the field).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedHunk {
    pub start: usize,
    pub end: usize,
    pub original: String,
    pub replacement: String,
    pub reason: String,
    pub category: String,
    pub meaning_change: bool,
}

impl CachedHunk {
    /// The hunk as a suggestion over the full text, rebased onto the
    /// sentence at `base` (UTF-16 units). `None` when the sentence no longer
    /// contains the original at that spot.
    pub fn suggestion_at(
        &self,
        sentence: &str,
        base: usize,
        id: &str,
        source: &str,
    ) -> Option<crate::api::Suggestion> {
        let units: Vec<u16> = sentence.encode_utf16().collect();
        if self.end > units.len() || self.start > self.end {
            return None;
        }
        let original = String::from_utf16_lossy(&units[self.start..self.end]);
        if original != self.original {
            return None;
        }
        let category = match self.category.as_str() {
            "style" => crate::api::SuggestionCategory::Style,
            "expression" => crate::api::SuggestionCategory::Expression,
            _ => crate::api::SuggestionCategory::Error,
        };
        Some(crate::api::Suggestion {
            id: id.into(),
            source: source.into(),
            category,
            start: base + self.start,
            end: base + self.end,
            original: self.original.clone(),
            replacement: self.replacement.clone(),
            reason: self.reason.clone(),
            meaning_change: self.meaning_change,
            meaning: None,
            ipa: None,
        })
    }
}

/// One cached model answer per sentence text: success (possibly empty) or a
/// soft failure. Keyed by the exact normalized, trimmed sentence text plus
/// the fixed writing context, so the same sentence is reused across fields,
/// offsets and windows and never sent twice in one app session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CachedAnswer {
    /// The model answered: per-sentence hunks, rebased onto any text that
    /// still holds the sentence (may be empty when the sentence is clean).
    Ready(Vec<CachedHunk>),
    /// No model configured, no key, or a model error: keep the local fix,
    /// no technical wording. An unchanged sentence is not retried
    /// automatically; a settings change or an app restart allows it.
    Unavailable,
}

/// Session-memory per-sentence content cache shared by the automatic path
/// and the compact/AI path. Each sentence is already bounded by
/// [`MAX_MODEL_SENTENCE_CHARS`], so the cache has no eviction: evicting an
/// entry would silently re-enable the paid send the task forbids.
#[derive(Debug, Default)]
pub struct ModelCache {
    entries: HashMap<(u64, String), CachedAnswer>,
}

fn cache_key(sentence: &str) -> (u64, String) {
    (MODEL_CONTEXT_VERSION, crate::text::normalize(sentence.trim()))
}

impl ModelCache {
    /// Look up a cached answer for this exact normalized sentence text.
    pub fn get(&self, sentence: &str) -> Option<&CachedAnswer> {
        self.entries.get(&cache_key(sentence))
    }

    /// Store an answer for this sentence text for the rest of the session.
    pub fn insert(&mut self, sentence: &str, answer: CachedAnswer) {
        self.entries.insert(cache_key(sentence), answer);
    }

    /// Only an explicit context change (settings write, app restart) empties
    /// the session cache.
    pub fn clear(&mut self) {
        self.entries.clear();
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Schedules model requests for one field: remembers what the model last saw
/// and what the learner dismissed, and yields only changed sentences after
/// the pause has passed without a keystroke.
#[derive(Debug, Default)]
pub struct ModelSchedule {
    /// The one field whose typing pause is currently armed. Focus changes and
    /// clears detach it without touching the content cache.
    last_typed: Option<(u64, String, Instant)>,
    /// Bumped only by a real context change (settings write, account/model
    /// replacement); background workers fence their cache writes against it.
    generation: u64,
    /// Exact normalized sentence texts with a request on the way. Keyed by
    /// text, not field, so a sentence in flight is not sent again after a
    /// focus change or clear while its response is still running.
    in_flight: HashSet<String>,
    /// Dismissed sentence texts for the whole session, as (hash, text) so a
    /// hash collision never suppresses another sentence.
    dismissed: HashSet<(u64, String)>,
    /// Shared content cache: success, empty and failure answers alike. This
    /// is also the completed set: a cached sentence is never re-sent, so no
    /// forever-suppressed sent list and no eviction are needed.
    pub cache: ModelCache,
}

impl ModelSchedule {
    /// Empty schedule: nothing typed, nothing sent, nothing dismissed.
    pub fn new() -> Self {
        Self::default()
    }

    /// True while a model answer for this field's text may still arrive:
    /// its pause is armed, or one of its sentences is on the way. Drives the
    /// quiet Checking state on local-only rows. A response that survives a
    /// focus change is matched by sentence text, not by the old field token.
    pub fn pending_for(&self, token: u64, value: &str) -> bool {
        if self.last_typed.as_ref().is_some_and(|(current, _, _)| *current == token) {
            return true;
        }
        let text = crate::text::normalize(value);
        split_sentences(&text).iter().any(|sentence| {
            self.in_flight.contains(&crate::text::normalize(&sentence.text))
        })
    }

    /// The field's value changed to `value`; restarts the model pause. A
    /// cached answer, including an unavailable one, is kept: unchanged text
    /// is not retried until a settings change or an app restart.
    pub fn typed(&mut self, token: u64, value: &str, now: Instant) {
        self.last_typed = Some((token, value.to_owned(), now));
    }

    /// Detach the pause when focus leaves, the field is cleared, or the text
    /// is no longer checkable. Cached answers, dismissals and requests
    /// already on the way stay: they belong to the app session, not the
    /// field.
    pub fn detach(&mut self, token: u64) {
        if self.last_typed.as_ref().is_some_and(|(current, _, _)| *current == token) {
            self.last_typed = None;
        }
    }

    /// The request for these sentences left: Checking covers them until the
    /// answer (or the error) lands, whichever field shows the text next.
    pub fn mark_in_flight(&mut self, sentences: &[Sentence]) {
        self.in_flight
            .extend(sentences.iter().map(|sentence| crate::text::normalize(&sentence.text)));
    }

    /// The answer (or error) landed, or the request will never be sent:
    /// these exact sentence texts are no longer in flight.
    pub fn mark_landed(&mut self, sentences: &[String]) {
        for sentence in sentences {
            self.in_flight.remove(&crate::text::normalize(sentence));
        }
    }

    /// Called under the same lock as the generation check: a worker from
    /// before a context change cannot repopulate the cache or clear a newer
    /// request's flight.
    pub fn finish(&mut self, generation: u64, sentence: &str, answer: CachedAnswer) -> bool {
        if generation != self.generation {
            return false;
        }
        self.cache.insert(sentence, answer);
        self.mark_landed(&[sentence.to_owned()]);
        true
    }

    /// A batch can finish after another sentence was edited. Resume only
    /// unsent work, preserving an existing typing pause.
    pub fn resume_pending(&mut self, token: u64, value: &str, now: Instant) {
        if self.last_typed.is_some() || self.pending_for(token, value) {
            return;
        }
        let missing = split_sentences(value).iter().any(|sentence| {
            let key = crate::text::normalize(&sentence.text);
            key.encode_utf16().count() <= MAX_MODEL_SENTENCE_CHARS
                && !self.is_dismissed(&key)
                && self.cache.get(&key).is_none()
                && !self.in_flight.contains(&key)
        });
        if missing {
            self.last_typed = Some((token, value.to_owned(), now));
        }
    }

    /// The trimmed sentence text containing the UTF-16 offset `start` in
    /// `value`, if any. Lets text-keyed dismissals apply to suggestions that
    /// carry no sentence pointer (their ids differ per source).
    pub fn sentence_text_at(value: &str, start: usize) -> Option<String> {
        let value = crate::text::normalize(value);
        for sentence in split_sentences(&value) {
            let base = value[..sentence.start].encode_utf16().count();
            let len = sentence.text.encode_utf16().count();
            if start >= base && start < base + len {
                return Some(sentence.text.clone());
            }
        }
        None
    }

    /// Whether this exact sentence text was dismissed in this app session.
    pub fn is_dismissed(&self, sentence: &str) -> bool {
        let text = crate::text::normalize(sentence.trim());
        let key = (sentence_hash(&text), text);
        self.dismissed.contains(&key)
    }

    /// Drops suggestions whose sentence was dismissed. A dismissal during an
    /// in-flight request must survive the landing: the model answer carries
    /// new ids, so only the sentence text suppresses it. The HTTP may still
    /// complete and cache; it is just never drawn.
    pub fn filter_dismissed(
        &self,
        value: &str,
        suggestions: Vec<crate::api::Suggestion>,
    ) -> Vec<crate::api::Suggestion> {
        suggestions
            .into_iter()
            .filter(|suggestion| {
                Self::sentence_text_at(value, suggestion.start)
                    .is_none_or(|text| !self.is_dismissed(&text))
            })
            .collect()
    }

    /// The learner dismissed the suggestion for this exact sentence text: it
    /// is not sent or drawn again for the rest of the session, even after the
    /// field is cleared and restored. Keyed by (hash, full text) so a hash
    /// collision with another sentence never suppresses it.
    pub fn dismiss_sentence(&mut self, sentence: &str) {
        let sentence = crate::text::normalize(sentence.trim());
        self.dismissed.insert((sentence_hash(&sentence), sentence));
    }

    /// A transient privacy gate, focus loss or clear: erase the pending pause
    /// and prevent it from dispatching, but keep answers and dismissals in
    /// private session memory. In-flight responses may still cache.
    pub fn suspend(&mut self) {
        self.last_typed = None;
    }

    /// A real context change (writing model/provider settings, account or
    /// engine replacement): empty the session cache and dismissals, and bump
    /// the generation so responses from before the change never land.
    pub fn invalidate(&mut self) {
        self.last_typed = None;
        self.in_flight.clear();
        self.dismissed.clear();
        self.cache.clear();
        self.generation = self.generation.wrapping_add(1);
    }

    /// Defensive disarm for an expired pause whose field is no longer the
    /// current checked text. Keeps the event loop from waking forever on a
    /// deadline that can no longer send anything.
    pub fn expire(&mut self, now: Instant) {
        if self.due(now) {
            self.last_typed = None;
        }
    }

    /// The current request generation: dispatch captures it and drops cache
    /// writes (and answers) from an older one.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// When the model pause fires for the last typed value, if anything is
    /// still pending. Feeds the event loop's `next_deadline`, so a model
    /// request no longer waits for a second local answer.
    pub fn due_at(&self) -> Option<Instant> {
        self.last_typed.as_ref().map(|(_, _, at)| *at + MODEL_PAUSE)
    }

    /// True once the model pause has passed with nothing newer.
    pub fn due(&self, now: Instant) -> bool {
        self.due_at().is_some_and(|at| now >= at)
    }

    /// Called after the local check for `value` answered. Returns the
    /// changed sentences to proofread when the model pause has passed since
    /// the last keystroke, or `None` when nothing new is due. Always consumes
    /// the pause when it fired, even when everything is already cached or
    /// dismissed: otherwise the event loop would spin on an expired deadline
    /// with a privacy check on every turn.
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
        // The pause fired: disarm it first, whatever follows.
        self.last_typed = None;
        let mut picked = Vec::new();
        let mut picked_texts = HashSet::new();
        let mut chars = 0usize;
        for sentence in split_sentences(value) {
            let key = crate::text::normalize(&sentence.text);
            if self.is_dismissed(&key) {
                continue;
            }
            // One batch never sends the same sentence text twice: the first
            // position is proofread, the cache maps the result at both.
            if !picked_texts.insert(key.clone()) {
                continue;
            }
            // A cached answer (success, empty or failure) is reused, never
            // re-sent: the automatic path and the compact/AI path share it.
            // A request already on its way is not sent twice either.
            if self.cache.get(&sentence.text).is_some()
                || self.in_flight.contains(&key)
            {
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
        self.mark_in_flight(&picked);
        Some(picked)
    }

    /// Cached model hunks rebased onto `value`: the same suggestions the
    /// model gave, applied after a local recheck without re-sending. Empty
    /// when nothing is cached (or the sentence text moved on). Dismissed
    /// sentences never come back through the cache either.
    pub fn cached_suggestions(&self, value: &str) -> Vec<crate::api::Suggestion> {
        let value = crate::text::normalize(value);
        let mut out = Vec::new();
        for sentence in split_sentences(&value) {
            if self.is_dismissed(&sentence.text) {
                continue;
            }
            let Some(CachedAnswer::Ready(hunks)) = self.cache.get(&sentence.text) else {
                continue;
            };
            let base = value[..sentence.start].encode_utf16().count();
            for (nth, hunk) in hunks.iter().enumerate() {
                // Same source as the panel path (`check.rs`): the compact/AI
                // tab counts these as AI suggestions.
                if let Some(suggestion) =
                    hunk.suggestion_at(&sentence.text, base, &format!("ai-{}-{nth}", sentence.start), "ai")
                {
                    out.push(suggestion);
                }
            }
        }
        out.sort_by_key(|suggestion| (suggestion.start, suggestion.end));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auto_check::MAX_CHARS;

    const SENTENCE_FIXTURE: &str = include_str!("../../../../tests/fixtures/sentence-proofread-response.json");

    fn paused() -> (Instant, Instant) {
        let typed_at = Instant::now() - MODEL_PAUSE - Duration::from_millis(10);
        (typed_at, Instant::now())
    }

    fn request(schedule: &mut ModelSchedule, token: u64, value: &str) -> Option<Vec<Sentence>> {
        let (typed_at, now) = paused();
        schedule.typed(token, value, typed_at);
        schedule.after_local_check(token, value, now)
    }

    fn fixture() -> serde_json::Value {
        serde_json::from_str(SENTENCE_FIXTURE).expect("fixture parses")
    }

    fn fixture_text() -> String {
        fixture()["text"].as_str().expect("fixture text").to_owned()
    }

    fn fixture_hunks(sentence: &str) -> Vec<CachedHunk> {
        let fixture = fixture();
        let text = fixture["text"].as_str().expect("fixture text");
        let entry = fixture["sentences"]
            .as_array()
            .expect("fixture sentences")
            .iter()
            .find(|entry| entry["sentence"].as_str() == Some(sentence))
            .expect("fixture sentence");
        let base = entry["start"].as_u64().expect("sentence start") as usize;
        let units: Vec<u16> = text.encode_utf16().collect();
        entry["model"]
            .as_array()
            .expect("model hunks")
            .iter()
            .map(|hunk| {
                // Fixture offsets are whole-field; the cache stores them
                // relative to the sentence, or the rebased lookup would read
                // the wrong slice and silently drop sentences 2 and 3.
                let start = hunk["start"].as_u64().expect("hunk start") as usize - base;
                let end = hunk["end"].as_u64().expect("hunk end") as usize - base;
                let original = hunk["original"].as_str().expect("hunk original");
                assert_eq!(
                    String::from_utf16_lossy(&sentence.encode_utf16().collect::<Vec<_>>()[start..end]),
                    original,
                    "recorded hunk slices its original out of its own sentence"
                );
                assert_eq!(
                    String::from_utf16_lossy(&units[base + start..base + end]),
                    original,
                    "recorded hunk slices the same original out of the fixture text"
                );
                CachedHunk {
                    start,
                    end,
                    original: original.into(),
                    replacement: hunk["replacement"].as_str().expect("hunk replacement").into(),
                    reason: hunk["reason"].as_str().unwrap_or("").into(),
                    category: hunk["category"].as_str().unwrap_or("error").into(),
                    meaning_change: hunk["meaningChange"].as_bool().unwrap_or(false),
                }
            })
            .collect()
    }

    /// Sends and lands recorded answers, counting one paid model call per
    /// sentence exactly as the runtime dispatcher does.
    fn check(schedule: &mut ModelSchedule, token: u64, value: &str, calls: &mut usize) -> usize {
        let Some(picked) = request(schedule, token, value) else { return 0 };
        let generation = schedule.generation();
        for sentence in &picked {
            *calls += 1;
            assert!(schedule.finish(generation, &sentence.text, CachedAnswer::Ready(fixture_hunks(&sentence.text))));
        }
        picked.len()
    }

    #[test]
    fn one_model_call_per_unchanged_sentence_across_focus_clear_and_windows() {
        let text = fixture_text();
        let mut schedule = ModelSchedule::default();
        let mut calls = 0;
        assert_eq!(check(&mut schedule, 7, &text, &mut calls), 3);
        assert_eq!(calls, 3, "the three fixture sentences go out once");
        assert_cached_five(&schedule, &text);

        // Each scenario below simulates the schedule lifecycle (typed /
        // detach / suspend only): no native window is opened here. Each stage
        // asserts the paid-call counter stays at 3 and all five recorded
        // cached hunks still apply with valid originals.
        // 1. Trailing space: the sentence texts do not change.
        assert_eq!(check(&mut schedule, 7, &format!("{text} "), &mut calls), 0);
        assert_eq!(calls, 3, "trailing space sends nothing");
        assert_cached_five(&schedule, &text);
        // 2. Trailing newline: the sentence texts do not change.
        assert_eq!(check(&mut schedule, 7, &format!("{text}\n"), &mut calls), 0);
        assert_eq!(calls, 3, "trailing newline sends nothing");
        assert_cached_five(&schedule, &text);
        // 3. Click/refocus on the same token: same field, same text.
        assert_eq!(check(&mut schedule, 7, &text, &mut calls), 0);
        assert_eq!(calls, 3, "refocus on the same text sends nothing");
        assert_cached_five(&schedule, &text);
        // 4. Compact window open + close: no keystroke, no schedule change.
        assert_eq!(check(&mut schedule, 7, &text, &mut calls), 0);
        assert_eq!(calls, 3, "compact open/close sends nothing");
        assert_cached_five(&schedule, &text);
        // 5. Card open + close: no keystroke, no schedule change.
        assert_eq!(check(&mut schedule, 7, &text, &mut calls), 0);
        assert_eq!(calls, 3, "card open/close sends nothing");
        assert_cached_five(&schedule, &text);
        // 6. App switch away and back: focus returns as a new field token.
        schedule.detach(7);
        assert_eq!(check(&mut schedule, 8, &text, &mut calls), 0);
        assert_eq!(calls, 3, "return from another app sends nothing");
        assert_cached_five(&schedule, &text);
        // 7. Select-all + paste of the same text: identical sentences.
        assert_eq!(check(&mut schedule, 8, &text, &mut calls), 0);
        assert_eq!(calls, 3, "pasting the same text sends nothing");
        assert_cached_five(&schedule, &text);
        // 8. Clear, then paste the same text back.
        schedule.detach(8);
        schedule.typed(9, "", Instant::now());
        assert_eq!(check(&mut schedule, 9, &text, &mut calls), 0);
        assert_eq!(calls, 3, "clear + paste of the same text sends nothing");
        assert_cached_five(&schedule, &text);
        // 9. Undo back to the same text.
        assert_eq!(check(&mut schedule, 9, &text, &mut calls), 0);
        assert_eq!(calls, 3, "undo to the same text sends nothing");
        assert_cached_five(&schedule, &text);
        assert_eq!(calls, 3, "an unchanged sentence is never sent twice in one app session");
    }

    /// All five recorded model hunks apply to the fixture text with valid
    /// originals: the session cache never silently drops a sentence.
    fn assert_cached_five(schedule: &ModelSchedule, text: &str) {
        let cached = schedule.cached_suggestions(text);
        assert_eq!(cached.len(), 5, "all five recorded model hunks apply");
        let units: Vec<u16> = crate::text::normalize(text).encode_utf16().collect();
        for suggestion in &cached {
            assert_eq!(
                String::from_utf16_lossy(&units[suggestion.start..suggestion.end]),
                suggestion.original,
                "a cached fix reads its own original"
            );
        }
    }

    fn one_word_edit_sends_only_the_changed_sentence_and_undo_adds_nothing() {
        let text = fixture_text();
        let edited = text.replacen("many", "some", 1);
        let mut schedule = ModelSchedule::default();
        let mut calls = 0;
        assert_eq!(check(&mut schedule, 7, &text, &mut calls), 3);
        // The edited sentence's new text and its deterministic recorded
        // answer: one sentence-relative hunk over the new text.
        let changed = "Their is some reasons why we should of left earlier.";
        let (typed_at, now) = paused();
        schedule.typed(7, &edited, typed_at);
        let edited_pick = schedule.after_local_check(7, &edited, now).expect("the edited sentence goes out");
        assert_eq!(
            edited_pick.iter().map(|sentence| sentence.text.as_str()).collect::<Vec<_>>(),
            [changed],
            "only the edited sentence goes out"
        );
        calls += 1;
        let hunks = fixture_hunks("Their is many reasons why we should of left earlier.");
        for hunk in &hunks {
            assert_eq!(&changed[hunk.start..hunk.end], hunk.original);
        }
        let generation = schedule.generation();
        assert!(schedule.finish(generation, changed, CachedAnswer::Ready(hunks)));
        assert_eq!(check(&mut schedule, 7, &text, &mut calls), 0, "undo back to known text sends nothing");
        assert_eq!(calls, 4, "three plus the one changed sentence");
    }

    #[test]
    fn dismissed_sentence_stays_hidden_after_clear_restore_and_model_landing() {
        let text = fixture_text();
        let dismissed = "She go to work yesterday and buyed a apple.";
        let mut schedule = ModelSchedule::default();
        let picked = request(&mut schedule, 7, &text).expect("first send");
        // The learner dismisses while the request is still in flight.
        schedule.dismiss_sentence(dismissed);
        let generation = schedule.generation();
        for sentence in &picked {
            assert!(schedule.finish(generation, &sentence.text, CachedAnswer::Ready(fixture_hunks(&sentence.text))));
        }
        // The answer landed, the field was cleared and the same text pasted.
        schedule.detach(7);
        schedule.suspend();
        assert!(schedule.is_dismissed(dismissed));
        let cached = schedule.cached_suggestions(&text);
        assert!(
            !cached.iter().any(|suggestion| suggestion.start < 43),
            "the dismissed sentence never comes back from the cache"
        );
        let mut no_calls = 0;
        assert_eq!(check(&mut schedule, 9, &text, &mut no_calls), 0, "dismissal keeps the sentence out of the request");
    }

    #[test]
    fn in_flight_sentences_survive_focus_and_clear_but_not_a_settings_change() {
        let text = fixture_text();
        let mut schedule = ModelSchedule::default();
        let picked = request(&mut schedule, 7, &text).expect("first send");
        assert_eq!(picked.len(), 3);
        let generation = schedule.generation();
        // Focus/clear detach the pause, never the running responses.
        schedule.detach(7);
        schedule.suspend();
        assert!(schedule.pending_for(8, &text), "the same text is still being checked in the new field");
        assert!(schedule.finish(generation, &picked[0].text, CachedAnswer::Ready(Vec::new())));
        assert!(schedule.cache.get(&picked[0].text).is_some(), "a detached response still caches");
        // A writing model or provider-key write is a context change.
        schedule.invalidate();
        assert!(schedule.cache.get(&picked[0].text).is_none());
        assert!(!schedule.finish(generation, &picked[1].text, CachedAnswer::Unavailable));
        assert!(schedule.cached_suggestions(&text).is_empty());
        // The same text may be checked again in the new context.
        let mut calls = 0;
        assert_eq!(check(&mut schedule, 7, &text, &mut calls), 3);
    }

    #[test]
    fn focus_pause_covers_empty_blank_long_new_same_and_restore() {
        let text = "She go to school.";
        assert_eq!(focus_pause(true, true, "", MAX_CHARS), FocusPause::Detach);
        assert_eq!(focus_pause(false, false, "   \n\t", MAX_CHARS), FocusPause::Detach);
        let long = "a".repeat(MAX_CHARS + 1);
        assert_eq!(focus_pause(false, false, &long, MAX_CHARS), FocusPause::Detach);
        assert_eq!(focus_pause(false, false, text, MAX_CHARS), FocusPause::Arm, "new field");
        assert_eq!(focus_pause(true, true, text, MAX_CHARS), FocusPause::Arm, "changed text");
        assert_eq!(focus_pause(true, false, text, MAX_CHARS), FocusPause::Keep, "same text refocus");
        assert_eq!(focus_pause(false, false, text, MAX_CHARS), FocusPause::Arm, "restore after clear");
    }

    #[test]
    fn expired_model_waits_disarm_without_current_text_or_local_debounce() {
        assert!(disarm_expired_model_wait(false, false), "nothing current, nothing coming");
        assert!(!disarm_expired_model_wait(true, false), "a current checked text may still send");
        assert!(!disarm_expired_model_wait(false, true), "an armed local check answers first");
        assert!(!disarm_expired_model_wait(true, true));
    }

    #[test]
    fn an_expired_pause_without_a_current_field_is_disarmed() {
        let mut schedule = ModelSchedule::default();
        let start = Instant::now();
        schedule.typed(7, "She go to school.", start);
        schedule.expire(start + MODEL_PAUSE - Duration::from_millis(1));
        assert!(schedule.due_at().is_some(), "not due yet, keep it");
        schedule.expire(start + MODEL_PAUSE);
        assert_eq!(schedule.due_at(), None, "no event-loop spin on a dead deadline");
    }

    #[test]
    fn an_interrupted_batch_releases_its_unsent_tail_and_resumes_exactly_once() {
        let text = fixture_text();
        let mut schedule = ModelSchedule::default();
        let mut calls = 0;
        let picked = request(&mut schedule, 7, &text).expect("first send");
        assert_eq!(picked.len(), 3);
        let generation = schedule.generation();
        let sent = picked[..1].to_vec();
        schedule.mark_landed(&picked[1..].iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>());
        for sentence in &sent {
            calls += 1;
            assert!(schedule.finish(generation, &sentence.text, CachedAnswer::Ready(fixture_hunks(&sentence.text))));
        }
        schedule.resume_pending(8, &text, Instant::now());
        let rest = request(&mut schedule, 8, &text).expect("the new field resumes the tail");
        assert_eq!(rest.len(), 2);
        for sentence in &rest {
            calls += 1;
            assert!(schedule.finish(generation, &sentence.text, CachedAnswer::Ready(fixture_hunks(&sentence.text))));
        }
        assert_eq!(calls, 3, "one paid call per sentence, same generation");
        assert_eq!(request(&mut schedule, 7, &text), None);
    }

    #[test]
    fn context_changes_bump_the_generation_that_guards_cache_writes() {
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let picked = request(&mut schedule, 7, "She go to school.").unwrap();
        schedule.invalidate();
        assert!(!schedule.finish(generation, &picked[0].text, CachedAnswer::Ready(Vec::new())));
        assert!(schedule.cache.get(&picked[0].text).is_none());
    }

    #[test]
    fn one_landing_keeps_other_sentences_checking_and_errors_do_not_retry_themselves() {
        let text = "She go. He go.";
        let mut schedule = ModelSchedule::default();
        let picked = request(&mut schedule, 7, text).unwrap();
        let generation = schedule.generation();
        assert!(schedule.finish(generation, &picked[0].text, CachedAnswer::Unavailable));
        assert!(schedule.pending_for(7, text), "the other sentence is still in flight");
        schedule.resume_pending(7, text, Instant::now());
        assert_eq!(schedule.due_at(), None, "no new queue while the batch is running");
        assert!(schedule.finish(generation, &picked[1].text, CachedAnswer::Ready(Vec::new())));
        schedule.resume_pending(7, text, Instant::now());
        assert!(!schedule.pending_for(7, text), "failure is cached without a retry loop");
    }

    #[test]
    fn resumed_work_preserves_a_newer_typing_pause() {
        let mut schedule = ModelSchedule::default();
        let now = Instant::now();
        schedule.resume_pending(7, "She go.", now);
        assert_eq!(schedule.due_at(), Some(now + MODEL_PAUSE));
        schedule.resume_pending(7, "She go.", now + Duration::from_millis(500));
        assert_eq!(schedule.due_at(), Some(now + MODEL_PAUSE));
    }

    #[test]
    fn cached_ranges_use_normalized_utf16_after_an_edit_elsewhere() {
        let mut schedule = ModelSchedule::default();
        let decomposed = "e\u{301} She go.";
        let composed = "\u{e9} She go.";
        schedule.cache.insert(decomposed, CachedAnswer::Ready(vec![CachedHunk {
            start: 6, end: 8, original: "go".into(), replacement: "went".into(),
            reason: "Past tense.".into(), category: "error".into(), meaning_change: false,
        }]));
        assert!(schedule.cache.get(composed).is_some(), "canonical text shares the cache");
        let raw = format!("Done. {decomposed}");
        let suggestions = schedule.cached_suggestions(&raw);
        assert_eq!(suggestions.len(), 1);
        let normalized = crate::text::normalize(&raw);
        let units = normalized.encode_utf16().collect::<Vec<_>>();
        let suggestion = &suggestions[0];
        assert_eq!(String::from_utf16_lossy(&units[suggestion.start..suggestion.end]), "go");
        assert_eq!(suggestion.replacement, "went");
    }

    #[test]
    fn only_changed_sentences_are_sent() {
        let first_text = "She go to school. Dogs are friendly.";
        let second_text = "She goes to school. Dogs are friendly.";
        let mut schedule = ModelSchedule::default();
        let first = request(&mut schedule, 7, first_text).unwrap();
        assert_eq!(first.len(), 2);
        // Same text again: the request is still on its way, never re-sent.
        assert_eq!(request(&mut schedule, 7, first_text), None);
        let generation = schedule.generation();
        for sentence in &first {
            schedule.finish(generation, &sentence.text, CachedAnswer::Ready(Vec::new()));
        }
        // One sentence edited: only that sentence goes out.
        let second = request(&mut schedule, 8, second_text).unwrap();
        assert_eq!(second.iter().map(|sentence| sentence.text.as_str()).collect::<Vec<_>>(), ["She goes to school."]);
    }

    #[test]
    fn unchanged_retype_sends_nothing() {
        let mut schedule = ModelSchedule::default();
        let picked = request(&mut schedule, 7, "She goes to school.").expect("first send");
        schedule.finish(schedule.generation(), &picked[0].text, CachedAnswer::Ready(Vec::new()));
        assert_eq!(request(&mut schedule, 7, "She goes to school."), None);
        assert_eq!(request(&mut schedule, 8, "She goes to school."), None);
    }

    #[test]
    fn checking_covers_the_pause_and_the_http_flight() {
        let mut schedule = ModelSchedule::default();
        assert!(!schedule.pending_for(7, "She go to school."), "nothing typed, nothing pending");
        let start = Instant::now();
        schedule.typed(7, "She go to school.", start);
        assert!(schedule.pending_for(7, "She go to school."), "the pause is pending");
        assert!(!schedule.pending_for(8, ""), "another field is not pending");
        let picked = schedule
            .after_local_check(7, "She go to school.", start + MODEL_PAUSE)
            .expect("pause fired");
        assert!(schedule.pending_for(7, "She go to school."), "the flight keeps Checking until it lands");
        schedule.mark_landed(&picked.iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>());
        schedule.cache.insert("She go to school.", CachedAnswer::Ready(Vec::new()));
        assert!(!schedule.pending_for(7, "She go to school."), "a landed answer ends Checking");
    }

    #[test]
    fn an_empty_pick_still_disarms_the_deadline() {
        let mut schedule = ModelSchedule::default();
        schedule.cache.insert("She go to school.", CachedAnswer::Ready(Vec::new()));
        let (typed_at, now) = paused();
        schedule.typed(7, "She go to school.", typed_at);
        assert_eq!(schedule.after_local_check(7, "She go to school.", now), None);
        assert_eq!(schedule.due_at(), None, "no expired deadline, no event-loop spin");
    }

    #[test]
    fn pause_restarts_on_keystroke() {
        let mut schedule = ModelSchedule::default();
        let start = Instant::now();
        schedule.typed(7, "She go to school.", start);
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
        schedule.dismiss_sentence(&first[0].text);
        schedule.finish(schedule.generation(), &first[0].text, CachedAnswer::Ready(Vec::new()));
        let (typed_at, now) = paused();
        schedule.typed(7, "She go to school.", typed_at);
        assert_eq!(schedule.after_local_check(7, "She go to school.", now), None);
        schedule.detach(7);
        schedule.typed(8, "She go to school.", typed_at);
        assert_eq!(schedule.after_local_check(8, "She go to school.", now), None);
    }

    #[test]
    fn the_model_pause_has_a_real_deadline_for_the_event_loop() {
        let mut schedule = ModelSchedule::default();
        assert_eq!(schedule.due_at(), None, "nothing typed, nothing due");
        let start = Instant::now();
        schedule.typed(7, "She go to school.", start);
        assert_eq!(schedule.due_at(), Some(start + MODEL_PAUSE));
        assert!(!schedule.due(start + MODEL_PAUSE - Duration::from_millis(1)));
        assert!(schedule.due(start + MODEL_PAUSE));
        let _ = schedule.after_local_check(7, "She go to school.", start + MODEL_PAUSE);
        assert_eq!(schedule.due_at(), None, "the pause is consumed");
    }

    #[test]
    fn sentence_identity_keys_on_text_not_hash_only() {
        let mut schedule = ModelSchedule::default();
        schedule.dismiss_sentence("She go to school.");
        let (typed_at, now) = paused();
        schedule.typed(7, "She go to school!", typed_at);
        assert!(
            schedule.after_local_check(7, "She go to school!", now).is_some(),
            "different text is still sent"
        );
    }

    #[test]
    fn cached_answers_are_reused_across_fields_and_never_evicted() {
        let mut cache = ModelCache::default();
        cache.insert("She go.", CachedAnswer::Ready(Vec::new()));
        assert_eq!(cache.get("She go."), Some(&CachedAnswer::Ready(Vec::new())));
        assert_eq!(cache.get("  She go.  "), Some(&CachedAnswer::Ready(Vec::new())), "trimmed text is the key");
        assert_eq!(cache.get("She goes."), None, "full text keys the cache");
        for index in 0..2000 {
            cache.insert(&format!("Sentence {index}."), CachedAnswer::Unavailable);
        }
        assert_eq!(cache.get("She go."), Some(&CachedAnswer::Ready(Vec::new())), "session memory has no eviction");
    }

    #[test]
    fn a_cached_failure_is_not_retried_until_the_context_changes() {
        let mut schedule = ModelSchedule::default();
        schedule.cache.insert("She go to school.", CachedAnswer::Unavailable);
        assert_eq!(request(&mut schedule, 7, "She go to school."), None);
        schedule.detach(7);
        assert_eq!(request(&mut schedule, 8, "She go to school."), None, "a refocus is not a retry");
        schedule.invalidate();
        assert!(request(&mut schedule, 8, "She go to school.").is_some(), "a settings change allows the retry");
    }

    #[test]
    fn repeated_equal_sentences_send_once_and_share_the_result() {
        let mut schedule = ModelSchedule::default();
        let value = "She go to school. She go to school.";
        let (typed_at, now) = paused();
        schedule.typed(7, value, typed_at);
        let picked = schedule.after_local_check(7, value, now).expect("pause fired");
        assert_eq!(picked.len(), 1, "identical text goes out once per batch");
        schedule.finish(schedule.generation(), &picked[0].text, CachedAnswer::Ready(vec![CachedHunk {
            start: 4,
            end: 6,
            original: "go".into(),
            replacement: "went".into(),
            reason: "Past simple.".into(),
            category: "error".into(),
            meaning_change: false,
        }]));
        let cached = schedule.cached_suggestions(value);
        assert_eq!(cached.len(), 2, "the same result maps at both positions");
        assert!(cached.iter().all(|suggestion| suggestion.replacement == "went"));
    }

    #[test]
    fn detaching_the_field_cancels_due_and_pending_but_keeps_content() {
        let mut schedule = ModelSchedule::default();
        schedule.cache.insert(
            "She go to school.",
            CachedAnswer::Ready(vec![CachedHunk {
                start: 4,
                end: 6,
                original: "go".into(),
                replacement: "went".into(),
                reason: "Past simple.".into(),
                category: "error".into(),
                meaning_change: false,
            }]),
        );
        schedule.typed(7, "She go to school.", paused().0);
        assert!(schedule.due_at().is_some());
        schedule.detach(7);
        assert_eq!(schedule.due_at(), None, "no expired deadline without a field");
        assert!(!schedule.pending_for(7, "She go to school."), "nothing pending without a field");
        assert_eq!(schedule.cached_suggestions("She go to school.").len(), 1, "content stays for the session");
    }

    fn error_hunk(original: &str, replacement: &str) -> CachedHunk {
        CachedHunk {
            start: 4,
            end: 4 + original.encode_utf16().count(),
            original: original.into(),
            replacement: replacement.into(),
            reason: "Past simple.".into(),
            category: "error".into(),
            meaning_change: false,
        }
    }

    fn model_suggestion(start: usize, original: &str, replacement: &str, id: &str) -> crate::api::Suggestion {
        crate::api::Suggestion {
            id: id.into(),
            source: "ai".into(),
            category: crate::api::SuggestionCategory::Error,
            start,
            end: start + original.encode_utf16().count(),
            original: original.into(),
            replacement: replacement.into(),
            reason: "Past simple.".into(),
            meaning_change: false,
            meaning: None,
            ipa: None,
        }
    }

    #[test]
    fn a_dismiss_during_flight_suppresses_the_model_reply() {
        let mut schedule = ModelSchedule::default();
        let value = "She go to school. Dogs are friendly.";
        let (typed_at, now) = paused();
        schedule.typed(7, value, typed_at);
        let picked = schedule.after_local_check(7, value, now).expect("sent");
        assert_eq!(picked.len(), 2);
        schedule.dismiss_sentence("She go to school.");
        schedule.finish(schedule.generation(), "She go to school.", CachedAnswer::Ready(vec![error_hunk("go", "went")]));
        schedule.finish(schedule.generation(), "Dogs are friendly.", CachedAnswer::Ready(Vec::new()));
        let cached = schedule.cached_suggestions(value);
        assert!(cached.is_empty(), "the dismissed sentence stays dismissed, the other is clean");
        let inbound = vec![model_suggestion(4, "go", "went", "ai-0-0")];
        assert!(schedule.filter_dismissed(value, inbound).is_empty(), "no resurrection with new ids");
        let edited = "Wow. She go to school. Dogs are friendly.";
        let moved = vec![model_suggestion(9, "go", "went", "ai-0-0")];
        assert!(
            schedule.filter_dismissed(edited, moved).is_empty(),
            "the dismissal follows the sentence, not its offset"
        );
        let rewritten = vec![model_suggestion(4, "goes", "went", "ai-0-0")];
        assert_eq!(
            schedule.filter_dismissed("She goes to school. Dogs are friendly.", rewritten).len(),
            1,
            "changed text is checked again"
        );
    }

    #[test]
    fn cached_hunks_rebase_onto_edited_text() {
        let mut schedule = ModelSchedule::default();
        schedule.cache.insert(
            "She go to school.",
            CachedAnswer::Ready(vec![CachedHunk {
                start: 4,
                end: 6,
                original: "go".into(),
                replacement: "went".into(),
                reason: "Past simple.".into(),
                category: "error".into(),
                meaning_change: false,
            }]),
        );
        let value = "Dogs are friendly. She go to school.";
        let suggestions = schedule.cached_suggestions(value);
        assert_eq!(suggestions.len(), 1);
        assert_eq!(suggestions[0].replacement, "went");
        let base = value.find("She go").unwrap();
        let start = base + "She ".len();
        assert_eq!((suggestions[0].start, suggestions[0].end), (start, start + 2));
        assert!(schedule.cached_suggestions("She goes to school.").is_empty());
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
    fn a_clamped_request_fits_the_per_request_input_budget() {
        let value = "She go to school. ".repeat(400);
        let mut schedule = ModelSchedule::default();
        let picked = request(&mut schedule, 7, &value).unwrap_or_default();
        let total: usize = picked.iter().map(|sentence| sentence.text.len()).sum();
        assert!(total <= MAX_MODEL_TOTAL_CHARS);
    }
}
