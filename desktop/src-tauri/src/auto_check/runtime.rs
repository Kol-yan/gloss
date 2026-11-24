//! Wires the watcher to macOS: observer on the frontmost app, AX reads, the
//! proofread call and the floating badge.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::platform::observer::{self, Notice};
use crate::platform::{self, TextField};
use crate::state::AppState;
use crate::windows;

use super::{MAX_CHARS, Watcher};

/// The installed observation for one app; replaced when the frontmost app
/// changes. The refcon it holds is freed with the observation.
#[cfg(target_os = "macos")]
struct Observed {
    pid: i32,
    // Dropping the observation removes the notifications.
    _observation: observer::Observation,
}

#[cfg(target_os = "macos")]
unsafe impl Send for Observed {}

static OBSERVED: Mutex<Option<Observed>> = Mutex::new(None);
static WATCHER: Mutex<Option<Watcher>> = Mutex::new(None);

/// The watcher, shared by the notification callback and the timer.
fn with_watcher<T>(change: impl FnOnce(&mut Watcher) -> T) -> T {
    let mut slot = WATCHER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    change(slot.get_or_insert_with(Watcher::default))
}

/// Starts the feature, if the learner has it on and there is a session.
pub fn start(app: &AppHandle) {
    stop();
    let state = app.state::<AppState>();
    if !state.settings().check_as_you_type {
        return;
    }
    crate::writing::refresh_words(app);
    #[cfg(target_os = "macos")]
    if state.platform.accessibility() != platform::Permission::Granted {
        log::info!("[gloss] as-you-type: Accessibility is off, not watching");
        return;
    }
    #[cfg(target_os = "macos")]
    {
        watch_after_eligible_focus(focus_changed(app), || watch_typing(app));
        poll(app);
        log::info!("[gloss] as-you-type: watching the frontmost text field");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn stop() {
    #[cfg(target_os = "macos")]
    {
        *OBSERVED.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }
    with_watcher(|watcher| {
        *watcher = Watcher::default();
    });
    *LAST_FIELD.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

// One poller per app run, even after the feature is switched off and on.
static POLLING: Mutex<bool> = Mutex::new(false);

fn poll(app: &AppHandle) {
    let mut polling = POLLING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if *polling {
        return;
    }
    *polling = true;
    let handle = app.clone();
    // Polls for the debounce, so no timer is created per keystroke.
    std::thread::spawn(move || {
        let mut ticker = 0u32;
        loop {
            std::thread::sleep(Duration::from_millis(200));
            ticker = ticker.wrapping_add(1);
            if handle.try_state::<AppState>().is_none() {
                return;
            }
            if !handle.state::<AppState>().settings().check_as_you_type {
                continue;
            }
            if handle.state::<AppState>().platform.accessibility() != platform::Permission::Granted {
                continue;
            }
            let due = with_watcher(|watcher| watcher.due(Instant::now()));
            if ticker % 25 == 0 {
                let armed = with_watcher(|watcher| watcher.due_at.is_some());
                log::info!("[gloss] as-you-type: poll due={due} armed={armed}");
            }
            if due {
                log::info!("[gloss] as-you-type: debounce over");
                if let Some(action) = with_watcher(|watcher| watcher.take_due(Instant::now())) {
                    run_action(&handle, action);
                }
            }
            // Another app can come forward without a notification from the
            // app being watched.
            if ticker % 3 == 0 {
                focus_changed(&handle);
            }
        }
    });
}

fn watch_after_eligible_focus(eligible: bool, watch: impl FnOnce()) {
    if eligible {
        watch();
    }
}

/// Reads the field and asks the watcher what to do; a focus change also
/// installs the observer on the frontmost app when it changed.
#[cfg(target_os = "macos")]
fn focus_changed(app: &AppHandle) -> bool {
    let state = app.state::<AppState>();
    if state.platform.accessibility() != platform::Permission::Granted {
        clear_watched_field(app);
        return false;
    }
    let Some(frontmost) = state.platform.focused_app() else { return false };
    if state.platform.is_own_app(frontmost) {
        // The panel or a settings window has focus: nothing to watch.
        return false;
    }
    let app_name = state.platform.app_name(frontmost).unwrap_or_default();
    // The menu bar menu and the settings Block list show this app.
    if !app_name.trim().is_empty() {
        let changed = crate::state::lock(&state.current_program).clone() != Some(app_name.clone());
        *crate::state::lock(&state.current_program) = Some(app_name.clone());
        if changed {
            crate::tray::refresh(app);
        }
    }
    if super::read_if_enabled(&app_name, &state.settings(), || ()).is_none() {
        clear_watched_field(app);
        log::info!("[gloss] as-you-type: skipped switched-off program {app_name:?}");
        return false;
    }
    let needs_observer = {
        let observed = OBSERVED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        observed.as_ref().map(|observed| observed.pid) != Some(frontmost.pid)
    };
    if needs_observer {
        let handle = app.clone();
        let installed = observer::observe(frontmost.pid, move |notice| {
            log::info!("[gloss] as-you-type: {notice:?}");
            match notice {
                Notice::FocusChanged => {
                    focus_changed(&handle);
                }
                Notice::ValueChanged => watch_typing(&handle),
            }
        });
        match installed {
            Some(observation) => {
                let mut observed = OBSERVED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                *observed = Some(Observed { pid: frontmost.pid, _observation: observation });
                log::info!("[gloss] as-you-type: observing pid {}", frontmost.pid);
            }
            None => log::warn!("[gloss] as-you-type: could not observe pid {}", frontmost.pid),
        }
        liveness(app);
    }
    let Some(field) = state.platform.focused_text_field() else {
        clear_current_field(app);
        return false;
    };
    log::info!(
        "[gloss] as-you-type: focus on a text field ({:?}, {} chars, editable {})",
        field.frame,
        field.value.chars().count(),
        field.editable
    );
    keep_field(&field);
    let previous = with_watcher(|watcher| {
        watcher.field.as_ref().filter(|current| current.token == field.token).map(|current| current.value.clone())
    });
    let value = Some((field.value.clone(), field.token));
    let actions = with_watcher(|watcher| update_focus(watcher, value, Instant::now()));
    if let Some(previous) = previous.filter(|previous| previous != &field.value) {
        crate::writing::observe_text_change(
            field.token,
            &previous,
            &field.value,
            &app_name,
            &state.settings(),
        );
    }
    for action in actions {
        run_action(app, action);
    }
    true
}

// Polling the same AX element must preserve both the pending debounce and
// the checked result. Only changed text restarts the wait.
fn update_focus(watcher: &mut Watcher, value: Option<(String, u64)>, now: Instant) -> Vec<super::Action> {
    let same = match (&value, watcher.field.as_ref()) {
        (Some((_, token)), Some(field)) => field.token == *token,
        (None, None) => true,
        _ => false,
    };
    if !same {
        watcher.focus(value, now)
    } else if let Some((text, _)) = value {
        watcher.typed(text, now)
    } else {
        Vec::new()
    }
}

/// A value notification: re-reads the field and restarts the debounce.
fn watch_typing(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.platform.accessibility() != platform::Permission::Granted {
        clear_watched_field(app);
        return;
    }
    let Some(frontmost) = state.platform.focused_app() else {
        clear_current_field(app);
        return;
    };
    if state.platform.is_own_app(frontmost) {
        return;
    }
    let app_name = state.platform.app_name(frontmost).unwrap_or_default();
    let settings = state.settings();
    if crate::settings::checking_suppressed(&app_name, &settings) {
        clear_watched_field(app);
        return;
    }
    let Some(field) = state.platform.focused_text_field() else {
        clear_current_field(app);
        return;
    };
    let previous = with_watcher(|watcher| {
        watcher.field.as_ref().filter(|current| current.token == field.token).map(|current| current.value.clone())
    });
    let actions = with_watcher(|watcher| {
        // A new element under the same focus starts a fresh field.
        if watcher.shows(field.token) {
            watcher.typed(field.value.clone(), Instant::now())
        } else {
            watcher.focus(Some((field.value.clone(), field.token)), Instant::now())
        }
    });
    if let Some(previous) = previous.filter(|previous| previous != &field.value) {
        crate::writing::observe_text_change(
            field.token,
            &previous,
            &field.value,
            &app_name,
            &settings,
        );
    }
    for action in actions {
        run_action(app, action);
    }
    keep_field(&field);
}

/// Keeps the field's element so the panel can apply its fixes later.
static LAST_FIELD: Mutex<Option<TextField>> = Mutex::new(None);

fn keep_field(field: &TextField) {
    let mut last = LAST_FIELD.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *last = Some(field.clone());
}

/// Notifications for the field's text can stop when another app comes front;
/// this checks that the observed app is still frontmost.
fn liveness(app: &AppHandle) {
    let state = app.state::<AppState>();
    let observed = OBSERVED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some(current) = state.platform.focused_app() else { return };
    if let Some(observed) = observed.as_ref()
        && observed.pid != current.pid
    {
        log::info!("[gloss] as-you-type: pid {} left the front", observed.pid);
    }
}

fn run_action(app: &AppHandle, action: super::Action) {
    match action {
        super::Action::HideBadge => windows::hide_badge(app),
        super::Action::ShowBadge { fixes, .. } => {
            // The badge window shows the same number the watcher reports.
            let _ = with_watcher(|watcher| watcher.badge_text());
            windows::show_badge(app, fixes);
            let _ = app.emit_to("badge", "badge", fixes);
        }
        super::Action::Arm(_) => log::info!("[gloss] as-you-type: check armed"),
        super::Action::CheckLocally => check(app),
    }
}

/// Checks the current field text in the background.
fn check(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Some(frontmost) = state.platform.focused_app() else { return };
    if state.platform.is_own_app(frontmost) {
        return;
    }
    let app_name = state.platform.app_name(frontmost).unwrap_or_default();
    // Read only the currently focused app. A stale retained field must not
    // make a password field or a new app look like the previous target.
    let Some(field) =
        super::read_if_enabled(&app_name, &state.settings(), || state.platform.focused_text_field())
            .flatten()
    else {
        clear_watched_field(app);
        log::info!("[gloss] as-you-type: no field to check");
        return;
    };
    dispatch_local_check(app, &field);
}

fn dispatch_local_check(app: &AppHandle, field: &TextField) {
    let text = field.value.clone();
    if text.trim().is_empty() || text.chars().count() > MAX_CHARS {
        return;
    }
    let is_armed = with_watcher(|watcher| {
        watcher.field.as_ref().is_some_and(|watched| watched.token == field.token && watched.value == text)
    });
    if !is_armed {
        return;
    }
    keep_field(field);
    log::info!("[gloss] as-you-type: local check for {} characters", text.chars().count());
    if let Err(error) = app.emit_to(
        "settings",
        "automatic-local-check",
        LocalCheckRequest { token: field.token, text: crate::text::normalize(&text) },
    ) {
        log::info!("[gloss] as-you-type: local checker is unavailable ({error})");
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalCheckRequest {
    token: u64,
    text: String,
}

/// The settings webview runs Harper in a worker and returns plain suggestions.
pub fn complete_local_check(app: &AppHandle, token: u64, text: String, suggestions: Vec<crate::api::Suggestion>) {
    let state = app.state::<AppState>();
    if !state.settings().check_as_you_type {
        return;
    }
    let raw_text = with_watcher(|watcher| {
        watcher
            .field
            .as_ref()
            .filter(|field| field.token == token && crate::text::normalize(&field.value) == text)
            .map(|field| field.value.clone())
    });
    let Some(raw_text) = raw_text else { return };
    let Some(field) = last_field().filter(|field| field.token == token) else { return };
    crate::check::remember_local_field(&field, &text, suggestions.clone(), &state);
    crate::writing::complete_local_check(app, token, &text, &suggestions);
    let actions = with_watcher(|watcher| answer_field(watcher, token, &raw_text, suggestions.len()));
    for action in actions {
        run_action(app, action);
    }
}

fn clear_watched_field(app: &AppHandle) {
    clear_current_field(app);
    *OBSERVED.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

fn clear_current_field(app: &AppHandle) {
    let state = app.state::<AppState>();
    *crate::state::lock(&state.local_field_check) = None;
    *LAST_FIELD.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    crate::writing::clear_observations();
    let actions = with_watcher(|watcher| watcher.focus(None, Instant::now()));
    for action in actions {
        run_action(app, action);
    }
}

fn answer_field(watcher: &mut Watcher, token: u64, text: &str, fixes: usize) -> Vec<super::Action> {
    if !watcher.shows(token) {
        return Vec::new();
    }
    watcher.answered(text, fixes)
}

/// The learner clicked the badge: open the panel with the current field.
/// Manual test hook: treats `text` as the typed value of the frontmost text
/// field, the same way a value notification does. Used by the owner check and
/// the documentation; the normal path never calls it.
pub fn simulate_typing(app: &AppHandle, text: &str) {
    let state = app.state::<AppState>();
    // The test does not need the real frontmost app: it uses the field the
    // watcher last saw, so an open settings window does not break it.
    let focused = state.platform.focused_text_field();
    let remembered = last_field();
    log::info!(
        "[gloss] as-you-type: test field focused={:?} remembered={:?}",
        focused.as_ref().map(|field| field.frame),
        remembered.as_ref().map(|field| field.frame)
    );
    let Some(field) = focused.or(remembered) else {
        log::info!("[gloss] as-you-type: no focused text field to test");
        return;
    };
    if let Some(frontmost) = state.platform.focused_app()
        && state.platform.is_own_app(frontmost)
    {
        // Bring the app under test forward again for the badge and Apply.
        log::info!("[gloss] as-you-type: test continues with the last field");
    }
    log::info!("[gloss] as-you-type: test input of {} characters", text.chars().count());
    let actions = with_watcher(|watcher| watcher.focused_for_test(text, &field, Instant::now()));
    log::info!("[gloss] as-you-type: test input from field {:?}, actions {actions:?}", field.frame);
    // The test hook can run while the settings webview is frontmost.
    dispatch_local_check(app, &field);
    keep_field(&field);
    for action in actions {
        run_action(app, action);
    }
}

pub fn badge_click(app: &AppHandle) {
    windows::hide_badge(app);
    let Some(field) = last_field() else { return };
    crate::check::open_field(app, field);
}

/// Re-reads the setting after it changed in the settings window.
pub fn last_field() -> Option<TextField> {
    LAST_FIELD.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
}

pub fn settings_changed(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.settings().check_as_you_type {
        start(app);
    } else {
        *crate::state::lock(&state.local_field_check) = None;
        stop();
        windows::hide_badge(app);
    }
}

/// Stops Accessibility reads and removes the badge after permission is revoked.
pub fn stop_for_permission(app: &AppHandle) {
    stop();
    clear_current_field(app);
    *OBSERVED.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auto_check::{Action, DEBOUNCE};

    #[test]
    fn initial_field_read_is_skipped_when_focus_is_rejected() {
        let reads = std::cell::Cell::new(0);
        watch_after_eligible_focus(false, || reads.set(reads.get() + 1));
        assert_eq!(reads.get(), 0);

        watch_after_eligible_focus(true, || reads.set(reads.get() + 1));
        assert_eq!(reads.get(), 1);
    }

    #[test]
    fn late_responses_never_relabel_another_field_or_newer_text() {
        let mut watcher = Watcher::default();
        let now = Instant::now();
        watcher.focus(Some(("He go.".into(), 8)), now);
        assert!(answer_field(&mut watcher, 7, "He go.", 2).is_empty());
        assert_eq!(watcher.badge_text(), None);
        watcher.typed("He went.".into(), now);
        assert!(answer_field(&mut watcher, 8, "He go.", 2).is_empty());
        assert_eq!(watcher.badge_text(), None);
    }

    #[test]
    fn repeated_focus_polls_preserve_the_debounce_and_finished_badge() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        let field = || Some(("He go home.".to_owned(), 7));
        update_focus(&mut watcher, field(), t0);
        assert!(update_focus(&mut watcher, field(), t0 + Duration::from_millis(600)).is_empty());
        assert!(update_focus(&mut watcher, field(), t0 + DEBOUNCE).is_empty());
        assert_eq!(watcher.take_due(t0 + DEBOUNCE), Some(Action::CheckLocally));
        watcher.answered("He go home.", 1);
        assert!(update_focus(&mut watcher, field(), t0 + Duration::from_secs(2)).is_empty());
        assert_eq!(watcher.badge_text().as_deref(), Some("1"));
        assert_eq!(watcher.take_due(t0 + Duration::from_secs(5)), None);
    }

    #[test]
    fn changed_text_from_a_focus_poll_restarts_the_debounce() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        update_focus(&mut watcher, Some(("He go".into(), 7)), t0);
        let actions = update_focus(&mut watcher, Some(("He go home.".into(), 7)), t0 + Duration::from_millis(600));
        assert_eq!(actions, vec![Action::HideBadge, Action::Arm(DEBOUNCE)]);
        assert!(!watcher.due(t0 + DEBOUNCE));
        assert_eq!(watcher.take_due(t0 + Duration::from_millis(600) + DEBOUNCE), Some(Action::CheckLocally));
    }
}
