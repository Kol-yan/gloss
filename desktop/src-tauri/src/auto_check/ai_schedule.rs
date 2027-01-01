//! Sentence positions for native dismissal bookkeeping.
//! Automatic proofread scheduling and memory live in the shared webview core.
//! The previous scheduler below is compiled only by legacy fake-reader fixtures.

#[cfg(test)]
use std::collections::{HashMap, HashSet};
#[cfg(test)]
use std::time::{Duration, Instant};

/// Typing pauses this long before changed sentences may go to the model.
/// Same value as the extension's `DETECT_PAUSE_MS`.
#[cfg(test)]
pub const MODEL_PAUSE: Duration = Duration::from_millis(800);
/// Never send more sentences than one model request carries.
/// Same value as the extension's `MAX_REMOTE_SENTENCES` and the contracts'
/// `MAX_CHECK_SENTENCES`.
#[cfg(test)]
pub const MAX_MODEL_SENTENCES: usize = 8;
/// Never send more characters than one model request carries.
/// Same value as the contracts' `MAX_DETECT_TOTAL_TEXT_LENGTH`.
#[cfg(test)]
pub const MAX_MODEL_TOTAL_CHARS: usize = 6000;
/// A single sentence longer than this is never sent on its own.
/// Same value as the contracts' per-sentence budget via `MAX_TEXT_LENGTH`.
#[cfg(test)]
pub const MAX_MODEL_SENTENCE_CHARS: usize = 6000;
/// Monotonic backoff between model-outage retries of one sentence, saturating
/// at the last step. Index is the consecutive failure count minus one, so the
/// first retry waits 5s, then 15s, 60s, then 300s forever.
#[cfg(test)]
pub const MODEL_RETRY_BACKOFF: [Duration; 4] =
    [Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(60), Duration::from_secs(300)];

/// Backoff delay after `failures` consecutive outages (1-based), saturating
/// at the last step.
#[cfg(test)]
pub fn retry_delay(failures: u32) -> Duration {
    let index = failures.saturating_sub(1) as usize;
    MODEL_RETRY_BACKOFF[index.min(MODEL_RETRY_BACKOFF.len() - 1)]
}
/// Fixed writing context of the model answer. The desktop writing role is
/// English-only today, so there is no learner language setting; a change to
/// the model, prompt or language bumps this version and with it the cache
/// identity. Successful writing-model and provider-key writes invalidate the
/// whole session cache directly.
#[cfg(test)]
pub const MODEL_CONTEXT_VERSION: u64 = 1;

/// What a focus or typing observation means for the model pause.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg(test)]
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
#[cfg(test)]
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
#[cfg(test)]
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
            // Step by whole characters: a no-break or thin space after the
            // period is several bytes long.
            while let Some(ch) = text[end..].chars().next().filter(|ch| ch.is_whitespace() && *ch != '\n') {
                end += ch.len_utf8();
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
#[cfg(test)]
pub struct CachedHunk {
    pub start: usize,
    pub end: usize,
    pub original: String,
    pub replacement: String,
    pub reason: String,
    pub category: String,
    pub meaning_change: bool,
}

#[cfg(test)]
impl CachedHunk {
    /// The hunk as a suggestion over the full text, rebased onto the
    /// sentence at `base` (UTF-16 units). `None` when the sentence no longer
    /// contains the original at that spot.
    pub fn suggestion_at(&self, sentence: &str, base: usize, id: &str, source: &str) -> Option<crate::api::Suggestion> {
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
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        })
    }
}

/// One cached model answer per sentence text: a `Ready` answer, possibly
/// empty. Outages are never cached; they wait on the backoff schedule.
/// Keyed by the exact normalized, trimmed sentence text plus
/// the fixed writing context, so the same sentence is reused across fields,
/// offsets and windows and never sent twice in one app session.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg(test)]
pub enum CachedAnswer {
    /// The model answered: per-sentence hunks, rebased onto any text that
    /// still holds the sentence (may be empty when the sentence is clean,
    /// and an empty answer stays cached: clean text is never retried).
    Ready(Vec<CachedHunk>),
    /// No model configured, no key, or a model error: never cached for the
    /// session. The sentence is retried on the monotonic [`MODEL_RETRY_BACKOFF`]
    /// schedule, at most once per sentence per backoff step.
    Unavailable,
}

/// Session-memory per-sentence content cache shared by the automatic path
/// and the compact/AI path. Each sentence is already bounded by
/// [`MAX_MODEL_SENTENCE_CHARS`], so the cache has no eviction: evicting an
/// entry would silently re-enable the paid send the task forbids.
#[derive(Debug, Default)]
#[cfg(test)]
pub struct ModelCache {
    entries: HashMap<(u64, String), CachedAnswer>,
}

#[cfg(test)]
fn cache_key(sentence: &str) -> (u64, String) {
    (MODEL_CONTEXT_VERSION, crate::text::normalize(sentence.trim()))
}

#[cfg(test)]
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
}

/// Schedules model requests for one field: remembers what the model last saw
/// and what the learner dismissed, and yields only changed sentences after
/// the pause has passed without a keystroke.
#[derive(Debug, Default)]
#[cfg(test)]
pub struct ModelSchedule {
    /// The one field whose typing pause is currently armed. Focus changes and
    /// clears detach it without touching the content cache.
    last_typed: Option<(u64, String, Instant)>,
    /// The field the learner is currently in (token and exact text). Typed,
    /// answered and resumed observations maintain it; detach and suspend
    /// clear it. Retry deadlines are only exposed for this field's sentences,
    /// so another field's outage can never spin the event loop.
    active: Option<(u64, String)>,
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
    /// Shared content cache: success answers only (empty included). Failures
    /// are never cached; they live in `retry` below.
    /// This is also the completed set: a cached sentence is never re-sent, so no
    /// forever-suppressed sent list and no eviction are needed.
    pub cache: ModelCache,
    /// Per-sentence outage state keyed by normalized text: (consecutive
    /// failures, next retry deadline). Removed on the first `Ready` answer.
    retry: HashMap<String, (u32, Instant)>,
    /// One global provider pause deadline for the whole app session, learned
    /// from the engine's `retryAt` hint (for example a 429 `retry-after`).
    /// While `now < provider_pause_until` no writing-model request may leave,
    /// whatever field is active. Focus loss, clear, detach and `suspend`
    /// never touch it; only an explicit [`ModelSchedule::clear_provider_pause`]
    /// drops it (runtime calls that at expiry or on a successful response).
    provider_pause_until: Option<Instant>,
    /// Changes whenever a provider reports a pause, so a request already in
    /// flight cannot clear a pause learned after it was sent.
    provider_pause_revision: u64,
    /// Bumped by every explicit clear (a writing key/model change, or the
    /// person's "Try again"), so a pause reported by a request that left
    /// before the clear cannot park the pause again when it lands. Mirrors
    /// the production `ModelFence` epoch.
    provider_pause_epoch: u64,
}

