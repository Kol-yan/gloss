//! The menu-bar (macOS) or tray (Windows, Linux) icon and its menu. It is the
//! app's only permanent surface; there is no Dock icon.

use std::sync::{
    LazyLock, Mutex,
    atomic::{AtomicBool, Ordering},
};

use tauri::image::Image;
use tauri::menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Manager};

use crate::app_links::{self, AppLink};
use crate::settings;
use crate::state::{AppState, lock};
use crate::{check, dictation, shortcuts, windows};

const ICON: &[u8] = include_bytes!("../icons/tray.png");
const ICON_ACTIVE: &[u8] = include_bytes!("../icons/tray-active.png");
// The same two icons with a dot in the corner, while a problem lasts.
const ICON_PROBLEM: &[u8] = include_bytes!("../icons/tray-problem.png");
const ICON_ACTIVE_PROBLEM: &[u8] = include_bytes!("../icons/tray-active-problem.png");

// Menu item ids; every rebuild uses the same ids, so positional removal (not
// id lookup) decides which rows leave the persistent root.
const STATUS_ITEM: &str = "status";
const ALLOW_ITEM: &str = "allow";
const CHECK_ITEM: &str = "check";
const DICTATE_ITEM: &str = "dictate";
const TOGGLE_APP_ITEM: &str = "toggle-app";
const SNOOZE_APP_ITEM: &str = "snooze-app";
const RESET_BADGE_ITEM: &str = "reset-badge";
/// macOS's own key for the settings of an app.
const SETTINGS_KEY: &str = "CmdOrCtrl+,";
/// The row that forgets where the badge was dragged in the app in front.
pub(crate) const RESET_BADGE_TEXT: &str = "Reset badge position";

