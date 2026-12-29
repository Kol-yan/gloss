// Headless driver for the ACTUAL production tray module (`tray_prod.rs` is a
// copy of the repository's `desktop/src-tauri/src/tray.rs` with its unit
// tests stripped). It drives the real `build`/`refresh` paths against the
// headless menu/tray lifecycle in `fake_tauri.rs` and prints the facts the
// TypeScript wrapper asserts.
#[path = "tray_prod.rs"]
mod tray;

mod engine;
mod settings;
mod state;
mod app_links;
mod check;
mod dictation;
mod shortcuts;
mod windows;
mod daily_words;
mod auto_check;

use std::sync::atomic::Ordering;

use tauri::Manager;

mod platform {
    use std::sync::atomic::{AtomicBool, Ordering};

    pub static SECURE_INPUT: AtomicBool = AtomicBool::new(false);

    pub fn secure_input_enabled() -> bool {
        SECURE_INPUT.load(Ordering::SeqCst)
    }
}

fn app() -> tauri::AppHandle {
    tauri::AppHandle
}

/// The full menu the production build attaches: three word rows, the front
/// app rows and every fixed row.
fn seed_full() {
    let app = app();
    let app_state = app.state::<state::AppState>();
    app_state.recording.store(true, Ordering::SeqCst);
    *state::lock(&app_state.words) = vec![
        ("delay".into(), false),
        ("receive".into(), true),
        ("hotel".into(), false),
    ];
    *state::lock(&app_state.current_program) = Some("TextEdit".into());
}

fn changed_after_dictation_stop() {
    let app = app();
    let app_state = app.state::<state::AppState>();
    app_state.recording.store(false, Ordering::SeqCst);
    *state::lock(&app_state.words) = vec![
        ("delay".into(), true),
        ("receive".into(), true),
        ("hotel".into(), false),
    ];
}

fn scenario_initial() {
    seed_full();
    tray::build(&app()).expect("tray build");
    println!("builder_menu={}", tauri::fake::builder_had_menu() as u8);
    println!("builder_rows={}", tauri::fake::builder_rows());
    println!("set_menu_calls={}", tauri::fake::set_menu_calls());
    println!("backing_rows={}", tauri::fake::backing_rows());
    println!("root_id={}", tauri::fake::backing_id());
    println!("builder_matches_root={}", (tauri::fake::builder_id() == tauri::fake::backing_id()) as u8);
}

/// The icon is built before the server answers, then the server is ready.
fn scenario_starting() {
    let app = app();
    let app_state = app.state::<state::AppState>();
    *state::lock(&app_state.engine_problem) = Some(engine::STARTING_NOTICE);
    tray::build(&app).expect("tray build");
    println!("while_starting={}", tauri::fake::backing_signature());
    *state::lock(&app_state.engine_problem) = None;
    state::lock(&app_state.account).signed_in = true;
    tray::refresh(&app);
    println!("when_ready={}", tauri::fake::backing_signature());
}

fn scenario_secure_input() {
    let app = app();
    state::lock(&app.state::<state::AppState>().account).signed_in = true;
    tray::build(&app).expect("tray build");
    let root = tauri::fake::backing_id();
    platform::SECURE_INPUT.store(true, Ordering::SeqCst);
    tray::refresh(&app);
    println!("paused={}", tauri::fake::backing_signature());
    platform::SECURE_INPUT.store(false, Ordering::SeqCst);
    tray::refresh(&app);
    println!("released={}", tauri::fake::backing_signature());
    println!("root_same={}", (tauri::fake::backing_id() == root) as u8);
}

/// macOS keeps gloss out of the app in front, then the person allows it.
fn scenario_blocked_app() {
    seed_full();
    let app = app();
    let app_state = app.state::<state::AppState>();
    *state::lock(&app_state.allow) = Some("Allow gloss in Notes\u{2026}".into());
    tray::build(&app).expect("tray build");
    println!("while_blocked={}", tauri::fake::backing_signature());
    *state::lock(&app_state.allow) = None;
    tray::refresh(&app);
    println!("when_allowed={}", tauri::fake::backing_signature());
}