#[cfg(test)]
impl ModelSchedule {
    /// True while a model answer for this field's text may still arrive:
    /// one of its sentences is on the way, or its pause is armed and at
    /// least one sentence is actually eligible (uncached, not dismissed, not
    /// oversized, retry due). All-cached text, dismissals, oversized
    /// sentences and backoff waits never show Checking. A response that
    /// survives a focus change is matched by sentence text, not by the old
    /// field token.
    pub fn pending_for(&self, token: u64, value: &str) -> bool {
        self.pending_for_at(token, value, Instant::now())
    }

    /// Deterministic `pending_for` for tests: same rule with an explicit clock.
    pub fn pending_for_at(&self, token: u64, value: &str, now: Instant) -> bool {
        let text = crate::text::normalize(value);
        let sentences = split_sentences(&text);
        if sentences.iter().any(|sentence| self.in_flight.contains(&crate::text::normalize(&sentence.text))) {
            return true;
        }
        if !self.last_typed.as_ref().is_some_and(|(current, _, _)| *current == token) {
            return false;
        }
        if self.provider_paused_at(now) {
            return false;
        }
        sentences.iter().any(|sentence| self.is_eligible(&sentence.text, now))
    }

    /// Whether this sentence text would actually be sent now: not dismissed,
    /// not oversized, no cached answer, nothing in flight, and no unexpired
    /// backoff wait.
    fn is_eligible(&self, sentence: &str, now: Instant) -> bool {
        let key = crate::text::normalize(sentence);
        if key.encode_utf16().count() > MAX_MODEL_SENTENCE_CHARS {
            return false;
        }
        if self.is_dismissed(&key) {
            return false;
        }
        if self.cache.get(&key).is_some() {
            return false;
        }
        if self.in_flight.contains(&key) {
            return false;
        }
        if let Some((_, next)) = self.retry.get(&key) {
            if now < *next {
                return false;
            }
        }
        true
    }

    /// The field's value changed to `value`; restarts the model pause and
    /// marks this field active for outage retries. A cached `Ready` answer
    /// (empty included) is kept; an outage is retried on the backoff
    /// schedule, never cached.
    pub fn typed(&mut self, token: u64, value: &str, now: Instant) {
        self.last_typed = Some((token, value.to_owned(), now));
        self.active = Some((token, value.to_owned()));
    }

    /// Detach the pause when focus leaves, the field is cleared, or the text
    /// is no longer checkable. Cached answers, dismissals and requests
    /// already on the way stay: they belong to the app session, not the
    /// field. Also clears the active field, so this field's retry deadlines
    /// stop feeding the event loop.
    pub fn detach(&mut self, token: u64) {
        if self.last_typed.as_ref().is_some_and(|(current, _, _)| *current == token) {
            self.last_typed = None;
        }
        if self.active.as_ref().is_some_and(|(current, _)| *current == token) {
            self.active = None;
        }
    }

    /// The request for these sentences left: Checking covers them until the
    /// answer (or the error) lands, whichever field shows the text next.
    pub fn mark_in_flight(&mut self, sentences: &[Sentence]) {
        self.in_flight.extend(sentences.iter().map(|sentence| crate::text::normalize(&sentence.text)));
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
    /// request's flight. `Ready` (including empty) caches and clears the
    /// retry state; `Unavailable` is never cached and instead arms the next
    /// monotonic backoff deadline, once per sentence per step.
    pub fn finish(&mut self, generation: u64, sentence: &str, answer: CachedAnswer) -> bool {
        self.finish_at(generation, sentence, answer, Instant::now())
    }

    /// Deterministic `finish` for tests: same rule with an explicit clock.
    pub fn finish_at(&mut self, generation: u64, sentence: &str, answer: CachedAnswer, now: Instant) -> bool {
        if generation != self.generation {
            return false;
        }
        let key = crate::text::normalize(sentence.trim());
        match answer {
            CachedAnswer::Ready(hunks) => {
                self.cache.insert(&key, CachedAnswer::Ready(hunks));
                self.retry.remove(&key);
            }
            CachedAnswer::Unavailable => {
                let failures = self.retry.get(&key).map(|(count, _)| *count).unwrap_or(0).saturating_add(1);
                let next = now + retry_delay(failures);
                self.retry.insert(key, (failures, next));
            }
        }
        self.mark_landed(&[sentence.to_owned()]);
        true
    }

    /// Consecutive outage count for this sentence text (0 when never failed
    /// or already answered). Tests pin the saturating backoff through it.
    #[cfg(test)]
    pub fn retry_count(&self, sentence: &str) -> u32 {
        let key = crate::text::normalize(sentence.trim());
        self.retry.get(&key).map(|(count, _)| *count).unwrap_or(0)
    }

    /// A batch can finish after another sentence was edited, or a retry
    /// deadline can come due with no keystroke. Resume only unsent work,
    /// preserving an existing typing pause. The runtime calls this after
    /// every completion so `due_at` picks up the next backoff deadline
    /// without the user typing.
    pub fn resume_pending(&mut self, token: u64, value: &str, now: Instant) {
        if self.last_typed.is_some() || self.pending_for_at(token, value, now) {
            return;
        }
        let missing = split_sentences(value).iter().any(|sentence| self.is_eligible(&sentence.text, now));
        if missing {
            self.last_typed = Some((token, value.to_owned(), now));
            self.active = Some((token, value.to_owned()));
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
                Self::sentence_text_at(value, suggestion.start).is_none_or(|text| !self.is_dismissed(&text))
            })
            .collect()
    }

