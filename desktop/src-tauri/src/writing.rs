//! Local matching for writing evidence. Only learned-word IDs and bounded
//! event metadata leave the app; observed field text stays in memory here.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

use crate::api::{
    OwnWord, ProgramKind, Suggestion, SuggestionCategory, WritingEvent, WritingEventKind, WritingEventsResponse,
};
use crate::state::{self, AppState, lock};

pub const PASTE_THRESHOLD_UTF16: usize = 12;
const WORD_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const PROGRAM_WRITE_SUPPRESSION: Duration = Duration::from_millis(1500);
const MAX_EVENTS_PER_REQUEST: usize = 50;

#[derive(Default)]
pub(crate) struct OwnWordCache {
    origin: Option<String>,
    fetched_at: Option<Instant>,
    words: Vec<OwnWord>,
    loading: bool,
}

impl OwnWordCache {
    fn begin_refresh(&mut self, origin: &str) -> bool {
        if self.origin.as_deref() != Some(origin) {
            self.origin = Some(origin.to_owned());
            self.fetched_at = None;
            self.words.clear();
            self.loading = false;
        }
        if self.loading || self.fetched_at.is_some_and(|at| at.elapsed() < WORD_CACHE_TTL) {
            return false;
        }
        self.loading = true;
        true
    }

    fn replace(&mut self, origin: String, words: Vec<OwnWord>) {
        self.origin = Some(origin);
        self.fetched_at = Some(Instant::now());
        self.words = words;
        self.loading = false;
    }

    fn failed(&mut self) {
        self.loading = false;
    }

    fn fresh(&self, origin: &str) -> Option<Vec<OwnWord>> {
        (self.origin.as_deref() == Some(origin) && self.fetched_at.is_some_and(|at| at.elapsed() < WORD_CACHE_TTL))
            .then(|| self.words.clone())
    }
}

/// One field's uncredited typing burst. `before` is the text at the start of
/// the burst (the last text a settled check already accounted for); `after`
/// is the latest observed text. Keeping the burst open across separators,
/// deletions and repeated polls is what lets a word count once the learner
/// has moved past it, instead of only when a letter lands inside it.
#[derive(Debug, Clone)]
struct ChangeObservation {
    before: String,
    after: String,
    program: ProgramKind,
    event_time: UtcEventTime,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct UtcEventTime {
    day: String,
    occurred_at: String,
}

static OBSERVATIONS: LazyLock<Mutex<HashMap<u64, ChangeObservation>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static SUPPRESSED_WRITES: LazyLock<Mutex<HashMap<u64, Instant>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn clear_observations() {
    lock(&OBSERVATIONS).clear();
}

/// Starts a bounded refresh before an edit is likely to need the dictionary.
pub fn refresh_words(app: &AppHandle) {
    let state = app.state::<AppState>();
    let origin = state.origin();
    if !lock(&state.own_words).begin_refresh(&origin) {
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<AppState>();
        let Some(session) = tauri::async_runtime::block_on(state::working_session(&state)) else {
            lock(&state.own_words).failed();
            return;
        };
        match tauri::async_runtime::block_on(state.client.own_words(&session)) {
            Ok(words) => lock(&state.own_words).replace(session.server.origin().ascii_serialization(), words),
            Err(_) => lock(&state.own_words).failed(),
        }
    });
}

/// Marks a gloss write or paste so its Accessibility value notification cannot
/// be mistaken for text the learner typed independently.
pub fn suppress_program_write(token: u64) {
    lock(&SUPPRESSED_WRITES).insert(token, Instant::now() + PROGRAM_WRITE_SUPPRESSION);
    lock(&OBSERVATIONS).remove(&token);
}

/// Called only after an Accessibility value change in an enabled app.
pub fn observe_text_change(
    token: u64,
    before: &str,
    after: &str,
    program_name: &str,
    settings: &crate::settings::Settings,
) {
    let now = Instant::now();
    let event_time = utc_event_time(SystemTime::now());
    let suppressed = {
        let mut writes = lock(&SUPPRESSED_WRITES);
        matches!(writes.remove(&token), Some(until) if until >= now)
    };
    if suppressed || crate::settings::checking_suppressed(program_name, settings) {
        lock(&OBSERVATIONS).remove(&token);
        return;
    }

    let before = crate::text::normalize(before);
    let after = crate::text::normalize(after);
    if before == after {
        // A repeated poll of unchanged text is not an edit: it must not
        // discard a burst that is still waiting for its settled check.
        return;
    }
    let Some((_, _, inserted)) = changed_text(&before, &after) else {
        return;
    };
    if crate::text::utf16_len(inserted) > PASTE_THRESHOLD_UTF16 {
        // One bulk insert is a paste, never typing. Dropping the burst here
        // moves the baseline past it, so its words can never become newly
        // typed evidence; typing after the paste starts a fresh burst.
        lock(&OBSERVATIONS).remove(&token);
        return;
    }
    // Separators, punctuation, deletions and non-English words typed between
    // English words all keep the burst open: only the completion step decides
    // what counts, from the burst start to the latest text.
    let mut observations = lock(&OBSERVATIONS);
    let continues = observations.get(&token).is_some_and(|pending| pending.after == before);
    if continues {
        let pending = observations.get_mut(&token).expect("checked above");
        pending.after = after;
        pending.program = program_kind(program_name);
        pending.event_time = event_time;
    } else {
        // No burst yet, or the field changed in a way this poll did not see
        // step by step: start from the text before this change, so nothing
        // unobserved is credited as typed.
        observations
            .insert(token, ChangeObservation { before, after, program: program_kind(program_name), event_time });
    }
}

/// Completes an observed typing change after the local checker has returned.
/// A spelling error targeting one of the learner's words is recorded as an
/// error event instead of as independent correct use. `skipped` holds the parts
/// of the text the shared core leaves alone, such as code.
pub fn complete_local_check(
    app: &AppHandle,
    token: u64,
    text: &str,
    suggestions: &[Suggestion],
    skipped: &[(usize, usize)],
) {
    // A stale check answer for older text must not consume a burst that has
    // already moved on to the next phrase: only the latest text completes it.
    if !lock(&OBSERVATIONS).get(&token).is_some_and(|pending| pending.after == text) {
        return;
    }
    let Some(words) = cached_words(app) else {
        // Keep the burst unadvanced until the dictionary is available, so a
        // cold cache costs nothing that was typed.
        refresh_words(app);
        return;
    };
    let pending = {
        let mut observations = lock(&OBSERVATIONS);
        if !observations.get(&token).is_some_and(|pending| pending.after == text) {
            return;
        }
        observations.remove(&token).expect("the checked observation is present")
    };
    let events = events_for_completed_typing(
        &pending.before,
        &pending.after,
        suggestions,
        skipped,
        &words,
        pending.program,
        &pending.event_time,
    );
    send_events(app, events);
}

