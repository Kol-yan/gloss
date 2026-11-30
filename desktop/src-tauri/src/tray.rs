//! The menu-bar (macOS) or tray (Windows, Linux) icon and its menu. It is the
//! app's only permanent surface; there is no Dock icon.

use std::sync::{LazyLock, Mutex};

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::settings;
use crate::state::{AppState, lock};
use crate::{check, dictation, shortcuts, windows};

const ICON: &[u8] = include_bytes!("../icons/tray.png");
const ICON_ACTIVE: &[u8] = include_bytes!("../icons/tray-active.png");

// Menu item ids; the two app items are rebuilt on every refresh, so only the
// tray icon handle is kept.
const STATUS_ITEM: &str = "status";
const CHECK_ITEM: &str = "check";
const DICTATE_ITEM: &str = "dictate";
const TOGGLE_APP_ITEM: &str = "toggle-app";
const SNOOZE_APP_ITEM: &str = "snooze-app";

// Cheap handles; they are cloned out of the state so no lock is held while a
// call waits for the main thread.
#[derive(Clone)]
pub struct TrayHandles {
    tray: TrayIcon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Activity {
    Idle,
    Listening,
    Transcribing,
}

/// Everything that changes what the menu shows. A refresh with equal content
/// leaves the open menu alone, so the 60-second words timer can never replace
/// it under the cursor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MenuContent {
    /// Visible words and their used-today state, in menu order.
    pub words: Vec<(String, bool)>,
    pub status: String,
    pub dictate: String,
    pub toggle: Option<String>,
    pub snooze: Option<String>,
    pub check_shortcut: String,
}

/// Remembers the last content handed to `set_menu`. Only a successful menu
/// replacement is recorded, so a failed build is retried next time.
#[derive(Debug, Default)]
pub(crate) struct MenuGate {
    content: Option<MenuContent>,
    rebuilds: u64,
}

impl MenuGate {
    /// True when the next menu would differ from the one on screen.
    fn needs_rebuild(&self, next: &MenuContent) -> bool {
        self.content.as_ref() != Some(next)
    }

    fn record(&mut self, next: MenuContent) {
        self.content = Some(next);
        self.rebuilds = self.rebuilds.wrapping_add(1);
    }
}

static MENU_GATE: LazyLock<Mutex<MenuGate>> = LazyLock::new(|| Mutex::new(MenuGate::default()));

pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let tray = TrayIconBuilder::with_id("gloss")
        .icon(Image::from_bytes(ICON)?)
        // A template image follows the menu bar's light or dark appearance.
        .icon_as_template(true)
        .tooltip("gloss")
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "check" => check::start(app),
            "dictate" => dictation::toggle(app),
            "toggle-app" => toggle_front_program(app),
            "snooze-app" => snooze_front_program(app),
            "open" => open_editor(app),
            "settings" => windows::show_settings(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;

    *lock(&app.state::<AppState>().tray) = Some(TrayHandles { tray });
    refresh_on_main(app);
    Ok(())
}

/// The menu bar items for the app in front, Grammarly-style: absent without
/// a front app, and without one for browsers the extension covers silently.
/// The bool-free pair is (toggle, snooze); the toggle reads "Turn on" when
/// gloss is already off in that app.
pub fn front_app_menu(front: Option<&str>, stored: &settings::Settings) -> Option<(String, String)> {
    let app = front.map(str::trim).filter(|name| !name.is_empty())?;
    if settings::is_extension_browser(app) {
        return None;
    }
    let toggle = if settings::checking_suppressed(app, stored) {
        format!("Turn on gloss in {app}")
    } else {
        format!("Turn off gloss in {app}")
    };
    Some((toggle, format!("Turn off gloss in {app} for 1 hour")))
}

/// Rebuilds the whole menu when its visible content changed. All state reads,
/// item construction, the gate check and the gate record run on the main
/// thread, so concurrent refreshes cannot race a check against a native menu
/// replacement. No mutex is held across a native call.
pub fn refresh(app: &AppHandle) {
    let owner = app.clone();
    let _ = app.clone().run_on_main_thread(move || refresh_on_main(&owner));
}

/// One gate decision shared by the real refresh path and its tests: a refresh
/// with identical content never calls `apply`, and a failed build is retried
/// rather than remembered as published.
pub(crate) fn publish_menu_if_changed<F>(gate: &Mutex<MenuGate>, content: MenuContent, apply: F) -> bool
where
    F: FnOnce(&MenuContent) -> bool,
{
    if !lock(gate).needs_rebuild(&content) {
        return false;
    }
    if !apply(&content) {
        return false;
    }
    lock(gate).record(content);
    true
}