    /// The learner dismissed the suggestion for this exact sentence text: it
    /// is not sent or drawn again for the rest of the session, even after the
    /// field is cleared and restored. Keyed by (hash, full text) so a hash
    /// collision with another sentence never suppresses it. Also drops any
    /// outage retry for the text: dismissed sentences have no deadline.
    pub fn dismiss_sentence(&mut self, sentence: &str) {
        let sentence = crate::text::normalize(sentence.trim());
        self.dismissed.insert((sentence_hash(&sentence), sentence.clone()));
        self.retry.remove(&sentence);
    }

    /// Takes a dismissal back (the Undo link): the sentence is checked and
    /// drawn again like any other.
    pub fn undismiss_sentence(&mut self, sentence: &str) {
        let sentence = crate::text::normalize(sentence.trim());
        self.dismissed.remove(&(sentence_hash(&sentence), sentence));
    }

    /// A transient privacy gate, focus loss or clear: erase the pending pause
    /// and prevent it from dispatching, but keep answers and dismissals in
    /// private session memory. In-flight responses may still cache. Also
    /// clears the active field, so its retry deadlines stop feeding the
    /// event loop until the learner types again.
    ///
    /// The global provider pause deliberately survives this: focus loss and
    /// privacy clears must never re-enable model calls that the provider
    /// itself told us to stop. Runtime clears it at expiry instead.
    pub fn suspend(&mut self) {
        self.last_typed = None;
        self.active = None;
    }

    /// Remember one global provider pause until `until`. A later deadline
    /// extends an earlier one, so two overlapping 429 hints never shorten the
    /// wait. Runtime calls this from the engine's `retryAt` and calls
    /// [`ModelSchedule::clear_provider_pause`] when that deadline has passed
    /// or a response proves the provider is back.
    pub fn pause_provider_until(&mut self, until: Instant) {
        self.provider_pause_revision = self.provider_pause_revision.wrapping_add(1);
        self.provider_pause_until = Some(match self.provider_pause_until {
            Some(current) => current.max(until),
            None => until,
        });
    }

    /// Monotonic version captured immediately before a model request leaves.
    pub fn provider_pause_revision(&self) -> u64 {
        self.provider_pause_revision
    }

    /// Release the batch whose provider response established the pause, then
    /// make those exact sentences eligible again at the safe retry deadline.
    /// The existing backoff count is retained, but a provider pause does not
    /// consume another transient-failure attempt.
    pub fn park_after_provider_pause(&mut self, sentences: &[String], until: Instant) {
        self.pause_provider_until(until);
        let retry_at = self.provider_pause_until.unwrap_or(until);
        self.mark_landed(sentences);
        for sentence in sentences {
            let key = crate::text::normalize(sentence.trim());
            if key.is_empty()
                || key.encode_utf16().count() > MAX_MODEL_SENTENCE_CHARS
                || self.is_dismissed(&key)
                || self.cache.get(&key).is_some()
            {
                continue;
            }
            let (attempts, next) = self.retry.get(&key).copied().unwrap_or((0, retry_at));
            self.retry.insert(key, (attempts, next.max(retry_at)));
        }
    }

    /// Drop the global provider pause. Called at its expiry, on a
    /// successful model response, on a writing key/model change, and on the
    /// person's "Try again"; the scheduler itself never clears it on a
    /// focus/privacy transition. Each clear bumps the epoch, fencing pause
    /// answers from requests that left before it.
    pub fn clear_provider_pause(&mut self) {
        self.provider_pause_until = None;
        self.provider_pause_epoch = self.provider_pause_epoch.wrapping_add(1);
    }

    /// The clear epoch captured immediately before a model request leaves.
    pub fn provider_pause_epoch(&self) -> u64 {
        self.provider_pause_epoch
    }

    /// The one global provider pause deadline, if any, for the notice and
    /// the runtime's own wake-up bookkeeping.
    pub fn provider_pause_until(&self) -> Option<Instant> {
        self.provider_pause_until
    }

    /// Whether model requests are paused at `now`. The deadline itself is
    /// already clear: a send is allowed exactly at `until`.
    fn provider_paused_at(&self, now: Instant) -> bool {
        self.provider_pause_until.is_some_and(|until| now < until)
    }

    /// A real context change (writing model/provider settings, account or
    /// engine replacement): empty the session cache, dismissals and outage
    /// backoff, and bump the generation so responses from before the change
    /// never land.
    ///
    /// The global provider pause deliberately survives this call because
    /// invalidation also runs at hard privacy/settings boundaries; dropping
    /// the pause there would re-enable provider calls that the provider itself
    /// rate-limited. A provider or key replacement could
    /// justify clearing the pause, but model-cache invalidation is also used
    /// for unrelated privacy/settings transitions and does not identify the
    /// paused provider. Keep the pause until expiry or a successful response.
    pub fn invalidate(&mut self) {
        self.last_typed = None;
        self.active = None;
        self.in_flight.clear();
        self.dismissed.clear();
        self.cache.clear();
        self.retry.clear();
        self.generation = self.generation.wrapping_add(1);
    }

    /// Defensive disarm for an expired pause whose field is no longer the
    /// current checked text. Keeps the event loop from waking forever on a
    /// deadline that can no longer send anything. An expired retry with no
    /// armed pause belongs to no current field either, so its wake source is
    /// dropped too; a live field re-arms through `typed`/`resume_pending`.
    pub fn expire(&mut self, now: Instant) {
        if self.last_typed.as_ref().is_some_and(|(_, _, at)| now >= *at + MODEL_PAUSE) {
            self.last_typed = None;
        }
        if self.last_typed.is_none() && self.active_retry_due().is_some_and(|at| now >= at) {
            self.active = None;
        }
    }