// Cheap handles; they are cloned out of the state so no lock is held while a
// call waits for the main thread. Once a full or minimal root attaches, it
// stays attached for the tray's whole life: ordinary refreshes only
// append and remove its rows, so a click can never race a `set_menu` swap or
// drop the native root while macOS tracks it in a nested event loop.
#[derive(Clone)]
pub struct TrayHandles {
    tray: TrayIcon,
    root: Option<Menu<tauri::Wry>>,
    /// True when the attached root holds the full menu. A minimal or missing
    /// root never counts as published full content: `root.is_some()` alone
    /// says nothing about what is on screen.
    full: bool,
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
    /// "Allow gloss in Notes…" while macOS keeps gloss out of the app in front.
    pub allow: Option<String>,
    pub dictate: String,
    pub toggle: Option<String>,
    pub snooze: Option<String>,
    /// True when the badge was dragged to a place of its own in the app in
    /// front: the menu offers to put it back.
    pub reset_badge: bool,
    pub check_shortcut: String,
    /// A newer version of gloss, offered above Settings.
    pub new_version: Option<String>,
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

static WARNED_ACCELERATOR: AtomicBool = AtomicBool::new(false);
static WARNED_FULL_BUILD: AtomicBool = AtomicBool::new(false);
static WARNED_REFRESH_BUILD: AtomicBool = AtomicBool::new(false);
static WARNED_ROOT_BUILD: AtomicBool = AtomicBool::new(false);
static WARNED_APPEND: AtomicBool = AtomicBool::new(false);
static WARNED_REMOVE: AtomicBool = AtomicBool::new(false);
static WARNED_SNAPSHOT: AtomicBool = AtomicBool::new(false);
static WARNED_DISPATCH: AtomicBool = AtomicBool::new(false);

fn warn_once(flag: &AtomicBool, message: &'static str) {
    if !flag.swap(true, Ordering::SeqCst) {
        log::warn!("{message}");
    }
}

/// The recorded gate content always matches an attached root, so a fallback
/// never blocks a later retry: only a full root records its content, while a
/// minimal or missing root leaves the gate empty.
pub fn build(app: &AppHandle) -> tauri::Result<()> {
    let initial = menu_content(app);
    let handles = attach_tray(app, &initial)?;
    let full = handles.full;
    *lock(&app.state::<AppState>().tray) = Some(handles);
    if full {
        lock(&MENU_GATE).record(initial);
    } else {
        // A minimal or missing root is not the full content: leave the gate
        // empty so the next refresh publishes (or attaches) the full menu.
        lock(&MENU_GATE).content = None;
    }
    refresh_on_main(app);
    Ok(())
}

/// One attach attempt: the builder keeps the same attached root for the tray's
/// whole life, so a click can never race a menu swap. The returned flag tells
/// whether the root holds the full menu; only then may the caller record the
/// content in the gate.
fn attach_tray(app: &AppHandle, content: &MenuContent) -> tauri::Result<TrayHandles> {
    let (root, full) = build_any_root(app, content);
    let mut builder = TrayIconBuilder::with_id("gloss")
        .icon(Image::from_bytes(ICON)?)
        .icon_as_template(true)
        .tooltip("gloss")
        .show_menu_on_left_click(true)
        .on_menu_event(menu_event_handler());
    if let Some(root) = root.as_ref() {
        builder = builder.menu(root);
    } else {
        warn_once(&WARNED_ROOT_BUILD, "[gloss] menu: menu unavailable; starting with an icon only");
    }
    // Menu errors were handled above. Icon creation itself can still fail.
    let tray = builder.build(app)?;
    log::info!(
        "[gloss] menu: tray icon attached ({})",
        if full {
            "full menu"
        } else if root.is_some() {
            "minimal menu"
        } else {
            "icon only"
        }
    );

    Ok(TrayHandles { tray, root, full })
}

/// Builds a root holding the full menu when possible, else the minimal menu.
/// Returns the root with a flag telling whether it holds the full menu; None
/// means no native menu could be created at all.
fn build_any_root(app: &AppHandle, content: &MenuContent) -> (Option<Menu<tauri::Wry>>, bool) {
    let full_items = build_items(app, content);
    if full_items.is_err() {
        warn_once(&WARNED_FULL_BUILD, "[gloss] menu: full menu could not be built; using minimal menu");
    }
    match full_items {
        Ok(items) => {
            let refs: Vec<&dyn IsMenuItem<tauri::Wry>> =
                items.iter().map(|item| item as &dyn IsMenuItem<tauri::Wry>).collect();
            match Menu::with_items(app, &refs) {
                Ok(root) => (Some(root), true),
                Err(_) => {
                    warn_once(&WARNED_ROOT_BUILD, "[gloss] menu: menu root could not be attached; trying minimal menu");
                    (build_minimal_root(app), false)
                }
            }
        }
        Err(_) => (build_minimal_root(app), false),
    }
}

fn menu_event_handler() -> impl Fn(&AppHandle, tauri::menu::MenuEvent) + Send + Sync + 'static {
    |app, event| match event.id.as_ref() {
        "allow" => drop(check::allow_access(app)),
        "check" => check::start(app),
        "dictate" => dictation::toggle(app),
        "toggle-app" => toggle_front_program(app),
        "snooze-app" => snooze_front_program(app),
        "reset-badge" => windows::reset_badge_place(app),
        "open" => open_editor(app),
        "practice" => open_local_page(app, "/practice"),
        "my-words" => open_local_page(app, "/expressions"),
        "settings" => windows::show_settings(app),
        "update" => drop(app_links::open(app, AppLink::Update)),
        "help" => drop(app_links::open(app, AppLink::Help)),
        "report-problem" => drop(app_links::open(app, AppLink::ReportProblem)),
        "quit" => app.exit(0),
        _ => {}
    }
}

