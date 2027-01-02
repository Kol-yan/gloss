//! Commands the app's windows call. Which window may call which command is
//! declared in `app_commands.rs` and `capabilities/`, and Tauri refuses the
//! rest before a command runs. Errors are short sentences for the learner.

use tauri::{AppHandle, Emitter, Manager, State};

use crate::check::{self, PanelAction, PanelView};
use crate::platform::PrivacyPane;
use crate::provider_keys::ProviderKeyStore;
use crate::settings::{self, Settings};
use crate::shortcuts;
use crate::state::{self, AppState, Overview, lock};
use crate::tray;

type CommandResult<T> = Result<T, String>;

const LEARNING_JOURNAL_IMPORT_FAILURE: &str =
    "That file could not be imported, so your learning history was not changed.";
const LEARNING_JOURNAL_EXPORT_FAILURE: &str = "Your learning history could not be saved. Try again.";

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn export_learning_journal(app: AppHandle) -> CommandResult<Option<String>> {
    let state = app.state::<AppState>();
    let Some(session) = state::working_session(&state).await else {
        return Err(LEARNING_JOURNAL_EXPORT_FAILURE.into());
    };
    let export = match state.client.export_learning_journal(&session).await {
        Ok(export) => export,
        Err(error) => {
            state::forget_session_if_unauthorized(&app, &error);
            return Err(LEARNING_JOURNAL_EXPORT_FAILURE.into());
        }
    };
    let path = match crate::learning_journal::choose_save_path(&app, export.file_name)
        .map_err(|_| LEARNING_JOURNAL_EXPORT_FAILURE)?
    {
        Some(path) => path,
        None => return Ok(None),
    };
    std::fs::write(&path, export.contents).map_err(|_| LEARNING_JOURNAL_EXPORT_FAILURE)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn choose_learning_journal(app: AppHandle) -> CommandResult<Option<String>> {
    let path = crate::learning_journal::choose_open_path(&app).map_err(|_| LEARNING_JOURNAL_IMPORT_FAILURE)?;
    let Some(path) = path else { return Ok(None) };
    crate::learning_journal::read_journal_file(&path).map(Some).map_err(|_| LEARNING_JOURNAL_IMPORT_FAILURE.into())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn import_learning_journal(
    app: AppHandle,
    contents: String,
) -> CommandResult<crate::api::LearningJournalImportResult> {
    if contents.len() as u64 > crate::learning_journal::MAX_LEARNING_JOURNAL_BYTES {
        return Err(LEARNING_JOURNAL_IMPORT_FAILURE.into());
    }
    let state = app.state::<AppState>();
    let Some(session) = state::working_session(&state).await else {
        return Err(LEARNING_JOURNAL_IMPORT_FAILURE.into());
    };
    match state.client.import_learning_journal(&session, contents.as_bytes()).await {
        Ok(result) => Ok(result),
        Err(error) => {
            state::forget_session_if_unauthorized(&app, &error);
            Err(LEARNING_JOURNAL_IMPORT_FAILURE.into())
        }
    }
}

#[tauri::command]
pub fn get_overview(state: State<'_, AppState>) -> Overview {
    state.overview()
}

#[tauri::command]
pub async fn refresh_account(app: AppHandle) -> Overview {
    state::refresh_account(&app).await;
    app.state::<AppState>().overview()
}

/// Creates this computer's local learner session when its stored session is missing.
pub async fn ensure_local_session(app: &AppHandle) {
    let state = app.state::<AppState>();
    let origin = settings::origin_string(&state.server());
    log::info!("[gloss] checking the local learner session for {origin}");
    // A stored session is used when it still works; otherwise (a server that
    // changed its cookie name or the session expired) a new local session is created.
    if state.session_or_local_session().await.is_none() {
        *lock(&state.account) = state::AccountView {
            notice: Some("Can't reach gloss. Quit it and open it again.".into()),
            remembered: state.credentials.is_persistent(),
            ..state::AccountView::default()
        };
    }
}

#[tauri::command]
pub fn save_shortcuts(app: AppHandle, check: String, dictation: String) -> CommandResult<Overview> {
    let state = app.state::<AppState>();
    let previous = state.settings();
    let next = Settings { check_shortcut: check.trim().to_owned(), ..previous.with_dictation_shortcut(&dictation) };
    save_shortcut_settings(&app, &state, next)?;
    Ok(state.overview())
}

#[tauri::command]
pub fn save_dictation_settings(
    app: AppHandle,
    dictation: String,
    max_duration_minutes: u16,
) -> CommandResult<Overview> {
    if !settings::valid_dictation_max_duration(max_duration_minutes) {
        return Err("Choose a dictation limit of 5, 15, or 30 minutes.".into());
    }
    let state = app.state::<AppState>();
    let next = Settings {
        dictation_max_duration_minutes: max_duration_minutes,
        ..state.settings().with_dictation_shortcut(&dictation)
    };
    save_shortcut_settings(&app, &state, next)?;
    Ok(state.overview())
}

/// The Dictation switch in General: takes the key away and gives the same key
/// back. Which key it is, is chosen in Shortcuts.
#[tauri::command]
pub fn set_dictation_enabled(app: AppHandle, enabled: bool) -> CommandResult<Overview> {
    let state = app.state::<AppState>();
    let next = state.settings().with_dictation_enabled(enabled);
    save_shortcut_settings(&app, &state, next)?;
    Ok(state.overview())
}

#[tauri::command]
pub fn stop_dictation(app: AppHandle) -> crate::dictation_state::DictationStatus {
    crate::dictation::stop(&app)
}

#[tauri::command]
pub fn dictation_island_state(app: AppHandle) -> Option<crate::island::IslandState> {
    crate::island::view(&app)
}

#[tauri::command]
pub fn dismiss_dictation_island(app: AppHandle, recording_id: u64) -> bool {
    crate::dictation::dismiss_island(&app, recording_id)
}

/// "Try again" on the pill: recover its take if the recording is available.
#[tauri::command]
pub fn retry_dictation(app: AppHandle, recording_id: u64) {
    crate::dictation::retry(&app, recording_id);
}

fn save_shortcut_settings(app: &AppHandle, state: &AppState, next: Settings) -> CommandResult<()> {
    if !settings::valid_dictation_max_duration(next.dictation_max_duration_minutes) {
        return Err("Choose a dictation limit of 5, 15, or 30 minutes.".into());
    }
    let previous = state.settings();
    if next == previous {
        return Ok(());
    }

    // A setting change invalidates pending keys, recordings and old responses.
    crate::dictation::cancel(app);
    shortcut_settings_transaction(
        &previous,
        &next,
        |settings| {
            shortcuts::apply(app, &settings.check_shortcut, &settings.dictation_shortcut)?;
            crate::push_to_talk::start(app, &settings.dictation_shortcut)
        },
        |settings| state.store.save(settings).map_err(|_| "Settings could not be saved.".to_string()),
        |settings| *lock(&state.settings) = settings.clone(),
        || disable_shortcuts(app),
    )?;
    state::publish(app);
    Ok(())
}

fn shortcut_settings_transaction(
    previous: &Settings,
    next: &Settings,
    mut register: impl FnMut(&Settings) -> CommandResult<()>,
    mut persist: impl FnMut(&Settings) -> CommandResult<()>,
    mut commit: impl FnMut(&Settings),
    mut disable: impl FnMut(),
) -> CommandResult<()> {
    if let Err(error) = register(next) {
        if register(previous).is_err() {
            log::error!("[gloss] dictation shortcut registration rollback was incomplete");
            disable();
            return Err("Settings could not be applied or restored. Restart gloss before dictating.".into());
        }
        return Err(error);
    }
    if let Err(error) = persist(next) {
        if register(previous).is_err() {
            log::error!("[gloss] dictation shortcut persistence rollback was incomplete");
            disable();
            return Err("Settings could not be saved or restored. Restart gloss before dictating.".into());
        }
        return Err(error);
    }
    commit(next);
    Ok(())
}

fn disable_shortcuts(app: &AppHandle) {
    crate::push_to_talk::stop();
    if shortcuts::suspend(app).is_err() {
        log::error!("[gloss] global shortcuts could not be suspended after rollback failure");
    }
}

/// Switches checking as the learner types on or off.
#[tauri::command]
pub fn set_check_as_you_type(app: AppHandle, enabled: bool) -> Overview {
    let state = app.state::<AppState>();
    let next = Settings { check_as_you_type: enabled, ..state.settings() };
    if let Err(error) = save(&state, next) {
        log::warn!("[gloss] check-as-you-type setting not saved: {error}");
    }
    crate::auto_check::runtime::settings_changed(&app);
    state.overview()
}

/// Switches the daily look for a newer version on or off.
#[tauri::command]
pub fn set_check_for_updates(app: AppHandle, enabled: bool) -> CommandResult<Overview> {
    let state = app.state::<AppState>();
    save(&state, Settings { check_for_updates: enabled, ..state.settings() })?;
    crate::updates::look(&app);
    state::publish(&app);
    Ok(state.overview())
}

/// Light, dark or the system's look, for every window and for Practice.
#[tauri::command]
pub fn set_appearance(app: AppHandle, appearance: settings::Appearance) -> CommandResult<Overview> {
    let state = app.state::<AppState>();
    save(&state, Settings { appearance, ..state.settings() })?;
    show_appearance(&app);
    state::publish(&app);
    Ok(state.overview())
}

/// Applies the saved look: at once to every window, and through the engine to
/// the pages in the browser.
pub fn show_appearance(app: &AppHandle) {
    app.set_theme(app.state::<AppState>().settings().appearance.theme());
    send_appearance(app);
}

/// The engine forgets the look when it stops, so it is told again on start.
pub fn send_appearance(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let Some(session) = state::working_session(&state).await else { return };
        // Read last, so of two quick changes the later one is sent.
        let body = serde_json::json!({ "appearance": state.settings().appearance.name() }).to_string();
        let sent = state.client.ai_settings(&session, "POST", "/api/ai-settings/appearance", Some(body), None).await;
        if sent.is_err() {
            log::warn!("[gloss] the browser pages were not told about the appearance");
        }
    });
}

