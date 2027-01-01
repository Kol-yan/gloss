//! The check shortcut: take the selection from the focused app, send it to
//! `POST /api/proofread`, show the suggestions in the floating panel, and
//! paste the corrected text back when the learner applies them.

use std::collections::VecDeque;
use std::ops::Range;
use std::sync::{LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::api::{ProofreadResponse, Session, Suggestion};
use crate::platform::{FocusedApp, PrivacyPane, TextField};
use crate::selection::{self, CaptureError};
use crate::shortcuts;
use crate::state::{self, AppState, lock};
use crate::text::{self, Edit, MAX_TEXT_UTF16};
use crate::windows;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PanelAction {
    OpenSettings,
    GrantAccessibility,
    OpenMicrophoneSettings,
}

/// What the panel shows. The panel window renders exactly this.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(tag = "phase", rename_all = "camelCase")]
pub enum PanelView {
    #[default]
    Idle,
    #[serde(rename_all = "camelCase")]
    Checking { preview: String },
    #[serde(rename_all = "camelCase")]
    Ready { text: String, suggestions: Vec<Suggestion>, held_back: bool },
    #[serde(rename_all = "camelCase")]
    Notice { title: String, detail: String, action: Option<PanelAction> },
}

/// Where the checked text came from, so Apply can write straight into it.
#[derive(Debug, Clone, PartialEq)]
pub enum Source {
    /// The field the selection was read from; `previous` is what it held.
    Field { field: TextField, previous: String },
    /// Read through the clipboard; Apply pastes into the app that had focus.
    Clipboard,
}

#[derive(Clone)]
struct CheckResult {
    text: String,
    response: ProofreadResponse,
    session: Option<Session>,
    recordable_ids: Vec<String>,
    source: Source,
    automatic: bool,
}

#[derive(Clone)]
pub struct LocalFieldCheck {
    field: TextField,
    text: String,
    suggestions: Vec<Suggestion>,
}

impl LocalFieldCheck {
    fn matches(&self, field: &TextField, text: &str) -> bool {
        self.field.token == field.token && self.text == text::normalize(text)
    }
}

#[derive(Default)]
pub struct PanelSession {
    // Bumped by every new check and every dismissal; work that finishes for
    // an older generation is dropped.
    generation: u64,
    view: PanelView,
    focus: Option<FocusedApp>,
    result: Option<CheckResult>,
    // An explicit shortcut can show a text-free handoff message even when
    // the extension owns the source. Keep the source for focus restoration.
    browser_notice: bool,
}

pub fn view(state: &AppState) -> PanelView {
    lock(&state.panel).view.clone()
}

/// Clears the visible panel and invalidates replies from the retired epoch.
#[cfg(target_os = "macos")]
pub fn clear_forgotten_result(app: &AppHandle, state: &AppState) {
    end_session(state);
    let _ = app.emit_to("panel", "panel", PanelView::Idle);
}

#[cfg(target_os = "macos")]
pub(crate) fn panel_source_owned(state: &AppState) -> bool {
    let source = lock(&state.panel).focus;
    source.is_some_and(|app| state.platform.writing_app_owned(app))
}

#[cfg(target_os = "macos")]
pub(crate) fn browser_notice_is_current(state: &AppState, generation: u64) -> bool {
    let panel = lock(&state.panel);
    panel.generation == generation && panel.browser_notice
}

#[cfg(target_os = "macos")]
pub(crate) fn browser_ownership_changed(app: &AppHandle, pid: i32) {
    crate::auto_check::runtime::browser_ownership_changed(pid);
    let state = app.state::<AppState>();
    let source = FocusedApp { pid };
    let mut panel = lock(&state.panel);
    if panel.browser_notice || panel.focus != Some(source) || !state.platform.writing_app_owned(source) {
        return;
    }
    panel.focus = None;
    reset_panel(&state, &mut panel);
    drop(panel);
    windows::hide_panel(app, "extension-owned");
}

pub fn remember_local_field(field: &TextField, text: &str, suggestions: Vec<Suggestion>, state: &AppState) {
    *lock(&state.local_field_check) =
        Some(LocalFieldCheck { field: field.clone(), text: text::normalize(text), suggestions });
}

fn local_suggestions(state: &AppState, field: &TextField, text: &str) -> Vec<Suggestion> {
    lock(&state.local_field_check)
        .as_ref()
        .filter(|checked| checked.matches(field, text))
        .map(|checked| checked.suggestions.clone())
        .unwrap_or_default()
}

/// Shows offline findings immediately, then checks only the current paragraph
/// with AI while the explicitly opened panel remains active.
pub fn open_field(app: &AppHandle, field: TextField) {
    let state = app.state::<AppState>();
    let generation = next_generation(&state, state.platform.focused_app());
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<AppState>();
        if !state.platform.writing_target_allowed(&field) {
            return;
        }
        let Some(current) = state.platform.read_text_field(&field) else {
            if !state.platform.writing_target_allowed(&field) {
                return;
            }
            notice_with_focus(
                &app,
                generation,
                "Couldn't read this field",
                "Return to the field and try again.",
                None,
                windows::PanelFocus::Keep,
            );
            return;
        };
        let normalized = text::normalize(&current.value);
        let local = local_suggestions(&state, &current, &normalized);
        let local_response = ProofreadResponse {
            text_hash: String::new(),
            suggestions: local.clone(),
            unknown: None,
            outdated: None,
            held_back: None,
            text_epoch: None,
            decisions_revision: None,
            settings_revision: None,
        };
        {
            let mut panel = lock(&state.panel);
            if panel.generation != generation {
                return;
            }
            panel.result = Some(CheckResult {
                text: normalized.clone(),
                response: local_response.clone(),
                session: None,
                recordable_ids: Vec::new(),
                source: Source::Field { field: current.clone(), previous: current.value.clone() },
                automatic: true,
            });
        }
        if !set_view(
            &app,
            generation,
            PanelView::Ready { text: normalized.clone(), suggestions: local.clone(), held_back: false },
        ) {
            return;
        }
        windows::show_panel(&app, windows::PanelFocus::Keep);

        let caret = normalized_caret(&current.value, current.selection);
        let (paragraph, range) = paragraph_at_caret(&normalized, Some((caret, 0)));
        let unfinished = u32::from(
            normalized_insertion_point(&current)
                .filter(|at| range.contains(at) || *at == range.end)
                .and_then(|at| unfinished_sentence_at_caret(paragraph, at - range.start))
                .is_some(),
        );
        let model_result = crate::auto_check::request_ai_if_panel_opened(
            windows::panel_visible(&app) && !paragraph.trim().is_empty(),
            || {
                tauri::async_runtime::block_on(proofread_with_session(
                    &state,
                    paragraph,
                    None,
                    || state.platform.writing_target_allowed(&current),
                    "panel",
                    unfinished,
                    0,
                    // A panel opening refreshes the current paragraph without
                    // granting it new authorization.
                    false,
                    current.token,
                    &normalized,
                ))
            },
        );
        let (response, session) = match model_result {
            Some(Ok(result)) => result,
            Some(Err(error)) => {
                log::info!("[gloss] panel: local results available, AI check unavailable ({})", error.log_code());
                return;
            }
            None => return,
        };
        if !state.platform.writing_target_allowed(&current) {
            return;
        }
        let unchanged = state
            .platform
            .read_text_field(&current)
            .is_some_and(|now| now.token == current.token && text::normalize(&now.value) == normalized);
        if !unchanged {
            notice_with_focus(
                &app,
                generation,
                "The text changed",
                "Pause typing and open suggestions again.",
                None,
                windows::PanelFocus::Keep,
            );
            return;
        }
        let recordable_ids = response.suggestions.iter().map(|suggestion| suggestion.id.clone()).collect();
        let mut merged = local;
        merged.extend(rebase_suggestions(response.suggestions, paragraph, range.start));
        merged.sort_by_key(|suggestion| (suggestion.start, suggestion.end));
        let response = ProofreadResponse { suggestions: merged, ..response };
        let result = CheckResult {
            text: normalized.clone(),
            response: response.clone(),
            session: Some(session),
            recordable_ids,
            source: Source::Field { field: current.clone(), previous: current.value.clone() },
            automatic: true,
        };
        {
            let mut panel = lock(&state.panel);
            if panel.generation != generation {
                return;
            }
            panel.result = Some(result);
        }
        let _ = set_view(
            &app,
            generation,
            PanelView::Ready {
                text: normalized,
                suggestions: response.suggestions,
                held_back: response.held_back.unwrap_or(false),
            },
        );
    });
}