/// A newer version is found while the menu is attached, then each row is used.
fn scenario_new_version() {
    seed_full();
    let app = app();
    let app_state = app.state::<state::AppState>();
    tray::build(&app).expect("tray build");
    let root_before = tauri::fake::backing_id();
    println!("without={}", tauri::fake::backing_signature());
    *state::lock(&app_state.new_version) = Some("0.1.0-alpha.2".into());
    tray::refresh(&app);
    println!("with={}", tauri::fake::backing_signature());
    println!("root_same={}", (tauri::fake::backing_id() == root_before) as u8);
    for id in ["update", "help", "report-problem"] {
        tauri::fake::fire_menu_event(id);
    }
    println!("opened={}", app_links::opened());
}

fn scenario_click_during_refresh() {
    seed_full();
    tray::build(&app()).expect("tray build");
    let root_before = tauri::fake::backing_id();
    changed_after_dictation_stop();
    // Delivery has stopped recording and marked a word as used. Its queued
    // activity refresh lands in the first click's nested event loop. Pasting
    // itself is outside this menu lifecycle adapter.
    tauri::fake::set_deferred(true);
    tray::set_activity(&app(), tray::Activity::Idle);
    tauri::fake::first_click();
    tauri::fake::drain();
    tauri::fake::set_deferred(false);
    println!("tracking={}", tauri::fake::tracking() as u8);
    println!("cancelled={}", tauri::fake::cancelled() as u8);
    println!("root_same={}", (tauri::fake::backing_id() == root_before) as u8);
    println!("backing_rows={}", tauri::fake::backing_rows());
    println!("min_rows={}", tauri::fake::min_rows());
}

fn scenario_open_menu_refresh() {
    seed_full();
    tray::build(&app()).expect("tray build");
    let root_before = tauri::fake::backing_id();
    // The menu is already open when a refresh lands: tracking starts on the
    // full menu first, then the queued refresh drains inside the open menu.
    tauri::fake::first_click();
    changed_after_dictation_stop();
    tauri::fake::set_deferred(true);
    tray::refresh(&app());
    tauri::fake::drain();
    tauri::fake::set_deferred(false);
    println!("tracking={}", tauri::fake::tracking() as u8);
    println!("cancelled={}", tauri::fake::cancelled() as u8);
    println!("root_same={}", (tauri::fake::backing_id() == root_before) as u8);
    println!("backing_rows={}", tauri::fake::backing_rows());
    println!("min_rows={}", tauri::fake::min_rows());
}

fn scenario_build_failure() {
    seed_full();
    tauri::fake::set_fail_full_items(true);
    let failed = tray::build(&app()).is_err();
    tauri::fake::set_fail_full_items(false);
    let stored = state::lock(&app().state::<state::AppState>().tray).is_some();
    println!("build_failed={}", failed as u8);
    println!("tray_stored={}", stored as u8);
    println!("backing_rows={}", tauri::fake::backing_rows());
    println!("signature={}", tauri::fake::backing_signature());
    println!("warns={}", log::__counter::warns());
    let root_before = tauri::fake::backing_id();
    tauri::fake::first_click();
    tray::refresh(&app());
    println!("rows_after_recovery={}", tauri::fake::backing_rows());
    println!("root_same={}", (tauri::fake::backing_id() == root_before) as u8);
    println!("tracking={}", tauri::fake::tracking() as u8);
}

fn scenario_retry_append() {
    seed_full();
    tray::build(&app()).expect("tray build");
    changed_after_dictation_stop();
    tauri::fake::set_fail_append(true);
    tray::refresh(&app());
    tauri::fake::set_fail_append(false);
    println!("rows_after_failed_append={}", tauri::fake::backing_rows());
    println!("signature_after_failed_append={}", tauri::fake::backing_signature());
    tray::refresh(&app());
    println!("rows_after_retry={}", tauri::fake::backing_rows());
    println!("signature_after_retry={}", tauri::fake::backing_signature());
}

fn scenario_retry_build() {
    seed_full();
    tray::build(&app()).expect("tray build");
    let before = tauri::fake::backing_signature();
    changed_after_dictation_stop();
    tauri::fake::set_fail_build(true);
    tray::refresh(&app());
    tauri::fake::set_fail_build(false);
    println!("unchanged={}", (tauri::fake::backing_signature() == before) as u8);
    tray::refresh(&app());
    println!("rows_after_retry={}", tauri::fake::backing_rows());
    println!("retry_updated={}", tauri::fake::backing_signature().contains("Start dictation") as u8);
}