fn touches_any(changed: (usize, usize), ranges: &[(usize, usize)]) -> bool {
    ranges.iter().any(|&(start, end)| changed.0 < end && start < changed.1)
}

/// Records learned words in a correction only after gloss successfully writes
/// or pastes the accepted correction.
pub fn record_assisted(app: &AppHandle, replacements: &[String], program_name: &str) {
    let Some(words) = cached_words(app) else {
        refresh_words(app);
        return;
    };
    let event_time = utc_event_time(SystemTime::now());
    let events = events_for_assisted(replacements, &words, program_kind(program_name), &event_time);
    send_events(app, events);
}

fn cached_words(app: &AppHandle) -> Option<Vec<OwnWord>> {
    let state = app.state::<AppState>();
    let origin = state.origin();
    lock(&state.own_words).fresh(&origin)
}

fn send_events(app: &AppHandle, events: Vec<WritingEvent>) {
    if events.is_empty() {
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<AppState>();
        let Some(session) = tauri::async_runtime::block_on(state::working_session(&state)) else {
            return;
        };
        let today = crate::daily_words::utc_today();
        deliver_and_refresh(
            &events,
            &today,
            |batch| tauri::async_runtime::block_on(state.client.record_writing_events(&session, batch)).ok(),
            || crate::daily_words::request_refresh(&app),
        );
    });
}

/// Sends batches and reports whether any successful answer recorded an
/// independent use. A failed batch refreshes nothing; the next successful
/// independent event or the day timer will ask again.
fn deliver_events<F>(events: &[WritingEvent], today: &str, mut deliver: F) -> bool
where
    F: FnMut(&[WritingEvent]) -> Option<WritingEventsResponse>,
{
    let mut counted = false;
    for batch in events.chunks(MAX_EVENTS_PER_REQUEST) {
        if let Some(response) = deliver(batch) {
            counted |= response.counted_independent_use_on(today);
        }
    }
    counted
}

/// Delivery plus the one side effect that depends on it. The refresh closure
/// is injected so tests can count calls without an app handle.
fn deliver_and_refresh<F, R>(events: &[WritingEvent], today: &str, deliver: F, refresh: R) -> bool
where
    F: FnMut(&[WritingEvent]) -> Option<WritingEventsResponse>,
    R: FnOnce(),
{
    let counted = deliver_events(events, today, deliver);
    if counted {
        refresh();
    }
    counted
}

fn program_kind(name: &str) -> ProgramKind {
    let name = name.to_ascii_lowercase();
    if ["safari", "chrome", "firefox", "edge", "brave", "arc", "opera", "vivaldi", "dia"]
        .iter()
        .any(|app| name.contains(app))
    {
        ProgramKind::Browser
    } else if ["mail", "outlook", "thunderbird", "mimestream", "spark mail"].iter().any(|app| name.contains(app)) {
        ProgramKind::Mail
    } else if ["messages", "slack", "teams", "discord", "telegram", "whatsapp", "signal", "wechat", "zoom"]
        .iter()
        .any(|app| name.contains(app))
    {
        ProgramKind::Chat
    } else if ["word", "pages", "notion", "obsidian", "textedit", "libreoffice", "notes"]
        .iter()
        .any(|app| name.contains(app))
    {
        ProgramKind::Documents
    } else {
        ProgramKind::Other
    }
}

/// Credits words that a typing burst completed. `before` is the burst start
/// (text already accounted for), `after` the latest text a settled check ran
/// on. A word counts when it is a whole token in `after` that the burst
/// touched and that was not already matched at `before`. Tokens only end at
/// a non-letter or at the end of the text, so a non-final token is complete
/// by a space, a sign or the next phrase, and a final token is complete
/// because this settled check is the pause after it. The paste rule is not
/// re-checked here: it was applied to every single observed change, and a
/// burst spans many small changes whose total may exceed the paste size.
fn events_for_completed_typing(
    before: &str,
    after: &str,
    suggestions: &[Suggestion],
    skipped: &[(usize, usize)],
    words: &[OwnWord],
    program: ProgramKind,
    event_time: &UtcEventTime,
) -> Vec<WritingEvent> {
    if before == after || !is_english_text(after) {
        return Vec::new();
    }
    let typed_range = changed_text(before, after).map(|(start, end, _)| (start, end)).unwrap_or((0, 0));
    let previous = matched_word_ids(before, words);
    let newly_written: HashSet<String> = matched_token_ranges(after, words)
        .into_iter()
        .filter(|(word_id, ranges)| {
            !previous.contains(word_id)
                && ranges.iter().any(|&(start, end)| {
                    start < typed_range.1 && typed_range.0 < end && !touches_any((start, end), skipped)
                })
        })
        .map(|(word_id, _)| word_id)
        .collect();

    let mut mistaken = HashSet::new();
    for suggestion in suggestions {
        if suggestion.category != SuggestionCategory::Error
            || suggestion.start >= typed_range.1
            || typed_range.0 >= suggestion.end
            || touches_any((suggestion.start, suggestion.end), skipped)
            || !has_only_ascii_letters(&suggestion.replacement)
        {
            continue;
        }
        mistaken.extend(matched_word_ids(&suggestion.replacement, words));
    }
    if newly_written.is_empty() && mistaken.is_empty() {
        return Vec::new();
    }

    let mut events = Vec::new();
    for word_id in newly_written.union(&mistaken) {
        let kind = if mistaken.contains(word_id) {
            WritingEventKind::OwnWordWrong
        } else {
            WritingEventKind::IndependentWriting
        };
        events.push(WritingEvent {
            word_id: word_id.clone(),
            kind,
            day: event_time.day.clone(),
            occurred_at: event_time.occurred_at.clone(),
            program_kind: program,
        });
    }
    events.sort_by(|left, right| left.word_id.cmp(&right.word_id));
    events
}

