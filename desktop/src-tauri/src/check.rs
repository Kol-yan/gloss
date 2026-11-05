//! The check shortcut: take the selection from the focused app, send it to
//! `POST /api/proofread`, show the suggestions in the floating panel, and
//! paste the corrected text back when the learner applies them.

use std::thread;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::api::{ProofreadResponse, QuotaState, Session, Suggestion};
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
    Ready { text: String, suggestions: Vec<Suggestion>, quota: QuotaState },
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
    session: Session,
    source: Source,
    automatic: bool,
}

#[derive(Default)]
pub struct PanelSession {
    // Bumped by every new check and every dismissal; work that finishes for
    // an older generation is dropped.
    generation: u64,
    view: PanelView,
    focus: Option<FocusedApp>,
    result: Option<CheckResult>,
}

pub fn view(state: &AppState) -> PanelView {
    lock(&state.panel).view.clone()
}

/// One completed automatic check. Keeping the field lease pins its identity;
/// the server hash and exact normalized text identify the checked revision.
#[derive(Clone)]
pub struct FieldCheck {
    field: TextField,
    text: String,
    response: ProofreadResponse,
    session: Session,
}

impl FieldCheck {
    fn matches(&self, field: &TextField, session: &Session) -> bool {
        self.field.token == field.token
            && self.text == text::normalize(&field.value)
            && self.session.server == session.server
            && self.session.token == session.token
    }

    fn panel_result(&self) -> CheckResult {
        CheckResult {
            text: self.text.clone(),
            response: self.response.clone(),
            session: self.session.clone(),
            source: Source::Field { field: self.field.clone(), previous: self.field.value.clone() },
            automatic: true,
        }
    }
}

/// Shared by the watcher, badge and panel. A cache hit makes no HTTP request.
pub(crate) async fn check_field(state: &AppState, field: &TextField) -> Result<FieldCheck, crate::api::ApiError> {
    // A panel refresh can race the watcher's debounce. Serialize and look up
    // the completed revision again so both consumers share one request.
    let _request = state.field_check_request.lock().await;
    if let Some(session) = state.session()
        && let Some(checked) = lock(&state.field_check).as_ref().filter(|checked| checked.matches(field, &session)).cloned()
    {
        return Ok(checked);
    }
    let text = text::normalize(&field.value);
    if text.trim().is_empty() || text::utf16_len(&text) > MAX_TEXT_UTF16 {
        return Err(crate::api::ApiError::BadResponse);
    }
    let (response, session) = proofread_with_session(state, &text).await?;
    let checked = FieldCheck { field: field.clone(), text, response, session };
    if state.server() == checked.session.server {
        *lock(&state.field_check) = Some(checked.clone());
    }
    Ok(checked)
}

impl FieldCheck {
    pub(crate) fn fixes(&self) -> usize {
        self.response.suggestions.len()
    }
}

fn install_field_result(app: &AppHandle, generation: u64, checked: &FieldCheck) -> bool {
    let state = app.state::<AppState>();
    {
        let mut panel = lock(&state.panel);
        if panel.generation != generation {
            return false;
        }
        panel.result = Some(checked.panel_result());
    }
    set_view(app, generation, PanelView::Ready {
        text: checked.text.clone(),
        suggestions: checked.response.suggestions.clone(),
        quota: checked.response.quota,
    })
}

/// Opens the badge's stored result. Only a changed field revision needs a new check.
pub fn open_field(app: &AppHandle, field: TextField) {
    let state = app.state::<AppState>();
    let generation = next_generation(&state, state.platform.focused_app());
    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<AppState>();
        let Some(current) = state.platform.read_text_field(&field) else {
            notice(&app, generation, "Couldn't read this field", "Return to the field and try again.", None);
            return;
        };
        if !set_view(&app, generation, PanelView::Checking { preview: text::preview(&current.value, 140) }) {
            return;
        }
        windows::show_panel(&app);
        match tauri::async_runtime::block_on(check_field(&state, &current)) {
            Ok(checked) => {
                let unchanged = state.platform.read_text_field(&current)
                    .is_some_and(|now| now.token == current.token && text::normalize(&now.value) == checked.text);
                if !unchanged {
                    notice(&app, generation, "The text changed", "Pause typing and open suggestions again.", None);
                    return;
                }
                if install_field_result(&app, generation, &checked) {
                    windows::show_panel(&app);
                }
            }
            Err(error) => {
                notice(&app, generation, "Couldn't check this text", &error.learner_message(&state.origin()), None);
            }
        }
    });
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
    thread::spawn(move || run(app, generation));
}

/// `POST /api/proofread` with the current session; a refused session gets one
/// fresh guest and one retry, so a server that renamed its cookie or forgot a
/// guest never leaves the learner stuck.
pub(crate) async fn proofread_with_recovery(
    state: &AppState,
    text: &str,
) -> Result<ProofreadResponse, crate::api::ApiError> {
    proofread_with_session(state, text).await.map(|(response, _)| response)
}