/// Opens one of the fixed places outside gloss, such as help or the logs.
#[tauri::command]
pub fn open_app_link(app: AppHandle, link: crate::app_links::AppLink) -> CommandResult<()> {
    crate::app_links::open(&app, link)
}

/// Whether macOS opens gloss at login, asked anew each time.
#[tauri::command]
pub async fn login_item_state() -> crate::login_item::LoginItem {
    crate::login_item::state()
}

/// Asks macOS for the change and answers with what macOS says afterwards.
#[tauri::command]
pub async fn set_open_at_login(enabled: bool) -> crate::login_item::LoginItem {
    crate::login_item::set(enabled)
}

/// Saves the programs in which automatic checking is switched off.
#[tauri::command]
pub fn save_disabled_programs(app: AppHandle, programs: Vec<String>) -> CommandResult<Overview> {
    let state = app.state::<AppState>();
    let next = Settings { disabled_programs: settings::normalize_program_names(programs), ..state.settings() };
    save(&state, next)?;
    // The list can disable a previously checked app while another is in
    // front, so do not wait for the reader to encounter the blocked app.
    crate::auto_check::runtime::invalidate_model_cache();
    crate::auto_check::runtime::settings_changed(&app);
    state::publish(&app);
    Ok(state.overview())
}

/// "Choose another app…" on the Block list. Answers with the name the chosen
/// program runs under, or nothing when the person cancels.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn choose_app(app: AppHandle) -> CommandResult<Option<String>> {
    let Some(path) = crate::app_choice::choose(&app)? else { return Ok(None) };
    crate::app_choice::running_name(&path).map(Some).ok_or_else(|| crate::app_choice::NOT_AN_APP.into())
}