fn refresh_on_main(app: &AppHandle) {
    let state = app.state::<AppState>();
    let stored = state.settings();
    let account = lock(&state.account).clone();
    let recording = dictation::is_recording(&state);
    let front = lock(&state.current_program).clone();
    let Some(handles) = handles(app) else { return };

    let words = crate::daily_words::current_snapshot(app);
    let status_text = match (account.signed_in, account.display_name.clone()) {
        (true, Some(name)) => format!("Signed in as {name}"),
        (true, None) => "Signed in".to_string(),
        (false, _) => "Not signed in".to_string(),
    };
    let dictate_text = if recording {
        format!("Stop dictation (tap or hold {})", shortcuts::label(&stored.dictation_shortcut))
    } else {
        format!("Start dictation (tap or hold {})", shortcuts::label(&stored.dictation_shortcut))
    };
    let app_menu = front_app_menu(front.as_deref(), &stored);
    let content = MenuContent {
        words: crate::daily_words::visible_word_rows(&words),
        status: status_text,
        dictate: dictate_text,
        toggle: app_menu.as_ref().map(|(toggle, _)| toggle.clone()),
        snooze: app_menu.as_ref().map(|(_, snooze)| snooze.clone()),
        check_shortcut: stored.check_shortcut,
    };
    publish_menu_if_changed(&MENU_GATE, content, |content| build_menu(app, &handles, content));
}