    /// The current request generation: dispatch captures it and drops cache
    /// writes (and answers) from an older one.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// When the model pause fires for the last typed value, otherwise the
    /// earliest outage-retry deadline of the active field. Feeds the event
    /// loop's `next_deadline`, so a model request no longer waits for a
    /// second local answer and a backoff retry is scheduled automatically
    /// without the user typing. An armed pause always keeps its own 800ms
    /// deadline even while an old sentence still waits out a long backoff:
    /// the new text must not wait 300s for an unrelated outage. Never
    /// exposes retries of another field, of dismissed sentences, or of
    /// sentences already in flight: those can never dispatch, so they must
    /// never wake the loop.
    ///
    /// A global provider pause clamps the wake to the later of the next send
    /// and the pause deadline: an otherwise-due send never spins on a past
    /// deadline while paused, and the parked changed sentences stay active
    /// for retry. The pause deadline itself is always surfaced while it is
    /// still ahead, even with no active field, so runtime can clear the
    /// notice at expiry; once it has passed and there is no eligible work,
    /// `due_at` returns `None` instead of waking forever.
    pub fn due_at(&self) -> Option<Instant> {
        self.due_at_at(Instant::now())
    }

    /// Deterministic `due_at` for tests: same rule with an explicit clock.
    pub fn due_at_at(&self, now: Instant) -> Option<Instant> {
        let work = match self.last_typed.as_ref() {
            Some((_, _, at)) => Some(*at + MODEL_PAUSE),
            None => self.active_retry_due(),
        };
        match self.provider_pause_until {
            Some(until) if now < until => Some(work.map_or(until, |at| at.max(until))),
            _ => work,
        }
    }

    /// Earliest retry deadline among the active field's sentences that could
    /// actually dispatch: skips dismissed, cached, oversized and in-flight
    /// sentences, and anything outside the active field.
    fn active_retry_due(&self) -> Option<Instant> {
        let (_, value) = self.active.as_ref()?;
        let mut best: Option<Instant> = None;
        let mut seen = HashSet::new();
        for sentence in split_sentences(&crate::text::normalize(value)) {
            let key = crate::text::normalize(&sentence.text);
            if !seen.insert(key.clone()) {
                continue;
            }
            if key.encode_utf16().count() > MAX_MODEL_SENTENCE_CHARS
                || self.is_dismissed(&key)
                || self.cache.get(&key).is_some()
                || self.in_flight.contains(&key)
            {
                continue;
            }
            if let Some((_, next)) = self.retry.get(&key) {
                best = Some(best.map_or(*next, |current| current.min(*next)));
            }
        }
        best
    }

    /// True once the model pause has passed with nothing newer.
    pub fn due(&self, now: Instant) -> bool {
        self.due_at_at(now).is_some_and(|at| now >= at)
    }

