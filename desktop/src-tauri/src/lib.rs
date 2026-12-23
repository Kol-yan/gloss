//! gloss desktop: a tray app that checks the text selected in any app and
//! dictates into any text field, using a gloss server for both.

mod accessibility;
mod api;
mod audio;
mod auto_check;
#[cfg(target_os = "macos")]
mod browser_ownership;
#[cfg(target_os = "macos")]
mod browser_peer;
mod check;
mod commands;
mod compat;
mod credentials;
mod daily_words;
mod dictation;
mod dictation_state;
mod engine;
mod engine_cleanup;
mod engine_orphans;
mod island;
mod learning_journal;
mod logging;
mod platform;
mod problem;
mod provider_keys;
mod push_to_talk;
mod selection;
mod settings;
mod shortcuts;
mod slots;
mod state;
#[cfg(debug_assertions)]
mod test_hook;
mod text;
mod text_epoch;
mod tray;
mod wav;
mod windows;
mod writing;

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

use crate::engine::{EmbeddedEngine, EngineError, EngineOptions, EnginePaths};

/// Debug harness: renders the underline overlay over a test text window into
/// PNG files in `dir` (see `examples/overlay_harness.rs`).
#[cfg(all(target_os = "macos", debug_assertions))]
#[doc(hidden)]
pub fn render_overlay_harness(dir: &Path) -> Result<Vec<PathBuf>, String> {
    auto_check::harness::run(dir)
}
use crate::settings::SettingsStore;
use crate::state::{AppState, lock};

const ENGINE_PREFERRED_PORT: u16 = 43_180;

struct EngineControl {
    engine: Mutex<Option<EmbeddedEngine>>,
    stopping: AtomicBool,
    address_file: PathBuf,
}

fn engine_paths(app: &AppHandle, app_data_dir: &Path) -> Result<EnginePaths, String> {
    let resources = app
        .path()
        .resolve("engine", BaseDirectory::Resource)
        .map_err(|_| "Bundled engine resources are missing.".to_owned())?;
    let manifest = fs::read_to_string(resources.join("engine-version.txt"))
        .map_err(|_| "The embedded server package is incomplete.".to_owned())?;
    let build_id = manifest.lines().nth(1).unwrap_or_default();
    if build_id.len() != 64 || !build_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("The embedded server package is incomplete.".into());
    }

    let server_source = resources.join("server");
    if !server_source.join("server.js").is_file() {
        return Err("The embedded server package is incomplete.".into());
    }
    let server_dir = app_data_dir.join("engine").join(format!("server-{build_id}"));
    if !server_dir.join("server.js").is_file() {
        copy_server_bundle(&server_source, &server_dir)
            .map_err(|_| "The local server could not be prepared in app data.".to_owned())?;
    }
    if let Some(engine_dir) = server_dir.parent() {
        engine_orphans::stop_orphans_and_log(engine_dir);
        engine_cleanup::prune_and_log(engine_dir, &format!("server-{build_id}"));
    }

    #[cfg(target_os = "windows")]
    let runtime_name = "node.exe";
    #[cfg(not(target_os = "windows"))]
    let runtime_name = "node";
    let runtime = resources.join("runtime").join(runtime_name);
    if !runtime.is_file() {
        return Err("The Node runtime is missing from the app bundle.".into());
    }

    Ok(EnginePaths {
        runtime,
        runtime_args: Vec::new(),
        server_entry: server_dir.join("server.js"),
        server_dir,
        app_data_dir: app_data_dir.to_path_buf(),
        environment: platform_engine_environment(),
    })
}

fn platform_engine_environment() -> Vec<(OsString, OsString)> {
    #[cfg(target_os = "windows")]
    let names = ["SystemRoot", "WINDIR", "TEMP", "TMP"];
    #[cfg(not(target_os = "windows"))]
    let names: [&str; 0] = [];
    names.iter().filter_map(|name| std::env::var_os(name).map(|value| (OsString::from(name), value))).collect()
}

fn copy_server_bundle(source: &Path, destination: &Path) -> io::Result<()> {
    let parent = destination.parent().ok_or_else(|| io::Error::other("server data path has no parent"))?;
    fs::create_dir_all(parent)?;
    let staging = destination.with_extension("staging");
    if staging.exists() {
        fs::remove_dir_all(&staging)?;
    }
    let root = fs::canonicalize(source)?;
    let mut ancestors = HashSet::new();
    copy_directory(&root, &staging, &root, &mut ancestors)?;
    if destination.exists() {
        fs::remove_dir_all(destination)?;
    }
    fs::rename(staging, destination)
}