/// Returns the paragraph containing the UTF-16 caret and its UTF-16 range in
/// the full field. Blank lines separate paragraphs; a missing selection uses
/// the end of the field.
fn paragraph_at_caret(text: &str, selection: Option<(usize, usize)>) -> (&str, Range<usize>) {
    let raw_caret = selection.map(|(start, _)| start).unwrap_or_else(|| text::utf16_len(text));
    let caret = byte_at_utf16(text, raw_caret).unwrap_or(text.len());
    let before = &text[..caret];
    let start_byte = before.rfind("\n\n").map(|index| index + 2).unwrap_or(0);
    let end_byte = text[caret..].find("\n\n").map(|index| caret + index).unwrap_or(text.len());
    let paragraph = &text[start_byte..end_byte];
    let start = text::utf16_len(&text[..start_byte]);
    let end = start + text::utf16_len(paragraph);
    (paragraph, start..end)
}

fn sentence_tail_unfinished(sentence: &str) -> bool {
    let tail = sentence.trim_end().trim_end_matches(['"', '\'', '”', '’', ')', ']']);
    !tail.is_empty() && !tail.ends_with(['.', '!', '?', '…'])
}

fn unfinished_sentence_at_caret(text: &str, caret_utf16: usize) -> Option<crate::auto_check::ai_schedule::Sentence> {
    let caret_byte = byte_at_utf16(text, caret_utf16)?;
    crate::auto_check::ai_schedule::split_sentences(text).into_iter().find(|sentence| {
        sentence.start <= caret_byte && caret_byte <= sentence.end && sentence_tail_unfinished(&sentence.text)
    })
}

/// A batch can omit cached neighbors or join sentences separated by line breaks.
/// Use the caret's occurrence in the field and match its text to the sent set.
pub(crate) fn unfinished_in_batch_at_caret(text: &str, batch: &[String], caret_utf16: Option<usize>) -> u32 {
    u32::from(
        caret_utf16
            .and_then(|caret| unfinished_sentence_at_caret(text, caret))
            .is_some_and(|sentence| batch.contains(&sentence.text)),
    )
}

pub(crate) fn normalized_insertion_point(field: &TextField) -> Option<usize> {
    let (location, length) = field.selection?;
    if length != 0 {
        return None;
    }
    let offset = location.checked_sub(field.slice.unwrap_or(0))?;
    let end = byte_at_utf16(&field.value, offset)?;
    Some(text::utf16_len(&text::normalize(&field.value[..end])))
}

fn byte_at_utf16(text: &str, units: usize) -> Option<usize> {
    if units == text::utf16_len(text) {
        return Some(text.len());
    }
    let mut count = 0;
    for (byte, character) in text.char_indices() {
        if count == units {
            return Some(byte);
        }
        count += character.len_utf16();
        if count > units {
            return None;
        }
    }
    None
}

fn normalized_caret(text: &str, selection: Option<(usize, usize)>) -> usize {
    let caret = selection.map(|(start, _)| start).unwrap_or_else(|| text::utf16_len(text));
    let prefix_end = byte_at_utf16(text, caret).unwrap_or(text.len());
    text::utf16_len(&text::normalize(&text[..prefix_end]))
}

fn rebase_suggestions(suggestions: Vec<Suggestion>, paragraph: &str, offset: usize) -> Vec<Suggestion> {
    let paragraph_length = text::utf16_len(paragraph);
    suggestions
        .into_iter()
        .filter_map(|mut suggestion| {
            if suggestion.start > suggestion.end || suggestion.end > paragraph_length {
                return None;
            }
            suggestion.start = suggestion.start.checked_add(offset)?;
            suggestion.end = suggestion.end.checked_add(offset)?;
            Some(suggestion)
        })
        .collect()
}

/// Called by the shortcut and the tray menu.
pub fn start(app: &AppHandle) {
    let state = app.state::<AppState>();
    let platform = state.platform.clone();
    let focus = platform.focused_app();
    log::info!("[gloss] check: shortcut pressed");

    // Pressing the shortcut while the panel has focus closes it.
    if let Some(app_focus) = focus
        && platform.is_own_app(app_focus)
    {
        if windows::panel_visible(app) {
            dismiss(app, true);
        } else {
            let key = shortcuts::label(&state.settings().check_shortcut);
            notice(
                app,
                next_generation(&state, None),
                "Select text in another app",
                &format!("gloss checks text you select in other apps. Select some, then press {key}."),
                None,
            );
        }
        return;
    }

    let generation = next_generation(&state, focus);
    let app = app.clone();
    thread::spawn(move || run(app, generation, focus));
}

#[cfg(test)]
pub(crate) async fn proofread_sentences_with_recovery(
    state: &AppState,
    text: &str,
    sentences: &[String],
    target_allowed: impl Fn() -> bool,
    field_token: u64,
    full_text: &str,
) -> Result<ProofreadResponse, crate::api::ApiError> {
    proofread_sentences_with_trigger(
        state,
        text,
        sentences,
        target_allowed,
        "auto",
        0,
        0,
        false,
        field_token,
        full_text,
    )
    .await
}

#[expect(clippy::too_many_arguments, reason = "proofread helper keeps its call shape")]
pub(crate) async fn proofread_sentences_with_trigger(
    state: &AppState,
    text: &str,
    sentences: &[String],
    target_allowed: impl Fn() -> bool,
    trigger: &'static str,
    unfinished: u32,
    cache_hits: u32,
    deliberate: bool,
    field_token: u64,
    full_text: &str,
) -> Result<ProofreadResponse, crate::api::ApiError> {
    proofread_with_session(
        state,
        text,
        Some(sentences),
        target_allowed,
        trigger,
        unfinished,
        cache_hits,
        deliberate,
        field_token,
        full_text,
    )
    .await
    .map(|response| response.0)
}

