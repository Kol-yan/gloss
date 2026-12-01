// Headless driver for the ACTUAL production tray module (`tray_prod.rs` is a
// copy of the repository's `desktop/src-tauri/src/tray.rs` with its unit
// tests stripped). It drives the real `build`/`refresh` paths against the
// headless menu/tray lifecycle in `fake_tauri.rs` and prints the facts the
// TypeScript wrapper asserts.
#[path = "tray_prod.rs"]
mod tray;

mod settings;
mod state;
mod check;
mod dictation;
mod shortcuts;
mod windows;
mod daily_words;
mod auto_check;

use std::sync::atomic::Ordering;

use tauri::Manager;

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
    tauri::fake::set_fail_build(true);
    let failed = tray::build(&app()).is_err();
    tauri::fake::set_fail_build(false);
    let stored = state::lock(&app().state::<state::AppState>().tray).is_some();
    println!("build_failed={}", failed as u8);
    println!("tray_stored={}", stored as u8);
    println!("backing_rows={}", tauri::fake::backing_rows());
    tray::build(&app()).expect("tray build after the failure clears");
    println!("rows_after_recovery={}", tauri::fake::backing_rows());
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

fn main() {
    tauri::fake::set_app_state(state::state());
    tauri::fake::reset();
    match std::env::args().nth(1).unwrap_or_default().as_str() {
        "initial" => scenario_initial(),
        "click_during_refresh" => scenario_click_during_refresh(),
        "open_menu_refresh" => scenario_open_menu_refresh(),
        "build_failure" => scenario_build_failure(),
        "retry_append" => scenario_retry_append(),
        "retry_build" => scenario_retry_build(),
        "retry_reverted_content" => scenario_retry_reverted_content(),
        "repeated" => scenario_repeated(),
        other => println!("unknown_scenario={other}"),
    }
}