fn copy_directory(source: &Path, destination: &Path, root: &Path, ancestors: &mut HashSet<PathBuf>) -> io::Result<()> {
    let canonical = fs::canonicalize(source)?;
    if !canonical.starts_with(root) || !ancestors.insert(canonical.clone()) {
        return Err(io::Error::other("server resource link escapes its bundle"));
    }
    fs::create_dir_all(destination)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let destination_path = destination.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            let target = fs::canonicalize(&source_path)?;
            if !target.starts_with(root) {
                return Err(io::Error::other("server resource link escapes its bundle"));
            }
            let metadata = fs::metadata(&target)?;
            if metadata.is_dir() {
                copy_directory(&target, &destination_path, root, ancestors)?;
            } else if metadata.is_file() {
                fs::copy(target, destination_path)?;
            }
        } else if kind.is_dir() {
            copy_directory(&source_path, &destination_path, root, ancestors)?;
        } else if kind.is_file() {
            fs::copy(source_path, destination_path)?;
        }
    }
    ancestors.remove(&canonical);
    Ok(())
}

fn set_engine_origin(app: &AppHandle, origin: &str) {
    let control = app.state::<EngineControl>();
    if let Err(error) = fs::write(&control.address_file, format!("{origin}\n")) {
        log::warn!("could not write the local engine address: {error}");
    }
    let state = app.state::<AppState>();
    let mut settings = state.settings();
    if settings.server_url != origin {
        settings.server_url = origin.to_owned();
        *lock(&state.settings) = settings;
    }
    state.engine_ready.store(true, Ordering::Release);
}

fn mark_engine_offline(app: &AppHandle) {
    app.state::<AppState>().engine_ready.store(false, Ordering::Release);
}

#[cfg(target_os = "macos")]
struct AppAccessibilityBackend {
    app: AppHandle,
}

#[cfg(target_os = "macos")]
impl accessibility::PermissionBackend for AppAccessibilityBackend {
    fn permission(&self) -> accessibility::PermissionState {
        match self.app.state::<AppState>().platform.accessibility() {
            platform::Permission::Granted => accessibility::PermissionState::Granted,
            platform::Permission::Missing | platform::Permission::NotRequired => {
                accessibility::PermissionState::Missing
            }
        }
    }

    fn start_key_monitor(&self) {
        let state = self.app.state::<AppState>();
        let shortcut = state.settings().dictation_shortcut;
        if let Err(error) = push_to_talk::restart(&self.app, &shortcut) {
            log::warn!("[gloss] dictation keyboard monitor could not start: {error}");
        }
    }

    fn stop_key_monitor(&self) {
        dictation::cancel(&self.app);
        push_to_talk::reset();
    }

    fn start_field_watcher(&self) {
        let state = self.app.state::<AppState>();
        if state.engine_ready.load(Ordering::Acquire) && state.session().is_some() {
            auto_check::runtime::start(&self.app);
        }
    }

    fn stop_field_watcher(&self) {
        auto_check::runtime::stop_for_permission(&self.app);
    }

    fn permission_granted(&self) {
        log::info!("[gloss] accessibility: granted");
        let state = self.app.state::<AppState>();
        state.update_account(|account| {
            if account.notice.as_deref() == Some(accessibility::ACCESSIBILITY_NOTICE_DETAIL) {
                account.notice = None;
            }
        });
        check::dismiss_accessibility_notice(&self.app);
        state::publish(&self.app);
    }

    fn permission_revoked(&self) {
        self.app.state::<AppState>().update_account(|account| {
            account.notice = Some(accessibility::ACCESSIBILITY_NOTICE_DETAIL.to_owned());
        });
        check::standalone_notice(
            &self.app,
            accessibility::ACCESSIBILITY_NOTICE_TITLE,
            accessibility::ACCESSIBILITY_NOTICE_DETAIL,
            Some(check::PanelAction::GrantAccessibility),
        );
        state::publish(&self.app);
    }

    fn request_accessibility_prompt(&self) {
        self.app.state::<AppState>().platform.request_accessibility();
    }
}