/// A memory-only lookup shares the session, epoch and authorization gates
/// but never reaches a model provider, reserves no budget and is neither
/// throttled nor held by a caret pause.
#[expect(clippy::too_many_arguments, reason = "proofread helper keeps its call shape")]
pub(crate) async fn proofread_memory_sentences_with_trigger(
    state: &AppState,
    text: &str,
    sentences: &[String],
    target_allowed: impl Fn() -> bool,
    trigger: &'static str,
    cache_hits: u32,
    field_token: u64,
    full_text: &str,
) -> Result<ProofreadResponse, crate::api::ApiError> {
    proofread_with_session_mode(
        state,
        text,
        Some(sentences),
        target_allowed,
        trigger,
        0,
        cache_hits,
        false,
        field_token,
        full_text,
        true,
    )
    .await
    .map(|response| response.0)
}

/// A local writing pause never reaches the network or revokes the session.
/// A private or extension-owned surface may appear while the session resolves;
/// both must stop dispatch without treating the session as invalid.
fn proofread_writing_paused() -> crate::api::ApiError {
    crate::api::ApiError::Server { code: "writing_paused".into(), message: "Writing checks are paused here.".into() }
}

#[expect(clippy::too_many_arguments, reason = "proofread helper keeps its call shape")]
async fn proofread_with_session(
    state: &AppState,
    text: &str,
    sentences: Option<&[String]>,
    target_allowed: impl Fn() -> bool,
    trigger: &'static str,
    unfinished: u32,
    cache_hits: u32,
    deliberate: bool,
    field_token: u64,
    full_text: &str,
) -> Result<(ProofreadResponse, Session), crate::api::ApiError> {
    proofread_with_session_mode(
        state,
        text,
        sentences,
        target_allowed,
        trigger,
        unfinished,
        cache_hits,
        deliberate,
        field_token,
        full_text,
        false,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn proofread_with_session_mode(
    state: &AppState,
    text: &str,
    sentences: Option<&[String]>,
    target_allowed: impl Fn() -> bool,
    trigger: &'static str,
    unfinished: u32,
    cache_hits: u32,
    deliberate: bool,
    field_token: u64,
    full_text: &str,
    memory_only: bool,
) -> Result<(ProofreadResponse, Session), crate::api::ApiError> {
    let Some(session) = state::working_session(state).await else {
        return Err(crate::api::ApiError::Unauthorized);
    };
    // The extension may claim the source while the session resolves, even
    // when a different app or the gloss panel now has keyboard focus.
    if !target_allowed() || !state.platform.writing_access_allowed() {
        log::info!("[gloss] check: writing paused before dispatch");
        return Err(proofread_writing_paused());
    }
    // Sync the text epoch through `/api/me` (one HTTP call per session;
    // later 409s and forgets keep it fresh) and name it in the request.
    // Unknown epoch or a stranger session holds ambient sends, while an
    // explicit check still goes out fenced by the server.
    let Some(epoch) = crate::text_epoch::sync_epoch(state, &session).await else {
        return Err(proofread_writing_paused());
    };
    if !target_allowed() || !crate::text_epoch::session_is_current(state, &session) {
        return Err(proofread_writing_paused());
    }
    let full_norm = crate::text::normalize(full_text);
    let scope: Vec<String> = match sentences {
        Some(sentences) => sentences.to_vec(),
        None => {
            crate::auto_check::ai_schedule::split_sentences(text).into_iter().map(|sentence| sentence.text).collect()
        }
    };
    if deliberate {
        // The deliberate scope is authorized as occurrences in the full
        // field, so a later ambient pass over the same field recognizes
        // them; clipboard scopes bind to no field and stay single-use.
        if let Some(indexed) = crate::text_epoch::occurrence_indices(&full_norm, &scope) {
            crate::text_epoch::authorize_occurrences(state, &session, field_token, &indexed);
        }
    } else if !crate::text_epoch::ambient_batch_allowed(state, &session, &full_norm, &scope) {
        log::info!("[gloss] check: ambient send held at text epoch {epoch}");
        return Err(proofread_writing_paused());
    }
    let fresh = !memory_only && deliberate && !matches!(trigger, "manual" | "retry" | "user-retry");
    match send_proofread_request(
        state,
        &session,
        text,
        sentences,
        trigger,
        unfinished,
        cache_hits,
        deliberate,
        fresh,
        epoch,
        memory_only,
    )
    .await
    {
        Err(error) if error.is_unauthorized() => {
            log::info!("[gloss] proofread refused the session; starting a new local session and retrying once");
            state.credentials.delete(&state.origin());
            let Some(fresh_session) = state::working_session(state).await else { return Err(error) };
            // Recheck again before the retry dispatch, for the same reason.
            if !target_allowed() || !state.platform.writing_access_allowed() {
                log::info!("[gloss] check: writing paused before the retry dispatch");
                return Err(proofread_writing_paused());
            }
            if crate::text_epoch::sync_epoch(state, &fresh_session).await != Some(epoch)
                || !target_allowed()
                || !crate::text_epoch::session_is_current(state, &fresh_session)
            {
                return Err(proofread_writing_paused());
            }
            if deliberate {
                if let Some(indexed) = crate::text_epoch::occurrence_indices(&full_norm, &scope) {
                    crate::text_epoch::authorize_occurrences(state, &fresh_session, field_token, &indexed);
                }
            } else if !crate::text_epoch::ambient_batch_allowed(state, &fresh_session, &full_norm, &scope) {
                return Err(proofread_writing_paused());
            }
            // The retry is a second real attempt: it gets its own line.
            send_proofread_request(
                state,
                &fresh_session,
                text,
                sentences,
                if trigger == "user-retry" { trigger } else { "retry" },
                unfinished,
                cache_hits,
                deliberate,
                fresh,
                epoch,
                memory_only,
            )
            .await
            .map(|response| (response, fresh_session))
        }
        Err(crate::api::ApiError::TextsForgotten { epoch }) => {
            // Never retry the interrupted request: the next send needs a
            // fresh qualifying action for the new epoch.
            if !crate::text_epoch::session_is_current(state, &session) {
                return Err(proofread_writing_paused());
            }
            crate::text_epoch::note_forgotten(state, &session, epoch);
            Err(crate::api::ApiError::TextsForgotten { epoch })
        }
        Ok(response) => {
            // No stale replies: the session may have been replaced (or the
            // origin switched) while the request was in flight. A response
            // for another session is dropped, never shown or cached.
            let current = state.session();
            let same = current.as_ref().is_some_and(|live| {
                live.token == session.token && live.cookie_name == session.cookie_name && live.server == session.server
            });
            if !same {
                log::info!("[gloss] check: session changed mid-flight; dropping a stale reply");
                return Err(proofread_writing_paused());
            }
            Ok((response, session))
        }
        other => other.map(|response| (response, session)),
    }
}

#[allow(clippy::too_many_arguments)]
async fn send_proofread_request(
    state: &AppState,
    session: &Session,
    text: &str,
    sentences: Option<&[String]>,
    trigger: &'static str,
    unfinished: u32,
    cache_hits: u32,
    deliberate: bool,
    fresh: bool,
    epoch: u64,
    memory_only: bool,
) -> crate::api::ApiResult<ProofreadResponse> {
    // At most twelve automatic sends per sliding minute, shared by every field:
    // a caret sentence held for 2.5s still counts once, when it goes out.
    // Deliberate checks (manual, panel, Check again) are exempt: the person
    // asked for exactly that scope. Over the limit the caller waits for the
    // oldest send to leave the window, exactly like a provider pause.
    if !deliberate && !memory_only {
        // A known provider pause stops the attempt before it is recorded,
        // so paused time never fills the automatic window with phantoms.
        #[cfg(target_os = "macos")]
        if let Some(retry_at_ms) = crate::auto_check::runtime::provider_pause_retry_at_ms() {
            return Err(crate::api::ApiError::ProviderPaused { retry_at_ms, fallback_configured: None });
        }
        let wait = automatic_send_wait();
        if wait > Duration::ZERO {
            let retry_at_ms = unix_now_ms().saturating_add(wait.as_millis() as u64);
            return Err(crate::api::ApiError::ProviderPaused { retry_at_ms, fallback_configured: None });
        }
    }
    // The numeric line itself is written in `api.rs` immediately before
    // `.send()`, after every guard above and the session checks there, so
    // each line is a real HTTP attempt. Manual and panel sends count
    // sentences in the text, while automatic checks carry their own boundaries.
    let explicit_retry = deliberate && !memory_only && trigger == "user-retry";
    let launch_secret = if explicit_retry && crate::api::is_embedded_local_server(&session.server) {
        lock(&state.embedded_local_secret).clone()
    } else {
        None
    };
    let meta = crate::api::ProofreadMeta {
        reason: if explicit_retry { "retry" } else { trigger },
        retry_writing: launch_secret.as_deref(),
        sentences: sentences
            .map(|list| list.len())
            .unwrap_or_else(|| crate::auto_check::ai_schedule::split_sentences(text).len()),
        chars: text.chars().count(),
        unfinished,
        cache_hits,
        known_epoch: epoch,
        fresh,
        memory_only,
    };
    match sentences {
        Some(sentences) => state.client.proofread_sentences(session, text, sentences, meta).await,
        None => state.client.proofread(session, text, meta).await,
    }
}

/// Automatic sends that may leave in one sliding minute. Someone who writes
/// without stops finishes seven to ten sentences a minute; with six places the
/// next sentence waited for the oldest one to be a minute old.
/// `MAX_CHECKS_PER_MINUTE` in extension/lib/router.mjs is the same number.
pub(crate) const AUTOMATIC_SENDS_PER_MINUTE: usize = 12;

/// Automatic sends share one sliding window of a minute: twelve go out, the
/// rest wait. Returns how long the caller must wait, recording this attempt.
/// Only callers that passed every earlier gate reach here, so a wait here
/// means a real attempt was deferred, and recording means one goes out.
fn automatic_send_wait() -> Duration {
    const WINDOW: Duration = Duration::from_secs(60);
    let mut sends = lock(&SENDS);
    let now = Instant::now();
    while sends.front().is_some_and(|first| now.duration_since(*first) >= WINDOW) {
        sends.pop_front();
    }
    if sends.len() >= AUTOMATIC_SENDS_PER_MINUTE {
        let oldest = sends.front().copied().unwrap_or(now);
        return WINDOW.saturating_sub(now.duration_since(oldest));
    }
    sends.push_back(now);
    Duration::ZERO
}

static SENDS: LazyLock<Mutex<VecDeque<Instant>>> = LazyLock::new(|| Mutex::new(VecDeque::new()));

#[cfg(test)]
pub(crate) static AUTOMATIC_SEND_SERIAL: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Headless tests share one process-wide window: each rate-limit test
/// resets it under a serial guard, so parallel tests never see each
/// other's attempts.
#[cfg(test)]
pub(crate) fn reset_automatic_sends_for_tests() {
    lock(&SENDS).clear();
}

fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

fn next_generation(state: &AppState, focus: Option<FocusedApp>) -> u64 {
    let mut panel = lock(&state.panel);
    panel.generation += 1;
    panel.focus = focus;
    panel.browser_notice = false;
    // The field of the previous check is no longer needed; releasing it lets
    // the focused element go too.
    if let Some(result) = panel.result.take()
        && let Source::Field { field, .. } = result.source
    {
        state.platform.release_text_field(&field);
    }
    panel.generation
}

fn manual_browser_notice(state: &AppState, generation: u64, source: Option<FocusedApp>) -> Option<PanelView> {
    let source = source?;
    if !state.platform.writing_app_owned(source) && !state.platform.writing_focus_owned() {
        return None;
    }
    let mut panel = lock(&state.panel);
    if panel.generation != generation || panel.focus != Some(source) {
        return None;
    }
    let view = PanelView::Notice {
        title: "The browser extension handles checks".into(),
        detail: "Use the gloss extension to check writing on this page.".into(),
        action: None,
    };
    panel.browser_notice = true;
    panel.view = view.clone();
    Some(view)
}

fn run(app: AppHandle, generation: u64, source_app: Option<FocusedApp>) {
    let state = app.state::<AppState>();
    let key = shortcuts::label(&state.settings().check_shortcut);
    let source_allowed = || !source_app.is_some_and(|app| state.platform.writing_app_owned(app));
    let show_browser_notice = || {
        if state.platform.focused_app() == source_app
            && let Some(view) = manual_browser_notice(&state, generation, source_app)
        {
            let _ = app.emit_to("panel", "panel", view);
            windows::show_panel(&app, windows::PanelFocus::BrowserNotice(generation));
        }
    };
    if !source_allowed() {
        show_browser_notice();
        return;
    }
    // Asked first: in an app macOS keeps gloss out of, every read below only
    // looks as if nothing was selected.
    if let Some(title) = crate::accessibility::blocked_title(state.platform.as_ref(), source_app) {
        notice(&app, generation, &title, "", Some(PanelAction::GrantAccessibility));
        return;
    }
    if !state.platform.writing_access_allowed() {
        // A marker can own the focus even without a live browser link.
        // Other privacy denials stay silent here.
        show_browser_notice();
        return;
    }

    let Some(session) = state.session() else {
        log::info!("[gloss] check: no session for {}", state.origin());
        notice(
            &app,
            generation,
            "gloss is not set up yet",
            "Open gloss settings to connect to the server.",
            Some(PanelAction::OpenSettings),
        );
        return;
    };

    // The field is read first: its selection is the checked text when the
    // app exposes it, and Apply writes back into the same element.
    let field = state.platform.focused_writing_field();
    let captured = selection::capture(state.platform.as_ref(), field.as_ref());
    if !source_allowed() || !state.platform.writing_access_allowed() {
        show_browser_notice();
        return;
    }
    let captured = match captured {
        Ok(text) => text,
        Err(CaptureError::PermissionNeeded) => {
            notice(
                &app,
                generation,
                crate::accessibility::ACCESSIBILITY_NOTICE_TITLE,
                crate::accessibility::ACCESSIBILITY_NOTICE_DETAIL,
                Some(PanelAction::GrantAccessibility),
            );
            return;
        }
        Err(CaptureError::NothingSelected) => {
            notice(
                &app,
                generation,
                "Select some text first",
                &format!("Highlight the text you want to check, then press {key}."),
                None,
            );
            return;
        }
        Err(CaptureError::Failed) => {
            notice(
                &app,
                generation,
                "Couldn't read the selection",
                "Copy the text into the gloss editor to check it there.",
                None,
            );
            return;
        }
    };

    let text = text::normalize(&captured);
    let length = text::utf16_len(&text);
    log::info!("[gloss] check: captured {} characters", text.chars().count());
    if length > MAX_TEXT_UTF16 {
        notice(
            &app,
            generation,
            "That selection is too long",
            &format!(
                "gloss checks up to {MAX_TEXT_UTF16} characters at a time, and this has {length}. Select a shorter part."
            ),
            None,
        );
        return;
    }

    if !set_view(&app, generation, PanelView::Checking { preview: text::preview(&text, 140) }) {
        return;
    }
    windows::show_panel(&app, windows::PanelFocus::Take);

    log::info!("[gloss] check: sending {} characters to POST /api/proofread", text.chars().count());
    // A manual check sends the whole selection: no caret sentence is
    // singled out, so unfinished stays zero and the sentence count comes
    // from the shared splitter.
    let manual_token = field.as_ref().map(|fixed| fixed.token).unwrap_or(crate::text_epoch::NO_FIELD);
    let result = tauri::async_runtime::block_on(proofread_with_session(
        &state,
        &text,
        None,
        source_allowed,
        "manual",
        0,
        0,
        true,
        manual_token,
        &text,
    ));
    if !source_allowed() {
        return;
    }
    match result {
        Ok((response, _)) => {
            log::info!(
                "[gloss] check: the server answered with {} suggestion(s), showing the panel",
                response.suggestions.len()
            );
            let view = PanelView::Ready {
                text: text.clone(),
                suggestions: response.suggestions.clone(),
                held_back: response.held_back.unwrap_or(false),
            };
            let source = match field {
                Some(field) => {
                    log::info!("[gloss] check: the text came from an accessibility text field");
                    Source::Field { previous: field.value.clone(), field }
                }
                None => Source::Clipboard,
            };
            {
                let mut panel = lock(&state.panel);
                if panel.generation != generation {
                    return;
                }
                let recordable_ids = response.suggestions.iter().map(|suggestion| suggestion.id.clone()).collect();
                panel.result = Some(CheckResult {
                    text,
                    response,
                    session: Some(session),
                    recordable_ids,
                    source,
                    automatic: false,
                });
            }
            set_view(&app, generation, view);
        }
        Err(error) => {
            log::info!("[gloss] check: POST /api/proofread failed ({})", error.log_code());
            state::forget_session_if_unauthorized(&app, &error);
            let action = error.is_unauthorized().then_some(PanelAction::OpenSettings);
            notice(&app, generation, "Couldn't check this text", &state.error_message(&error), action);
        }
    }
}

/// Shows a message in the panel. Messages always need the panel in front.
pub fn notice(app: &AppHandle, generation: u64, title: &str, detail: &str, action: Option<PanelAction>) {
    notice_with_focus(app, generation, title, detail, action, windows::PanelFocus::Take);
}

fn notice_with_focus(
    app: &AppHandle,
    generation: u64,
    title: &str,
    detail: &str,
    action: Option<PanelAction>,
    focus: windows::PanelFocus,
) {
    let view = PanelView::Notice { title: title.into(), detail: detail.into(), action };
    if set_view(app, generation, view) {
        windows::show_panel(app, focus);
    }
}

/// A message that is not tied to a check, such as a dictation failure.
pub fn standalone_notice(app: &AppHandle, title: &str, detail: &str, action: Option<PanelAction>) {
    let state = app.state::<AppState>();
    let generation = next_generation(&state, None);
    notice(app, generation, title, detail, action);
}

/// Closes only the stale permission panel when Accessibility becomes available.
pub fn dismiss_accessibility_notice(app: &AppHandle) {
    let state = app.state::<AppState>();
    let is_permission_notice =
        matches!(&lock(&state.panel).view, PanelView::Notice { action: Some(PanelAction::GrantAccessibility), .. });
    if is_permission_notice {
        dismiss(app, false);
    }
}

fn set_view(app: &AppHandle, generation: u64, view: PanelView) -> bool {
    let state = app.state::<AppState>();
    {
        let mut panel = lock(&state.panel);
        if panel.generation != generation || panel.focus.is_some_and(|app| state.platform.writing_app_owned(app)) {
            return false;
        }
        panel.browser_notice = false;
        panel.view = view.clone();
    }
    let _ = app.emit_to("panel", "panel", view);
    true
}

/// The corrected text for the chosen suggestions.
pub fn corrected_text(text: &str, suggestions: &[Suggestion], chosen: &[String]) -> Result<String, String> {
    let edits: Vec<Edit<'_>> = suggestions
        .iter()
        .filter(|suggestion| chosen.contains(&suggestion.id))
        .map(|s| Edit { start: s.start, end: s.end, original: &s.original, replacement: &s.replacement })
        .collect();
    text::apply_edits(text, &edits).map_err(|error| match error {
        text::ApplyError::Overlap => "Two of the chosen suggestions change the same words. Choose one of them.".into(),
        text::ApplyError::Stale => "These suggestions no longer match the text. Check it again.".into(),
    })
}

pub fn preview(state: &AppState, chosen: &[String]) -> Result<String, String> {
    let panel = lock(&state.panel);
    let result = panel.result.as_ref().ok_or("Nothing to apply.")?;
    corrected_text(&result.text, &result.response.suggestions, chosen)
}

/// The debug helper applies only cached local suggestions through the panel path.
#[cfg(debug_assertions)]
pub fn apply_default_fixes(app: &AppHandle) -> Result<String, String> {
    let state = app.state::<AppState>();
    let field = crate::auto_check::runtime::last_field().ok_or("No field.")?;
    if !state.platform.writing_target_allowed(&field) {
        return Err("The focused surface is managed by the gloss extension.".into());
    }
    let current = state.platform.read_text_field(&field).ok_or("Couldn't read this field.")?;
    let normalized = text::normalize(&current.value);
    let suggestions = local_suggestions(&state, &current, &normalized);
    let chosen = default_choices(&suggestions);
    let generation = next_generation(&state, state.platform.focused_app());
    let response = ProofreadResponse {
        text_hash: String::new(),
        suggestions: suggestions.clone(),
        unknown: None,
        outdated: None,
        held_back: None,
        text_epoch: None,
        decisions_revision: None,
        settings_revision: None,
    };
    {
        let mut panel = lock(&state.panel);
        if panel.generation != generation {
            return Err("The check changed. Try again.".into());
        }
        panel.result = Some(CheckResult {
            text: normalized.clone(),
            response: response.clone(),
            session: None,
            recordable_ids: Vec::new(),
            source: Source::Field { field: current.clone(), previous: current.value.clone() },
            automatic: true,
        });
    }
    if !set_view(app, generation, PanelView::Ready { text: normalized, suggestions, held_back: false }) {
        return Err("The check changed. Try again.".into());
    }
    apply(app, chosen)?;
    state.platform.read_text_field(&current).map(|field| field.value).ok_or("Couldn't read this field.".into())
}

fn default_choices(suggestions: &[Suggestion]) -> Vec<String> {
    let mut picked: Vec<&Suggestion> = Vec::new();
    let mut ordered: Vec<_> = suggestions.iter().collect();
    ordered.sort_by_key(|suggestion| suggestion.start);
    for suggestion in ordered {
        if suggestion.category == crate::api::SuggestionCategory::Error
            && !suggestion.meaning_change
            && !picked.iter().any(|other| suggestion.start < other.end && other.start < suggestion.end)
        {
            picked.push(suggestion);
        }
    }
    picked.into_iter().map(|suggestion| suggestion.id.clone()).collect()
}

enum ApplyPlan {
    Refresh(TextField),
    Ready { corrected: String },
}

/// Both panel Apply and the debug helper pass through this validation.
/// Never resolve a badge target from whichever window currently has focus.
fn prepare_apply(
    platform: &dyn crate::platform::Platform,
    result: &CheckResult,
    chosen: &[String],
) -> Result<ApplyPlan, String> {
    if result.automatic {
        let Source::Field { field, .. } = &result.source else { return Err("No field.".into()) };
        if !platform.writing_target_allowed(field) {
            return Err("The focused surface is managed by the gloss extension.".into());
        }
        let current = platform.read_text_field(field).ok_or("Couldn't read this field. Return to it and try again.")?;
        if current.token != field.token {
            return Err("The field changed. Return to it and try again.".into());
        }
        if text::normalize(&current.value) != result.text {
            return Ok(ApplyPlan::Refresh(current));
        }
    }
    Ok(ApplyPlan::Ready { corrected: corrected_text(&result.text, &result.response.suggestions, chosen)? })
}

/// Converts a retained field's raw UTF-16 selection into the normalized
/// coordinates used by proofreading. A boundary that normalization cannot
/// map exactly is refused rather than guessed.
fn normalized_manual_selection(field: &TextField) -> Option<(usize, usize)> {
    if field.slice.is_some() {
        return None;
    }
    let (start, length) = field.selection?;
    if length == 0 {
        return None;
    }
    let units: Vec<u16> = field.value.encode_utf16().collect();
    let end = start.checked_add(length)?;
    if end > units.len() {
        return None;
    }
    let prefix = String::from_utf16(&units[..start]).ok()?;
    let selected = String::from_utf16(&units[start..end]).ok()?;
    let suffix = String::from_utf16(&units[end..]).ok()?;
    let normalized_prefix = text::normalize(&prefix);
    let normalized_selected = text::normalize(&selected);
    let normalized_suffix = text::normalize(&suffix);
    let mut joined = normalized_prefix.clone();
    joined.push_str(&normalized_selected);
    joined.push_str(&normalized_suffix);
    if joined != text::normalize(&field.value) {
        return None;
    }
    let normalized_start = text::utf16_len(&normalized_prefix);
    Some((normalized_start, normalized_start + text::utf16_len(&normalized_selected)))
}

/// Builds a verified write request for the exact text captured by the
/// manual-check shortcut. The range writer may shift this range only when it
/// can prove the selected sentence itself is unchanged in the live field.
fn manual_selection_pending(
    result: &CheckResult,
    field: &TextField,
    chosen: &[String],
) -> Result<Option<crate::auto_check::accept::PendingAccept>, String> {
    if field.slice.is_some() || field.selection.is_none_or(|(_, length)| length == 0) {
        return Ok(None);
    }
    let (selection_start, selection_end) =
        normalized_manual_selection(field).ok_or("The selected text changed. Check it again.")?;
    let selected_raw =
        selection::selected_range(&field.value, field.selection).ok_or("The selected text changed. Check it again.")?;
    if text::normalize(&selected_raw) != result.text || selection_end - selection_start != text::utf16_len(&result.text)
    {
        return Err("The selected text changed. Check it again.".into());
    }

    let indices: Vec<usize> = result
        .response
        .suggestions
        .iter()
        .enumerate()
        .filter_map(|(index, suggestion)| chosen.contains(&suggestion.id).then_some(index))
        .collect();
    if indices.is_empty() {
        return Ok(None);
    }

    let fixes: Vec<crate::auto_check::write_back::Fix> = indices
        .iter()
        .map(|index| {
            let suggestion = result.response.suggestions.get(*index)?;
            Some(crate::auto_check::write_back::Fix {
                start: selection_start.checked_add(suggestion.start)?,
                end: selection_start.checked_add(suggestion.end)?,
                replacement: suggestion.replacement.clone(),
            })
        })
        .collect::<Option<_>>()
        .ok_or("These suggestions no longer match the text. Check it again.")?;
    let full_edits: Vec<Edit<'_>> = indices
        .iter()
        .map(|index| {
            let suggestion = &result.response.suggestions[*index];
            Some(Edit {
                start: selection_start.checked_add(suggestion.start)?,
                end: selection_start.checked_add(suggestion.end)?,
                original: &suggestion.original,
                replacement: &suggestion.replacement,
            })
        })
        .collect::<Option<_>>()
        .ok_or("These suggestions no longer match the text. Check it again.")?;
    let corrected = text::apply_edits(&text::normalize(&field.value), &full_edits)
        .map_err(|_| "These suggestions no longer match the text. Check it again.")?;
    let replacements = fixes.iter().map(|fix| fix.replacement.clone()).collect();
    Ok(Some(crate::auto_check::accept::PendingAccept {
        request: crate::auto_check::write_back::Request {
            checked: field.value.clone(),
            sentence: (selection_start, selection_end),
            fixes,
        },
        indices,
        corrected,
        replacements,
    }))
}

/// Runs the manual selection through the same range writer used by accepted
/// Mac suggestions. Success means the host field was read back and verified.
fn apply_manual_selection(
    platform: &dyn crate::platform::Platform,
    result: &CheckResult,
    chosen: &[String],
) -> Result<Option<crate::auto_check::accept::Applied>, String> {
    let Source::Field { field, .. } = &result.source else { return Ok(None) };
    let Some(pending) = manual_selection_pending(result, field, chosen)? else {
        return Ok(None);
    };
    Ok(Some(crate::auto_check::accept::apply_manual_selection(platform, field, &pending)))
}

/// Pastes the corrected text over the selection in the original app and
/// records the applied suggestions as accepted.
pub fn apply(app: &AppHandle, chosen: Vec<String>) -> Result<(), String> {
    let state = app.state::<AppState>();
    if !state.platform.writing_access_allowed() {
        return Err("The focused surface is managed by the gloss extension.".into());
    }
    let (result, focus, generation) = {
        let panel = lock(&state.panel);
        (panel.result.clone().ok_or("Nothing to apply.")?, panel.focus, panel.generation)
    };
    // The result may still point at a field that became extension-owned
    // after the panel opened: no route (Accessibility or paste) may write it.
    if let Source::Field { field, .. } = &result.source
        && !state.platform.writing_target_allowed(field)
    {
        return Err("The focused surface is managed by the gloss extension.".into());
    }
    let corrected = match prepare_apply(state.platform.as_ref(), &result, &chosen)? {
        ApplyPlan::Refresh(current) => {
            open_field(app, current);
            return Ok(());
        }
        ApplyPlan::Ready { corrected } => corrected,
    };
    if lock(&state.panel).generation != generation {
        return Ok(());
    }
    let (original, session, text_hash) =
        (result.text.clone(), result.session.clone(), result.response.text_hash.clone());
    let chosen_for_log: Vec<String> = chosen.iter().filter(|id| result.recordable_ids.contains(id)).cloned().collect();
    let assisted_replacements: Vec<String> = result
        .response
        .suggestions
        .iter()
        .filter(|suggestion| chosen.contains(&suggestion.id))
        .map(|suggestion| suggestion.replacement.clone())
        .collect();
    let program_name = focus.and_then(|focused| state.platform.app_presentation(focused).name).unwrap_or_default();
    log::info!("[gloss] apply: {} chosen suggestion(s)", chosen.len());
    if corrected == original {
        dismiss(app, true);
        return Ok(());
    }
    let source = Some(result.source.clone());

    // Manual checks use the verified selection writer. The automatic
    // panel covers an entire field and keeps its whole-field route.
    let written = if result.automatic {
        matches!(&source, Some(Source::Field { field, .. }) if state.platform.write_field_text(field, &corrected))
    } else {
        match apply_manual_selection(state.platform.as_ref(), &result, &chosen)? {
            Some(crate::auto_check::accept::Applied::Written { .. }) => true,
            Some(crate::auto_check::accept::Applied::Refused(reason)) => {
                use crate::auto_check::write_back::Refusal;
                let explanation = match reason {
                    Refusal::SentenceChanged => "The selected text changed. Check it again.",
                    Refusal::FieldGone => "Couldn't read that field. Return to it and try again.",
                    Refusal::AppRefused => "Couldn't apply the fix here. You can copy it instead.",
                    Refusal::Ambiguous => "Couldn't locate the selected text. Check it again.",
                    Refusal::Unverified => "Couldn't confirm the result. Check the text in your app.",
                };
                return Err(explanation.into());
            }
            None => return Err("Couldn't verify the selection. You can copy the fix instead.".into()),
        }
    };
    if written {
        log::info!("[gloss] apply: wrote the text through accessibility");
        crate::writing::record_assisted(app, &assisted_replacements, &program_name);
        if result.automatic {
            *lock(&state.local_field_check) = None;
            windows::hide_badge(app);
        }
        end_session(&state);
        windows::hide_panel(app, "apply");
        if let Some(session) = session.clone() {
            let hash = text_hash.clone();
            let chosen_for_log = chosen_for_log.clone();
            let app = app.clone();
            thread::spawn(move || {
                let state = app.state::<AppState>();
                tauri::async_runtime::block_on(record_accepted(&state, &session, &chosen_for_log, &hash));
            });
        }
        return Ok(());
    }
    if result.automatic {
        if let ApplyPlan::Refresh(current) = prepare_apply(state.platform.as_ref(), &result, &chosen)? {
            open_field(app, current);
            return Ok(());
        }
    }
    log::info!("[gloss] apply: the field did not take the text, pasting instead");
    end_session(&state);
    windows::hide_panel(app, "apply");

    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<AppState>();
        let platform = state.platform.clone();
        if focus.is_some_and(|app| platform.writing_app_owned(app)) {
            return;
        }
        if let Some(focus) = focus
            && !platform.activate(focus)
        {
            let copied = copy_to_clipboard(&state, &corrected);
            let detail = if copied {
                "The corrected text is on the clipboard. Paste it where you need it."
            } else {
                "Couldn't return to your app or copy the corrected text. Nothing was changed."
            };
            standalone_notice(&app, "Couldn't return to your app", detail, None);
            return;
        }
        // When the app exposes its whole value, make sure nothing changed in
        // the meantime before pasting over it; a selection copy cannot tell.
        let field_now = platform.focused_writing_field();
        if !platform.writing_access_allowed() {
            return;
        }
        if result.automatic
            && let Some(now) = field_now.as_ref()
            && let Source::Field { field, .. } = &result.source
            && now.token == field.token
            && text::normalize(&now.value) != original
        {
            open_field(&app, now.clone());
            return;
        }
        let unchanged = match (&source, &field_now) {
            (Some(Source::Field { field, previous }), Some(now)) if result.automatic => {
                automatic_paste_matches(field, now, previous)
            }
            (Some(Source::Field { previous, .. }), Some(now)) => &now.value == previous,
            (Some(Source::Field { .. }), None) => !result.automatic,
            _ => platform
                .selected_text()
                .filter(|current| !current.trim().is_empty())
                .is_none_or(|current| text::normalize(&current) == original),
        };
        if !unchanged {
            standalone_notice(
                &app,
                "The selection changed",
                "Nothing was replaced. Select the text and check it again.",
                None,
            );
            return;
        }
        if selection::insert(platform.as_ref(), &corrected).is_err() {
            log::info!("[gloss] apply: pasting failed, the text went to the clipboard");
            let copied = copy_to_clipboard(&state, &corrected);
            let detail = if copied {
                "The corrected text is on the clipboard. Paste it with Command-V or Ctrl+V."
            } else {
                "Couldn't paste or copy the corrected text. Nothing was changed."
            };
            standalone_notice(&app, "Couldn't paste the text", detail, None);
            return;
        }
        log::info!("[gloss] apply: pasted the corrected text");
        crate::writing::record_assisted(&app, &assisted_replacements, &program_name);
        if result.automatic {
            *lock(&state.local_field_check) = None;
            windows::hide_badge(&app);
        }
        if let Some(session) = session {
            tauri::async_runtime::block_on(record_accepted(&state, &session, &chosen_for_log, &text_hash));
        }
    });
    Ok(())
}