fn events_for_assisted(
    replacements: &[String],
    words: &[OwnWord],
    program: ProgramKind,
    event_time: &UtcEventTime,
) -> Vec<WritingEvent> {
    let mut ids = HashSet::new();
    for replacement in replacements {
        if has_only_ascii_letters(replacement) {
            ids.extend(matched_word_ids(replacement, words));
        }
    }
    let mut events: Vec<_> = ids
        .into_iter()
        .map(|word_id| WritingEvent {
            word_id,
            kind: WritingEventKind::AssistedUse,
            day: event_time.day.clone(),
            occurred_at: event_time.occurred_at.clone(),
            program_kind: program,
        })
        .collect();
    events.sort_by(|left, right| left.word_id.cmp(&right.word_id));
    events
}

fn changed_text<'a>(before: &str, after: &'a str) -> Option<(usize, usize, &'a str)> {
    if before == after {
        return None;
    }
    let before_chars: Vec<char> = before.chars().collect();
    let after_chars: Vec<char> = after.chars().collect();
    let mut prefix = 0;
    while prefix < before_chars.len() && prefix < after_chars.len() && before_chars[prefix] == after_chars[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < before_chars.len().saturating_sub(prefix)
        && suffix < after_chars.len().saturating_sub(prefix)
        && before_chars[before_chars.len() - 1 - suffix] == after_chars[after_chars.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let start = after.char_indices().nth(prefix).map(|(byte, _)| byte).unwrap_or(after.len());
    let end_char = after_chars.len().saturating_sub(suffix);
    let end = after.char_indices().nth(end_char).map(|(byte, _)| byte).unwrap_or(after.len());
    Some((crate::text::utf16_len(&after[..start]), crate::text::utf16_len(&after[..end]), &after[start..end]))
}

const STRONG_ENGLISH_ANCHORS: &[&str] = &[
    "the",
    "you",
    "with",
    "that",
    "this",
    "these",
    "those",
    "your",
    "our",
    "their",
    "there",
    "here",
    "what",
    "when",
    "where",
    "who",
    "why",
    "how",
    "have",
    "has",
    "had",
    "been",
    "from",
    "but",
    "and",
    "of",
    "we",
    "they",
    "i",
    "it",
    "is",
    "were",
    "not",
    "does",
    "did",
    "my",
    "his",
    "her",
    "don't",
    "doesn't",
    "didn't",
    "can't",
    "won't",
    "isn't",
    "aren't",
    "wasn't",
    "weren't",
    "i'm",
    "i've",
    "i'll",
    "i'd",
    "you're",
    "it's",
    "that's",
    "there's",
    "we're",
    "they're",
    "let's",
    "couldn't",
    "wouldn't",
    "shouldn't",
];

const COMMON_ENGLISH_WORDS: &[&str] = &[
    "a",
    "an",
    "me",
    "he",
    "she",
    "for",
    "to",
    "as",
    "at",
    "by",
    "on",
    "or",
    "so",
    "if",
    "no",
    "yes",
    "okay",
    "please",
    "thank",
    "thanks",
    "hello",
    "good",
    "morning",
    "afternoon",
    "evening",
    "meeting",
    "need",
    "needs",
    "want",
    "move",
    "moved",
    "moving",
    "friday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "saturday",
    "sunday",
    "today",
    "tomorrow",
    "time",
    "day",
    "week",
    "work",
    "plan",
    "great",
    "idea",
    "really",
    "just",
    "would",
    "could",
    "should",
    "will",
    "can",
    "get",
    "got",
    "make",
    "made",
    "go",
    "going",
    "went",
    "come",
    "came",
    "see",
    "know",
    "think",
    "like",
    "about",
    "after",
    "before",
    "now",
    "then",
    "because",
    "very",
];

const SPANISH_STOP_WORDS: &[&str] = &["el", "la", "los", "las", "un", "una", "unos", "unas", "del", "al", "que"];

/// Fails closed unless the surrounding field has distinct English evidence.
/// Short ambiguous text and clear Spanish forms lose a learning event rather
/// than crediting another language. Words in another alphabet carry no
/// English evidence either way: `language_tokens` drops them, so one
/// non-English word no longer disables the English around it, while a field
/// that is mostly that word still has too few English tokens to pass.
fn is_english_text(text: &str) -> bool {
    let tokens = language_tokens(text);
    if tokens.len() < 2 {
        return false;
    }
    if has_spanish_evidence(&tokens) {
        return false;
    }
    let anchors: HashSet<&str> =
        tokens.iter().filter(|token| STRONG_ENGLISH_ANCHORS.contains(&token.as_str())).map(String::as_str).collect();
    let common = tokens
        .iter()
        .filter(|token| {
            STRONG_ENGLISH_ANCHORS.contains(&token.as_str()) || COMMON_ENGLISH_WORDS.contains(&token.as_str())
        })
        .count();
    if tokens.len() <= 3 {
        // Two known-function-word tokens in a short text are distinct English
        // evidence even when the remaining token is the learned word itself.
        return common >= 2
            && tokens.iter().any(|token| token != "i" && STRONG_ENGLISH_ANCHORS.contains(&token.as_str()));
    }
    anchors.len() >= 2 && common * 5 >= tokens.len() * 2
}

fn has_spanish_evidence(tokens: &[String]) -> bool {
    let stop_words: HashSet<&str> =
        tokens.iter().map(String::as_str).filter(|token| SPANISH_STOP_WORDS.contains(token)).collect();
    let participles: HashSet<&str> =
        tokens.iter().map(String::as_str).filter(|token| is_spanish_verb_form(token)).collect();
    stop_words.len() >= 2 || (!stop_words.is_empty() && participles.len() >= 2) || participles.len() >= 3
}

fn is_spanish_verb_form(token: &str) -> bool {
    ["ados", "adas", "idos", "idas", "ado", "ada", "ido", "ida", "ando", "iendo"]
        .iter()
        .any(|ending| token.len() > ending.len() && token.ends_with(ending))
}

fn has_only_ascii_letters(text: &str) -> bool {
    text.chars().all(|character| !character.is_alphabetic() || character.is_ascii())
}

fn language_tokens(text: &str) -> Vec<String> {
    text.split(|character: char| !character.is_alphabetic() && character != '\'' && character != '’')
        .filter_map(|token| {
            let token = token.trim_matches(|character| character == '\'' || character == '’');
            // A token with any non-ASCII letter is a word in another language:
            // it neither counts for nor against the English evidence.
            let token = token.replace('’', "'");
            (!token.is_empty() && token.is_ascii()).then(|| token.to_ascii_lowercase())
        })
        .collect()
}

#[derive(Debug, Clone)]
struct Token {
    value: String,
    start: usize,
    end: usize,
    utf16_start: usize,
    utf16_end: usize,
}

fn tokens(text: &str) -> Vec<Token> {
    let mut found = Vec::new();
    let mut start = None;
    let mut utf16_end = 0;
    for (byte, character) in text.char_indices() {
        if character.is_alphabetic() {
            start.get_or_insert((byte, utf16_end));
        } else if let Some((begin, utf16_start)) = start.take() {
            found.push(Token {
                value: text[begin..byte].to_ascii_lowercase(),
                start: begin,
                end: byte,
                utf16_start,
                utf16_end,
            });
        }
        utf16_end += character.len_utf16();
    }
    if let Some((begin, utf16_start)) = start {
        found.push(Token {
            value: text[begin..].to_ascii_lowercase(),
            start: begin,
            end: text.len(),
            utf16_start,
            utf16_end,
        });
    }
    found
}

const IRREGULAR: &[&[&str]] = &[
    &["take", "takes", "taking", "took", "taken"],
    &["get", "gets", "getting", "got", "gotten"],
    &["go", "goes", "going", "went", "gone"],
    &["make", "makes", "making", "made"],
    &["bring", "brings", "bringing", "brought"],
    &["put", "puts", "putting"],
    &["run", "runs", "running", "ran"],
    &["come", "comes", "coming", "came"],
    &["set", "sets", "setting"],
    &["keep", "keeps", "keeping", "kept"],
    &["break", "breaks", "breaking", "broke", "broken"],
    &["hold", "holds", "holding", "held"],
    &["leave", "leaves", "leaving", "left"],
    &["give", "gives", "giving", "gave", "given"],
];

fn forms(word: &str) -> HashSet<String> {
    let word = word.to_ascii_lowercase().replace('’', "'");
    if let Some(group) = IRREGULAR.iter().find(|group| group.contains(&word.as_str())) {
        return group.iter().map(|form| (*form).to_owned()).collect();
    }
    let mut result = HashSet::from([word.clone()]);
    const FIXED: &[&str] = &[
        "a", "an", "the", "to", "of", "off", "on", "in", "at", "by", "for", "with", "as", "and", "or", "is", "was",
        "has", "this", "it",
    ];
    if FIXED.contains(&word.as_str()) || word.len() < 3 {
        return result;
    }
    if word.ends_with("ies") {
        result.insert(format!("{}y", &word[..word.len() - 3]));
    }
    if word.ends_with('s') && !["ss", "us", "is"].iter().any(|ending| word.ends_with(ending)) {
        result.insert(word[..word.len() - 1].to_owned());
    }
    if ["ches", "shes", "xes", "zes", "oes"].iter().any(|ending| word.ends_with(ending)) {
        result.insert(word[..word.len() - 2].to_owned());
    }
    if word.ends_with("ied") {
        result.insert(format!("{}y", &word[..word.len() - 3]));
    }
    if word.ends_with("ed") {
        let stem = &word[..word.len() - 2];
        result.insert(stem.to_owned());
        if ends_double(stem) {
            result.insert(without_last_char(stem).to_owned());
        }
        result.insert(word[..word.len() - 1].to_owned());
    }
    if word.ends_with("ing") {
        let stem = &word[..word.len() - 3];
        result.insert(stem.to_owned());
        result.insert(format!("{stem}e"));
        if ends_double(stem) {
            result.insert(without_last_char(stem).to_owned());
        }
    }
    if word.ends_with("ly") && word.len() > 4 && !["early", "hardly", "barely"].contains(&word.as_str()) {
        let base = &word[..word.len() - 2];
        result.insert(base.to_owned());
        if base.ends_with('i') {
            result.insert(format!("{}y", base.strip_suffix('i').unwrap_or(base)));
        }
        result.insert(format!("{base}le"));
        if base.ends_with('u') {
            result.insert(format!("{base}e"));
        }
    }
    result.insert(format!("{word}s"));
    if ["ch", "sh", "x", "z", "o"].iter().any(|ending| word.ends_with(ending)) {
        result.insert(format!("{word}es"));
    }
    if word.ends_with('y')
        && word.chars().rev().nth(1).is_some_and(|letter| !matches!(letter, 'a' | 'e' | 'i' | 'o' | 'u'))
    {
        result.insert(format!("{}ies", &word[..word.len() - 1]));
        result.insert(format!("{}ied", &word[..word.len() - 1]));
    }
    result.insert(if word.ends_with('e') { format!("{word}d") } else { format!("{word}ed") });
    result.insert(if word.ends_with('e') { format!("{}ing", &word[..word.len() - 1]) } else { format!("{word}ing") });
    result
}

/// `word` without its last character, whatever its width in bytes.
fn without_last_char(word: &str) -> &str {
    let mut chars = word.chars();
    chars.next_back();
    chars.as_str()
}

fn ends_double(word: &str) -> bool {
    let mut chars = word.chars().rev();
    chars.next().zip(chars.next()).is_some_and(|(last, previous)| last == previous)
}

fn matched_word_ids(text: &str, words: &[OwnWord]) -> HashSet<String> {
    matched_token_ranges(text, words).into_keys().collect()
}

/// Whole-token matches as UTF-16 ranges of the full match (one range per
/// occurrence), so completion can test word boundaries and skipped ranges.
fn matched_token_ranges(text: &str, words: &[OwnWord]) -> HashMap<String, Vec<(usize, usize)>> {
    let actual = tokens(text);
    let mut matches: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
    for word in words {
        if !has_only_ascii_letters(&word.text) {
            continue;
        }
        let target = tokens(&word.text);
        if target.is_empty() || target.len() > actual.len() {
            continue;
        }
        let target_forms: Vec<_> = target.iter().map(|token| forms(&token.value)).collect();
        for index in 0..=actual.len() - target.len() {
            let matching_forms = target_forms
                .iter()
                .zip(&actual[index..index + target.len()])
                .all(|(target_forms, current)| target_forms.contains(&current.value));
            if !matching_forms {
                continue;
            }
            let separators_match = (0..target.len().saturating_sub(1)).all(|offset| {
                let actual_gap = &text[actual[index + offset].end..actual[index + offset + 1].start];
                let expected_gap = &word.text[target[offset].end..target[offset + 1].start];
                if expected_gap.chars().all(char::is_whitespace) {
                    actual_gap.chars().all(char::is_whitespace)
                } else {
                    expected_gap == actual_gap
                }
            });
            if separators_match {
                let start = actual[index].utf16_start;
                let end = actual[index + target.len() - 1].utf16_end;
                matches.entry(word.id.clone()).or_default().push((start, end));
            }
        }
    }
    matches
}

fn utc_event_time(at: SystemTime) -> UtcEventTime {
    let elapsed = at.duration_since(UNIX_EPOCH).unwrap_or_default();
    let seconds = elapsed.as_secs();
    let day = utc_day_from_epoch_days((seconds / 86_400) as i64);
    let seconds_of_day = seconds % 86_400;
    let hour = seconds_of_day / 3_600;
    let minute = (seconds_of_day % 3_600) / 60;
    let second = seconds_of_day % 60;
    UtcEventTime {
        day: day.clone(),
        occurred_at: format!("{day}T{hour:02}:{minute:02}:{second:02}.{:03}Z", elapsed.subsec_millis()),
    }
}

pub fn utc_day_string(days: i64) -> String {
    utc_day_from_epoch_days(days)
}

fn utc_day_from_epoch_days(days: i64) -> String {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let mut year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    year += i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn changed_text_reports_utf16_offsets_for_awkward_text() {
        for before in crate::text::corpus::texts() {
            for after in crate::text::corpus::texts() {
                if let Some((start, end, text)) = changed_text(&before, &after) {
                    let units: Vec<u16> = after.encode_utf16().collect();
                    assert!(start <= end && end <= units.len(), "{start}..{end} in {after:?}");
                    assert_eq!(String::from_utf16(&units[start..end]).unwrap(), text);
                }
            }
        }
    }

    #[test]
    fn word_forms_never_cut_inside_a_multi_byte_character() {
        // Own words are matched through ASCII-only tokens, but `forms` takes
        // any string and must not depend on that.
        for word in [
            "\u{e9}y",
            "\u{e9}\u{e9}ed",
            "\u{e9}\u{e9}ing",
            "\u{43f}\u{440}\u{438}y",
            "caf\u{e9}ly",
            "\u{1F600}y",
            "\u{1F600}\u{1F600}ed",
        ] {
            let forms = forms(word);
            assert!(forms.contains(&word.to_ascii_lowercase()), "{word:?}");
        }
    }

    use crate::api::RecordedWritingEvent;

    fn record_response_on(day: &str, kinds: &[WritingEventKind]) -> WritingEventsResponse {
        WritingEventsResponse {
            recorded: kinds
                .iter()
                .enumerate()
                .map(|(index, kind)| RecordedWritingEvent {
                    word_id: format!("word-{index}"),
                    kind: *kind,
                    day: day.into(),
                })
                .collect(),
        }
    }

    fn record_response(kinds: &[WritingEventKind]) -> WritingEventsResponse {
        record_response_on("2026-11-19", kinds)
    }

    fn writing_event(index: usize) -> WritingEvent {
        WritingEvent {
            word_id: format!("word-{index}"),
            kind: WritingEventKind::IndependentWriting,
            day: "2026-11-19".into(),
            occurred_at: "2026-11-19T08:00:00.123Z".into(),
            program_kind: ProgramKind::Documents,
        }
    }

    fn own_word(id: &str, text: &str) -> OwnWord {
        OwnWord { id: id.to_owned(), text: text.to_owned() }
    }

    fn test_event_time(day: &str) -> UtcEventTime {
        UtcEventTime { day: day.into(), occurred_at: format!("{day}T08:00:00.123Z") }
    }

    fn suggestion(id: &str, start: usize, end: usize, original: &str, replacement: &str) -> Suggestion {
        Suggestion {
            id: id.into(),
            source: "local".into(),
            category: SuggestionCategory::Error,
            start,
            end,
            original: original.into(),
            replacement: replacement.into(),
            reason: "Spelling".into(),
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
    fn records_typed_accepted_and_mistaken_words_as_identity_only_events() {
        let words = [own_word("delay-id", "delay"), own_word("receive-id", "receive")];
        let event_time = test_event_time("2026-11-19");
        assert!(matched_word_ids("We delaye", &words).is_empty(), "partial tokens are not evidence");
        let typed_before = "We have delaye the meeting";
        let typed_after = "We have delayed the meeting";
        let written = events_for_completed_typing(
            typed_before,
            typed_after,
            &[],
            &[],
            &words,
            ProgramKind::Documents,
            &event_time,
        );
        assert!(
            written
                .iter()
                .any(|event| event.word_id == "delay-id" && event.kind == WritingEventKind::IndependentWriting)
        );

        let accepted = events_for_assisted(&["receive it".into()], &words, ProgramKind::Mail, &event_time);
        assert_eq!(
            accepted,
            vec![WritingEvent {
                word_id: "receive-id".into(),
                kind: WritingEventKind::AssistedUse,
                day: "2026-11-19".into(),
                occurred_at: "2026-11-19T08:00:00.123Z".into(),
                program_kind: ProgramKind::Mail,
            }]
        );

        let wrong_before = "I will reiceiv the file tomorrow";
        let wrong_after = "I will reiceive the file tomorrow";
        let wrong = events_for_completed_typing(
            wrong_before,
            wrong_after,
            &[suggestion("spell", 7, 15, "reiceive", "receive")],
            &[],
            &words,
            ProgramKind::Chat,
            &event_time,
        );
        assert_eq!(
            wrong,
            vec![WritingEvent {
                word_id: "receive-id".into(),
                kind: WritingEventKind::OwnWordWrong,
                day: "2026-11-19".into(),
                occurred_at: "2026-11-19T08:00:00.123Z".into(),
                program_kind: ProgramKind::Chat,
            }]
        );
        let serialized = serde_json::to_string(&[written, accepted, wrong]).unwrap();
        assert!(serialized.contains("\"occurredAt\":\"2026-11-19T08:00:00.123Z\""));
        assert!(!serialized.contains("We delayed the plan"));
        assert!(!serialized.contains("I will reiceive"));
    }

    #[test]
    fn a_word_typed_inside_a_part_that_is_left_alone_does_not_count() {
        let code = [(10, 40), (60, 70)];
        assert!(touches_any((12, 13), &code));
        assert!(touches_any((69, 72), &code));
        assert!(!touches_any((40, 41), &code));
        assert!(!touches_any((0, 5), &[]));
    }

    #[test]
    fn completion_credits_a_word_finished_by_a_space_a_sign_the_next_phrase_or_a_pause() {
        let words = [own_word("delay-id", "delay"), own_word("hotel-id", "hotel")];
        let event_time = test_event_time("2026-11-19");
        let credit = |before: &str, after: &str, word_id: &str| {
            events_for_completed_typing(before, after, &[], &[], &words, ProgramKind::Documents, &event_time)
                .iter()
                .any(|event| event.word_id == word_id && event.kind == WritingEventKind::IndependentWriting)
        };
        assert!(credit("We have delaye", "We have delayed ", "delay-id"), "finished by the following space");
        assert!(credit("We have booked the hote", "We have booked the hotel.", "hotel-id"), "finished by a sign");
        assert!(
            credit("We have delaye", "We have delayed, the meeting today", "delay-id"),
            "finished before the next phrase"
        );
        assert!(credit("We have booked the hote", "We have booked the hotel", "hotel-id"), "finished by the pause");
        assert!(credit("We have delaye", "We have delayed", "delay-id"), "a short sentence ending in the word");
        assert!(
            !credit("We have booked the hotel", "We have booked the hotel ", "hotel-id"),
            "a word already matched at the burst start is not counted again"
        );
        assert!(
            !credit("We have booked the hote", "We have booked the hote", "hotel-id"),
            "a partial token is not a completed word"
        );
    }

    #[test]
    fn completion_ignores_a_word_inside_a_skipped_part_and_keeps_mistakes() {
        let words = [own_word("delay-id", "delay"), own_word("receive-id", "receive")];
        let event_time = test_event_time("2026-11-19");
        // UTF-16 range of "delayed" in the after text.
        let skipped = [(8, 15)];
        assert!(
            events_for_completed_typing(
                "We have delaye",
                "We have delayed ",
                &[],
                &skipped,
                &words,
                ProgramKind::Chat,
                &event_time
            )
            .is_empty(),
            "the shared core leaves this part alone"
        );
        let wrong = events_for_completed_typing(
            "I will reiceiv the file tomorrow",
            "I will reiceive the file tomorrow",
            &[suggestion("spell", 7, 15, "reiceive", "receive")],
            &[],
            &words,
            ProgramKind::Chat,
            &event_time,
        );
        assert_eq!(wrong.len(), 1);
        assert_eq!(wrong[0].word_id, "receive-id");
        assert_eq!(wrong[0].kind, WritingEventKind::OwnWordWrong);
    }

    #[test]
    fn completion_survives_one_non_english_word_but_not_a_foreign_field() {
        let words = [own_word("hotel-id", "hotel")];
        let event_time = test_event_time("2026-11-19");
        let credit = |before: &str, after: &str| {
            events_for_completed_typing(before, after, &[], &[], &words, ProgramKind::Documents, &event_time)
                .iter()
                .any(|event| event.word_id == "hotel-id")
        };
        assert!(credit("Ma\u{f1}ana we have booked the hote", "Ma\u{f1}ana we have booked the hotel"));
        assert!(credit(
            "We have booked the hote \u{43c}\u{43e}\u{442}",
            "We have booked the hotel \u{43c}\u{43e}\u{442}"
        ));
        assert!(!credit("Bonjour nous avons le hote", "Bonjour nous avons le hotel"));
        assert!(!is_english_text("bonjour, d\u{e9}lai"));
        assert!(is_english_text("We’re booked at the hotel tomorrow"));
        let cafe = [own_word("cafe-id", "cafe")];
        assert!(matched_word_ids("the cafe\u{e9} is here", &cafe).is_empty());
        assert!(!is_english_text("\u{43c}\u{43e}\u{442} \u{43c}\u{43e}\u{442}"));
    }

    #[test]
    fn a_large_paste_non_english_text_and_gloss_write_are_never_independent_writing() {
        let word = own_word("delay-id", "delay");
        let words = [word];
        let event_time = test_event_time("2026-11-19");
        let pasted = "delay was pasted into this field";
        let paste = changed_text("", pasted).unwrap();
        assert!(paste.2.encode_utf16().count() > PASTE_THRESHOLD_UTF16);
        observe_text_change(81, "", pasted, "Pages", &crate::settings::Settings::default());
        assert!(lock(&OBSERVATIONS).get(&81).is_none(), "the paste rule lives at observation time");
        assert!(
            events_for_completed_typing("", "d\u{e9}lais", &[], &[], &words, ProgramKind::Other, &event_time)
                .is_empty()
        );

        let hotel = [own_word("hotel-id", "hotel")];
        let spanish_before = "Vamos al hote";
        let spanish_after = "Vamos al hotel";
        assert!(
            events_for_completed_typing(
                spanish_before,
                spanish_after,
                &[],
                &[],
                &hotel,
                ProgramKind::Documents,
                &event_time
            )
            .is_empty()
        );

        let repeated_has_before = "No has reservado el hote, no has pagado";
        let repeated_has_after = "No has reservado el hotel, no has pagado";
        assert!(!is_english_text(repeated_has_after));
        assert!(
            events_for_completed_typing(
                repeated_has_before,
                repeated_has_after,
                &[],
                &[],
                &hotel,
                ProgramKind::Documents,
                &event_time,
            )
            .is_empty()
        );
        observe_text_change(
            79,
            repeated_has_before,
            repeated_has_after,
            "Pages",
            &crate::settings::Settings::default(),
        );
        // The burst stays pending in memory, but completion credits nothing:
        // the language gate, not observation, is what rejects this text.
        let pending = lock(&OBSERVATIONS).remove(&79).expect("a small typed change is observed");
        assert!(
            events_for_completed_typing(
                &pending.before,
                &pending.after,
                &[],
                &[],
                &hotel,
                ProgramKind::Documents,
                &event_time,
            )
            .is_empty()
        );

        let english_before = "We have booked the hote";
        let english_after = "We have booked the hotel";
        assert_eq!(
            events_for_completed_typing(
                english_before,
                english_after,
                &[],
                &[],
                &hotel,
                ProgramKind::Documents,
                &event_time
            ),
            vec![WritingEvent {
                word_id: "hotel-id".into(),
                kind: WritingEventKind::IndependentWriting,
                day: "2026-11-19".into(),
                occurred_at: "2026-11-19T08:00:00.123Z".into(),
                program_kind: ProgramKind::Documents,
            }]
        );

        suppress_program_write(77);
        observe_text_change(77, "", "delay", "Notes", &crate::settings::Settings::default());
        assert!(lock(&OBSERVATIONS).get(&77).is_none());
    }

    #[test]
    fn disabled_programs_do_not_create_a_typing_observation() {
        let settings = crate::settings::Settings { disabled_programs: vec!["Mail".to_owned()], ..Default::default() };
        observe_text_change(78, "", "delay", "Mail", &settings);
        assert!(lock(&OBSERVATIONS).get(&78).is_none());
    }

    #[test]
    fn matching_uses_whole_tokens_and_bounded_english_inflections() {
        let words = [own_word("table", "table"), own_word("delay", "delay"), own_word("take", "take off")];
        assert_eq!(matched_word_ids("stable delays took off", &words), HashSet::from(["delay".into(), "take".into()]));
        assert!(!is_english_text("bonjour, délai"));
    }

    #[test]
    fn accepted_suggestions_match_only_the_replacement_and_map_program_kinds() {
        let words = [own_word("delay-id", "delay"), own_word("meeting-id", "meeting")];
        let event_time = test_event_time("2026-11-19");
        let events =
            events_for_assisted(&["delay after the meeting".into()], &words, ProgramKind::Browser, &event_time);
        assert_eq!(events.len(), 2);
        assert!(events.iter().all(|event| event.kind == WritingEventKind::AssistedUse));
        assert_eq!(program_kind("Apple Mail"), ProgramKind::Mail);
        assert_eq!(program_kind("Slack"), ProgramKind::Chat);
        assert_eq!(program_kind("Pages"), ProgramKind::Documents);
        assert_eq!(program_kind("Unknown app"), ProgramKind::Other);
    }

    #[test]
    fn capabilities_and_plist_do_not_request_input_monitoring() {
        let capabilities = concat!(
            include_str!("../capabilities/settings.json"),
            include_str!("../capabilities/panel.json"),
            include_str!("../capabilities/card.json"),
            include_str!("../capabilities/badge.json"),
            include_str!("../capabilities/dictation.json"),
        )
        .to_ascii_lowercase();
        let plist = include_str!("../Info.plist").to_ascii_lowercase();
        assert!(!capabilities.contains("input-monitor"));
        assert!(!capabilities.contains("keyboard"));
        assert!(!plist.contains("inputmonitoring"));
        assert!(!plist.contains("keyboard"));
    }

    #[test]
    fn word_refresh_waits_for_a_successful_today_independent_recording() {
        const TODAY: &str = "2026-11-19";
        let events: Vec<_> = (0..=MAX_EVENTS_PER_REQUEST).map(writing_event).collect();

        let mut calls = 0;
        assert!(!deliver_events(&events, TODAY, |_| {
            calls += 1;
            None
        }));
        assert_eq!(calls, 2, "failed batches never ask for a word refresh");

        assert!(!deliver_events(&events, TODAY, |_| Some(record_response(&[]))));
        assert!(!deliver_events(&events, TODAY, |_| Some(record_response(&[WritingEventKind::AssistedUse]))));
        assert!(!deliver_events(&events, TODAY, |_| Some(record_response(&[WritingEventKind::OwnWordWrong]))));
        assert!(
            !deliver_events(&events, TODAY, |_| {
                Some(record_response_on("2026-11-18", &[WritingEventKind::IndependentWriting]))
            }),
            "an old-day echo cannot change today's words"
        );

        // A counted independent word today in any batch is enough to refresh
        // once, while an assisted-only batch before it does not.
        let mut calls = 0;
        let counted = deliver_events(&events, TODAY, |batch| {
            calls += 1;
            let kind = if calls == 2 { WritingEventKind::IndependentWriting } else { WritingEventKind::AssistedUse };
            assert!(!batch.is_empty());
            Some(record_response(&[kind]))
        });
        assert!(counted);
        assert_eq!(calls, 2);

        // The refresh side effect runs once, and only for an independent word
        // recorded today: failed, empty, assisted-only and old-day deliveries
        // ask for nothing.
        let mut refreshes = 0;
        assert!(!deliver_and_refresh(&events, TODAY, |_| None, || refreshes += 1));
        assert!(!deliver_and_refresh(&events, TODAY, |_| Some(record_response(&[])), || refreshes += 1));
        assert!(!deliver_and_refresh(
            &events,
            TODAY,
            |_| Some(record_response(&[WritingEventKind::AssistedUse])),
            || refreshes += 1,
        ));
        assert!(!deliver_and_refresh(
            &events,
            TODAY,
            |_| Some(record_response_on("2026-11-18", &[WritingEventKind::IndependentWriting])),
            || refreshes += 1,
        ));
        assert_eq!(refreshes, 0);
        assert!(deliver_and_refresh(
            &events,
            TODAY,
            |_| Some(record_response(&[WritingEventKind::IndependentWriting])),
            || refreshes += 1,
        ));
        assert_eq!(refreshes, 1);

        assert!(!deliver_events(&[], TODAY, |_| panic!("an empty event list is never sent")));
    }

    #[test]
    fn a_space_after_a_typed_word_keeps_the_pending_from_before_the_word() {
        let words = [own_word("hotel-id", "hotel")];
        let settings = crate::settings::Settings::default();
        observe_text_change(9001, "We have booked the hote", "We have booked the hotel", "Pages", &settings);
        observe_text_change(9001, "We have booked the hotel", "We have booked the hotel ", "Pages", &settings);
        let pending = lock(&OBSERVATIONS).get(&9001).cloned().expect("the space must not discard the typed word");
        assert_eq!(pending.before, "We have booked the hote");
        assert_eq!(pending.after, "We have booked the hotel ");
        let newly: HashSet<String> = matched_word_ids(&pending.after, &words)
            .difference(&matched_word_ids(&pending.before, &words))
            .cloned()
            .collect();
        assert!(newly.contains("hotel-id"), "the word completed by the space is new typed evidence");
    }

    #[test]
    fn punctuation_and_the_next_phrase_do_not_discard_a_typed_word() {
        let words = [own_word("delay-id", "delay")];
        let settings = crate::settings::Settings::default();
        observe_text_change(9002, "We have delaye", "We have delayed", "Pages", &settings);
        observe_text_change(9002, "We have delayed", "We have delayed,", "Pages", &settings);
        observe_text_change(9002, "We have delayed,", "We have delayed, the", "Pages", &settings);
        observe_text_change(9002, "We have delayed, the", "We have delayed, the meeting", "Pages", &settings);
        let pending = lock(&OBSERVATIONS).get(&9002).cloned().expect("later typing must not discard the earlier word");
        assert_eq!(pending.before, "We have delaye");
        let newly: HashSet<String> = matched_word_ids(&pending.after, &words)
            .difference(&matched_word_ids(&pending.before, &words))
            .cloned()
            .collect();
        assert!(newly.contains("delay-id"));
    }

    #[test]
    fn a_typed_final_word_stays_pending_for_the_pause_that_follows() {
        let words = [own_word("delay-id", "delay")];
        let settings = crate::settings::Settings::default();
        observe_text_change(9003, "We have delaye", "We have delayed", "Pages", &settings);
        let pending = lock(&OBSERVATIONS).get(&9003).cloned().expect("a short typed sentence stays pending");
        let newly: HashSet<String> = matched_word_ids(&pending.after, &words)
            .difference(&matched_word_ids(&pending.before, &words))
            .cloned()
            .collect();
        assert!(newly.contains("delay-id"), "the final word is complete when typing pauses, with no separator");
    }

    #[test]
    fn one_non_english_word_in_the_field_does_not_disable_the_english_around_it() {
        let words = [own_word("hotel-id", "hotel")];
        let settings = crate::settings::Settings::default();
        let before = "Ma\u{f1}ana we have booked the hote";
        let after = "Ma\u{f1}ana we have booked the hotel";
        observe_text_change(9004, before, after, "Pages", &settings);
        let pending = lock(&OBSERVATIONS).get(&9004).cloned().expect("one foreign word must not clear the field");
        assert_eq!(pending.before, before);
        let newly: HashSet<String> = matched_word_ids(&pending.after, &words)
            .difference(&matched_word_ids(&pending.before, &words))
            .cloned()
            .collect();
        assert!(newly.contains("hotel-id"));
    }

    #[test]
    fn a_repeated_poll_of_the_same_text_keeps_the_pending_evidence() {
        let settings = crate::settings::Settings::default();
        observe_text_change(9005, "We have booked the hote", "We have booked the hotel", "Pages", &settings);
        observe_text_change(9005, "We have booked the hotel", "We have booked the hotel", "Pages", &settings);
        let pending = lock(&OBSERVATIONS).get(&9005).cloned().expect("an unchanged re-read is not a new edit");
        assert_eq!(pending.before, "We have booked the hote");
        assert_eq!(pending.after, "We have booked the hotel");
    }

    #[test]
    fn a_backspace_inside_a_typed_word_keeps_the_pending_evidence() {
        let settings = crate::settings::Settings::default();
        observe_text_change(9008, "We have booked the hote", "We have booked the hotel", "Pages", &settings);
        observe_text_change(9008, "We have booked the hotel", "We have booked the hote", "Pages", &settings);
        let pending =
            lock(&OBSERVATIONS).get(&9008).cloned().expect("deleting a letter is still the same typing burst");
        assert_eq!(pending.before, "We have booked the hote");
        assert_eq!(pending.after, "We have booked the hote");
    }

    #[test]
    fn a_paste_still_creates_no_evidence_and_later_typing_starts_after_it() {
        let words = [own_word("delay-id", "delay"), own_word("hotel-id", "hotel")];
        let settings = crate::settings::Settings::default();
        let pasted = "delay was pasted into this field today";
        assert!(crate::text::utf16_len(pasted) > PASTE_THRESHOLD_UTF16);
        observe_text_change(9006, "", pasted, "Pages", &settings);
        assert!(lock(&OBSERVATIONS).get(&9006).is_none(), "a bulk insert is never typed evidence");
        let after = format!("{pasted} the hotel");
        observe_text_change(9006, pasted, &after, "Pages", &settings);
        let pending = lock(&OBSERVATIONS).get(&9006).cloned().expect("typing after a paste is observed again");
        assert_eq!(pending.before, pasted, "the baseline moves past the paste");
        let newly: HashSet<String> = matched_word_ids(&pending.after, &words)
            .difference(&matched_word_ids(&pending.before, &words))
            .cloned()
            .collect();
        assert!(newly.contains("hotel-id"));
        assert!(!newly.contains("delay-id"), "the pasted word is never newly typed evidence");
    }

    #[test]
    fn a_program_write_still_creates_no_evidence() {
        let settings = crate::settings::Settings::default();
        suppress_program_write(9007);
        observe_text_change(9007, "", "delay", "Notes", &settings);
        assert!(lock(&OBSERVATIONS).get(&9007).is_none());
    }

    #[test]
    fn timestamp_conversion_returns_a_millisecond_utc_instant_and_matching_day() {
        let at = UNIX_EPOCH + Duration::from_millis(8 * 60 * 60 * 1_000 + 123);
        let event_time = utc_event_time(at);
        assert_eq!(event_time.day, "1970-01-01");
        assert_eq!(event_time.occurred_at, "1970-01-01T08:00:00.123Z");
        assert_eq!(&event_time.occurred_at[..10], event_time.day);
    }
}
