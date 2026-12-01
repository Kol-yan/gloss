//! The menu-bar (macOS) or tray (Windows, Linux) icon and its menu. It is the
//! app's only permanent surface; there is no Dock icon.

use std::sync::{LazyLock, Mutex};

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::settings;
use crate::state::{AppState, lock};
use crate::{check, dictation, shortcuts, windows};

const ICON: &[u8] = include_bytes!("../icons/tray.png");
const ICON_ACTIVE: &[u8] = include_bytes!("../icons/tray-active.png");

// Menu item ids; every rebuild uses the same ids, so positional removal (not
// id lookup) decides which rows leave the persistent root.
const STATUS_ITEM: &str = "status";
const CHECK_ITEM: &str = "check";
const DICTATE_ITEM: &str = "dictate";
const TOGGLE_APP_ITEM: &str = "toggle-app";
const SNOOZE_APP_ITEM: &str = "snooze-app";

// Cheap handles; they are cloned out of the state so no lock is held while a
// call waits for the main thread. The root menu is created once with the full
// initial menu and stays attached for the tray's whole life: refreshes only
// append and remove its rows, so a click can never race a `set_menu` swap or
// drop the native root while macOS tracks it in a nested event loop.
#[derive(Clone)]
pub struct TrayHandles {
    tray: TrayIcon,
    root: Menu<tauri::Wry>,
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

/// Remembers the last content published into the attached root. Only a
/// successful publish is recorded, so a failed build is retried next time.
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
    let initial = menu_content(app);
    let items = build_items(app, &initial)?;
    let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = items.iter().map(|item| item as &dyn IsMenuItem<tauri::Wry>).collect();
    let root = Menu::with_items(app, &refs)?;
    let tray = TrayIconBuilder::with_id("gloss")
        .menu(&root)
        .icon(Image::from_bytes(ICON)?)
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

    *lock(&app.state::<AppState>().tray) = Some(TrayHandles { tray, root });
    lock(&MENU_GATE).record(initial);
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
/// swap. No mutex is held across a native call.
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
        // An in-place publish may have attached new rows before a native
        // operation failed. Even a return to the previous values must retry
        // until the attached rows represent one complete published set.
        lock(gate).content = None;
        return false;
    }
    lock(gate).record(content);
    true
}

fn refresh_on_main(app: &AppHandle) {
    let content = menu_content(app);
    publish_menu_if_changed(&MENU_GATE, content, |content| {
        let Some(handles) = handles(app) else { return false };
        publish_menu(app, &handles, content)
    });
}

fn menu_content(app: &AppHandle) -> MenuContent {
    let state = app.state::<AppState>();
    let stored = state.settings();
    let account = lock(&state.account).clone();
    let recording = dictation::is_recording(&state);
    let front = lock(&state.current_program).clone();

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
    MenuContent {
        words: crate::daily_words::visible_word_rows(&words),
        status: status_text,
        dictate: dictate_text,
        toggle: app_menu.as_ref().map(|(toggle, _)| toggle.clone()),
        snooze: app_menu.as_ref().map(|(_, snooze)| snooze.clone()),
        check_shortcut: stored.check_shortcut,
    }
}

/// The shared publish operation: moves an attached menu from `old_count`
/// rows to `new_count` rows without ever leaving it empty and without
/// touching the root itself. Rows are appended after the old ones first, then
/// the old ones come out of the front one by one. A failed append takes the
/// rows it just added back out, so the old full menu stays untouched. A
/// failed removal keeps the complete new set plus whatever old rows are still
/// attached and reports failure, so the gate must not record what is on
/// screen: the next refresh snapshots the current rows and retries, which
/// removes the residue and leaves exactly one fresh set.
/// `append` receives the new row's index, `remove_at` a position and reports
/// success. Used by the real refresh and by the fake-backend tests below.
pub(crate) fn publish_rows<A, R>(old_count: usize, new_count: usize, mut append: A, mut remove_at: R) -> bool
where
    A: FnMut(usize) -> bool,
    R: FnMut(usize) -> bool,
{
    let mut appended = 0;
    while appended < new_count {
        if !append(appended) {
            for _ in 0..appended {
                let _ = remove_at(old_count);
            }
            return false;
        }
        appended += 1;
    }
    let mut removed = 0;
    while removed < old_count {
        if !remove_at(0) {
            // The complete new set stays attached together with the old
            // residue; the retry snapshots these rows and cleans them.
            return false;
        }
        removed += 1;
    }
    true
}