// Clipboard fallback must replace the entire checked revision in the same field.
fn automatic_paste_matches(checked: &TextField, current: &TextField, previous: &str) -> bool {
    current.token == checked.token
        && current.value == previous
        && current.selection == Some((0, text::utf16_len(&current.value)))
}

pub fn copy(app: &AppHandle, chosen: Vec<String>) -> Result<(), String> {
    let state = app.state::<AppState>();
    let corrected = preview(&state, &chosen)?;
    if !copy_to_clipboard(&state, &corrected) {
        return Err("The clipboard is not available.".into());
    }
    dismiss(app, true);
    Ok(())
}

fn copy_to_clipboard(state: &AppState, text: &str) -> bool {
    state.platform.clipboard().map(|mut clipboard| clipboard.write_text(text, false)).unwrap_or(false)
}

async fn record_accepted(state: &AppState, session: &Session, chosen: &[String], text_hash: &str) {
    for id in chosen {
        if state.client.record_decision(session, id, "accepted", text_hash).await.is_err() {
            log::warn!("could not record an accepted suggestion");
        }
    }
}

fn end_session(state: &AppState) {
    reset_panel(state, &mut lock(&state.panel));
}

fn reset_panel(state: &AppState, panel: &mut PanelSession) {
    panel.generation += 1;
    panel.view = PanelView::Idle;
    panel.browser_notice = false;
    if let Some(result) = panel.result.take()
        && let Source::Field { field, .. } = result.source
    {
        state.platform.release_text_field(&field);
    }
}