/// A minimal attached root with working Settings and Quit rows. Returns None
/// only when no native menu can be created at all.
fn build_minimal_root(app: &AppHandle) -> Option<Menu<tauri::Wry>> {
    let items = match build_minimal_items(app) {
        Ok(items) => items,
        Err(_) => return None,
    };
    let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = items.iter().map(|item| item as &dyn IsMenuItem<tauri::Wry>).collect();
    Menu::with_items(app, &refs).ok()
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
    if app.clone().run_on_main_thread(move || refresh_on_main(&owner)).is_err() {
        warn_once(&WARNED_DISPATCH, "[gloss] menu: menu refresh could not be scheduled; keeping the current menu");
    }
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
    // Recovery for an icon-only start: attach the first root to the held tray
    // without replacing the icon resource. This guarded initial attachment is
    // the only `set_menu` call in the codebase; the normal refresh path below
    // never swaps the root, so a click can never race a menu swap.
    let Some(mut held) = handles(app) else { return };
    if held.root.is_none() {
        let (root, full) = build_any_root(app, &content);
        if let Some(root) = root {
            if held.tray.set_menu(Some(root.clone())).is_ok() {
                held.root = Some(root);
                held.full = full;
            } else {
                warn_once(&WARNED_ROOT_BUILD, "[gloss] menu: menu root could not be attached; keeping the icon only");
            }
        }
        if held.full {
            lock(&MENU_GATE).record(content);
        } else {
            lock(&MENU_GATE).content = None;
        }
        *lock(&app.state::<AppState>().tray) = Some(held);
        return;
    }
    if publish_menu_if_changed(&MENU_GATE, content, |content| publish_menu(app, &held, content)) {
        held.full = true;
        *lock(&app.state::<AppState>().tray) = Some(held);
    }
}

/// The server inside the app calls its only person "You": there is no account
/// to name, so the row says that gloss works.
fn signed_in_text(name: Option<&str>) -> String {
    match name {
        Some("You") => "gloss is ready".to_string(),
        Some(name) => format!("Signed in as {name}"),
        None => "Signed in".to_string(),
    }
}

fn checking_status(secure_input: bool, signed_in: bool, name: Option<&str>, starting: bool) -> String {
    if secure_input {
        return "Checking is paused: another app is protecting password entry".into();
    }
    match (signed_in, starting) {
        (true, _) => signed_in_text(name),
        (false, true) => "Starting\u{2026}".into(),
        (false, false) => "Not signed in".into(),
    }
}

fn menu_content(app: &AppHandle) -> MenuContent {
    let state = app.state::<AppState>();
    let stored = state.settings();
    let account = lock(&state.account).clone();
    let recording = dictation::is_recording(&state);
    let front = lock(&state.current_program).clone();

    let words = crate::daily_words::current_snapshot(app);
    let starting = *lock(&state.engine_problem) == Some(crate::engine::STARTING_NOTICE);
    let status_text = checking_status(
        crate::platform::secure_input_enabled(),
        account.signed_in,
        account.display_name.as_deref(),
        starting,
    );
    let dictate_text = dictate_text(recording, &stored.dictation_shortcut);
    let app_menu = front_app_menu(front.as_deref(), &stored);
    MenuContent {
        words: crate::daily_words::visible_word_rows(&words),
        status: status_text,
        allow: state.access_row(front.as_deref()),
        dictate: dictate_text,
        toggle: app_menu.as_ref().map(|(toggle, _)| toggle.clone()),
        snooze: app_menu.as_ref().map(|(_, snooze)| snooze.clone()),
        reset_badge: windows::badge_place_saved(app),
        check_shortcut: stored.check_shortcut,
        new_version: state.new_version(),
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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PublishFailure {
    Append,
    Remove,
}

pub(crate) fn publish_rows<A, R>(
    old_count: usize,
    new_count: usize,
    mut append: A,
    mut remove_at: R,
) -> Result<(), PublishFailure>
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
            return Err(PublishFailure::Append);
        }
        appended += 1;
    }
    let mut removed = 0;
    while removed < old_count {
        if !remove_at(0) {
            // The complete new set stays attached together with the old
            // residue; the retry snapshots these rows and cleans them.
            return Err(PublishFailure::Remove);
        }
        removed += 1;
    }
    Ok(())
}