#[cfg(target_os = "macos")]
fn start_accessibility_monitor(app: &AppHandle, first_launch: bool) {
    use accessibility::{PermissionMonitor, prompt_on_first_launch};

    let backend = std::sync::Arc::new(AppAccessibilityBackend { app: app.clone() });
    prompt_on_first_launch(backend.as_ref(), first_launch);

    let monitor = std::sync::Arc::new(Mutex::new(PermissionMonitor::new(backend)));
    lock(&monitor).refresh();

    let handle = app.clone();
    let monitor_for_thread = monitor.clone();
    thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_secs(2));
            if handle.try_state::<AppState>().is_none() {
                return;
            }
            let monitor = monitor_for_thread.clone();
            if let Err(error) = handle.run_on_main_thread(move || {
                lock(&monitor).refresh();
            }) {
                log::debug!("[gloss] Accessibility refresh could not be scheduled: {error}");
            }
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn start_accessibility_monitor(app: &AppHandle, _first_launch: bool) {
    if let Err(error) = push_to_talk::start(app, &app.state::<AppState>().settings().dictation_shortcut) {
        log::warn!("[gloss] dictation keyboard monitor could not start: {error}");
    }
}

fn connect_local_session(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        commands::ensure_local_session(&app).await;
        let state = app.state::<AppState>();
        let session = state.session();
        let secret = { lock(&state.embedded_local_secret).clone() };
        if let (Some(session), Some(secret)) = (session, secret) {
            if crate::api::is_embedded_local_server(&session.server)
                && crate::provider_keys::sync_from_keychain(
                    &state.client,
                    &session,
                    &secret,
                    &crate::provider_keys::SystemProviderKeyStore,
                )
                .await
                .is_err()
            {
                log::warn!("[gloss] provider keys could not be restored from the Mac Keychain");
            }
        }
        state::refresh_account(&app).await;
        auto_check::runtime::start(&app);
    });
}

fn start_engine_monitor(app: AppHandle) {
    thread::spawn(move || {
        loop {
            thread::sleep(Duration::from_secs(2));
            let Some(control) = app.try_state::<EngineControl>() else { return };
            if control.stopping.load(Ordering::Acquire) {
                return;
            }
            let result: Result<String, EngineError> = {
                let mut slot = lock(&control.engine);
                let Some(engine) = slot.as_mut() else { continue };
                if engine.is_running() {
                    continue;
                }
                mark_engine_offline(&app);
                let outcome = engine::monitor_once(engine, &mut |notice| {
                    app.state::<AppState>().update_account(|account| account.notice = Some(notice.into()));
                });
                *lock(&app.state::<AppState>().engine_problem) = engine.data_notice();
                match outcome {
                    engine::MonitorOutcome::Running => continue,
                    engine::MonitorOutcome::Recovered(origin) => Ok(origin),
                    engine::MonitorOutcome::NoticeDelivered => Ok(String::new()),
                }
            };
            match result {
                Ok(origin) if !origin.is_empty() => {
                    log::info!("embedded engine restarted at {origin}");
                    set_engine_origin(&app, &origin);
                    let state = app.state::<AppState>();
                    state.update_account(|account| account.notice = None);
                    state::publish(&app);
                    connect_local_session(&app);
                }
                // The callback above already stored the notice.
                Ok(_) => state::publish(&app),
                Err(error) => {
                    log::warn!("embedded engine restart failed: {error}");
                    app.state::<AppState>()
                        .update_account(|account| account.notice = Some(engine::ENGINE_UNAVAILABLE_NOTICE.into()));
                    state::publish(&app);
                }
            }
        }
    });
}

fn stop_engine(app: &AppHandle) {
    if let Some(control) = app.try_state::<EngineControl>() {
        control.stopping.store(true, Ordering::Release);
        mark_engine_offline(app);
        if let Some(engine) = lock(&control.engine).as_mut() {
            engine::shutdown_for_exit(engine);
        }
    }
}