/// Closes the panel. With `return_focus`, the app the selection came from
/// gets focus back, as if the panel had never opened.
pub fn dismiss<R: tauri::Runtime>(app: &AppHandle<R>, return_focus: bool) {
    dismiss_with_reason(app, return_focus, "panel-dismiss");
}

fn dismiss_with_reason<R: tauri::Runtime>(app: &AppHandle<R>, return_focus: bool, reason: &'static str) {
    #[cfg(target_os = "macos")]
    crate::auto_check::runtime::dismiss_compact();
    let state = app.state::<AppState>();
    let focus = lock(&state.panel).focus.take();
    end_session(&state);
    windows::hide_panel(app, reason);
    if return_focus && let Some(focus) = focus {
        let platform = state.platform.clone();
        thread::spawn(move || {
            platform.activate(focus);
        });
    }
}

/// Clicking elsewhere closes a panel that is only showing a result or a
/// message; a running check keeps its panel until the answer arrives.
pub fn on_blur(app: &AppHandle) {
    // The badge window owns its source-app event policy. A previous manual
    // check may still have a Ready view in the reused panel session.
    #[cfg(target_os = "macos")]
    if crate::auto_check::runtime::compact_is_open() {
        return;
    }
    let state = app.state::<AppState>();
    let closable = matches!(lock(&state.panel).view, PanelView::Ready { .. } | PanelView::Notice { .. });
    if closable {
        dismiss_with_reason(app, false, "panel-blur");
    }
}