fn publish_menu(app: &AppHandle, handles: &TrayHandles, content: &MenuContent) -> bool {
    // Icon-only after a total native failure: nothing is attached, so there
    // is nothing to update; the next refresh retries the full attach.
    let Some(root) = handles.root.as_ref() else { return true };
    let before = match root.items() {
        Ok(before) => before,
        Err(_) => {
            warn_once(&WARNED_SNAPSHOT, "[gloss] menu: menu rows could not be read; keeping the current menu");
            return false;
        }
    };
    let old_count = before.len();
    let built = match build_items(app, content) {
        Ok(built) => built,
        Err(_) => {
            warn_once(&WARNED_REFRESH_BUILD, "[gloss] menu: menu update could not be built; keeping the current menu");
            return false;
        }
    };
    let new_count = built.len();
    let refs: Vec<&dyn IsMenuItem<tauri::Wry>> = built.iter().map(|item| item as &dyn IsMenuItem<tauri::Wry>).collect();
    match publish_rows(
        old_count,
        new_count,
        |index| root.append(refs[index]).is_ok(),
        |position| matches!(root.remove_at(position), Ok(Some(_))),
    ) {
        Ok(()) => true,
        Err(PublishFailure::Append) => {
            warn_once(&WARNED_APPEND, "[gloss] menu: menu rows could not be added; keeping the current menu");
            false
        }
        Err(PublishFailure::Remove) => {
            warn_once(&WARNED_REMOVE, "[gloss] menu: menu rows could not be removed; keeping the current menu");
            false
        }
    }
}

/// Builds every required row off the attached root and only then lets
/// `publish_menu` swap them in. A missing word row, header or separator fails
/// the whole build, so the gate is not recorded and the next refresh retries
/// with the old full menu still attached. A bad accelerator never fails the
/// build: the item stays without its shortcut.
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
    // This label does not register a shortcut. A rejected accelerator leaves
    // the newly created item without a shortcut and never blocks the menu.
    let check_item = MenuItem::with_id(app, CHECK_ITEM, "Check selected text", true, None::<&str>)?;
    if check_item.set_accelerator(Some(content.check_shortcut.as_str())).is_err() {
        warn_once(
            &WARNED_ACCELERATOR,
            "[gloss] menu: check shortcut could not be applied; item shown without shortcut",
        );
    }
    let dictate = MenuItem::with_id(app, DICTATE_ITEM, content.dictate.as_str(), true, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open gloss editor", true, None::<&str>)?;
    let practice = MenuItem::with_id(app, "practice", "Practice", true, None::<&str>)?;
    let my_words = MenuItem::with_id(app, "my-words", "My words", true, None::<&str>)?;
    let settings_item = settings_item(app)?;
    let [help_page, report] = help_items(app)?;
    let help = Submenu::with_id_and_items(app, "help-menu", "Help", true, &[&help_page, &report])?;
    let quit = MenuItem::with_id(app, "quit", "Quit gloss", true, None::<&str>)?;
    // `menu_content` always fills or clears both app rows together; an
    // unpaired pair is an internal mismatch, so the build fails the same
    // way a missing native row would and the old menu stays attached.
    let app_rows = app_section(content).ok_or(tauri::Error::FailedToReceiveMessage)?;
    if content.allow.is_none() && !app_rows.is_empty() {
        for (id, text) in app_rows {
            items.push(MenuItemKind::MenuItem(MenuItem::with_id(app, id, text, true, None::<&str>)?));
        }
        items.push(MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?));
    }
    let separator = PredefinedMenuItem::separator(app)?;
    let separator2 = PredefinedMenuItem::separator(app)?;
    let separator3 = PredefinedMenuItem::separator(app)?;
    let separator4 = PredefinedMenuItem::separator(app)?;
    // The way to the access steps takes the place of "gloss is ready" and of
    // the switches for the app in front, which would do nothing there.
    items.push(MenuItemKind::MenuItem(match content.allow.as_deref() {
        Some(allow) => MenuItem::with_id(app, ALLOW_ITEM, allow, true, None::<&str>)?,
        None => status,
    }));
    items.push(MenuItemKind::Predefined(separator));
    items.push(MenuItemKind::MenuItem(check_item));
    items.push(MenuItemKind::MenuItem(dictate));
    items.push(MenuItemKind::Predefined(separator2));
    items.push(MenuItemKind::MenuItem(open));
    items.push(MenuItemKind::MenuItem(practice));
    items.push(MenuItemKind::MenuItem(my_words));
    items.push(MenuItemKind::Predefined(separator3));
    if let Some(version) = content.new_version.as_deref() {
        let text = format!("Update to {version}");
        items.push(MenuItemKind::MenuItem(MenuItem::with_id(app, "update", text, true, None::<&str>)?));
    }
    items.push(MenuItemKind::MenuItem(settings_item));
    items.push(MenuItemKind::Submenu(help));
    items.push(MenuItemKind::Predefined(separator4));
    items.push(MenuItemKind::MenuItem(quit));
    Ok(items)
}