/// A tiny loopback endpoint that runs the manual tests of the automatic
/// checker, because macOS refuses synthetic keystrokes to a terminal here.
/// It exists only in debug builds and only answers on 127.0.0.1.
#[cfg(all(target_os = "macos", debug_assertions))]
fn start_test_hook(app: tauri::AppHandle) {
    let Ok(store_dir) = app.path().app_config_dir() else { return };
    let marker = store_dir.join("test-hook.json");
    let Some(token) = std::fs::read(&marker).ok().and_then(|bytes| test_hook::marker_token(&bytes)) else { return };
    std::thread::spawn(move || {
        use std::io::{Read, Write};
        let Ok(listener) = std::net::TcpListener::bind("127.0.0.1:4211") else { return };
        log::info!("[gloss] test hook on 127.0.0.1:4211");
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
            let mut bytes = Vec::new();
            let mut buffer = [0u8; 1024];
            while bytes.len() < 8192 && !bytes.windows(4).any(|part| part == b"\r\n\r\n") {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => bytes.extend_from_slice(&buffer[..read]),
                }
            }
            let request = String::from_utf8_lossy(&bytes);
            if !test_hook::authorized(&request, &token) {
                let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                continue;
            }
            let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
            let text = path
                .split_once("text=")
                .and_then(|(_, rest)| url_decode(&rest.split('&').next().unwrap_or("")))
                .unwrap_or_else(|| "He go to school yesterday.".to_string());
            if request.starts_with("POST /simulate_typing") {
                commands::simulate_typing(app.clone(), text);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
            } else if request.starts_with("POST /apply_last_fixes") {
                let outcome = commands::apply_last_fixes(app.clone());
                let body = match outcome {
                    Ok(text) => format!("ok: {text}"),
                    Err(error) => format!("err: {error}"),
                };
                let _ = stream.write_all(
                    format!("HTTP/1.1 200 OK\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}", body.len()).as_bytes(),
                );
            } else if request.starts_with("POST /open_last_field") {
                commands::open_last_field(app.clone());
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
            } else if request.starts_with("POST /badge_click") {
                commands::badge_click(app.clone());
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
            } else {
                let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
            }
        }
    });
}