fn publish_menu(app: &AppHandle, handles: &TrayHandles, content: &MenuContent) -> bool {
    let Ok(before) = handles.root.items() else { return false };
    let old_count = before.len();
    let Ok(built) = build_items(app, content) else { return false };
    let new_count = built.len();
    let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = built.iter().map(|item| item as &dyn IsMenuItem<tauri::Wry>).collect();
    publish_rows(
        old_count,
        new_count,
        |index| handles.root.append(refs[index]).is_ok(),
        |position| matches!(handles.root.remove_at(position), Ok(Some(_))),
    )
}

/// Builds every required row off the attached root and only then lets
/// `publish_menu` swap them in. A missing word row, header, separator or
/// accelerator fails the whole build, so the gate is not recorded and the
/// next refresh retries with the old full menu still attached.
fn build_items(app: &AppHandle, content: &MenuContent) -> tauri::Result<Vec<MenuItemKind<tauri::Wry>>> {
    let mut items: Vec<MenuItemKind<tauri::Wry>> = Vec::new();
    if !content.words.is_empty() {
        let header = MenuItem::with_id(app, "words-today", "Words of the day", false, None::<&str>)?;
        let separator = PredefinedMenuItem::separator(app)?;
        items.push(MenuItemKind::MenuItem(header));
        for (index, (text, used)) in content.words.iter().take(3).enumerate() {
            let id = format!("word-today-{index}");
            let item = CheckMenuItem::with_id(app, id.as_str(), text.as_str(), false, *used, None::<&str>)?;
            items.push(MenuItemKind::Check(item));
        }
        items.push(MenuItemKind::Predefined(separator));
    }

    let status = MenuItem::with_id(app, STATUS_ITEM, content.status.as_str(), false, None::<&str>)?;
    // Set before anything attaches, so a failing accelerator fails the whole
    // build instead of leaving partial state.
    // Shown at the right edge of the menu; it is not registered from here.
    let check_item = MenuItem::with_id(app, CHECK_ITEM, "Check selected text", true, None::<&str>)?;
    check_item.set_accelerator(Some(content.check_shortcut.as_str()))?;
    let dictate = MenuItem::with_id(app, DICTATE_ITEM, content.dictate.as_str(), true, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open gloss editor", true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit gloss", true, None::<&str>)?;
    match (content.toggle.as_deref(), content.snooze.as_deref()) {
        (Some(toggle_text), Some(snooze_text)) => {
            let toggle = MenuItem::with_id(app, TOGGLE_APP_ITEM, toggle_text, true, None::<&str>)?;
            let snooze = MenuItem::with_id(app, SNOOZE_APP_ITEM, snooze_text, true, None::<&str>)?;
            let app_separator = PredefinedMenuItem::separator(app)?;
            items.push(MenuItemKind::MenuItem(toggle));
            items.push(MenuItemKind::MenuItem(snooze));
            items.push(MenuItemKind::Predefined(app_separator));
        }
        (None, None) => {}
        // `menu_content` always fills or clears both app rows together; an
        // unpaired pair is an internal mismatch, so the build fails the same
        // way a missing native row would and the old menu stays attached.
        _ => return Err(tauri::Error::FailedToReceiveMessage),
    }
    let separator = PredefinedMenuItem::separator(app)?;
    let separator2 = PredefinedMenuItem::separator(app)?;
    let separator3 = PredefinedMenuItem::separator(app)?;
    items.push(MenuItemKind::MenuItem(status));
    items.push(MenuItemKind::Predefined(separator));
    items.push(MenuItemKind::MenuItem(check_item));
    items.push(MenuItemKind::MenuItem(dictate));
    items.push(MenuItemKind::Predefined(separator2));
    items.push(MenuItemKind::MenuItem(open));
    items.push(MenuItemKind::MenuItem(settings_item));
    items.push(MenuItemKind::Predefined(separator3));
    items.push(MenuItemKind::MenuItem(quit));
    Ok(items)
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

    /// A headless stand-in for the attached root: records calls and keeps a
    /// nonempty row list, so the shared publish operation is tested instead of
    /// a policy the production refresh never calls.
    struct FakeRoot {
        rows: std::cell::RefCell<Vec<String>>,
        appended: std::cell::RefCell<Vec<usize>>,
        removed: std::cell::RefCell<Vec<usize>>,
        fail_append_from: std::cell::Cell<Option<usize>>,
        fail_remove_at: std::cell::Cell<Option<usize>>,
        fail_remove_call: std::cell::Cell<Option<usize>>,
        remove_calls: std::cell::Cell<usize>,
    }

    impl FakeRoot {
        fn full() -> Self {
            Self {
                rows: std::cell::RefCell::new(vec!["old-0".into(), "old-1".into(), "old-2".into()]),
                appended: std::cell::RefCell::new(Vec::new()),
                removed: std::cell::RefCell::new(Vec::new()),
                fail_append_from: std::cell::Cell::new(None),
                fail_remove_at: std::cell::Cell::new(None),
                fail_remove_call: std::cell::Cell::new(None),
                remove_calls: std::cell::Cell::new(0),
            }
        }

        fn snapshot(&self) -> Vec<String> {
            self.rows.borrow().clone()
        }

        fn append(&self, index: usize) -> bool {
            if self.fail_append_from.get().is_some_and(|from| index >= from) {
                return false;
            }
            self.appended.borrow_mut().push(index);
            self.rows.borrow_mut().push(format!("new-{index}"));
            true
        }

        fn remove_at(&self, position: usize) -> bool {
            let call = self.remove_calls.get();
            self.remove_calls.set(call + 1);
            if self.fail_remove_at.get() == Some(position) || self.fail_remove_call.get() == Some(call) {
                return false;
            }
            if position >= self.rows.borrow().len() {
                return false;
            }
            self.removed.borrow_mut().push(position);
            self.rows.borrow_mut().remove(position);
            true
        }
    }

    #[test]
    fn publish_rows_appends_before_removing_and_never_empties() {
        let root = FakeRoot::full();
        assert!(publish_rows(root.snapshot().len(), 3, |i| root.append(i), |p| root.remove_at(p)));
        assert_eq!(*root.appended.borrow(), vec![0, 1, 2]);
        assert_eq!(*root.removed.borrow(), vec![0, 0, 0]);
        assert_eq!(root.snapshot(), vec!["new-0", "new-1", "new-2"]);
    }

    #[test]
    fn publish_rows_failed_append_keeps_the_old_full_menu() {
        let root = FakeRoot::full();
        root.fail_append_from.set(Some(1));
        assert!(!publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)));
        assert_eq!(root.snapshot(), vec!["old-0", "old-1", "old-2"]);
        // A later refresh retries against the same unchanged full menu.
        root.fail_append_from.set(None);
        assert!(publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)));
        assert_eq!(root.snapshot(), vec!["new-0", "new-1"]);
    }

    #[test]
    fn publish_rows_failed_removal_keeps_the_new_set_and_lets_the_gate_retry() {
        let root = FakeRoot::full();
        root.fail_remove_at.set(Some(0));
        assert!(!publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)));
        // The complete new set stays attached next to the old residue.
        assert_eq!(root.snapshot(), vec!["old-0", "old-1", "old-2", "new-0", "new-1"]);
        root.fail_remove_at.set(None);
        // The retry snapshots these rows, appends one fresh set and removes
        // the residue, leaving exactly one set.
        assert!(publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)));
        assert_eq!(root.snapshot(), vec!["new-0", "new-1"]);
    }

    #[test]
    fn publish_rows_removal_failure_after_a_removed_row_still_keeps_the_new_set() {
        let root = FakeRoot::full();
        // The second removal call fails, after one old row already left.
        root.fail_remove_call.set(Some(1));
        assert!(!publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)));
        assert_eq!(root.snapshot(), vec!["old-1", "old-2", "new-0", "new-1"]);
        root.fail_remove_call.set(None);
        assert!(publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)));
        assert_eq!(root.snapshot(), vec!["new-0", "new-1"]);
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