async fn proofread_with_session(
    state: &AppState,
    text: &str,
) -> Result<(ProofreadResponse, Session), crate::api::ApiError> {
    let Some(session) = state::working_session(state).await else {
        return Err(crate::api::ApiError::Unauthorized);
    };
    match state.client.proofread(&session, text).await {
        Err(error) if error.is_unauthorized() => {
            log::info!("[gloss] proofread refused the session; starting a new guest and retrying once");
            state.credentials.delete(&state.origin());
            let Some(fresh) = state::working_session(state).await else { return Err(error) };
            state.client.proofread(&fresh, text).await.map(|response| (response, fresh))
        }
        other => other.map(|response| (response, session)),
    }
}

fn next_generation(state: &AppState, focus: Option<FocusedApp>) -> u64 {
    let mut panel = lock(&state.panel);
    panel.generation += 1;
    panel.focus = focus;
    // The field of the previous check is no longer needed; releasing it lets
    // the focused element go too.
    if let Some(result) = panel.result.take()
        && let Source::Field { field, .. } = result.source
    {
        state.platform.release_text_field(&field);
    }
    panel.generation
}

fn run(app: AppHandle, generation: u64) {
    let state = app.state::<AppState>();
    let key = shortcuts::label(&state.settings().check_shortcut);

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
    let field = state.platform.focused_text_field();
    let captured = match selection::capture(state.platform.as_ref(), field.as_ref()) {
        Ok(text) => text,
        Err(CaptureError::PermissionNeeded) => {
            notice(
                &app,
                generation,
                "Allow gloss to read your selection",
                "Turn on gloss in System Settings → Privacy & Security → Accessibility, then try again.",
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
    windows::show_panel(&app);

    log::info!("[gloss] check: sending {} characters to POST /api/proofread", text.chars().count());
    let result = tauri::async_runtime::block_on(proofread_with_recovery(&state, &text));
    match result {
        Ok(response) => {
            log::info!(
                "[gloss] check: the server answered with {} suggestion(s), showing the panel",
                response.suggestions.len()
            );
            let view = PanelView::Ready {
                text: text.clone(),
                suggestions: response.suggestions.clone(),
                quota: response.quota,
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
                panel.result = Some(CheckResult { text, response, session, source, automatic: false });
            }
            set_view(&app, generation, view);
        }
        Err(error) => {
            log::info!("[gloss] check: POST /api/proofread failed ({error:?})");
            state::forget_session_if_unauthorized(&app, &error);
            let action = error.is_unauthorized().then_some(PanelAction::OpenSettings);
            notice(&app, generation, "Couldn't check this text", &error.learner_message(&state.origin()), action);
        }
    }
}

/// Shows a message in the panel. Messages always need the panel in front.
pub fn notice(app: &AppHandle, generation: u64, title: &str, detail: &str, action: Option<PanelAction>) {
    let view = PanelView::Notice { title: title.into(), detail: detail.into(), action };
    if set_view(app, generation, view) {
        windows::show_panel(app);
    }
}

/// A message that is not tied to a check, such as a dictation failure.
pub fn standalone_notice(app: &AppHandle, title: &str, detail: &str, action: Option<PanelAction>) {
    let state = app.state::<AppState>();
    let generation = next_generation(&state, None);
    notice(app, generation, title, detail, action);
}

fn set_view(app: &AppHandle, generation: u64, view: PanelView) -> bool {
    let state = app.state::<AppState>();
    {
        let mut panel = lock(&state.panel);
        if panel.generation != generation {
            return false;
        }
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

/// The debug helper opens the very same result and calls the real panel Apply path.
/// Changed text is rechecked for review, never automatically applied with old choices.
#[cfg(debug_assertions)]
pub fn apply_default_fixes(app: &AppHandle) -> Result<String, String> {
    let state = app.state::<AppState>();
    let field = crate::auto_check::runtime::last_field().ok_or("No field.")?;
    let current = state.platform.read_text_field(&field).ok_or("Couldn't read this field.")?;
    let checked = state.session().and_then(|session| {
        lock(&state.field_check).as_ref().filter(|checked| checked.matches(&current, &session)).cloned()
    });
    let Some(checked) = checked else {
        open_field(app, current.clone());
        return Ok(current.value);
    };
    let chosen = default_choices(&checked.response.suggestions);
    let generation = next_generation(&state, state.platform.focused_app());
    if !install_field_result(app, generation, &checked) {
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
fn prepare_apply(platform: &dyn crate::platform::Platform, result: &CheckResult, chosen: &[String]) -> Result<ApplyPlan, String> {
    if result.automatic {
        let Source::Field { field, .. } = &result.source else { return Err("No field.".into()) };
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

/// Pastes the corrected text over the selection in the original app and
/// records the applied suggestions as accepted.
pub fn apply(app: &AppHandle, chosen: Vec<String>) -> Result<(), String> {
    let state = app.state::<AppState>();
    let (result, focus, generation) = {
        let panel = lock(&state.panel);
        (panel.result.clone().ok_or("Nothing to apply.")?, panel.focus, panel.generation)
    };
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
    let (original, session, text_hash) = (result.text.clone(), result.session.clone(), result.response.text_hash.clone());
    log::info!("[gloss] apply: {} chosen suggestion(s)", chosen.len());
    if corrected == original {
        dismiss(app, true);
        return Ok(());
    }
    let source = Some(result.source.clone());

    // First route: write into the field itself, with no app switching at all.
    if let Some(Source::Field { field, .. }) = &source
        && state.platform.write_field_text(field, &corrected)
    {
        log::info!("[gloss] apply: wrote the text through accessibility, no app switch");
        if result.automatic {
            *lock(&state.field_check) = None;
            windows::hide_badge(app);
        }
        end_session(&state);
        windows::hide_panel(app);
        let (chosen_for_log, hash) = (chosen.clone(), text_hash.clone());
        let session = session.clone();
        let app = app.clone();
        thread::spawn(move || {
            let state = app.state::<AppState>();
            tauri::async_runtime::block_on(record_accepted(&state, &session, &chosen_for_log, &hash));
        });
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
    windows::hide_panel(app);

    let app = app.clone();
    thread::spawn(move || {
        let state = app.state::<AppState>();
        let platform = state.platform.clone();
        if let Some(focus) = focus
            && !platform.activate(focus)
        {
            standalone_notice(
                &app,
                "Couldn't return to your app",
                "The corrected text is on the clipboard instead. Paste it where you need it.",
                None,
            );
            copy_to_clipboard(&state, &corrected);
            return;
        }
        // When the app exposes its whole value, make sure nothing changed in
        // the meantime before pasting over it; a selection copy cannot tell.
        let field_now = platform.focused_text_field();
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
            (Some(Source::Field { field, previous }), Some(now)) if result.automatic =>
                automatic_paste_matches(field, now, previous),
            (Some(Source::Field { previous, .. }), Some(now)) => &now.value == previous,
            (Some(Source::Field { .. }), None) => !result.automatic,
            _ => platform.selected_text().filter(|current| !current.trim().is_empty())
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
            copy_to_clipboard(&state, &corrected);
            standalone_notice(
                &app,
                "Couldn't paste the text",
                "The corrected text is on the clipboard. Paste it with Command-V or Ctrl+V.",
                None,
            );
            return;
        }
        log::info!("[gloss] apply: pasted the corrected text");
        if result.automatic {
            *lock(&state.field_check) = None;
            windows::hide_badge(&app);
        }
        tauri::async_runtime::block_on(record_accepted(&state, &session, &chosen, &text_hash));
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
    let mut panel = lock(&state.panel);
    panel.generation += 1;
    panel.view = PanelView::Idle;
    if let Some(result) = panel.result.take()
        && let Source::Field { field, .. } = result.source
    {
        state.platform.release_text_field(&field);
    }
}

/// Closes the panel. With `return_focus`, the app the selection came from
/// gets focus back, as if the panel had never opened.
pub fn dismiss(app: &AppHandle, return_focus: bool) {
    let state = app.state::<AppState>();
    let focus = lock(&state.panel).focus.take();
    end_session(&state);
    windows::hide_panel(app);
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
    let state = app.state::<AppState>();
    let closable = matches!(lock(&state.panel).view, PanelView::Ready { .. } | PanelView::Notice { .. });
    if closable {
        dismiss(app, false);
    }
}

pub fn run_action(app: &AppHandle, action: PanelAction) {
    let state = app.state::<AppState>();
    dismiss(app, false);
    match action {
        PanelAction::OpenSettings => windows::show_settings(app),
        PanelAction::GrantAccessibility => {
            state.platform.request_accessibility();
            state.platform.open_privacy_settings(PrivacyPane::Accessibility);
        }
        PanelAction::OpenMicrophoneSettings => {
            state.platform.open_privacy_settings(PrivacyPane::Microphone);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::SuggestionCategory;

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
            ipa: None,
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
        let view =
            PanelView::Ready { text: "t".into(), suggestions: vec![], quota: QuotaState { used: 1.0, limit: 20.0 } };
        let value = serde_json::to_value(view).unwrap();
        assert_eq!(value["phase"], "ready");
        assert_eq!(value["quota"]["limit"], 20.0);
        assert_eq!(serde_json::to_value(PanelView::Idle).unwrap(), serde_json::json!({ "phase": "idle" }));
    }
}

#[cfg(test)]
#[path = "check_field_tests.rs"]
mod field_tests;