/// Receives the current field's projection from the shared check pipeline.
#[cfg(target_os = "macos")]
#[tauri::command]
#[expect(clippy::too_many_arguments, reason = "command keeps its Tauri argument shape")]
pub fn complete_auto_check(
    token: u64,
    generation: u64,
    sequence: u64,
    text: String,
    local_suggestions: Vec<crate::api::Suggestion>,
    suggestions: Vec<crate::api::Suggestion>,
    rows: Vec<crate::auto_check::check_projection::CheckRow>,
    fixable_ids: Vec<String>,
    held_back: Option<bool>,
    ai_waits: Option<bool>,
    not_checked: Option<String>,
    skipped: Option<Vec<(usize, usize)>>,
    pending: bool,
) {
    let mut projection =
        crate::auto_check::check_projection::CheckProjection::new(rows, fixable_ids, pending, &suggestions);
    projection.held_back = held_back.unwrap_or(false);
    projection.ai_waits = ai_waits.unwrap_or(false);
    projection.not_checked = not_checked;
    projection.skipped = skipped.unwrap_or_default();
    crate::auto_check::runtime::complete_check_projection(
        token,
        generation,
        sequence,
        text,
        local_suggestions,
        suggestions,
        projection,
    );
}

/// What the settings webview says about the check on this Mac.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn report_local_check(report: crate::auto_check::runtime::LocalCheckReport) {
    crate::auto_check::runtime::local_check_reported(report);
}

#[cfg(target_os = "macos")]
#[tauri::command]
#[expect(clippy::too_many_arguments, reason = "command keeps its Tauri argument shape")]
pub async fn proofread_auto_check(
    state: tauri::State<'_, AppState>,
    token: u64,
    generation: u64,
    text: String,
    batch_text: String,
    sentences: Vec<String>,
    reason: Option<String>,
    cache_hits: Option<u32>,
    known_epoch: Option<u64>,
    fresh: Option<bool>,
    memory_only: Option<bool>,
    last_attempt: Option<bool>,
) -> Result<serde_json::Value, ()> {
    // Numeric-only accounting from the webview: reason names why this batch
    // was requested, cache_hits counts sentences already answered in
    // session memory. The unfinished mark under the cursor is computed by
    // Rust from the captured field, never trusted from the webview. The
    // epoch the webview reports only fences staleness: the reader enforces
    // the synced epoch from its own store, and `fresh` travels only from a
    // deliberate retry of an exact scope.
    let clamp = |value: Option<u32>| value.unwrap_or(0).min(1_000_000);
    Ok(crate::auto_check::runtime::proofread_auto_check(
        &state,
        token,
        generation,
        &text,
        &batch_text,
        &sentences,
        reason.as_deref(),
        clamp(cache_hits),
        known_epoch.unwrap_or(0),
        fresh.unwrap_or(false),
        memory_only.unwrap_or(false),
        last_attempt.unwrap_or(false),
    )
    .await)
}

/// A text-free wait for the selected built-in writing model.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn warm_writing_model(state: tauri::State<'_, AppState>) -> Result<bool, ()> {
    let Some(session) = state.session().filter(|session| session.owned) else {
        return Ok(false);
    };
    Ok(state.client.writing_model_loading(&session).await.unwrap_or(false)
        && crate::text_epoch::session_is_current(&state, &session))
}

/// "Forget my texts" for Mac settings. Without `operation_id` it clears the
/// current cloud work first (in-flight automatic checks, session answers,
/// automatic panel results), then asks the server to erase and bump the text
/// epoch. With `operation_id` it polls that operation instead: the GET is
/// hard-bound to the learner by the server (another learner's id answers
/// `not_found`, never its status). The settings window is the only caller:
/// no other window's capability allows this command. Poll the returned
/// operation while its status stays `pending`.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn forget_texts(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    operation_id: Option<u64>,
) -> Result<serde_json::Value, String> {
    let Some(session) = crate::state::working_session(&state).await else {
        return Err(state.error_message(&crate::api::ApiError::Unauthorized));
    };
    if let Some(operation_id) = operation_id {
        return match state.client.forget_status(&session, operation_id).await {
            Ok(result) if crate::text_epoch::session_is_current(&state, &session) => {
                if let Some(epoch) = result.epoch {
                    crate::text_epoch::note_forgotten(&state, &session, epoch);
                }
                serde_json::to_value(&result).map_err(|_| "unavailable".to_owned())
            }
            Ok(_) => Err("unavailable".into()),
            Err(error) => Err(error.learner_message(&state.origin())),
        };
    }
    let _ = crate::text_epoch::sync_epoch(&state, &session).await;
    if !crate::text_epoch::session_is_current(&state, &session) || !crate::text_epoch::begin_forget(&state, &session) {
        return Err("unavailable".into());
    }
    crate::auto_check::runtime::forget_cloud_work(&app);
    crate::dictation::forget_recording(&app);
    let result = state.client.forget_texts(&session).await;
    crate::text_epoch::finish_forget(&state, &session, result.as_ref().ok().and_then(|reply| reply.epoch));
    if !crate::text_epoch::session_is_current(&state, &session) {
        return Err("unavailable".into());
    }
    match result {
        Ok(result) => serde_json::to_value(&result).map_err(|_| "unavailable".to_owned()),
        Err(error) => Err(error.learner_message(&state.origin())),
    }
}