#[cfg(all(target_os = "macos", debug_assertions))]
fn url_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok()?;
                out.push(u8::from_str_radix(hex, 16).ok()?);
                index += 3;
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before anything starts a thread: a panic must reach the log.
    logging::install_panic_hook();
    let app = tauri::Builder::default()
        // Must come first: a second launch only opens the settings window.
        // A second launch (also how Windows and Linux pass a `gloss://` link)
        // opens the settings window, on the linked page if there is one.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            match args.iter().find(|arg| arg.starts_with("gloss://")) {
                Some(link) => windows::open_settings_link(app, link),
                None => windows::show_settings(app),
            }
        }))
        .plugin(logging::plugin_builder().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().with_handler(shortcuts::handle).build())
        .setup(|app| {
            // A menu-bar app: no Dock icon and no app menu.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            #[cfg(all(target_os = "macos", debug_assertions))]
            start_test_hook(app.handle().clone());

            let app_data_dir = app.path().app_data_dir()?;
            let engine_address_file = app_data_dir.join("engine-origin.txt");
            let preferred_port = engine::preferred_port_from_address_file(&engine_address_file, ENGINE_PREFERRED_PORT);
            let config_dir = app.path().app_config_dir()?;
            let store = SettingsStore::new(&config_dir);
            let (engine, engine_origin, startup_error, engine_secret) = match engine_paths(app.handle(), &app_data_dir)
            {
                Ok(paths) => {
                    let mut engine = EmbeddedEngine::new(
                        paths,
                        EngineOptions {
                            preferred_port,
                            startup_timeout: Duration::from_secs(15),
                            shutdown_grace: Duration::from_secs(5),
                        },
                    );
                    let secret = engine.local_secret().to_owned();
                    match engine.start() {
                        Ok(origin) => (Some(engine), Some(origin), None, Some(secret)),
                        Err(error) => (Some(engine), None, Some(error.to_string()), Some(secret)),
                    }
                }
                Err(error) => (None, None, Some(error), None),
            };
            let mut initial_settings = store.load();
            initial_settings.server_url =
                engine_origin.clone().unwrap_or_else(|| settings::DEFAULT_SERVER_URL.to_owned());
            let app_state = AppState::new(store);
            *lock(&app_state.settings) = initial_settings;
            app_state.set_embedded_local_secret(engine_secret);
            if startup_error.is_some() {
                let notice = engine.as_ref().map_or(engine::ENGINE_UNAVAILABLE_NOTICE, EmbeddedEngine::notice);
                app_state.update_account(|account| account.notice = Some(notice.into()));
                *lock(&app_state.engine_problem) = engine.as_ref().and_then(EmbeddedEngine::data_notice);
            }
            app.manage(app_state);
            app.manage(EngineControl {
                engine: Mutex::new(engine),
                stopping: AtomicBool::new(false),
                address_file: engine_address_file,
            });
            windows::start_presence_listener(app.handle().clone());
            if let Some(error) = startup_error {
                log::warn!("embedded engine not ready: {error}");
            }

            let handle = app.handle().clone();
            tray::build(&handle)?;
            shortcuts::register_saved(&handle);

            // The app is already on its one local learner. Open settings on
            // first launch, or when the embedded engine needs attention.
            let first_launch = app.state::<AppState>().session().is_none();
            if first_launch || engine_origin.is_none() {
                windows::show_settings(&handle);
            }
            if let Some(origin) = engine_origin {
                set_engine_origin(&handle, &origin);
                connect_local_session(&handle);
            }
            start_accessibility_monitor(&handle, first_launch);
            start_engine_monitor(handle.clone());
            crate::daily_words::start_day_timer(&handle);
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Closing hides; the tray keeps the app running.
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                if window.label() == "panel" {
                    check::dismiss(window.app_handle(), true);
                } else if window.label() == "card" {
                    windows::hide_card(window.app_handle(), "native-close");
                    #[cfg(target_os = "macos")]
                    auto_check::runtime::card_escape();
                } else {
                    let _ = window.hide();
                    windows::settings_closed(window.app_handle());
                }
            }
            WindowEvent::Focused(false) if window.label() == "panel" => check::on_blur(window.app_handle()),
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_overview,
            commands::refresh_account,
            commands::save_shortcuts,
            commands::save_dictation_settings,
            commands::dictation_status,
            commands::stop_dictation,
            commands::cancel_dictation,
            commands::dictation_island_state,
            commands::copy_dictation_text,
            commands::dismiss_dictation_island,
            commands::retry_dictation,
            commands::suspend_shortcuts,
            commands::shortcut_pressed,
            commands::set_check_as_you_type,
            commands::save_disabled_programs,
            #[cfg(target_os = "macos")]
            commands::complete_auto_check,
            #[cfg(target_os = "macos")]
            commands::proofread_auto_check,
            #[cfg(target_os = "macos")]
            commands::check_memory_state,
            #[cfg(target_os = "macos")]
            commands::check_memory_dismissed,
            #[cfg(target_os = "macos")]
            commands::note_auto_cache_hit,
            #[cfg(target_os = "macos")]
            commands::forget_texts,
            #[cfg(target_os = "macos")]
            commands::card_fix_all,
            #[cfg(target_os = "macos")]
            commands::export_learning_journal,
            #[cfg(target_os = "macos")]
            commands::choose_learning_journal,
            #[cfg(target_os = "macos")]
            commands::import_learning_journal,
            commands::badge_click,
            commands::card_accept,
            commands::card_dismiss,
            commands::card_undo,
            commands::card_see_more,
            commands::card_copy_fix,
            commands::compact_preview,
            commands::card_hover_enter,
            commands::card_hover_leave,
            commands::card_escape,
            commands::badge_drag_begin,
            commands::badge_drag_release,
            commands::badge_drag_finish,
            commands::badge_tip,
            commands::card_fit,
            commands::compact_fit,
            #[cfg(debug_assertions)]
            commands::simulate_typing,
            #[cfg(debug_assertions)]
            commands::open_last_field,
            #[cfg(debug_assertions)]
            commands::apply_last_fixes,
            commands::resume_shortcuts,
            commands::open_accessibility_settings,
            commands::open_microphone_settings,
            commands::open_settings_page,
            commands::status_retry,
            commands::open_editor,
            commands::open_practice,
            commands::copy_practice_signin_link,
            commands::ai_settings_request,
            commands::open_key_page,
            commands::take_pending_settings_page,
            commands::panel_state,
            commands::panel_preview,
            commands::panel_apply,
            commands::panel_copy,
            commands::panel_fit,
            commands::panel_dismiss,
            commands::panel_action,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the gloss desktop app");

    app.run(|app, event| match event {
        RunEvent::ExitRequested { code: None, api, .. } => {
            dictation::cancel(app);
            api.prevent_exit();
        }
        RunEvent::ExitRequested { code: Some(_), .. } | RunEvent::Exit => {
            dictation::cancel(app);
            stop_engine(app);
        }
        // macOS hands a `gloss://` link to the running app this way.
        RunEvent::Opened { urls } => {
            if let Some(link) = urls.iter().find(|url| url.scheme() == "gloss") {
                windows::open_settings_link(app, link.as_str());
            }
        }
        _ => {}
    });
}