fn settings_item(app: &AppHandle) -> tauri::Result<MenuItem<tauri::Wry>> {
    MenuItem::with_id(app, "settings", "Settings…", true, Some(SETTINGS_KEY))
}

fn help_items(app: &AppHandle) -> tauri::Result<[MenuItem<tauri::Wry>; 2]> {
    Ok([
        MenuItem::with_id(app, "help", "gloss Help", true, None::<&str>)?,
        MenuItem::with_id(app, "report-problem", "Report a problem…", true, None::<&str>)?,
    ])
}

/// The menu at the top of the screen while a gloss window is in front: the
/// standard one with Settings and Help where every Mac app has them. A key in
/// the menu of the icon works only while that menu is open, so Command-comma
/// needs this one. Its rows share the ids of the icon's menu, whose handler
/// hears every menu of the app.
#[cfg(target_os = "macos")]
pub fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(app)?;
    if let Some(about) = menu.items()?.first().and_then(MenuItemKind::as_submenu) {
        about.insert_items(&[&settings_item(app)?, &PredefinedMenuItem::separator(app)?], 2)?;
    }
    if let Some(help) = menu.get(tauri::menu::HELP_SUBMENU_ID).as_ref().and_then(MenuItemKind::as_submenu) {
        let [help_page, report] = help_items(app)?;
        help.append_items(&[&help_page, &report])?;
    }
    Ok(menu)
}

/// Row ids of the minimal menu, in order. Practice and My words stay here
/// even though they need no Accessibility consent, so the minimal menu is a
/// recovery path, not a dead end.
#[cfg(test)]
pub(crate) const MINIMAL_MENU_IDS: &[&str] = &["practice", "my-words", "settings", "quit"];

/// The minimal menu attached when the full menu cannot be built: it always
/// starts gloss with an icon and a working menu. Practice and My words work
/// without Accessibility consent; Settings and Quit gloss close it.
/// The rows about the app in front, as (id, text): turn gloss off there,
/// turn it off for an hour, and put a dragged badge back. None when the
/// toggle and snooze rows are not paired.
pub(crate) fn app_section(content: &MenuContent) -> Option<Vec<(&'static str, &str)>> {
    let mut rows = Vec::new();
    match (content.toggle.as_deref(), content.snooze.as_deref()) {
        (Some(toggle), Some(snooze)) => {
            rows.push((TOGGLE_APP_ITEM, toggle));
            rows.push((SNOOZE_APP_ITEM, snooze));
        }
        (None, None) => {}
        _ => return None,
    }
    if content.reset_badge {
        rows.push((RESET_BADGE_ITEM, RESET_BADGE_TEXT));
    }
    Some(rows)
}

fn build_minimal_items(app: &AppHandle) -> tauri::Result<Vec<MenuItemKind<tauri::Wry>>> {
    let practice = MenuItem::with_id(app, "practice", "Practice", true, None::<&str>)?;
    let my_words = MenuItem::with_id(app, "my-words", "My words", true, None::<&str>)?;
    let settings_item = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit gloss", true, None::<&str>)?;
    Ok(vec![
        MenuItemKind::MenuItem(practice),
        MenuItemKind::MenuItem(my_words),
        MenuItemKind::MenuItem(settings_item),
        MenuItemKind::MenuItem(quit),
    ])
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
    save_program_settings(app, &state, stored, &name);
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
    save_program_settings(app, &state, stored, &name);
}

