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

/// The authoritative budget lives server-side: the `proofread` role contract
/// already caps output at 4096 tokens and reserves cost dynamically per
/// request, so no fixed duplicate bound is kept here. (Root computed the
/// pure-engine ceiling from exact samples; see the private report.)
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
/// soft failure. Bounded, keyed by the full sentence text plus the field
/// token, so an identical hash with different text never collides. Cleared
/// on session/privacy transitions via [`ModelSchedule::clear`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CachedAnswer {
    /// The model answered: per-sentence hunks, rebased onto any text that
    /// still holds the sentence (may be empty when the sentence is clean).
    Ready(Vec<CachedHunk>),
    /// No model configured, no key, or a model error: keep the local fix,
    /// no technical wording, retried only after the next edit.
    Unavailable,
}

/// Bounded per-sentence content cache shared by the automatic path and the
/// compact/AI path, so one sentence is never sent twice.
#[derive(Debug, Default)]
pub struct ModelCache {
    entries: HashMap<(u64, String), CachedAnswer>,
    order: Vec<(u64, String)>,
}

/// Most cached sentences kept per run of gloss; old entries fall out first.
pub const MODEL_CACHE_CAP: usize = 128;

impl ModelCache {
    /// Look up a cached answer for this field token and full sentence text.
    pub fn get(&self, token: u64, sentence: &str) -> Option<&CachedAnswer> {
        self.entries.get(&(token, crate::text::normalize(sentence)))
    }

    /// Store an answer, evicting the oldest entries past the bound. Eviction
    /// re-enables sending that sentence: the cache is the completed set, so
    /// unlike a forever-suppressed sent list it degrades gracefully.
    pub fn insert(&mut self, token: u64, sentence: String, answer: CachedAnswer) {
        let key = (token, crate::text::normalize(&sentence));
        if !self.entries.contains_key(&key) {
            self.order.push(key.clone());
        }
        self.entries.insert(key, answer);
        while self.order.len() > MODEL_CACHE_CAP {
            let oldest = self.order.remove(0);
            self.entries.remove(&oldest);
        }
    }

    /// Drop the soft failures for one field: the next pause retries them,
    /// while successes stay cached.
    pub fn retry_failures(&mut self, token: u64) {
        self.order.retain(|(field, sentence)| {
            let drop_it = *field == token
                && self.entries.get(&(*field, sentence.clone())) == Some(&CachedAnswer::Unavailable);
            !drop_it
        });
        self.entries.retain(|(field, _), answer| !(*field == token && *answer == CachedAnswer::Unavailable));
    }

    /// Forget one field (focus moved away) or everything (privacy clear).
    pub fn forget_field(&mut self, token: u64) {
        self.order.retain(|(field, _)| *field != token);
        self.entries.retain(|(field, _), _| *field != token);
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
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
    last_typed: Option<(u64, String, Instant)>,
    /// Bumped by every privacy/session clear; background workers fence
    /// their cache writes and answers against it.
    generation: u64,
    /// Sentences with a request on its way: (token, sentence text). Kept
    /// until success or error lands, so Checking covers the HTTP flight, not
    /// just the pause. Fenced by the text checks where answers land.
    in_flight: HashSet<(u64, String)>,
    dismissed: HashMap<u64, HashSet<(u64, String)>>,
    /// Shared content cache: success, empty and failure answers alike. This
    /// is also the completed set: a cached sentence is never re-sent (until
    /// eviction), so no forever-suppressed sent list is needed.
    pub cache: ModelCache,
}

impl ModelSchedule {
    /// Empty schedule: nothing typed, nothing sent, nothing dismissed.
    pub fn new() -> Self {
        Self::default()
    }

    /// True while a model answer for `token` may still arrive: the pause has
    /// not fired yet, or a request is on its way. Drives the quiet Checking
    /// state on local-only rows.
    pub fn pending_for(&self, token: u64) -> bool {
        self.last_typed.as_ref().is_some_and(|(current, _, _)| *current == token)
            || self.in_flight.iter().any(|(field, _)| *field == token)
    }

    /// The field's value changed to `value`; restarts the model pause. Soft
    /// failures become retryable; successes stay cached.
    pub fn typed(&mut self, token: u64, value: &str, now: Instant) {
        self.last_typed = Some((token, value.to_owned(), now));
        self.cache.retry_failures(token);
    }