fn scenario_retry_reverted_content() {
    seed_full();
    tray::build(&app()).expect("tray build");
    let before = tauri::fake::backing_signature();
    let root_before = tauri::fake::backing_id();
    tauri::fake::first_click();
    changed_after_dictation_stop();
    tauri::fake::set_fail_remove_at(Some(0));
    tray::refresh(&app());
    println!("rows_after_failure={}", tauri::fake::backing_rows());
    tauri::fake::set_fail_remove_at(None);
    // Even a return to the last successfully published content must retry:
    // the failed mutation left a full new set beside the old rows.
    seed_full();
    tray::refresh(&app());
    println!("rows_after_retry={}", tauri::fake::backing_rows());
    println!("restored={}", (tauri::fake::backing_signature() == before) as u8);
    println!("root_same={}", (tauri::fake::backing_id() == root_before) as u8);
    println!("tracking={}", tauri::fake::tracking() as u8);
}

fn scenario_repeated() {
    seed_full();
    tray::build(&app()).expect("tray build");
    let root_before = tauri::fake::backing_id();
    let rows_before = tauri::fake::backing_rows();
    let mut steady = true;
    for round in 0..6 {
        let app_state = app().state::<state::AppState>();
        app_state.recording.store(round % 2 == 0, Ordering::SeqCst);
        tray::refresh(&app());
        if tauri::fake::backing_rows() != rows_before {
            steady = false;
        }
    }
    println!("root_same={}", (tauri::fake::backing_id() == root_before) as u8);
    println!("rows_steady={}", steady as u8);
    println!("backing_rows={}", tauri::fake::backing_rows());
}

fn scenario_bad_accelerator() {
    seed_full();
    state::lock(&app().state::<state::AppState>().settings).check_shortcut = "not-a-shortcut".into();
    let ok = tray::build(&app()).is_ok();
    println!("build_ok={}", ok as u8);
    println!("backing_rows={}", tauri::fake::backing_rows());
    println!("shortcut_present={}", tauri::fake::check_accelerator() as u8);
    println!("messages={}", log::__counter::messages());
    println!("signature={}", tauri::fake::backing_signature());
    println!("warns={}", log::__counter::warns());
}

fn scenario_all_items_failed() {
    seed_full();
    tauri::fake::set_fail_build(true);
    let ok = tray::build(&app()).is_ok();
    let stored = state::lock(&app().state::<state::AppState>().tray).is_some();
    println!("build_ok={}", ok as u8);
    println!("tray_stored={}", stored as u8);
    println!("backing_rows={}", tauri::fake::backing_rows());
    println!("warns={}", log::__counter::warns());
    tauri::fake::set_fail_build(false);
}

fn scenario_refresh_warn_once() {
    seed_full();
    tray::build(&app()).expect("tray build");
    changed_after_dictation_stop();
    tauri::fake::set_fail_full_items(true);
    tray::refresh(&app());
    tray::refresh(&app());
    tauri::fake::set_fail_full_items(false);
    println!("warns={}", log::__counter::warns());
    println!("backing_rows={}", tauri::fake::backing_rows());
}

fn scenario_root_failure() {
    seed_full();
    tauri::fake::set_fail_root(true);
    let ok = tray::build(&app()).is_ok();
    let stored = state::lock(&app().state::<state::AppState>().tray).is_some();
    println!("build_ok={}", ok as u8);
    println!("tray_stored={}", stored as u8);
    println!("backing_rows={}", tauri::fake::backing_rows());
    println!("warns_before_recovery={}", log::__counter::warns());
    // The icon stays without a menu; the next refresh attaches the first
    // root to the held tray without replacing the icon.
    tauri::fake::set_fail_root(false);
    tray::refresh(&app());
    println!("rows_after_recovery={}", tauri::fake::backing_rows());
    println!("recovered={}", (tauri::fake::backing_rows() == 21) as u8);
    println!("warns={}", log::__counter::warns());
}