/// Builds every required item and only then replaces the menu. A missing word
/// row, header, separator or accelerator fails the whole build, so the gate is
/// not recorded and the next refresh retries.
fn build_menu(app: &AppHandle, handles: &TrayHandles, content: &MenuContent) -> bool {
    let words_header = if content.words.is_empty() {
        None
    } else {
        let Ok(header) = MenuItem::with_id(app, "words-today", "Words of the day", false, None::<&str>) else {
            return false;
        };
        let Ok(separator) = PredefinedMenuItem::separator(app) else { return false };
        Some((header, separator))
    };
    let mut word_items = Vec::new();
    for (index, (text, used)) in content.words.iter().take(3).enumerate() {
        let id = format!("word-today-{index}");
        // Content rows are already rendered labels; the native check column
        // carries the used state, so all three words keep the same left edge.
        let Ok(item) = CheckMenuItem::with_id(app, id.as_str(), text.as_str(), false, *used, None::<&str>) else {
            return false;
        };
        word_items.push(item);
    }

    let Ok(status) = MenuItem::with_id(app, STATUS_ITEM, content.status.as_str(), false, None::<&str>) else {
        return false;
    };
    let Ok(check_item) = MenuItem::with_id(app, CHECK_ITEM, "Check selected text", true, None::<&str>) else {
        return false;
    };
    let Ok(dictate) = MenuItem::with_id(app, DICTATE_ITEM, content.dictate.as_str(), true, None::<&str>) else {
        return false;
    };
    let Ok(open) = MenuItem::with_id(app, "open", "Open gloss editor", true, None::<&str>) else {
        return false;
    };
    let Ok(settings_item) = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>) else {
        return false;
    };
    let Ok(quit) = MenuItem::with_id(app, "quit", "Quit gloss", true, None::<&str>) else {
        return false;
    };

    let mut items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = Vec::new();
    if let Some((header, words_separator)) = words_header.as_ref() {
        items.push(header as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
        for item in &word_items {
            items.push(item as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
        }
        items.push(words_separator as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
    }
    let app_items = match (content.toggle.as_deref(), content.snooze.as_deref()) {
        (Some(toggle_text), Some(snooze_text)) => {
            let Ok(toggle) = MenuItem::with_id(app, TOGGLE_APP_ITEM, toggle_text, true, None::<&str>) else {
                return false;
            };
            let Ok(snooze) = MenuItem::with_id(app, SNOOZE_APP_ITEM, snooze_text, true, None::<&str>) else {
                return false;
            };
            let Ok(app_separator) = PredefinedMenuItem::separator(app) else { return false };
            Some((toggle, snooze, app_separator))
        }
        (None, None) => None,
        _ => return false,
    };
    if let Some((toggle, snooze, app_separator)) = app_items.as_ref() {
        items.push(toggle as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
        items.push(snooze as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
        items.push(app_separator as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
    }
    let Ok(separator) = PredefinedMenuItem::separator(app) else { return false };
    let Ok(separator2) = PredefinedMenuItem::separator(app) else { return false };
    let Ok(separator3) = PredefinedMenuItem::separator(app) else { return false };
    items.extend([
        &status as &dyn tauri::menu::IsMenuItem<tauri::Wry>,
        &separator as _,
        &check_item as _,
        &dictate as _,
        &separator2 as _,
        &open as _,
        &settings_item as _,
        &separator3 as _,
        &quit as _,
    ]);
    // Shown at the right edge of the menu; it is not registered from here.
    // Set before the menu replaces the one on screen, so a failing
    // accelerator fails the whole build instead of leaving partial state.
    if check_item.set_accelerator(Some(content.check_shortcut.as_str())).is_err() {
        return false;
    }
    let Ok(menu) = Menu::with_items(app, &items) else { return false };
    handles.tray.set_menu(Some(menu)).is_ok()
}

fn front_app_name(app: &AppHandle) -> Option<String> {
    lock(&app.state::<AppState>().current_program)
        .clone()
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
}

/// The menu's toggle: switches gloss off in the front app, or back on when
/// it is already off there (blocked or snoozed).
pub fn toggle_front_program(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Some(name) = front_app_name(app) else { return };
    let mut stored = state.settings();
    if settings::checking_suppressed(&name, &stored) {
        stored.disabled_programs.retain(|program| !program.eq_ignore_ascii_case(&name));
        if let Some(key) = stored.disabled_until.keys().find(|program| program.eq_ignore_ascii_case(&name)).cloned() {
            stored.disabled_until.remove(&key);
        }
        log::info!("[gloss] menu: gloss back on in {name}");
    } else {
        stored.disabled_programs.push(name.clone());
        stored.disabled_programs = settings::normalize_program_names(stored.disabled_programs);
        log::info!("[gloss] menu: gloss off in {name}");
    }
    save_program_settings(app, &state, stored);
}

/// The menu's snooze: switches gloss off in the front app for one hour.
pub fn snooze_front_program(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Some(name) = front_app_name(app) else { return };
    let mut stored = state.settings();
    if let Some(key) = stored.disabled_until.keys().find(|program| program.eq_ignore_ascii_case(&name)).cloned() {
        stored.disabled_until.remove(&key);
    }
    stored.disabled_until.insert(name.trim().to_owned(), settings::now_epoch() + settings::SNOOZE_SECONDS);
    log::info!("[gloss] menu: gloss off in {name} for 1 hour");
    save_program_settings(app, &state, stored);
}

fn save_program_settings(app: &AppHandle, state: &AppState, stored: settings::Settings) {
    if state.store.save(&stored).is_err() {
        log::warn!("[gloss] menu: program setting could not be saved");
        return;
    }
    *lock(&state.settings) = stored;
    crate::auto_check::runtime::settings_changed(app);
    crate::state::publish(app);
}

pub fn set_activity(app: &AppHandle, activity: Activity) {
    let (title, icon) = match activity {
        Activity::Idle => (None, ICON),
        Activity::Listening => (Some("Listening…"), ICON_ACTIVE),
        Activity::Transcribing => (Some("Transcribing…"), ICON_ACTIVE),
    };
    show(app, title, icon);
    refresh(app);
}

fn handles(app: &AppHandle) -> Option<TrayHandles> {
    lock(&app.state::<AppState>().tray).clone()
}

fn show(app: &AppHandle, title: Option<&str>, icon: &[u8]) {
    let Some(handles) = handles(app) else { return };
    // The title appears next to the icon on macOS and Linux; Windows shows
    // the tooltip instead.
    let _ = handles.tray.set_title(title);
    let _ = handles.tray.set_tooltip(Some(title.map(|t| format!("gloss: {t}")).unwrap_or_else(|| "gloss".into())));
    if let Ok(image) = Image::from_bytes(icon) {
        let _ = handles.tray.set_icon(Some(image));
        let _ = handles.tray.set_icon_as_template(true);
    }
}

pub fn open_editor(app: &AppHandle) {
    let origin = app.state::<AppState>().origin();
    if app.opener().open_url(format!("{origin}/"), None::<&str>).is_err() {
        log::warn!("could not open the editor in the browser");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn stored_with(blocked: &[&str], snoozed: &[(&str, u64)]) -> settings::Settings {
        let mut stored = settings::Settings::default();
        stored.disabled_programs = blocked.iter().map(|name| (*name).to_owned()).collect();
        stored.disabled_until =
            snoozed.iter().map(|(name, until)| ((*name).to_owned(), *until)).collect::<HashMap<_, _>>();
        stored
    }

    fn content(words: &[(&str, bool)]) -> MenuContent {
        MenuContent {
            words: words.iter().map(|(text, used)| ((*text).to_owned(), *used)).collect(),
            status: "Not signed in".into(),
            dictate: "Start dictation".into(),
            toggle: Some("Turn off gloss in TextEdit".into()),
            snooze: Some("Turn off gloss in TextEdit for 1 hour".into()),
            check_shortcut: "Cmd+Shift+K".into(),
        }
    }

    #[test]
    fn identical_words_refresh_does_not_replace_the_menu() {
        let mut gate = MenuGate::default();
        let next = content(&[("delay", false), ("receive", true), ("hotel", false)]);
        assert!(gate.needs_rebuild(&next));
        gate.record(next.clone());
        assert!(!gate.needs_rebuild(&next));
        // A later 60-second tick with the same words must stay a no-op.
        assert!(!gate.needs_rebuild(&content(&[("delay", false), ("receive", true), ("hotel", false)])));
        assert_eq!(gate.rebuilds, 1);
    }

    #[test]
    fn identical_content_reaches_the_gate_and_publishes_no_menu() {
        let gate = Mutex::new(MenuGate::default());
        let same = content(&[("delay", false), ("receive", true)]);
        let mut published = 0;
        assert!(publish_menu_if_changed(&gate, same.clone(), |_| {
            published += 1;
            true
        }));
        let before = published;
        assert!(!publish_menu_if_changed(&gate, same.clone(), |_| {
            published += 1;
            true
        }));
        assert_eq!(published, before, "an identical refresh must not reach a menu publish");

        // A failed build is not recorded, so the next refresh tries again.
        let next = content(&[("delay", true)]);
        let mut attempts = 0;
        assert!(!publish_menu_if_changed(&gate, next.clone(), |_| {
            attempts += 1;
            false
        }));
        assert!(publish_menu_if_changed(&gate, next, |_| {
            attempts += 1;
            true
        }));
        assert_eq!(attempts, 2);
    }

    #[test]
    fn changed_words_or_used_state_rebuild_the_menu() {
        let mut gate = MenuGate::default();
        gate.record(content(&[("delay", false), ("receive", true)]));
        let used_changed = content(&[("delay", true), ("receive", true)]);
        assert!(gate.needs_rebuild(&used_changed));
        gate.record(used_changed);
        let word_changed = content(&[("delay", true), ("receive", false), ("hotel", false)]);
        assert!(gate.needs_rebuild(&word_changed));
        gate.record(word_changed);
        assert_eq!(gate.rebuilds, 3);
    }

    #[test]
    fn other_visible_menu_changes_still_rebuild() {
        let mut gate = MenuGate::default();
        let base = content(&[("delay", false)]);
        gate.record(base.clone());
        let mut status = base.clone();
        status.status = "Signed in as Sam".into();
        assert!(gate.needs_rebuild(&status));
        let mut dictate = base.clone();
        dictate.dictate = "Stop dictation".into();
        assert!(gate.needs_rebuild(&dictate));
        let mut toggle = base.clone();
        toggle.toggle = None;
        assert!(gate.needs_rebuild(&toggle));
        let mut snooze = base.clone();
        snooze.snooze = None;
        assert!(gate.needs_rebuild(&snooze));
        let mut shortcut = base;
        shortcut.check_shortcut = "Cmd+Shift+J".into();
        assert!(gate.needs_rebuild(&shortcut));
    }

    #[test]
    fn menu_offers_turn_off_and_an_hour_for_the_front_app() {
        let stored = stored_with(&[], &[]);
        assert_eq!(
            front_app_menu(Some("TextEdit"), &stored),
            Some((
                "Turn off gloss in TextEdit".into(),
                "Turn off gloss in TextEdit for 1 hour".into(),
            ))
        );
    }

    #[test]
    fn menu_offers_turn_on_while_gloss_is_off_in_the_front_app() {
        let blocked = stored_with(&["TextEdit"], &[]);
        assert_eq!(
            front_app_menu(Some("TextEdit"), &blocked).map(|(toggle, _)| toggle),
            Some("Turn on gloss in TextEdit".into())
        );
        let snoozed = stored_with(&[], &[("TextEdit", u64::MAX)]);
        assert_eq!(
            front_app_menu(Some("TextEdit"), &snoozed).map(|(toggle, _)| toggle),
            Some("Turn on gloss in TextEdit".into())
        );
        // An expired snooze reads as on again.
        let expired = stored_with(&[], &[("TextEdit", 1)]);
        assert_eq!(
            front_app_menu(Some("TextEdit"), &expired).map(|(toggle, _)| toggle),
            Some("Turn off gloss in TextEdit".into())
        );
    }

    #[test]
    fn menu_hides_the_app_items_without_a_front_app_or_for_browsers() {
        let stored = stored_with(&[], &[]);
        assert_eq!(front_app_menu(None, &stored), None);
        assert_eq!(front_app_menu(Some("  "), &stored), None);
        assert_eq!(front_app_menu(Some("Google Chrome"), &stored), None);
        assert_eq!(front_app_menu(Some("Arc"), &stored), None);
    }
}