    /// Called after the local check for `value` answered. Returns the
    /// changed sentences to proofread when the model pause has passed since
    /// the last keystroke, or `None` when nothing new is due. Always consumes
    /// the pause when it fired, even when everything is already cached or
    /// dismissed: otherwise the event loop would spin on an expired deadline
    /// with a privacy check on every turn.
    ///
    /// A due outage retry dispatches even with no pause armed: the event loop
    /// wakes on the retry deadline (`due_at`) and the local answer arriving
    /// after it carries the retry out, with no keystroke. Only sentences
    /// whose backoff already elapsed go out on that path; fresh sentences
    /// still wait for the typing pause.
    ///
    /// A global provider pause returns `None` before its deadline without
    /// consuming the armed pause or the retry deadline: `due_at` parks the
    /// wake on the pause and the same changed sentences dispatch once it
    /// ends.
    pub fn after_local_check(&mut self, token: u64, value: &str, now: Instant) -> Option<Vec<Sentence>> {
        // Only the active field may dispatch: a detached field, a dismissal
        // or another field's answer never sends, so no deadline can spin the
        // loop from anywhere else. Typed and resume maintain the active
        // field; this only reads it.
        if !self.active.as_ref().is_some_and(|(current, text)| *current == token && text == value) {
            return None;
        }
        if self.provider_paused_at(now) {
            return None;
        }
        let paused = match self.last_typed.as_ref() {
            Some((current_token, typed_text, last_at)) if *current_token == token && typed_text == value => {
                if now.duration_since(*last_at) < MODEL_PAUSE {
                    return None;
                }
                true
            }
            _ => {
                // No armed pause for this field: only a due retry may go.
                return self.dispatch_due_retries(now);
            }
        };
        let _ = paused;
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
            // A cached Ready answer (empty included) is reused, never
            // re-sent: the automatic path and the compact/AI path share it.
            // A request already on its way is not sent twice either, and a
            // sentence inside its backoff wait is skipped until its retry
            // deadline: at most one send per sentence per backoff step.
            if self.cache.get(&sentence.text).is_some() || self.in_flight.contains(&key) {
                continue;
            }
            if let Some((_, next)) = self.retry.get(&key) {
                if now < *next {
                    continue;
                }
            }
            if sentence.text.encode_utf16().count() > MAX_MODEL_SENTENCE_CHARS {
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

    /// Sends only outage retries whose backoff already elapsed: one send per
    /// sentence per backoff step, without an armed pause. Fresh (never
    /// failed) sentences never go out here; they wait for the typing pause.
    /// `None` leaves every deadline untouched: a future retry still wakes the
    /// loop once, an in-flight batch leaves no deadline at all.
    fn dispatch_due_retries(&mut self, now: Instant) -> Option<Vec<Sentence>> {
        let current = self.active.as_ref().map(|(_, value)| value.clone()).unwrap_or_default();
        let normalized = crate::text::normalize(&current);
        let mut picked = Vec::new();
        let mut picked_texts = HashSet::new();
        let mut chars = 0usize;
        for sentence in split_sentences(&normalized) {
            let key = crate::text::normalize(&sentence.text);
            if !picked_texts.insert(key.clone()) {
                continue;
            }
            if self.is_dismissed(&key)
                || self.cache.get(&key).is_some()
                || self.in_flight.contains(&key)
                || key.encode_utf16().count() > MAX_MODEL_SENTENCE_CHARS
            {
                continue;
            }
            match self.retry.get(&key) {
                Some((_, next)) if now >= *next => {}
                _ => continue,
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
#[deny(dead_code)]
mod tests {
    use super::*;
    use crate::auto_check::MAX_CHARS;

    const SENTENCE_FIXTURE: &str = include_str!("../../../../tests/fixtures/sentence-proofread-response.json");

    #[test]
    fn split_sentences_steps_over_multi_byte_spaces_after_a_period() {
        for space in ['\u{a0}', '\u{2009}', '\u{202f}', '\u{3000}'] {
            let text = format!("She go home.{space}{space}It is late.{space}");
            let sentences = split_sentences(&text);
            let texts: Vec<&str> = sentences.iter().map(|sentence| sentence.text.as_str()).collect();
            assert_eq!(texts, ["She go home.", "It is late."], "space U+{:04X}", space as u32);
            for sentence in &sentences {
                assert_eq!(&text[sentence.start..sentence.end], sentence.text);
            }
        }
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

    #[test]
    fn recorded_answers_survive_a_space_and_an_outage_retry() {
        // K.2/K.3 over recorded answers: all three fixture sentences cached,
        // a trailing space shows no Checking even before the pause passes,
        // and an outage replays into the same five recorded hunks.
        let text = fixture_text();
        let mut schedule = ModelSchedule::default();
        let mut calls = 0;
        assert_eq!(check(&mut schedule, 7, &text, &mut calls), 3);
        let now = Instant::now();
        let spaced = format!("{text} ");
        schedule.typed(7, &spaced, now);
        assert!(
            !schedule.pending_for_at(7, &spaced, now),
            "recorded answers plus a space are not Checking before the pause"
        );
        assert_cached_five(&schedule, &spaced);

        // Same recorded answers, fresh schedule: outage, backoff, retry.
        let mut retry = ModelSchedule::default();
        let generation = retry.generation();
        let start = Instant::now();
        retry.typed(7, &text, start - MODEL_PAUSE - Duration::from_millis(10));
        let picked = retry.after_local_check(7, &text, start).expect("first send");
        assert_eq!(picked.len(), 3);
        let target = picked[0].text.clone();
        assert!(retry.finish_at(generation, &target, CachedAnswer::Unavailable, start));
        retry.resume_pending(7, &text, start);
        for sentence in &picked[1..] {
            assert!(retry.finish_at(
                generation,
                &sentence.text,
                CachedAnswer::Ready(fixture_hunks(&sentence.text)),
                start
            ));
        }
        assert!(!retry.pending_for_at(7, &text, start), "the backoff wait after an outage is not Checking");
        assert_eq!(retry.due_at(), Some(start + MODEL_RETRY_BACKOFF[0]));
        let at_due = start + MODEL_RETRY_BACKOFF[0] + Duration::from_millis(50);
        let again = retry.after_local_check(7, &text, at_due).expect("the due retry sends");
        assert_eq!(again.len(), 1, "exactly the failed sentence retries");
        assert_eq!(again[0].text, target);
        assert!(retry.finish_at(generation, &target, CachedAnswer::Ready(fixture_hunks(&target)), at_due));
        assert_cached_five(&retry, &text);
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

    #[test]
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
    fn one_landing_keeps_other_sentences_checking_and_outages_retry_with_backoff() {
        let text = "She go. He go.";
        let mut schedule = ModelSchedule::default();
        let picked = request(&mut schedule, 7, text).unwrap();
        let generation = schedule.generation();
        let now = Instant::now();
        assert!(schedule.finish_at(generation, &picked[0].text, CachedAnswer::Unavailable, now));
        assert_eq!(schedule.retry_count(&picked[0].text), 1);
        assert!(schedule.pending_for(7, text), "the other sentence is still in flight");
        schedule.resume_pending(7, text, now);
        assert!(schedule.finish_at(generation, &picked[1].text, CachedAnswer::Ready(Vec::new()), now));
        // Outage is never cached: nothing eligible until the backoff elapses.
        assert!(schedule.cache.get(&picked[0].text).is_none(), "outages are not cached");
        assert!(!schedule.pending_for_at(7, text, now), "backoff wait is not Checking and never spins the loop");
        // The retry is scheduled automatically: resume arms it once due.
        let retry_at = now + MODEL_RETRY_BACKOFF[0];
        assert!(schedule.due_at().is_some_and(|at| at <= retry_at), "retry has a deadline");
        schedule.resume_pending(7, text, retry_at);
        assert!(schedule.pending_for_at(7, text, retry_at), "the failed sentence retries once due");
        let again = {
            let (typed_at, at) = (retry_at - MODEL_PAUSE - Duration::from_millis(10), retry_at);
            schedule.typed(7, text, typed_at);
            schedule.after_local_check(7, text, at).expect("retry sends once")
        };
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].text, picked[0].text);
        assert!(schedule.finish_at(generation, &again[0].text, CachedAnswer::Ready(Vec::new()), retry_at));
        assert_eq!(schedule.retry_count(&again[0].text), 0, "a Ready answer clears the retry");
        schedule.resume_pending(7, text, retry_at);
        assert!(!schedule.pending_for_at(7, text, retry_at), "Ready (even empty) stays cached");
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
    fn provider_pause_retries_the_landed_three_sentence_batch_once_at_expiry() {
        // Fixed clock: model the real request -> HTTP 429 -> retryAt path.
        // The request is marked in flight before the provider pause arrives;
        // once the error lands, the parked work is no longer Checking.
        let text = "She go. He go. They go.";
        let mut schedule = ModelSchedule::default();
        let start = Instant::now();
        let pause_until = start + Duration::from_secs(24 * 60 * 60);
        schedule.typed(7, text, start - MODEL_PAUSE - Duration::from_millis(10));
        let sent = schedule.after_local_check(7, text, start).expect("initial batch dispatches");
        let sent_text = sent.iter().map(|sentence| sentence.text.clone()).collect::<Vec<_>>();
        assert_eq!(sent_text.iter().map(String::as_str).collect::<Vec<_>>(), ["She go.", "He go.", "They go."]);
        assert!(schedule.pending_for_at(7, text, start), "the HTTP flight is still pending");

        schedule.park_after_provider_pause(&sent_text, pause_until);
        assert_eq!(schedule.provider_pause_until(), Some(pause_until));
        assert!(!schedule.pending_for_at(7, text, start), "parked work is not Checking");
        assert_eq!(schedule.due_at_at(start), Some(pause_until), "the retry is parked on the provider deadline");
        assert_eq!(schedule.after_local_check(7, text, start), None, "no second send while paused");
        assert_eq!(
            schedule.after_local_check(7, text, pause_until - Duration::from_millis(1)),
            None,
            "still no send one millisecond before the deadline"
        );
        assert_eq!(
            schedule.due_at_at(pause_until - Duration::from_millis(1)),
            Some(pause_until),
            "the paused send neither spins nor misses the deadline"
        );
        let picked = schedule.after_local_check(7, text, pause_until).expect("the landed batch resumes at expiry");
        assert_eq!(
            picked.iter().map(|sentence| sentence.text.as_str()).collect::<Vec<_>>(),
            ["She go.", "He go.", "They go."],
            "the same three changed sentences resume together"
        );
        assert!(schedule.pending_for_at(7, text, pause_until), "the resumed request is now in flight");
        assert_eq!(schedule.after_local_check(7, text, pause_until), None, "the same flight is never sent twice");
        let generation = schedule.generation();
        for sentence in &picked {
            assert!(schedule.finish_at(generation, &sentence.text, CachedAnswer::Ready(Vec::new()), pause_until));
        }
        assert_eq!(
            schedule.after_local_check(7, text, pause_until + Duration::from_millis(1)),
            None,
            "landed answers are not re-sent"
        );
        assert_eq!(schedule.due_at_at(pause_until), None, "no expired deadline spins the loop");
    }

    #[test]
    fn provider_pause_wakes_due_at_without_a_field_and_quiets_after_expiry() {
        // Runtime needs a wake at the pause deadline even with no active
        // field so it can clear the notice; after the deadline with no
        // eligible work it must not wake again.
        let now = Instant::now();
        let until = now + Duration::from_secs(60 * 60);
        let mut schedule = ModelSchedule::default();
        schedule.pause_provider_until(until);
        assert_eq!(schedule.due_at_at(now), Some(until), "the notice deadline wakes the loop");
        schedule.suspend();
        assert_eq!(schedule.due_at_at(now), Some(until), "suspend keeps the notice wake");
        assert_eq!(schedule.due_at_at(until), None, "no active work, no spin after expiry");
        // A later hint extends the remembered pause instead of shortening it.
        schedule.pause_provider_until(until + Duration::from_secs(60));
        assert_eq!(schedule.provider_pause_until(), Some(until + Duration::from_secs(60)));
    }

    #[test]
    fn provider_pause_survives_suspend_detach_and_invalidate_until_explicit_clear() {
        // Focus loss, detach and privacy suspend must not re-enable calls
        // during a remembered provider pause. Hard-boundary `invalidate`
        // preserves it too; only an explicit clear (runtime's settings
        // change or the pause expiry) drops it.
        let now = Instant::now();
        let until = now + Duration::from_secs(24 * 60 * 60);
        let mut schedule = ModelSchedule::default();
        schedule.pause_provider_until(until);
        schedule.typed(7, "She go.", now);
        schedule.detach(7);
        assert_eq!(schedule.provider_pause_until(), Some(until), "detach keeps the pause");
        schedule.suspend();
        assert_eq!(schedule.provider_pause_until(), Some(until), "privacy suspend keeps the pause");
        schedule.invalidate();
        assert_eq!(schedule.provider_pause_until(), Some(until), "hard-boundary invalidate keeps the pause");
        schedule.typed(8, "She go.", now);
        assert_eq!(
            schedule.after_local_check(8, "She go.", until - Duration::from_millis(1)),
            None,
            "a fresh field cannot bypass the remembered pause"
        );
        schedule.clear_provider_pause();
        assert_eq!(schedule.provider_pause_until(), None, "only an explicit clear drops the pause");
    }

    #[test]
    fn cached_ranges_use_normalized_utf16_after_an_edit_elsewhere() {
        let mut schedule = ModelSchedule::default();
        let decomposed = "e\u{301} She go.";
        let composed = "\u{e9} She go.";
        schedule.cache.insert(
            decomposed,
            CachedAnswer::Ready(vec![CachedHunk {
                start: 6,
                end: 8,
                original: "go".into(),
                replacement: "went".into(),
                reason: "Past tense.".into(),
                category: "error".into(),
                meaning_change: false,
            }]),
        );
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
        let picked = schedule.after_local_check(7, "She go to school.", start + MODEL_PAUSE).expect("pause fired");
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
        assert!(
            schedule.after_local_check(7, "She go to school today.", start + Duration::from_millis(1600)).is_some()
        );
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
    fn a_late_answer_for_a_dismissed_sentence_stays_hidden_until_undo() {
        let mut schedule = ModelSchedule::default();
        let value = "She go to school.";
        let hunk = |start, end| crate::api::Suggestion {
            id: "late-1".into(),
            source: "model".into(),
            category: crate::api::SuggestionCategory::Error,
            start,
            end,
            original: "go".into(),
            replacement: "goes".into(),
            reason: String::new(),
            meaning_change: false,
            meaning: None,
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
        };
        schedule.dismiss_sentence(value);
        let landed = schedule.filter_dismissed(value, vec![hunk(4, 6)]);
        assert!(landed.is_empty(), "the answer that lands after Dismiss is never drawn");
        schedule.undismiss_sentence(value);
        assert_eq!(schedule.filter_dismissed(value, vec![hunk(4, 6)]).len(), 1, "Undo lets the sentence come back");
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
        assert!(schedule.after_local_check(7, "She go to school!", now).is_some(), "different text is still sent");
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
    fn outage_retries_once_per_backoff_step_and_saturates() {
        assert_eq!(
            MODEL_RETRY_BACKOFF,
            [Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(60), Duration::from_secs(300)]
        );
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let start = Instant::now();
        let sentence = "She go to school.";
        // Four outages walk the four steps, then saturate at 300s.
        let mut now = start;
        for (failures, wait) in [1u32, 2, 3, 4, 5, 6].iter().zip([5u64, 15, 60, 300, 300, 300]) {
            schedule.typed(7, sentence, now - MODEL_PAUSE - Duration::from_millis(10));
            assert!(schedule.after_local_check(7, sentence, now).is_some(), "due retry sends (failure {failures})");
            assert!(schedule.finish_at(generation, sentence, CachedAnswer::Unavailable, now));
            assert_eq!(schedule.retry_count(sentence), *failures);
            assert_eq!(retry_delay(*failures), Duration::from_secs(wait));
            // Repeated edits and refocus inside the wait never re-send.
            for token in [7u64, 8] {
                schedule.typed(token, sentence, now);
                schedule.typed(token, &format!("{sentence} "), now + Duration::from_millis(100));
            }
            assert!(!schedule.pending_for_at(7, sentence, now + Duration::from_millis(100)));
            schedule.typed(7, sentence, now + Duration::from_millis(100) - MODEL_PAUSE - Duration::from_millis(10));
            assert_eq!(
                schedule.after_local_check(7, sentence, now + Duration::from_millis(100)),
                None,
                "backoff wait sends nothing"
            );
            now += Duration::from_secs(wait);
        }
        // A settings change clears the backoff; the next pause sends again.
        schedule.invalidate();
        assert_eq!(schedule.retry_count(sentence), 0);
        schedule.typed(7, sentence, now - MODEL_PAUSE - Duration::from_millis(10));
        assert!(schedule.after_local_check(7, sentence, now).is_some());
    }

    #[test]
    fn outage_retry_dispatches_without_typing_and_leaves_no_timer_in_flight() {
        // Full runtime sequence: type, pause fires, request leaves, outage
        // lands, resume at landing, loop wakes on the deadline, and the
        // local answer arriving after it carries the retry out with no
        // keystroke in between.
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let text = "She go to school.";
        let start = Instant::now();
        schedule.typed(7, text, start);
        let at_send = start + MODEL_PAUSE + Duration::from_millis(10);
        let picked = schedule.after_local_check(7, text, at_send).expect("pause sends");
        assert_eq!(picked.len(), 1);
        let at_landing = at_send + Duration::from_millis(50);
        assert!(schedule.finish_at(generation, &picked[0].text, CachedAnswer::Unavailable, at_landing));
        schedule.resume_pending(7, text, at_landing);
        assert!(!schedule.pending_for_at(7, text, at_landing), "backoff wait is not Checking");
        let retry_at = at_landing + MODEL_RETRY_BACKOFF[0];
        assert_eq!(schedule.due_at(), Some(retry_at), "the retry is scheduled without typing");
        let due = schedule.after_local_check(7, text, retry_at).expect("due retry sends");
        assert_eq!(due.len(), 1, "exactly one request, no duplicate");
        assert_eq!(due[0].text, picked[0].text);
        assert_eq!(schedule.due_at(), None, "no expired timer while the retry is in flight");
        assert!(schedule.pending_for_at(7, text, retry_at), "the retry flight is Checking");
    }

    #[test]
    fn detached_dismissed_and_foreign_fields_expose_no_retry_deadline() {
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let text = "She go to school.";
        let other = "Dogs are friendly.";
        let start = Instant::now();
        schedule.typed(7, text, start);
        let at_send = start + MODEL_PAUSE + Duration::from_millis(10);
        let picked = schedule.after_local_check(7, text, at_send).expect("pause sends");
        let at_landing = at_send + Duration::from_millis(50);
        assert!(schedule.finish_at(generation, &picked[0].text, CachedAnswer::Unavailable, at_landing));
        schedule.resume_pending(7, text, at_landing);
        let retry_at = at_landing + MODEL_RETRY_BACKOFF[0];
        assert_eq!(schedule.due_at(), Some(retry_at));
        // Another field's answer cannot steal the retry and cannot spin.
        assert_eq!(schedule.after_local_check(8, other, retry_at), None);
        schedule.typed(8, other, at_landing);
        let soon = at_landing + Duration::from_millis(100);
        assert_eq!(schedule.after_local_check(8, other, soon), None, "fresh text waits for its pause");
        // Detach the retrying field: no retry deadline anywhere.
        schedule.detach(7);
        assert_eq!(schedule.due_at(), Some(at_landing + MODEL_PAUSE), "only field 8's pause remains");
        schedule.detach(8);
        assert_eq!(schedule.due_at(), None, "detached retries never wake the loop");
        assert_eq!(schedule.after_local_check(7, text, retry_at), None, "detached retries never send");
        assert!(!schedule.pending_for_at(7, text, retry_at));
        // Dismissing the sentence drops its deadline too.
        schedule.dismiss_sentence(&picked[0].text);
        assert_eq!(schedule.retry_count(&picked[0].text), 0, "dismissal drops the retry");
        schedule.typed(7, text, retry_at);
        assert!(!schedule.pending_for_at(7, text, retry_at), "dismissed is not Checking");
        let later = retry_at + MODEL_PAUSE + Duration::from_millis(10);
        assert_eq!(schedule.after_local_check(7, text, later), None);
        assert_eq!(schedule.due_at(), None, "dismissed retries never wake the loop");
    }

    #[test]
    fn new_sentences_do_not_wait_for_an_old_backoff() {
        // One sentence fails and waits out its backoff; a freshly typed
        // sentence in the same field still goes out at the typing pause.
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let old = "She go to school.";
        let start = Instant::now();
        schedule.typed(7, old, start - MODEL_PAUSE - Duration::from_millis(10));
        let picked = schedule.after_local_check(7, old, start).expect("first send");
        assert!(schedule.finish_at(generation, &picked[0].text, CachedAnswer::Unavailable, start));
        let retry_at = start + MODEL_RETRY_BACKOFF[0];
        let mixed = "She go to school. Dogs are friendly.";
        let typed_at = start + Duration::from_millis(100);
        schedule.typed(7, mixed, typed_at);
        assert_eq!(schedule.due_at(), Some(typed_at + MODEL_PAUSE), "the pause stays 800ms, not 300s");
        assert!(schedule.pending_for_at(7, mixed, typed_at), "the new sentence is Checking");
        let at_pause = typed_at + MODEL_PAUSE + Duration::from_millis(10);
        assert!(at_pause < retry_at, "the pause fires long before the backoff elapses");
        let sent = schedule.after_local_check(7, mixed, at_pause).expect("new sentence goes at the pause");
        assert_eq!(
            sent.iter().map(|sentence| sentence.text.as_str()).collect::<Vec<_>>(),
            ["Dogs are friendly."],
            "only the new sentence goes; the old one keeps waiting"
        );
        assert_eq!(schedule.retry_count(old), 1, "the old outage is untouched");
        assert_eq!(schedule.due_at(), Some(retry_at), "the old retry still has its own deadline");
    }

    #[test]
    fn expire_drops_an_expired_retry_with_no_live_field() {
        // The runtime calls expire when no field is current and no local
        // debounce is armed: an expired retry must not wake the loop forever.
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let text = "She go to school.";
        let start = Instant::now();
        schedule.typed(7, text, start - MODEL_PAUSE - Duration::from_millis(10));
        let picked = schedule.after_local_check(7, text, start).expect("first send");
        let at_landing = start + Duration::from_millis(50);
        assert!(schedule.finish_at(generation, &picked[0].text, CachedAnswer::Unavailable, at_landing));
        schedule.resume_pending(7, text, at_landing);
        let retry_at = at_landing + MODEL_RETRY_BACKOFF[0];
        assert_eq!(schedule.due_at(), Some(retry_at));
        schedule.expire(retry_at);
        assert_eq!(schedule.due_at(), None, "no expired retry wakes the loop");
        assert!(!schedule.pending_for_at(7, text, retry_at));
        assert_eq!(schedule.retry_count(&picked[0].text), 1, "the count survives; only the wake source is dropped");
    }

    #[test]
    fn duplicate_in_flight_and_backoff_sentences_send_once() {
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let now = Instant::now();
        let value = "She go. She go.  She go.";
        schedule.typed(7, value, now - MODEL_PAUSE - Duration::from_millis(10));
        let picked = schedule.after_local_check(7, value, now).expect("pause fired");
        assert_eq!(picked.len(), 1, "identical normalized text goes out once per batch");
        // Same text while in flight: nothing more, even from another field.
        schedule.typed(8, value, now - MODEL_PAUSE - Duration::from_millis(10));
        assert_eq!(schedule.after_local_check(8, value, now), None, "another field cannot send an in-flight sentence");
        schedule.typed(7, value, now - MODEL_PAUSE - Duration::from_millis(10));
        assert_eq!(schedule.after_local_check(7, value, now), None, "in flight is not re-sent");
        assert!(schedule.finish_at(generation, &picked[0].text, CachedAnswer::Unavailable, now));
        // Backoff: repeated edits, refocus and resume never bypass the wait.
        schedule.resume_pending(8, value, now);
        assert!(!schedule.pending_for_at(8, value, now));
        schedule.typed(8, value, now - MODEL_PAUSE - Duration::from_millis(10));
        assert_eq!(schedule.after_local_check(8, value, now), None);
    }

    #[test]
    fn cached_whitespace_mixed_dismissed_and_oversized_never_pend() {
        let mut schedule = ModelSchedule::default();
        let generation = schedule.generation();
        let now = Instant::now();
        let cached = "She go.";
        assert!(schedule.finish_at(generation, cached, CachedAnswer::Ready(Vec::new()), now));
        // All cached, plus trailing whitespace: no Checking, nothing due.
        let spaced = "  She go.  ";
        schedule.typed(7, spaced, now - MODEL_PAUSE - Duration::from_millis(10));
        assert!(!schedule.pending_for_at(7, spaced, now), "cached whitespace is not Checking");
        assert_eq!(schedule.after_local_check(7, spaced, now), None);
        assert_eq!(schedule.due_at(), None, "no deadline without eligible work");
        // Mixed cached + new: only the new sentence goes out.
        let mixed = "She go. Dogs are friendly.";
        schedule.typed(7, mixed, now - MODEL_PAUSE - Duration::from_millis(10));
        assert!(schedule.pending_for_at(7, mixed, now), "the new sentence pends");
        let picked = schedule.after_local_check(7, mixed, now).expect("new sentence due");
        assert_eq!(picked.iter().map(|sentence| sentence.text.as_str()).collect::<Vec<_>>(), ["Dogs are friendly."]);
        assert!(schedule.finish_at(generation, "Dogs are friendly.", CachedAnswer::Ready(Vec::new()), now));
        // Dismissed and oversized: never pending.
        schedule.dismiss_sentence(cached);
        schedule.typed(7, cached, now);
        assert!(!schedule.pending_for_at(7, cached, now), "dismissed is not Checking");
        let big = format!("{}.", "word ".repeat(MAX_MODEL_SENTENCE_CHARS + 10));
        schedule.typed(9, &big, now);
        assert!(!schedule.pending_for_at(9, &big, now), "oversized is not Checking");
    }

    #[test]
    fn repeated_equal_sentences_send_once_and_share_the_result() {
        let mut schedule = ModelSchedule::default();
        let value = "She go to school. She go to school.";
        let (typed_at, now) = paused();
        schedule.typed(7, value, typed_at);
        let picked = schedule.after_local_check(7, value, now).expect("pause fired");
        assert_eq!(picked.len(), 1, "identical text goes out once per batch");
        schedule.finish(
            schedule.generation(),
            &picked[0].text,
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
            decision_key: None,
            ipa: None,
            origin: None,
            word: None,
            quiet: false,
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
        schedule.finish(
            schedule.generation(),
            "She go to school.",
            CachedAnswer::Ready(vec![error_hunk("go", "went")]),
        );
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