/// Every "Allow" in the app comes here. Where macOS needs several steps the
/// steps window explains them; elsewhere its settings open at once. False
/// when System Settings did not open.
pub fn allow_access<R: tauri::Runtime>(app: &AppHandle<R>) -> bool {
    let state = app.state::<AppState>();
    (state.platform.access_per_app() && windows::show_first_run(app)) || open_access_settings(&state)
}

/// Asks macOS and opens the settings where the person allows gloss.
pub fn open_access_settings(state: &AppState) -> bool {
    crate::accessibility::open_accessibility_settings(
        crate::accessibility::permission_state(state.platform.accessibility()),
        || state.platform.request_accessibility(),
        || state.platform.open_privacy_settings(PrivacyPane::Accessibility),
    )
}

pub fn run_action<R: tauri::Runtime>(app: &AppHandle<R>, action: PanelAction) {
    dismiss(app, false);
    match action {
        PanelAction::OpenSettings => windows::show_settings(app),
        PanelAction::GrantAccessibility => {
            let _ = allow_access(app);
        }
        PanelAction::OpenMicrophoneSettings => {
            app.state::<AppState>().platform.open_privacy_settings(PrivacyPane::Microphone);
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn automatic_sends_share_a_sliding_minute_window() {
        let _serial = lock(&super::AUTOMATIC_SEND_SERIAL);
        super::reset_automatic_sends_for_tests();
        // The one over the limit waits for the oldest send to leave the window.
        for _ in 0..super::AUTOMATIC_SENDS_PER_MINUTE {
            assert_eq!(super::automatic_send_wait(), std::time::Duration::ZERO);
        }
        let wait = super::automatic_send_wait();
        assert!(
            wait > std::time::Duration::ZERO && wait <= std::time::Duration::from_secs(60),
            "over the cap the caller waits, got {wait:?}"
        );
    }

    #[test]
    fn paragraph_and_caret_lookups_accept_every_offset_in_awkward_text() {
        for text in crate::text::corpus::texts() {
            let length = crate::text::utf16_len(&text);
            for caret in 0..=length + 1 {
                let (paragraph, range) = paragraph_at_caret(&text, Some((caret, caret)));
                assert!(range.start <= range.end && range.end <= length, "{range:?} in {text:?}");
                assert_eq!(crate::text::utf16_len(paragraph), range.end - range.start);
                let _ = normalized_caret(&text, Some((caret, caret)));
            }
            let _ = paragraph_at_caret(&text, None);
        }
    }

    use super::*;
    use crate::api::SuggestionCategory;

    #[test]
    fn unfinished_flag_follows_the_sentence_under_the_caret() {
        // One snapshot, one batch carrying the unfinished tail: a caret in
        // the finished sentence is 0, a caret in the unfinished tail is 1,
        // an unknown selection is 0, and so is a caret outside the batch.
        let text = "She go to work. This is unfinished";
        let batch = ["She go to work.".to_owned(), "This is unfinished".to_owned()];
        let tail_start = text.find("This is unfinished").unwrap();
        let tail_utf16 = crate::text::utf16_len(&text[..tail_start]);
        assert_eq!(unfinished_in_batch_at_caret(text, &batch, Some(5)), 0);
        assert_eq!(unfinished_in_batch_at_caret(text, &batch, Some(tail_utf16 + 3)), 1);
        assert_eq!(unfinished_in_batch_at_caret(text, &batch, Some(crate::text::utf16_len(text))), 1);
        assert_eq!(unfinished_in_batch_at_caret(text, &batch, None), 0);
        assert_eq!(unfinished_in_batch_at_caret("Unrelated prefix. She go to work.", &batch, Some(2)), 0);
        // A batch whose sentences all end is never unfinished, wherever the
        // caret sits inside it.
        let done = ["She go to work.".to_owned(), "He went home.".to_owned()];
        assert_eq!(unfinished_in_batch_at_caret(&done.join(" "), &done, Some(20)), 0);
        let with_cached_neighbor = "She go to work.\nAlready checked.\nThis is unfinished";
        assert_eq!(
            unfinished_in_batch_at_caret(
                with_cached_neighbor,
                &batch,
                Some(crate::text::utf16_len(with_cached_neighbor)),
            ),
            1
        );
    }

    pub(super) fn suggestion(id: &str, start: usize, end: usize, original: &str, replacement: &str) -> Suggestion {
        Suggestion {
            id: id.into(),
            source: "ai".into(),
            category: SuggestionCategory::Error,
            start,
            end,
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

    #[test]
    fn applies_only_the_chosen_suggestions() {
        let text = "She go to work and eat lunch.";
        let suggestions = [suggestion("a", 4, 6, "go", "goes"), suggestion("b", 19, 22, "eat", "eats")];
        assert_eq!(corrected_text(text, &suggestions, &["a".into()]).unwrap(), "She goes to work and eat lunch.");
        assert_eq!(
            corrected_text(text, &suggestions, &["a".into(), "b".into()]).unwrap(),
            "She goes to work and eats lunch."
        );
        assert_eq!(corrected_text(text, &suggestions, &[]).unwrap(), text);
    }

    #[test]
    fn explains_stale_and_overlapping_choices() {
        let suggestions = [suggestion("a", 0, 3, "abc", "x"), suggestion("b", 1, 4, "bcd", "y")];
        assert!(corrected_text("abcd", &suggestions, &["a".into(), "b".into()]).unwrap_err().contains("same words"));
        assert!(corrected_text("zzzz", &suggestions, &["a".into()]).unwrap_err().contains("Check it again"));
    }

    #[test]
    fn serializes_views_for_the_panel() {
        let view = PanelView::Notice { title: "T".into(), detail: "D".into(), action: Some(PanelAction::OpenSettings) };
        assert_eq!(
            serde_json::to_value(view).unwrap(),
            serde_json::json!({ "phase": "notice", "title": "T", "detail": "D", "action": "openSettings" })
        );
        let view = PanelView::Ready { text: "t".into(), suggestions: vec![], held_back: true };
        let value = serde_json::to_value(view).unwrap();
        assert_eq!(value["phase"], "ready");
        assert_eq!(value["heldBack"], true);
        assert_eq!(serde_json::to_value(PanelView::Idle).unwrap(), serde_json::json!({ "phase": "idle" }));
    }
}

#[cfg(test)]
#[path = "check_field_tests.rs"]
mod field_tests;

#[cfg(test)]
#[path = "check_manual_tests.rs"]
mod manual_tests;