fn save_program_settings(app: &AppHandle, state: &AppState, stored: settings::Settings, name: &str) {
    if state.store.save(&stored).is_err() {
        log::warn!("[gloss] menu: program setting could not be saved");
        return;
    }
    let suppressed = settings::checking_suppressed(name, &stored);
    *lock(&state.settings) = stored;
    if suppressed {
        crate::auto_check::runtime::invalidate_model_cache();
    }
    crate::auto_check::runtime::settings_changed(app);
    crate::state::publish(app);
}

static CURRENT_ACTIVITY: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
static PROBLEM: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The icon bytes and the title for an activity, with or without the
/// problem dot. The dot stays for as long as the problem does.
fn look(activity: Activity, problem: bool) -> (Option<&'static str>, &'static [u8]) {
    match (activity, problem) {
        (Activity::Idle, false) => (None, ICON),
        (Activity::Idle, true) => (None, ICON_PROBLEM),
        (Activity::Listening, false) => (Some("Listening…"), ICON_ACTIVE),
        (Activity::Listening, true) => (Some("Listening…"), ICON_ACTIVE_PROBLEM),
        (Activity::Transcribing, false) => (Some("Transcribing…"), ICON_ACTIVE),
        (Activity::Transcribing, true) => (Some("Transcribing…"), ICON_ACTIVE_PROBLEM),
    }
}

fn activity_code(activity: Activity) -> u8 {
    match activity {
        Activity::Idle => 0,
        Activity::Listening => 1,
        Activity::Transcribing => 2,
    }
}

fn activity_from_code(code: u8) -> Activity {
    match code {
        1 => Activity::Listening,
        2 => Activity::Transcribing,
        _ => Activity::Idle,
    }
}

pub fn set_activity(app: &AppHandle, activity: Activity) {
    CURRENT_ACTIVITY.store(activity_code(activity), std::sync::atomic::Ordering::SeqCst);
    let (title, icon) = look(activity, PROBLEM.load(std::sync::atomic::Ordering::SeqCst));
    show(app, title, icon);
    refresh(app);
}