/// Check-memory state for the settings webview's dismissal poll: revisions
/// and the epoch only, never text. Settings window only.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn check_memory_state(state: tauri::State<'_, AppState>) -> Result<serde_json::Value, String> {
    let Some(session) = crate::state::working_session(&state).await else {
        return Err("unavailable".into());
    };
    match state.client.check_memory_state(&session).await {
        Ok(result) if crate::text_epoch::session_is_current(&state, &session) => {
            serde_json::to_value(&result).map_err(|_| "unavailable".to_owned())
        }
        Ok(_) => Err("unavailable".into()),
        Err(_) => Err("unavailable".into()),
    }
}

/// Dismissal keys added since `since`, for the polling webview. Settings
/// window only; the body carries no text.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn check_memory_dismissed(
    state: tauri::State<'_, AppState>,
    since: u64,
) -> Result<serde_json::Value, String> {
    let Some(session) = crate::state::working_session(&state).await else {
        return Err("unavailable".into());
    };
    match state.client.check_memory_dismissed(&session, since).await {
        Ok(result) if crate::text_epoch::session_is_current(&state, &session) => {
            serde_json::to_value(&result).map_err(|_| "unavailable".to_owned())
        }
        Ok(_) => Err("unavailable".into()),
        Err(_) => Err("unavailable".into()),
    }
}

/// A full cache hit for one capture: no HTTP attempt went out. Bounded and
/// numeric only; the reader still validates the field and session.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn note_auto_cache_hit(token: u64, generation: u64, hits: u32) {
    crate::auto_check::runtime::note_auto_cache_hit(token, generation, hits);
}

/// Manual check of the automatic checking: uses `text` as the field's text.
#[cfg(debug_assertions)]
pub fn simulate_typing(app: AppHandle, text: String) {
    crate::auto_check::runtime::simulate_typing(&app, &text);
}

/// Opens the panel for the field the automatic checker last saw.
#[cfg(debug_assertions)]
pub fn open_last_field(app: AppHandle) {
    crate::auto_check::runtime::badge_click(&app);
}

/// Test hook: applies every default suggestion through Accessibility, the
/// way the panel's Apply does, and reports the field text afterwards.
#[cfg(debug_assertions)]
pub fn apply_last_fixes(app: AppHandle) -> Result<String, String> {
    crate::check::apply_default_fixes(&app)
}

/// The badge was clicked: show the panel for the field it sits next to.
#[tauri::command]
pub fn badge_click(app: AppHandle) {
    crate::auto_check::runtime::badge_click(&app);
}

/// The learner accepted the card suggestion for `token`: the sentence fix
/// is written back into the focused field.
#[tauri::command]
pub fn card_accept(token: u64, replacement: Option<String>) {
    crate::auto_check::runtime::card_accept(token, replacement);
}