fn scenario_repeated_errors_warn_once() {
    seed_full();
    tauri::fake::set_fail_accelerator(true);
    let ok1 = tray::build(&app()).is_ok();
    let ok2 = tray::build(&app()).is_ok();
    tauri::fake::set_fail_accelerator(false);
    tauri::fake::set_fail_full_items(true);
    let ok3 = tray::build(&app()).is_ok();
    let ok4 = tray::build(&app()).is_ok();
    tauri::fake::set_fail_full_items(false);
    tauri::fake::set_fail_root(true);
    let ok5 = tray::build(&app()).is_ok();
    let ok6 = tray::build(&app()).is_ok();
    tauri::fake::set_fail_root(false);
    seed_full();
    tray::build(&app()).expect("tray build");
    changed_after_dictation_stop();
    tauri::fake::set_fail_full_items(true);
    tray::refresh(&app());
    tray::refresh(&app());
    tray::refresh(&app());
    tauri::fake::set_fail_full_items(false);
    tauri::fake::set_fail_append(true);
    tray::refresh(&app());
    tray::refresh(&app());
    tauri::fake::set_fail_append(false);
    tauri::fake::set_fail_remove_at(Some(0));
    tray::refresh(&app());
    tray::refresh(&app());
    tauri::fake::set_fail_remove_at(None);
    tauri::fake::set_fail_snapshot(true);
    tray::refresh(&app());
    tray::refresh(&app());
    tauri::fake::set_fail_snapshot(false);
    tauri::fake::set_fail_dispatch(true);
    tray::refresh(&app());
    tray::refresh(&app());
    tauri::fake::set_fail_dispatch(false);
    tray::refresh(&app());
    println!(
        "build_ok_all={}",
        (ok1 && ok2 && ok3 && ok4 && ok5 && ok6) as u8
    );
    println!("warns={}", log::__counter::warns());
    println!("messages={}", log::__counter::messages());
    println!("backing_rows={}", tauri::fake::backing_rows());
}

fn scenario_minimal_dispatch() {
    seed_full();
    tauri::fake::set_fail_full_items(true);
    tray::build(&app()).expect("tray build with minimal menu");
    tauri::fake::set_fail_full_items(false);
    println!("signature={}", tauri::fake::backing_signature());
    tauri::fake::fire_menu_event("settings");
    tauri::fake::fire_menu_event("quit");
    tauri::fake::fire_menu_event("no-such-item");
    println!("settings_opens={}", tauri::fake::settings_opens());
    println!("exits={}", tauri::fake::exits());
    println!("warns={}", log::__counter::warns());
}

fn scenario_toggle_off_invalidate() {
    seed_full();
    tray::build(&app()).expect("tray build");
    auto_check::reset_events();
    tauri::fake::fire_menu_event("toggle-app");
    println!("events={}", auto_check::events());
}

fn scenario_snooze_invalidate() {
    seed_full();
    tray::build(&app()).expect("tray build");
    auto_check::reset_events();
    tauri::fake::fire_menu_event("snooze-app");
    println!("events={}", auto_check::events());
}

fn scenario_toggle_off_save_failure() {
    seed_full();
    tray::build(&app()).expect("tray build");
    auto_check::reset_events();
    settings::set_save_fails(true);
    tauri::fake::fire_menu_event("toggle-app");
    println!("events={}", auto_check::events());
}

fn main() {
    tauri::fake::set_app_state(state::state());
    tauri::fake::reset();
    log::__counter::reset();
    match std::env::args().nth(1).unwrap_or_default().as_str() {
        "initial" => scenario_initial(),
        "starting" => scenario_starting(),
        "secure_input" => scenario_secure_input(),
        "blocked_app" => scenario_blocked_app(),
        "new_version" => scenario_new_version(),
        "click_during_refresh" => scenario_click_during_refresh(),
        "open_menu_refresh" => scenario_open_menu_refresh(),
        "build_failure" => scenario_build_failure(),
        "bad_accelerator" => scenario_bad_accelerator(),
        "all_items_failed" => scenario_all_items_failed(),
        "root_failure" => scenario_root_failure(),
        "repeated_errors_warn_once" => scenario_repeated_errors_warn_once(),
        "minimal_dispatch" => scenario_minimal_dispatch(),
        "refresh_warn_once" => scenario_refresh_warn_once(),
        "retry_append" => scenario_retry_append(),
        "retry_build" => scenario_retry_build(),
        "retry_reverted_content" => scenario_retry_reverted_content(),
        "repeated" => scenario_repeated(),
        "toggle_off_invalidate" => scenario_toggle_off_invalidate(),
        "snooze_invalidate" => scenario_snooze_invalidate(),
        "toggle_off_save_failure" => scenario_toggle_off_save_failure(),
        other => println!("unknown_scenario={other}"),
    }
}