/// Puts the problem dot on the menu bar icon, or takes it off.
pub fn set_problem(app: &AppHandle, on: bool) {
    PROBLEM.store(on, std::sync::atomic::Ordering::SeqCst);
    let activity = activity_from_code(CURRENT_ACTIVITY.load(std::sync::atomic::Ordering::SeqCst));
    let (title, icon) = look(activity, on);
    show(app, title, icon);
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

/// The local pages the tray opens in the browser. The root is the public
/// landing, so the editor, practice and saved-words pages are named directly.
#[cfg(test)]
pub(crate) fn local_page_url(origin: &str, path: &str) -> String {
    format!("{}{path}", origin.trim_end_matches('/'))
}

pub(crate) const PRACTICE_PATH: &str = "/practice";

pub fn open_editor(app: &AppHandle) {
    open_local_page(app, "/editor");
}

pub(crate) fn open_local_page(app: &AppHandle, path: &str) {
    windows::open_local_page(app, path);
}

/// The dictation row. Without a key it promises none.
fn dictate_text(recording: bool, shortcut: &str) -> String {
    let action = if recording { "Stop dictation" } else { "Start dictation" };
    if settings::dictation_key_is_off(shortcut) {
        action.into()
    } else {
        format!("{action} (tap or hold {})", shortcuts::label(shortcut))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn stored_with(blocked: &[&str], snoozed: &[(&str, u64)]) -> settings::Settings {
        settings::Settings {
            disabled_programs: blocked.iter().map(|name| (*name).to_owned()).collect(),
            disabled_until: snoozed.iter().map(|(name, until)| ((*name).to_owned(), *until)).collect::<HashMap<_, _>>(),
            ..Default::default()
        }
    }

    fn content(words: &[(&str, bool)]) -> MenuContent {
        MenuContent {
            words: words.iter().map(|(text, used)| ((*text).to_owned(), *used)).collect(),
            status: "Not signed in".into(),
            allow: None,
            dictate: "Start dictation".into(),
            toggle: Some("Turn off gloss in TextEdit".into()),
            snooze: Some("Turn off gloss in TextEdit for 1 hour".into()),
            reset_badge: false,
            check_shortcut: "Cmd+Shift+K".into(),
            new_version: None,
        }
    }

    #[test]
    fn secure_input_updates_the_quiet_status_and_clears_on_release() {
        let status = |secure| checking_status(secure, true, Some("You"), false);
        let ready = MenuContent { status: status(false), ..content(&[]) };
        let paused = MenuContent { status: status(true), ..ready.clone() };
        assert_eq!(paused.status, "Checking is paused: another app is protecting password entry");
        let mut gate = MenuGate::default();
        gate.record(ready.clone());
        assert!(gate.needs_rebuild(&paused));
        gate.record(paused);
        assert!(gate.needs_rebuild(&ready));
        assert_eq!(ready.status, "gloss is ready");
    }

    #[test]
    fn the_dictation_row_stays_without_a_key() {
        assert_eq!(dictate_text(false, "RightCommand"), "Start dictation (tap or hold Right Command)");
        assert_eq!(dictate_text(false, "Off"), "Start dictation");
        assert_eq!(dictate_text(true, "Off"), "Stop dictation");
    }

    #[test]
    fn the_minimal_menu_keeps_practice_and_my_words_without_accessibility() {
        // Practice and My words do not need Accessibility consent, so the
        // recovery menu must offer them before Settings and Quit.
        assert_eq!(MINIMAL_MENU_IDS, &["practice", "my-words", "settings", "quit"]);
    }

    #[test]
    fn tray_local_pages_point_at_editor_practice_and_my_words() {
        let origin = "http://127.0.0.1:4173";
        assert_eq!(local_page_url(origin, "/editor"), "http://127.0.0.1:4173/editor");
        assert_eq!(local_page_url(origin, "/practice"), "http://127.0.0.1:4173/practice");
        assert_eq!(local_page_url(origin, "/expressions"), "http://127.0.0.1:4173/expressions");
        assert_eq!(local_page_url("http://127.0.0.1:4173/", "/editor"), "http://127.0.0.1:4173/editor");
    }

    #[test]
    fn the_problem_dot_changes_only_the_icon_not_the_title() {
        for activity in [Activity::Idle, Activity::Listening, Activity::Transcribing] {
            let (plain_title, plain_icon) = look(activity, false);
            let (dot_title, dot_icon) = look(activity, true);
            assert_eq!(plain_title, dot_title);
            assert_ne!(plain_icon, dot_icon, "{activity:?} has a separate icon with the dot");
        }
        assert_eq!(activity_from_code(activity_code(Activity::Transcribing)), Activity::Transcribing);
    }

    #[test]
    fn the_reset_badge_row_follows_a_dragged_badge_in_the_app_in_front() {
        let plain = content(&[]);
        let ids = |rows: Vec<(&'static str, &str)>| rows.into_iter().map(|(id, _)| id).collect::<Vec<_>>();
        assert_eq!(ids(app_section(&plain).unwrap()), vec![TOGGLE_APP_ITEM, SNOOZE_APP_ITEM]);
        let dragged = MenuContent { reset_badge: true, ..content(&[]) };
        let rows = app_section(&dragged).unwrap();
        assert_eq!(rows.last(), Some(&(RESET_BADGE_ITEM, "Reset badge position")));
        // A browser the extension covers has no toggle rows, but a dragged
        // badge can still be put back.
        let browser = MenuContent { toggle: None, snooze: None, reset_badge: true, ..content(&[]) };
        assert_eq!(ids(app_section(&browser).unwrap()), vec![RESET_BADGE_ITEM]);
        // Changing only the reset row republishes the menu.
        assert!(MenuGate { content: Some(plain.clone()), rebuilds: 1 }.needs_rebuild(&dragged));
        let unpaired = MenuContent { snooze: None, ..content(&[]) };
        assert_eq!(app_section(&unpaired), None);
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
        assert!(publish_rows(root.snapshot().len(), 3, |i| root.append(i), |p| root.remove_at(p)).is_ok());
        assert_eq!(*root.appended.borrow(), vec![0, 1, 2]);
        assert_eq!(*root.removed.borrow(), vec![0, 0, 0]);
        assert_eq!(root.snapshot(), vec!["new-0", "new-1", "new-2"]);
    }

    #[test]
    fn publish_rows_failed_append_keeps_the_old_full_menu() {
        let root = FakeRoot::full();
        root.fail_append_from.set(Some(1));
        assert_eq!(
            publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)),
            Err(PublishFailure::Append)
        );
        assert_eq!(root.snapshot(), vec!["old-0", "old-1", "old-2"]);
        // A later refresh retries against the same unchanged full menu.
        root.fail_append_from.set(None);
        assert!(publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)).is_ok());
        assert_eq!(root.snapshot(), vec!["new-0", "new-1"]);
    }

    #[test]
    fn publish_rows_failed_removal_keeps_the_new_set_and_lets_the_gate_retry() {
        let root = FakeRoot::full();
        root.fail_remove_at.set(Some(0));
        assert_eq!(
            publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)),
            Err(PublishFailure::Remove)
        );
        // The complete new set stays attached next to the old residue.
        assert_eq!(root.snapshot(), vec!["old-0", "old-1", "old-2", "new-0", "new-1"]);
        root.fail_remove_at.set(None);
        // The retry snapshots these rows, appends one fresh set and removes
        // the residue, leaving exactly one set.
        assert!(publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)).is_ok());
        assert_eq!(root.snapshot(), vec!["new-0", "new-1"]);
    }

    #[test]
    fn publish_rows_removal_failure_after_a_removed_row_still_keeps_the_new_set() {
        let root = FakeRoot::full();
        // The second removal call fails, after one old row already left.
        root.fail_remove_call.set(Some(1));
        assert_eq!(
            publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)),
            Err(PublishFailure::Remove)
        );
        assert_eq!(root.snapshot(), vec!["old-1", "old-2", "new-0", "new-1"]);
        root.fail_remove_call.set(None);
        assert!(publish_rows(root.snapshot().len(), 2, |i| root.append(i), |p| root.remove_at(p)).is_ok());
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
    fn the_only_person_on_this_mac_is_not_shown_as_an_account() {
        assert_eq!(signed_in_text(Some("You")), "gloss is ready");
        assert_eq!(signed_in_text(Some("Sam")), "Signed in as Sam");
        assert_eq!(signed_in_text(None), "Signed in");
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
        let mut version = base.clone();
        version.new_version = Some("0.1.0-alpha.2".into());
        assert!(gate.needs_rebuild(&version));
        let mut shortcut = base;
        shortcut.check_shortcut = "Cmd+Shift+J".into();
        assert!(gate.needs_rebuild(&shortcut));
    }

    #[test]
    fn menu_offers_turn_off_and_an_hour_for_the_front_app() {
        let stored = stored_with(&[], &[]);
        assert_eq!(
            front_app_menu(Some("TextEdit"), &stored),
            Some(("Turn off gloss in TextEdit".into(), "Turn off gloss in TextEdit for 1 hour".into(),))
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

    #[test]
    fn one_rule_decides_the_app_items_for_every_browser() {
        // Browsers the extension covers get none, whatever their spelling or
        // case; every other app, browsers without the extension included,
        // gets both items.
        let stored = stored_with(&[], &[]);
        for name in crate::settings::EXTENSION_BROWSER_NAMES {
            assert_eq!(front_app_menu(Some(name), &stored), None, "{name}");
            assert_eq!(front_app_menu(Some(&format!("  {} ", name.to_uppercase())), &stored), None, "{name}");
        }
        for name in ["Dia", "Firefox", "Safari", "TextEdit"] {
            let (toggle, snooze) = front_app_menu(Some(name), &stored).unwrap_or_else(|| panic!("{name} has no items"));
            assert_eq!(toggle, format!("Turn off gloss in {name}"));
            assert_eq!(snooze, format!("Turn off gloss in {name} for 1 hour"));
        }
    }
}