    /// The request for these sentences left: Checking covers them until the
    /// answer (or the error) lands.
    pub fn mark_in_flight(&mut self, token: u64, sentences: &[Sentence]) {
        self.in_flight
            .extend(sentences.iter().map(|sentence| (token, crate::text::normalize(&sentence.text))));
    }

    /// The answer (or error) for `token` landed: these sentences are no
    /// longer in flight.
    pub fn mark_landed(&mut self, token: u64, sentences: &[String]) {
        for sentence in sentences {
            self.in_flight.remove(&(token, crate::text::normalize(sentence)));
        }
    }

    /// Called under the same lock as the generation check: a late worker
    /// cannot repopulate a cleared cache or clear another request's flight.
    pub fn finish(&mut self, generation: u64, token: u64, sentence: &str, answer: CachedAnswer) -> bool {
        if generation != self.generation {
            return false;
        }
        self.cache.insert(token, sentence.to_owned(), answer);
        self.mark_landed(token, &[sentence.to_owned()]);
        true
    }

    /// A batch can finish after another sentence was edited. Resume only
    /// unsent work, preserving an existing typing pause and cached failures.
    pub fn resume_pending(&mut self, token: u64, value: &str, now: Instant) {
        if self.last_typed.is_some() || self.in_flight.iter().any(|(field, _)| *field == token) {
            return;
        }
        let missing = split_sentences(value).iter().any(|sentence| {
            let key = crate::text::normalize(&sentence.text);
            key.encode_utf16().count() <= MAX_MODEL_SENTENCE_CHARS
                && !self.is_dismissed(token, &key)
                && self.cache.get(token, &key).is_none()
                && !self.in_flight.contains(&(token, key))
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

    /// Whether this exact sentence text was dismissed for `token`.
    pub fn is_dismissed(&self, token: u64, sentence: &str) -> bool {
        let text = crate::text::normalize(sentence.trim());
        let key = (sentence_hash(&text), text);
        self.dismissed.get(&token).is_some_and(|set| set.contains(&key))
    }

    /// Drops suggestions whose sentence was dismissed for this token. A
    /// dismissal during an in-flight request must survive the landing: the
    /// model answer carries new ids, so only the sentence text suppresses
    /// it. The HTTP may still complete and cache; it is just never drawn.
    pub fn filter_dismissed(
        &self,
        token: u64,
        value: &str,
        suggestions: Vec<crate::api::Suggestion>,
    ) -> Vec<crate::api::Suggestion> {
        suggestions
            .into_iter()
            .filter(|suggestion| {
                Self::sentence_text_at(value, suggestion.start)
                    .is_none_or(|text| !self.is_dismissed(token, &text))
            })
            .collect()
    }

    /// The learner dismissed the suggestion for this exact sentence text: it
    /// is not sent again until its text changes. Keyed by (hash, full text)
    /// so a hash collision with another sentence never suppresses it.
    pub fn dismiss_sentence(&mut self, token: u64, sentence: &str) {
        let sentence = crate::text::normalize(sentence.trim());
        self.dismissed
            .entry(token)
            .or_default()
            .insert((sentence_hash(&sentence), sentence));
    }

    /// The field moved away or was cleared: forget per-field model state.
    pub fn forget(&mut self, token: u64) {
        self.generation = self.generation.wrapping_add(1);
        self.dismissed.remove(&token);
        self.in_flight.retain(|(field, _)| *field != token);
        self.cache.forget_field(token);
        if self.last_typed.as_ref().is_some_and(|(current, _, _)| *current == token) {
            self.last_typed = None;
        }
    }

    /// Privacy/session transition: forget everything, including the cache.
    /// Bumps the request generation so a background worker from before the
    /// transition never repopulates the cache afterwards.
    pub fn clear(&mut self) {
        self.last_typed = None;
        self.in_flight.clear();
        self.dismissed.clear();
        self.cache.clear();
        self.generation = self.generation.wrapping_add(1);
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
            if self.is_dismissed(token, &key) {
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
            if self.cache.get(token, &sentence.text).is_some()
                || self.in_flight.contains(&(token, key))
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
        self.mark_in_flight(token, &picked);
        Some(picked)
    }

    /// Cached model hunks rebased onto `value`: the same suggestions the
    /// model gave, applied after a local recheck without re-sending. Empty
    /// when nothing is cached (or the sentence text moved on). Dismissed
    /// sentences never come back through the cache either.
    pub fn cached_suggestions(&self, token: u64, value: &str) -> Vec<crate::api::Suggestion> {
        let value = crate::text::normalize(value);
        let mut out = Vec::new();
        for sentence in split_sentences(&value) {
            if self.is_dismissed(token, &sentence.text) {
                continue;
            }
            let Some(CachedAnswer::Ready(hunks)) = self.cache.get(token, &sentence.text) else {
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

    #[test]
    fn old_generations_cannot_finish_after_focus_or_privacy_clear() {
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let picked = request(&mut schedule, 7, "She go to school.").unwrap();
        schedule.clear();
        assert!(!schedule.finish(generation, 7, &picked[0].text, CachedAnswer::Ready(Vec::new())));
        assert!(schedule.cache.get(7, &picked[0].text).is_none());
        let generation = schedule.generation();
        schedule.forget(7);
        assert!(!schedule.finish(generation, 7, &picked[0].text, CachedAnswer::Unavailable));
    }

    #[test]
    fn one_landing_keeps_other_sentences_checking_and_errors_do_not_retry_themselves() {
        let mut schedule = ModelSchedule::default();
        let picked = request(&mut schedule, 7, "She go. He go.").unwrap();
        let generation = schedule.generation();
        assert!(schedule.finish(generation, 7, &picked[0].text, CachedAnswer::Unavailable));
        assert!(schedule.pending_for(7), "the other sentence is still in flight");
        schedule.resume_pending(7, "She go. He go.", Instant::now());
        assert_eq!(schedule.due_at(), None, "no new queue while the batch is running");
        assert!(schedule.finish(generation, 7, &picked[1].text, CachedAnswer::Ready(Vec::new())));
        schedule.resume_pending(7, "She go. He go.", Instant::now());
        assert!(!schedule.pending_for(7), "failure is cached without a retry loop");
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
        schedule.cache.insert(7, decomposed.into(), CachedAnswer::Ready(vec![CachedHunk {
            start: 6, end: 8, original: "go".into(), replacement: "went".into(),
            reason: "Past tense.".into(), category: "error".into(), meaning_change: false,
        }]));
        assert!(schedule.cache.get(7, composed).is_some(), "canonical text shares the cache");
        let raw = format!("Done. {decomposed}");
        let suggestions = schedule.cached_suggestions(7, &raw);
        assert_eq!(suggestions.len(), 1);
        let normalized = crate::text::normalize(&raw);
        let units = normalized.encode_utf16().collect::<Vec<_>>();
        let suggestion = &suggestions[0];
        assert_eq!(String::from_utf16_lossy(&units[suggestion.start..suggestion.end]), "go");
        assert_eq!(suggestion.replacement, "went");
    }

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
        // Same text again: the request is still on its way, never re-sent.
        assert_eq!(request(&mut schedule, 7, "She go to school. Dogs are friendly."), None);
        // One sentence edited: only that sentence goes out.
        let second = request(&mut schedule, 7, "She goes to school. Dogs are friendly.").unwrap();
        assert_eq!(second.iter().map(|sentence| sentence.text.as_str()).collect::<Vec<_>>(), ["She goes to school."]);
        // Landing the answer caches it; eviction would re-enable the send.
        schedule.mark_landed(7, &first.iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>());
        schedule.cache.insert(
            7,
            "Dogs are friendly.".into(),
            CachedAnswer::Ready(Vec::new()),
        );
        assert_eq!(request(&mut schedule, 7, "She goes to school. Dogs are friendly."), None);
    }

    #[test]
    fn unchanged_retype_sends_nothing() {
        let mut schedule = ModelSchedule::default();
        assert!(request(&mut schedule, 7, "She goes to school.").is_some());
        assert_eq!(request(&mut schedule, 7, "She goes to school."), None);
        assert_eq!(request(&mut schedule, 7, "She goes to school."), None);
    }

    #[test]
    fn checking_covers_the_pause_and_the_http_flight() {
        let mut schedule = ModelSchedule::default();
        assert!(!schedule.pending_for(7), "nothing typed, nothing pending");
        let start = Instant::now();
        schedule.typed(7, "She go to school.", start);
        assert!(schedule.pending_for(7), "the pause is pending");
        assert!(!schedule.pending_for(8), "another field is not pending");
        let picked = schedule
            .after_local_check(7, "She go to school.", start + MODEL_PAUSE)
            .expect("pause fired");
        assert!(schedule.pending_for(7), "the flight keeps Checking until it lands");
        schedule.mark_landed(7, &picked.iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>());
        schedule.cache.insert(7, "She go to school.".into(), CachedAnswer::Ready(Vec::new()));
        assert!(!schedule.pending_for(7), "a landed answer ends Checking");
    }

    #[test]
    fn an_empty_pick_still_disarms_the_deadline() {
        let mut schedule = ModelSchedule::default();
        schedule.cache.insert(7, "She go to school.".into(), CachedAnswer::Ready(Vec::new()));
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
        schedule.dismiss_sentence(7, &first[0].text);
        // The dismissal outlives the landing: the cached answer stays, but a
        // re-check of the same text still sends nothing for it.
        schedule.mark_landed(7, &[first[0].text.clone()]);
        schedule.cache.insert(7, first[0].text.clone(), CachedAnswer::Ready(Vec::new()));
        let (typed_at, now) = paused();
        schedule.typed(7, "She go to school.", typed_at);
        assert_eq!(schedule.after_local_check(7, "She go to school.", now), None);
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
        // Consuming the pause clears the deadline until the next keystroke.
        let _ = schedule.after_local_check(7, "She go to school.", start + MODEL_PAUSE);
        assert_eq!(schedule.due_at(), None, "the pause is consumed");
    }

    #[test]
    fn sentence_identity_keys_on_text_not_hash_only() {
        // Two different texts must never suppress each other, even if a
        // hash collided: the key is (hash, full text).
        let mut schedule = ModelSchedule::default();
        schedule.dismiss_sentence(7, "She go to school.");
        let (typed_at, now) = paused();
        schedule.typed(7, "She go to school!", typed_at);
        assert!(
            schedule.after_local_check(7, "She go to school!", now).is_some(),
            "different text is still sent"
        );
    }

    #[test]
    fn cached_answers_are_reused_and_bounded() {
        let mut cache = ModelCache::default();
        cache.insert(7, "She go.".into(), CachedAnswer::Ready(Vec::new()));
        assert_eq!(cache.get(7, "She go."), Some(&CachedAnswer::Ready(Vec::new())));
        assert_eq!(cache.get(7, "She goes."), None, "full text keys the cache");
        assert_eq!(cache.get(8, "She go."), None, "the field token keys the cache");
        cache.insert(7, "She go.".into(), CachedAnswer::Unavailable);
        assert_eq!(cache.get(7, "She go."), Some(&CachedAnswer::Unavailable));
        // The cache stays bounded: oldest entries fall out first.
        for index in 0..(MODEL_CACHE_CAP + 10) {
            cache.insert(7, format!("Sentence {index}."), CachedAnswer::Unavailable);
        }
        assert!(cache.len() <= MODEL_CACHE_CAP);
        cache.forget_field(7);
        assert_eq!(cache.len(), 0, "leaving the field forgets its entries");
    }

    #[test]
    fn a_cached_failure_retries_only_after_the_next_edit() {
        let mut schedule = ModelSchedule::default();
        schedule.cache.insert(7, "She go to school.".into(), CachedAnswer::Unavailable);
        // No new typing since the failure: the consumed pause stays silent.
        assert_eq!(schedule.after_local_check(7, "She go to school.", paused().1), None);
        // The next edit retries; the failure never blocks the sentence.
        let (typed_at, now) = paused();
        schedule.typed(7, "She go to school.", typed_at);
        assert!(
            schedule.after_local_check(7, "She go to school.", now).is_some(),
            "a soft failure retries after an edit"
        );
    }

    #[test]
    fn repeated_equal_sentences_send_once_and_share_the_result() {
        let mut schedule = ModelSchedule::default();
        let value = "She go to school. She go to school.";
        let (typed_at, now) = paused();
        schedule.typed(7, value, typed_at);
        let picked = schedule.after_local_check(7, value, now).expect("pause fired");
        assert_eq!(picked.len(), 1, "identical text goes out once per batch");
        // The answer lands once; both positions read it from the cache.
        schedule.mark_landed(7, &[picked[0].text.clone()]);
        schedule.cache.insert(
            7,
            picked[0].text.clone(),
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
        let cached = schedule.cached_suggestions(7, value);
        assert_eq!(cached.len(), 2, "the same result maps at both positions");
        assert!(cached.iter().all(|suggestion| suggestion.replacement == "went"));
    }

    #[test]
    fn forgetting_the_field_cancels_due_and_pending() {
        let mut schedule = ModelSchedule::default();
        schedule.typed(7, "She go to school.", paused().0);
        assert!(schedule.due_at().is_some());
        schedule.forget(7);
        assert_eq!(schedule.due_at(), None, "no expired deadline without a field");
        assert!(!schedule.pending_for(7), "nothing pending without a field");
        assert!(schedule.cached_suggestions(7, "She go to school.").is_empty());
    }

    #[test]
    fn clearing_the_field_drops_the_pending_wait() {
        let mut schedule = ModelSchedule::default();
        schedule.typed(7, "She go to school.", paused().0);
        assert!(schedule.due_at().is_some());
        schedule.forget(7);
        assert_eq!(schedule.due_at(), None, "a cleared field leaves no deadline");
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
        // The request for both sentences is on its way.
        let (typed_at, now) = paused();
        schedule.typed(7, value, typed_at);
        let picked = schedule.after_local_check(7, value, now).expect("sent");
        assert_eq!(picked.len(), 2);
        // The learner dismisses the first sentence while the HTTP is away.
        schedule.dismiss_sentence(7, "She go to school.");
        // The HTTP may still complete and cache — but nothing is drawn.
        schedule.mark_landed(7, &picked.iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>());
        schedule.cache.insert(7, "She go to school.".into(), CachedAnswer::Ready(vec![error_hunk("go", "went")]));
        schedule.cache.insert(7, "Dogs are friendly.".into(), CachedAnswer::Ready(Vec::new()));
        let cached = schedule.cached_suggestions(7, value);
        assert!(cached.is_empty(), "the dismissed sentence stays dismissed, the other is clean");
        // An inbound model answer with new ids is filtered the same way.
        let inbound = vec![model_suggestion(4, "go", "went", "ai-0-0")];
        assert!(schedule.filter_dismissed(7, value, inbound).is_empty(), "no resurrection with new ids");
        // An edit elsewhere keeps the dismissal: the sentence text is the same.
        let edited = "Wow. She go to school. Dogs are friendly.";
        let moved = vec![model_suggestion(9, "go", "went", "ai-0-0")];
        assert!(
            schedule.filter_dismissed(7, edited, moved).is_empty(),
            "the dismissal follows the sentence, not its offset"
        );
        // Editing the sentence itself lifts it: new text is checked again.
        let rewritten = vec![model_suggestion(4, "goes", "went", "ai-0-0")];
        assert_eq!(
            schedule.filter_dismissed(7, "She goes to school. Dogs are friendly.", rewritten).len(),
            1,
            "changed text is checked again"
        );
    }

    #[test]
    fn cached_hunks_rebase_onto_edited_text() {
        let mut schedule = ModelSchedule::default();
        schedule.cache.insert(
            7,
            "She go to school.".into(),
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
        // An edit elsewhere moves the sentence: the hunk follows it, the
        // local recheck needs no re-send.
        let value = "Dogs are friendly. She go to school.";
        let suggestions = schedule.cached_suggestions(7, value);
        assert_eq!(suggestions.len(), 1);
        assert_eq!(suggestions[0].replacement, "went");
        let base = value.find("She go").unwrap();
        let start = base + "She ".len();
        assert_eq!((suggestions[0].start, suggestions[0].end), (start, start + 2));
        // A changed sentence no longer matches: the hunk is dropped, not
        // misapplied.
        assert!(schedule.cached_suggestions(7, "She goes to school.").is_empty());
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
