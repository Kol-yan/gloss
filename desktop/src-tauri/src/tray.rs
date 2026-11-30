//! The menu-bar (macOS) or tray (Windows, Linux) icon and its menu. It is the
//! app's only permanent surface; there is no Dock icon.

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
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
    refresh(app);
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

/// Rebuilds the whole menu: the app items at the top appear, change and
/// disappear as another app comes front.
pub fn refresh(app: &AppHandle) {
    let state = app.state::<AppState>();
    let stored = state.settings();
    let account = lock(&state.account).clone();
    let recording = dictation::is_recording(&state);
    let front = lock(&state.current_program).clone();
    let Some(handles) = handles(app) else { return };

    let words = crate::daily_words::current_snapshot(app);
    let words_header = (!words.is_empty())
        .then(|| MenuItem::with_id(app, "words-today", "Words of the day", false, None::<&str>).ok())
        .flatten();
    let mut word_items = Vec::new();
    for (index, word) in words.iter().take(3).enumerate() {
        let id = format!("word-today-{index}");
        if let Ok(item) =
            MenuItem::with_id(app, id.as_str(), crate::daily_words::menu_row_text(&crate::daily_words::CachedWord {
                text: word.text.clone(),
                used_today: word.used_today,
            }), false, None::<&str>)
        {
            word_items.push(item);
        }
    }

    let status = MenuItem::with_id(app, STATUS_ITEM, "Not signed in", false, None::<&str>);
    let check_item = MenuItem::with_id(app, CHECK_ITEM, "Check selected text", true, None::<&str>);
    let dictate = MenuItem::with_id(app, DICTATE_ITEM, "Start dictation", true, None::<&str>);
    let Ok(status) = status else { return };
    let Ok(check_item) = check_item else { return };
    let Ok(dictate) = dictate else { return };
    let open = MenuItem::with_id(app, "open", "Open gloss editor", true, None::<&str>);
    let settings_item = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>);
    let quit = MenuItem::with_id(app, "quit", "Quit gloss", true, None::<&str>);
    let Ok(open) = open else { return };
    let Ok(settings_item) = settings_item else { return };
    let Ok(quit) = quit else { return };

    let app_menu = front_app_menu(front.as_deref(), &stored);
    let mut items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = Vec::new();
    let words_separator = (!words.is_empty()).then(|| PredefinedMenuItem::separator(app).ok()).flatten();
    if let (Some(header), Some(words_separator)) = (words_header.as_ref(), words_separator.as_ref()) {
        items.push(header as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
        for item in &word_items {
            items.push(item as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
        }
        items.push(words_separator as &dyn tauri::menu::IsMenuItem<tauri::Wry>);
    }
    let toggle = app_menu.as_ref().and_then(|(toggle, _)| MenuItem::with_id(app, TOGGLE_APP_ITEM, toggle, true, None::<&str>).ok());
    let snooze = app_menu.as_ref().and_then(|(_, snooze)| MenuItem::with_id(app, SNOOZE_APP_ITEM, snooze, true, None::<&str>).ok());
    let app_separator = PredefinedMenuItem::separator(app).ok();
    if let (Some(toggle), Some(snooze), Some(app_separator)) = (toggle.as_ref(), snooze.as_ref(), app_separator.as_ref()) {
        items.push(toggle);
        items.push(snooze);
        items.push(app_separator);
    }
    let separator = PredefinedMenuItem::separator(app).ok();
    let separator2 = PredefinedMenuItem::separator(app).ok();
    let separator3 = PredefinedMenuItem::separator(app).ok();
    let (Some(separator), Some(separator2), Some(separator3)) = (separator, separator2, separator3) else { return };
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
    let Ok(menu) = Menu::with_items(app, &items) else { return };
    if handles.tray.set_menu(Some(menu)).is_err() {
        return;
    }

    let status_text = match (account.signed_in, account.display_name) {
        (true, Some(name)) => format!("Signed in as {name}"),
        (true, None) => "Signed in".to_string(),
        (false, _) => "Not signed in".to_string(),
    };
    let _ = status.set_text(status_text);
    // Shown at the right edge of the menu; it is not registered from here.
    let _ = check_item.set_accelerator(Some(stored.check_shortcut.as_str()));
    let dictate_text = if recording {
        format!("Stop dictation (tap or hold {})", shortcuts::label(&stored.dictation_shortcut))
    } else {
        format!("Start dictation (tap or hold {})", shortcuts::label(&stored.dictation_shortcut))
    };
    let _ = dictate.set_text(dictate_text);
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