/// The learner dismissed the card suggestion for `token`.
#[tauri::command]
pub fn card_dismiss(token: u64) {
    crate::auto_check::runtime::card_dismiss(token);
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn card_fix_all(field_token: u64, ids: Vec<String>) {
    crate::auto_check::runtime::card_fix_all(field_token, ids);
}

/// The learner took back the last accept or dismiss (the Undo link).
#[tauri::command]
pub fn card_undo() {
    crate::auto_check::runtime::card_undo();
}

/// "Try again" on a status line: forget the lasting problem, check again.
/// "Check with AI" in the window sends `release` for a text that waited.
#[tauri::command]
pub fn status_retry(release: Option<bool>) {
    crate::auto_check::runtime::retry_after_problem(release.unwrap_or(false));
}

/// The learner asked for the full suggestion list behind the card.
#[tauri::command]
pub fn card_see_more(token: u64) {
    crate::auto_check::runtime::card_see_more(token);
}

#[tauri::command]
pub async fn card_proofread_details(
    state: State<'_, AppState>,
    original: String,
    corrected: String,
) -> Result<Option<serde_json::Value>, ()> {
    Ok(crate::auto_check::runtime::card_proofread_details(&state, &original, &corrected).await)
}

/// "Add to dictionary" on a card or in the suggestion window. The engine keeps
/// the list; the text check gets the new one and takes the fix away.
#[tauri::command]
pub async fn add_dictionary_word(app: AppHandle, word: String) -> CommandResult<()> {
    const NOT_ADDED: &str = "The word was not added to your dictionary.";
    let state = app.state::<AppState>();
    let Some(session) = state::working_session(&state).await else {
        return Err(NOT_ADDED.into());
    };
    let body = serde_json::json!({ "add": [word] }).to_string();
    let answer = state
        .client
        .ai_settings(&session, "POST", "/api/ai-settings/dictionary", Some(body), None)
        .await
        .map_err(|_| NOT_ADDED.to_string())?;
    let words = dictionary_words(&answer).ok_or(NOT_ADDED)?;
    let _ = app.emit_to("settings", "dictionary-changed", words);
    Ok(())
}

fn dictionary_words(answer: &str) -> Option<Vec<String>> {
    let answer: serde_json::Value = serde_json::from_str(answer).ok()?;
    serde_json::from_value(answer.get("words")?.clone()).ok()
}

/// "Open in My words" on the card of a word to learn.
#[tauri::command]
pub fn card_open_words(app: AppHandle) {
    crate::tray::open_local_page(&app, "/expressions");
}

/// The learner asked for the corrected sentence on the clipboard after a
/// refused write ("Copy fix" in the compact window).
#[tauri::command]
pub fn card_copy_fix(token: u64) {
    crate::auto_check::runtime::card_copy_fix(token);
}

/// The compact window shows another sentence: move the highlight there.
#[tauri::command]
pub fn compact_preview(token: u64) {
    crate::auto_check::runtime::compact_preview(token);
}

/// The pointer entered the card window: keep it open.
#[tauri::command]
pub fn card_hover_enter() {
    crate::auto_check::runtime::card_hover_enter();
}

/// The pointer left the card window: start the close grace period.
#[tauri::command]
pub fn card_hover_leave() {
    crate::auto_check::runtime::card_hover_leave();
}

/// Escape was pressed in the card window.
#[tauri::command]
pub fn card_escape() {
    crate::auto_check::runtime::card_escape();
}

/// The learner started dragging the badge: the badge window grows over the
/// field's window and the page gets the anchor points to draw. None leaves
/// the badge where it is (nothing to drag to).
#[tauri::command]
pub fn badge_drag_begin(app: AppHandle) -> Option<crate::windows::BadgeDragLayout> {
    crate::windows::begin_badge_drag(&app)
}

/// The dragged badge was released with its centre at (`x`, `y`) points, or
/// Escape cancelled the drag. Returns where the badge lands.
#[tauri::command]
pub fn badge_drag_release(app: AppHandle, x: f64, y: f64, cancel: bool) -> Option<crate::windows::BadgeFrame> {
    crate::windows::release_badge_drag(&app, x, y, cancel)
}

/// The badge finished its snap movement: its window goes back to normal size.
#[tauri::command]
pub fn badge_drag_finish(app: AppHandle) {
    crate::windows::finish_badge_drag(&app);
}

/// The gray badge hover label was shown or hidden: grow the window so the
/// label fits, then shrink it back (position never changes).
#[tauri::command]
pub fn badge_tip(app: AppHandle, show: bool) {
    crate::windows::set_badge_tip(&app, show);
}

/// The card page measured its content: fit the card window to it.
#[tauri::command]
pub fn card_fit(app: AppHandle, height: f64) {
    crate::windows::fit_card(&app, height);
}

/// The compact window (or the full list it grew into) measured its content.
#[tauri::command]
pub fn compact_fit(app: AppHandle, height: f64) {
    crate::windows::fit_compact(&app, height);
}

#[tauri::command]
pub fn suspend_shortcuts(app: AppHandle) -> CommandResult<()> {
    // The Option monitor already ignores events in this app's windows.
    crate::dictation::cancel(&app);
    shortcuts::suspend(&app)
}

#[tauri::command]
pub fn resume_shortcuts(app: AppHandle) -> CommandResult<Overview> {
    // Coming back from recording a key: register what is saved again.
    let settings = app.state::<AppState>().settings();
    if let Err(error) = crate::push_to_talk::start(&app, &settings.dictation_shortcut) {
        disable_shortcuts(&app);
        return Err(error);
    }
    if let Err(error) = shortcuts::apply(&app, &settings.check_shortcut, &settings.dictation_shortcut) {
        disable_shortcuts(&app);
        return Err(error);
    }
    Ok(app.state::<AppState>().overview())
}

fn save(state: &AppState, next: Settings) -> CommandResult<()> {
    state.store.save(&next).map_err(|_| "Settings could not be saved.".to_string())?;
    *lock(&state.settings) = next;
    Ok(())
}

/// The "Allow" of the settings page.
#[tauri::command]
pub fn allow_access<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<Overview, String> {
    if !crate::check::allow_access(&app) {
        return Err(crate::accessibility::ACCESSIBILITY_SETTINGS_OPEN_ERROR.to_string());
    }
    Ok(app.state::<AppState>().overview())
}

/// The button of the steps window.
#[tauri::command]
pub fn open_accessibility_settings<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<(), String> {
    crate::windows::move_first_run_aside(&app);
    if !crate::check::open_access_settings(&app.state::<AppState>()) {
        return Err(crate::accessibility::ACCESSIBILITY_SETTINGS_OPEN_ERROR.to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn first_run_state(state: State<'_, AppState>) -> crate::windows::FirstRunView {
    crate::windows::first_run_view(&state)
}

/// The window went on to another step, or past the last one.
#[tauri::command]
pub fn first_run_step(state: State<'_, AppState>, step: Option<crate::first_run::Step>) {
    crate::first_run::save_step(&state, step);
}

/// "Try it in TextEdit". Not async: AppKit wants the main thread.
#[tauri::command]
pub fn first_run_text_edit() -> CommandResult<()> {
    crate::first_run::open_sample()
}

#[tauri::command]
pub fn first_run_close(app: AppHandle) {
    crate::windows::close_regular_window(&app, crate::windows::FIRST_RUN);
}

#[tauri::command]
pub fn open_microphone_settings(state: State<'_, AppState>) {
    state.platform.open_privacy_settings(PrivacyPane::Microphone);
}

#[tauri::command]
pub fn open_settings_page(app: AppHandle, page: String) {
    let page = linked_settings_page(&page);
    crate::windows::open_settings_link(&app, &format!("gloss://settings/{page}"));
}

fn linked_settings_page(page: &str) -> &'static str {
    match page {
        "models" => "models",
        "models-dictation-fallback" => "models-dictation-fallback",
        "models-writing" => "models-writing",
        "models-writing-fallback" => "models-writing-fallback",
        "models-practice-fallback" => "models-practice-fallback",
        _ => "providers",
    }
}

/// One call to the server's settings routes for the settings page, which has no
/// network access of its own. The answer is JSON text; keys stay on the server.
#[tauri::command]
pub async fn ai_settings_request(
    app: AppHandle,
    method: String,
    path: String,
    body: Option<String>,
) -> CommandResult<String> {
    let state = app.state::<AppState>();
    let Some(session) = state::working_session(&state).await else {
        return Err(state.error_message(&crate::api::ApiError::Unauthorized));
    };
    let launch_secret = if crate::api::is_embedded_local_server(&session.server) {
        lock(&state.embedded_local_secret).clone()
    } else {
        None
    };
    let embedded = launch_secret.is_some();
    let mut removed_key: Option<(String, Option<crate::provider_keys::ProviderKeyCredential>)> = None;
    if embedded && method == "DELETE" {
        if let Some(provider) = provider_key_provider(&path) {
            let store = crate::provider_keys::SystemProviderKeyStore;
            let previous = store.get(&provider).map_err(|_| key_store_message())?;
            let remaining = match crate::provider_keys::remove_and_sync(&store, &provider) {
                Ok((_, credentials)) => credentials,
                Err(_) => {
                    restore_provider_key(&store, &provider, previous.as_ref());
                    return Err(key_store_message());
                }
            };
            if state
                .client
                .replace_embedded_provider_keys(&session, launch_secret.as_deref().unwrap_or_default(), &remaining)
                .await
                .is_err()
            {
                restore_provider_key(&store, &provider, previous.as_ref());
                resync_provider_keys(&state.client, &session, launch_secret.as_deref().unwrap_or_default(), &store)
                    .await;
                return Err(key_store_message());
            }
            removed_key = Some((provider, previous));
        }
    }

    let result = state.client.ai_settings(&session, &method, &path, body.clone(), launch_secret.as_deref()).await;
    match result {
        Ok(text) => {
            if embedded && method == "PUT" {
                if let Some(provider) = provider_key_provider(&path) {
                    match save_embedded_provider_key(
                        &state.client,
                        &session,
                        launch_secret.as_deref().unwrap_or_default(),
                        &provider,
                        body.as_deref(),
                        &text,
                    )
                    .await
                    {
                        Ok(()) => {}
                        Err(()) => return Err(key_store_message()),
                    }
                }
            }
            #[cfg(target_os = "macos")]
            if writing_context_changed(&method, &path, body.as_deref()) {
                crate::auto_check::runtime::invalidate_model_cache_for_writing_context();
            }
            if method != "GET" {
                crate::first_run::refresh_speech(&app).await;
            }
            Ok(text)
        }
        Err(error) => {
            if embedded && method == "DELETE" {
                if let Some((provider, previous)) = removed_key.as_ref() {
                    let store = crate::provider_keys::SystemProviderKeyStore;
                    restore_provider_key(&store, provider, previous.as_ref());
                    resync_provider_keys(&state.client, &session, launch_secret.as_deref().unwrap_or_default(), &store)
                        .await;
                }
            }
            state::forget_session_if_unauthorized(&app, &error);
            Err(error.learner_message(&state.origin()))
        }
    }
}

/// "Change" in Model storage. The window names no path: it gets the engine's
/// answer about the folder the person picked, or nothing when they cancel.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn choose_model_folder(app: AppHandle) -> CommandResult<Option<String>> {
    let path = crate::model_folder::choose(&app)?;
    let Some(path) = path else { return Ok(None) };
    let Some(path) = path.to_str() else {
        return Err("gloss cannot use this folder. Choose another one.".into());
    };

    let state = app.state::<AppState>();
    let Some(session) = state::working_session(&state).await else {
        return Err(state.error_message(&crate::api::ApiError::Unauthorized));
    };
    let Some(launch_secret) = state::lock(&state.embedded_local_secret).clone() else {
        return Err(crate::api::ApiError::BadResponse.learner_message(&state.origin()));
    };
    match state.client.propose_model_folder(&session, &launch_secret, path).await {
        Ok(text) => Ok(Some(text)),
        Err(error) => {
            state::forget_session_if_unauthorized(&app, &error);
            Err(error.learner_message(&state.origin()))
        }
    }
}

/// A successful write to the writing model choice or to any provider key
/// changes the answers the model gives. The desktop writing context is a
/// fixed English role, so the key is the sentence text plus a fixed context
/// version; these writes invalidate the whole session cache.
fn writing_context_changed(method: &str, path: &str, body: Option<&str>) -> bool {
    let provider_key = matches!(method, "PUT" | "DELETE") && provider_key_provider(path).is_some();
    let writing_choice = method == "PUT"
        && path == "/api/ai-settings/choice"
        && body
            .and_then(|body| serde_json::from_str::<serde_json::Value>(body).ok())
            .and_then(|body| body.get("task").and_then(serde_json::Value::as_str).map(str::to_owned))
            .is_some_and(|task| task == "writing");
    // Selecting, deleting or moving a downloaded model.
    let model_on_this_mac = method == "POST" && path == "/api/desktop/builtin-models";
    provider_key || writing_choice || model_on_this_mac
}

fn provider_key_provider(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/api/ai-settings/keys/")?;
    let mut parts = rest.split('/');
    let provider = parts.next()?;
    matches!((parts.next(), parts.next()), (None, None))
        .then(|| crate::provider_keys::is_known_provider(provider).then(|| provider.to_owned()))
        .flatten()
}

fn key_store_message() -> String {
    crate::provider_keys::learner_safe_store_error().learner_message("")
}

fn restore_provider_key(
    store: &dyn crate::provider_keys::ProviderKeyStore,
    provider: &str,
    previous: Option<&crate::provider_keys::ProviderKeyCredential>,
) {
    match previous {
        Some(credential) => {
            let _ = store.set(credential);
        }
        None => {
            let _ = store.remove(provider);
        }
    }
}

async fn resync_provider_keys(
    client: &crate::api::Client,
    session: &crate::api::Session,
    launch_secret: &str,
    store: &dyn crate::provider_keys::ProviderKeyStore,
) {
    if let Ok(credentials) = store.all() {
        let _ = client.replace_embedded_provider_keys(session, launch_secret, &credentials).await;
    }
}

async fn save_embedded_provider_key(
    client: &crate::api::Client,
    session: &crate::api::Session,
    launch_secret: &str,
    provider: &str,
    request_body: Option<&str>,
    response_body: &str,
) -> Result<(), ()> {
    let value: serde_json::Value = serde_json::from_str(response_body).map_err(|_| ())?;
    if value.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return Ok(());
    }
    let Some(metadata) = value.get("storedKey") else {
        return Err(());
    };
    let key = request_body
        .and_then(|body| serde_json::from_str::<serde_json::Value>(body).ok())
        .and_then(|body| body.get("key").and_then(serde_json::Value::as_str).map(str::to_owned))
        .ok_or(())?;
    let mut credential_value = metadata.clone();
    credential_value.as_object_mut().ok_or(())?.insert("key".into(), key.into());
    let credential: crate::provider_keys::ProviderKeyCredential =
        serde_json::from_value(credential_value).map_err(|_| ())?;
    if credential.provider != provider {
        return Err(());
    }

    let store = crate::provider_keys::SystemProviderKeyStore;
    let previous = store.get(provider).map_err(|_| ())?;
    let credentials = match crate::provider_keys::save_and_sync(&store, &credential) {
        Ok(credentials) => credentials,
        Err(_) => {
            restore_provider_key(&store, provider, previous.as_ref());
            return Err(());
        }
    };
    if client.replace_embedded_provider_keys(session, launch_secret, &credentials).await.is_err() {
        restore_provider_key(&store, provider, previous.as_ref());
        resync_provider_keys(client, session, launch_secret, &store).await;
        return Err(());
    }
    Ok(())
}

/// The hosts of the providers' key pages and data policies in the catalog.
const KEY_PAGE_HOSTS: [&str; 16] = [
    "console.groq.com",
    "console.soniox.com",
    "elevenlabs.io",
    "vercel.com",
    "openrouter.ai",
    "dev.meta.ai",
    "aistudio.google.com",
    "platform.openai.com",
    "cloud.cerebras.ai",
    "console.mistral.ai",
    "platform.deepseek.com",
    "soniox.com",
    "ai.google.dev",
    "www.cerebras.ai",
    "legal.mistral.ai",
    "cdn.deepseek.com",
];

/// Opens a provider's key page in the browser. `page` is a host and path
/// without a scheme, and only the known providers' hosts are opened.
#[tauri::command]
pub fn open_key_page(app: AppHandle, page: String) -> bool {
    use tauri_plugin_opener::OpenerExt;
    let Ok(url) = url::Url::parse(&format!("https://{page}")) else { return false };
    if url.host_str().is_none_or(|host| !KEY_PAGE_HOSTS.contains(&host)) || !url.username().is_empty() {
        return false;
    }
    app.opener().open_url(url.as_str(), None::<&str>).is_ok()
}

/// The page a `gloss://settings/<page>` link asked for, once.
#[tauri::command]
pub fn take_pending_settings_page(state: tauri::State<'_, crate::state::AppState>) -> Option<&'static str> {
    crate::state::lock(&state.pending_page).take()
}

#[tauri::command]
pub fn open_editor(app: AppHandle) {
    tray::open_editor(&app);
}

#[tauri::command]
pub async fn open_practice(app: AppHandle) -> CommandResult<()> {
    crate::windows::open_practice(&app).await
}

#[tauri::command]
pub async fn copy_practice_signin_link(app: AppHandle) -> CommandResult<()> {
    crate::windows::copy_practice_signin_link(&app).await
}

#[tauri::command]
pub fn panel_state(state: State<'_, AppState>) -> PanelView {
    check::view(&state)
}

#[tauri::command]
pub fn panel_preview(state: State<'_, AppState>, chosen: Vec<String>) -> CommandResult<String> {
    check::preview(&state, &chosen)
}

#[tauri::command]
pub fn panel_apply(app: AppHandle, chosen: Vec<String>) -> CommandResult<()> {
    check::apply(&app, chosen)
}

#[tauri::command]
pub fn panel_copy(app: AppHandle, chosen: Vec<String>) -> CommandResult<()> {
    check::copy(&app, chosen)
}

#[tauri::command]
pub fn panel_fit(app: AppHandle, height: f64) {
    if height.is_finite() {
        crate::windows::fit_panel(&app, height);
    }
}

#[tauri::command]
pub fn panel_dismiss(app: AppHandle) {
    check::dismiss(&app, true);
}

#[tauri::command]
pub fn panel_action<R: tauri::Runtime>(app: AppHandle<R>, action: PanelAction) {
    check::run_action(&app, action);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_dictionary_from_the_engines_answer() {
        assert_eq!(
            dictionary_words(r#"{"id":"mac","words":["Figma","Vercel"]}"#),
            Some(vec!["Figma".into(), "Vercel".into()])
        );
        assert_eq!(dictionary_words(r#"{"error":"not_found"}"#), None);
    }

    #[test]
    fn settings_command_keeps_generic_settings_and_all_fallback_tasks() {
        assert_eq!(linked_settings_page("models"), "models");
        assert_eq!(linked_settings_page("models-dictation-fallback"), "models-dictation-fallback");
        assert_eq!(linked_settings_page("models-writing"), "models-writing");
        assert_eq!(linked_settings_page("models-writing-fallback"), "models-writing-fallback");
        assert_eq!(linked_settings_page("models-practice-fallback"), "models-practice-fallback");
        assert_eq!(linked_settings_page("providers"), "providers");
        assert_eq!(linked_settings_page("unrecognized"), "providers");
    }

    #[test]
    fn a_registration_failure_restores_the_previous_shortcut_without_persisting() {
        let previous = Settings::default();
        let next = Settings { dictation_shortcut: "Control+Alt+D".into(), ..previous.clone() };
        let mut registered = previous.clone();
        let mut attempts = Vec::new();
        let mut committed = None;
        let result = shortcut_settings_transaction(
            &previous,
            &next,
            |settings| {
                attempts.push(settings.dictation_shortcut.clone());
                registered = settings.clone();
                if settings == &next { Err("Shortcut is already in use.".into()) } else { Ok(()) }
            },
            |_| panic!("registration failure must not write settings"),
            |settings| committed = Some(settings.clone()),
            || {},
        );
        assert!(result.is_err());
        assert_eq!(registered, previous);
        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0], next.dictation_shortcut);
        assert_eq!(attempts[1], previous.dictation_shortcut);
        assert!(committed.is_none());
    }

    #[test]
    fn a_persistence_failure_restores_registration_and_keeps_memory_unchanged() {
        let previous = Settings::default();
        let next = Settings { dictation_max_duration_minutes: 30, ..previous.clone() };
        let mut registered = previous.clone();
        let mut persist_attempts = 0;
        let mut committed = None;
        let result = shortcut_settings_transaction(
            &previous,
            &next,
            |settings| {
                registered = settings.clone();
                Ok(())
            },
            |_| {
                persist_attempts += 1;
                Err("Settings could not be saved.".into())
            },
            |settings| committed = Some(settings.clone()),
            || {},
        );
        assert!(result.is_err());
        assert_eq!(registered, previous);
        assert_eq!(persist_attempts, 1);
        assert!(committed.is_none());
    }

    #[test]
    fn successful_settings_save_persists_before_committing_memory() {
        let previous = Settings::default();
        let next = Settings { dictation_max_duration_minutes: 5, ..previous.clone() };
        let mut registered = previous.clone();
        let mut persisted = None;
        let mut committed = None;
        shortcut_settings_transaction(
            &previous,
            &next,
            |settings| {
                registered = settings.clone();
                Ok(())
            },
            |settings| {
                persisted = Some(settings.clone());
                Ok(())
            },
            |settings| committed = Some(settings.clone()),
            || {},
        )
        .unwrap();
        assert_eq!(registered, next);
        assert_eq!(persisted, Some(next.clone()));
        assert_eq!(committed, Some(next));
    }

    #[test]
    fn failed_registration_rollback_disables_all_shortcuts() {
        let previous = Settings::default();
        let next = Settings { dictation_shortcut: "RightOption".into(), ..previous.clone() };
        let mut enabled = true;
        let mut attempts = 0;
        let mut disabled = false;
        let result = shortcut_settings_transaction(
            &previous,
            &next,
            |_| {
                attempts += 1;
                Err("registration failed".into())
            },
            |_| panic!("registration failure must not persist"),
            |_| panic!("registration failure must not commit memory"),
            || {
                enabled = false;
                disabled = true;
            },
        );
        assert!(result.is_err());
        assert_eq!(attempts, 2);
        assert!(!enabled);
        assert!(disabled);
    }
    #[test]
    fn writing_model_and_provider_key_writes_change_the_cache_context() {
        assert!(writing_context_changed(
            "PUT",
            "/api/ai-settings/choice",
            Some(r#"{"task":"writing","primary":{"provider":"groq","model":"openai/gpt-oss-120b"}}"#),
        ));
        assert!(!writing_context_changed(
            "PUT",
            "/api/ai-settings/choice",
            Some(r#"{"task":"dictation","primary":{"provider":"groq","model":"openai/gpt-oss-120b"}}"#),
        ));
        assert!(writing_context_changed("PUT", "/api/ai-settings/keys/groq", Some("{}")));
        assert!(writing_context_changed("DELETE", "/api/ai-settings/keys/groq", None));
        assert!(!writing_context_changed("POST", "/api/ai-settings/keys/groq/test", Some("{}")));
        assert!(!writing_context_changed("GET", "/api/ai-settings", None));
        assert!(writing_context_changed("POST", "/api/desktop/builtin-models", Some("{}")));
        assert!(!writing_context_changed("GET", "/api/desktop/builtin-models", None));
    }
}
