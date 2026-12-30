//! gloss desktop: a tray app that checks the text selected in any app and
//! dictates into any text field, using a gloss server for both.

mod accessibility;
mod api;
#[cfg(target_os = "macos")]
mod app_choice;
mod app_links;
mod audio;
mod auto_check;
#[cfg(target_os = "macos")]
mod browser_link;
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
mod first_run;
mod island;
mod learning_journal;
mod logging;
mod login_item;
#[cfg(target_os = "macos")]
mod memory_pressure;
mod microphone_gate;
#[cfg(target_os = "macos")]
mod model_folder;
mod platform;
mod problem;
mod provider_keys;
mod push_to_talk;
mod selection;
mod settings;
mod shortcuts;
mod slots;
mod state;
mod terminals;
#[cfg(debug_assertions)]
mod test_hook;
mod text;
mod text_epoch;
mod tray;
mod updates;
mod wav;
mod windows;
mod writing;

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};

use crate::engine::{EmbeddedEngine, EngineError, EngineOptions, EnginePaths, EngineProcess};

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
    process: Arc<EngineProcess>,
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
    }

    #[cfg(target_os = "windows")]
    let runtime_name = "node.exe";
    #[cfg(not(target_os = "windows"))]
    let runtime_name = "node";
    let runtime = resources.join("runtime").join(runtime_name);
    if !runtime.is_file() {
        return Err("The Node runtime is missing from the app bundle.".into());
    }

    let environment = platform_engine_environment();
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    let environment = {
        let mut environment = environment;
        let llama_server = resources.join("runtime").join("llama").join("llama-server");
        if let Some(llama_server) = fs::canonicalize(llama_server).ok().filter(|path| path.is_file()) {
            environment.push((OsString::from(engine::BUILTIN_LLAMA_SERVER_ENV), llama_server.into_os_string()));
        }
        environment
    };

    Ok(EnginePaths {
        runtime,
        runtime_args: Vec::new(),
        server_entry: server_dir.join("server.js"),
        server_dir,
        app_data_dir: app_data_dir.to_path_buf(),
        environment,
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

/// Tells the app where the server answers. Returns whether this address has no
/// session yet, read before anything that waits for the server can make one.
fn set_engine_origin(app: &AppHandle, origin: &str) -> bool {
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
    let first_launch = state.session().is_none();
    state.engine_ready.store(true, Ordering::Release);
    first_launch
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
        accessibility::permission_state(self.app.state::<AppState>().platform.accessibility())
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
        // Following the steps removes gloss from the list for a moment; the
        // steps window already says what to do next.
        if !windows::first_run_visible(&self.app) {
            check::standalone_notice(
                &self.app,
                accessibility::ACCESSIBILITY_NOTICE_TITLE,
                accessibility::ACCESSIBILITY_NOTICE_DETAIL,
                Some(check::PanelAction::GrantAccessibility),
            );
        }
        state::publish(&self.app);
    }

    fn access_changed(&self, state: accessibility::PermissionState) {
        windows::first_run_access_changed(&self.app, state);
        state::publish(&self.app);
    }
}

#[cfg(target_os = "macos")]
fn start_accessibility_monitor(app: &AppHandle) {
    use accessibility::PermissionMonitor;

    let backend = std::sync::Arc::new(AppAccessibilityBackend { app: app.clone() });
    let monitor = std::sync::Arc::new(Mutex::new(PermissionMonitor::new(backend)));
    lock(&monitor).refresh();

    let handle = app.clone();
    let monitor_for_thread = monitor.clone();
    thread::spawn(move || {
        let mut secure_input = crate::platform::secure_input_enabled();
        let mut microphone = None;
        loop {
            thread::sleep(Duration::from_secs(2));
            if handle.try_state::<AppState>().is_none() {
                return;
            }
            let current_secure_input = crate::platform::secure_input_enabled();
            if current_secure_input != secure_input {
                secure_input = current_secure_input;
                tray::refresh(&handle);
            }
            // Allowed or taken away in System Settings: General and the first
            // launch say so without a restart.
            let current_microphone = handle.state::<AppState>().platform.microphone();
            if microphone.replace(current_microphone).is_some_and(|before| before != current_microphone) {
                dictation::microphone_access_changed(&handle);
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
fn start_accessibility_monitor(app: &AppHandle) {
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
        first_run::keys_known(&app).await;
        commands::send_appearance(&app);
        state::refresh_account(&app).await;
        auto_check::runtime::start(&app);
    });
}

/// Prepares the server files, starts the engine and watches it, all on one
/// background thread: the menu bar icon never waits for the server, and
/// nothing here holds a lock that quitting would have to wait for.
fn start_engine(app: AppHandle, app_data_dir: PathBuf, preferred_port: u16, secret: String) {
    thread::spawn(move || {
        let process = Arc::clone(&app.state::<EngineControl>().process);
        let started = Instant::now();
        let mut engine = match engine_paths(&app, &app_data_dir) {
            Ok(paths) => {
                let options = EngineOptions {
                    preferred_port,
                    startup_timeout: Duration::from_secs(15),
                    ..EngineOptions::default()
                };
                EmbeddedEngine::new(paths, options, process, secret)
            }
            Err(error) => {
                log::warn!("embedded engine not ready: {error}");
                engine_not_started(&app, engine::ENGINE_UNAVAILABLE_NOTICE, None);
                return;
            }
        };
        match engine.start() {
            Ok(origin) => {
                log::info!("embedded engine ready after {} ms", started.elapsed().as_millis());
                engine_cleanup::prune_in_background(engine.server_dir().to_path_buf());
                engine_started(&app, &origin);
            }
            Err(EngineError::Closing) => return,
            Err(error) => {
                log::warn!("embedded engine not ready: {error}");
                engine_not_started(&app, engine.notice(), engine.data_notice());
            }
        }
        monitor_engine(&app, &mut engine);
    });
}

/// The first start of this launch worked. The app is already on its one local
/// learner; only a first launch opens a window, the access steps or Settings,
/// or a launch after the person stopped in the middle of those steps.
fn engine_started(app: &AppHandle, origin: &str) {
    let first_launch = set_engine_origin(app, origin);
    let state = app.state::<AppState>();
    // Before the provider keys are read: that asks for the dictation step too.
    if accessibility::first_window(first_launch, state.platform.accessibility()) == accessibility::FirstWindow::Access {
        first_run::save_step(&state, Some(first_run::Step::Try));
    }
    engine_is_back(app);
    let step = state.settings().first_run_step;
    if first_launch {
        open_first_window(app, true);
    } else if first_run::resumes_at_launch(step) {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            windows::show_first_run(&handle);
        });
    }
}

/// The first start failed: Settings says what to do, before any access step.
fn engine_not_started(app: &AppHandle, notice: &str, problem: Option<&'static str>) {
    let state = app.state::<AppState>();
    state.update_account(|account| account.notice = Some(notice.into()));
    *lock(&state.engine_problem) = problem;
    state::publish(app);
    open_first_window(app, false);
}

/// Everything that waited for the server: the account, the text check and the
/// settings pages that could not load yet.
fn engine_is_back(app: &AppHandle) {
    let state = app.state::<AppState>();
    *lock(&state.engine_problem) = None;
    state.update_account(|account| account.notice = None);
    state::publish(app);
    let _ = app.emit_to("settings", "engine-ready", ());
    connect_local_session(app);
}

fn open_first_window(app: &AppHandle, first_launch: bool) {
    let handle = app.clone();
    let opened = app.run_on_main_thread(move || {
        let access = handle.state::<AppState>().platform.accessibility();
        let steps = accessibility::first_window(first_launch, access) == accessibility::FirstWindow::Access;
        if !steps || !windows::show_first_run(&handle) {
            windows::show_settings(&handle);
        }
    });
    if opened.is_err() {
        log::warn!("[gloss] the first window could not be opened at launch");
    }
}

/// Restarts a dead or hanging engine until the app quits.
fn monitor_engine(app: &AppHandle, engine: &mut EmbeddedEngine) {
    loop {
        thread::sleep(Duration::from_secs(2));
        let outcome = engine::monitor_once(engine, &mut || mark_engine_offline(app), &mut |notice| {
            app.state::<AppState>().update_account(|account| account.notice = Some(notice.into()));
        });
        match outcome {
            engine::MonitorOutcome::Closing => return,
            engine::MonitorOutcome::Running => {}
            engine::MonitorOutcome::Recovered(origin) => {
                log::info!("embedded engine restarted at {origin}");
                engine_cleanup::prune_in_background(engine.server_dir().to_path_buf());
                set_engine_origin(app, &origin);
                engine_is_back(app);
            }
            // The callback above already stored the notice.
            engine::MonitorOutcome::NoticeDelivered => {
                *lock(&app.state::<AppState>().engine_problem) = engine.data_notice();
                state::publish(app);
            }
        }
    }
}

fn stop_engine(app: &AppHandle) {
    if let Some(control) = app.try_state::<EngineControl>() {
        mark_engine_offline(app);
        let started = Instant::now();
        engine::shutdown_for_exit(&control.process);
        log::info!("embedded engine stopped in {} ms", started.elapsed().as_millis());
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
                .and_then(|(_, rest)| url_decode(rest.split('&').next().unwrap_or("")))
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
    let launched = Instant::now();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(tray::app_menu);
    let app = builder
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
        .setup(move |app| {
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
            let mut initial_settings = store.load();
            #[cfg(target_os = "macos")]
            if terminals::settle_installed(&mut initial_settings) && store.save(&initial_settings).is_err() {
                log::warn!("[gloss] terminals: the Block list could not be saved");
            }
            // Where the server was last time; the real address follows once it
            // answers. Nothing is sent there before that.
            initial_settings.server_url = engine::loopback_origin(preferred_port);
            // Known before the server starts, so a page opened too early asks
            // for a sign-in link and shows Settings instead of a dead page.
            let secret = engine::new_local_secret();
            let app_state = AppState::new(store);
            *lock(&app_state.settings) = initial_settings;
            app_state.set_embedded_local_secret(Some(secret.clone()));
            *lock(&app_state.engine_problem) = Some(engine::STARTING_NOTICE);
            app.manage(app_state);
            app.manage(EngineControl { process: Arc::default(), address_file: engine_address_file });
            #[cfg(target_os = "macos")]
            {
                let changed_app = app.handle().clone();
                browser_ownership::set_change_callback(Some(Arc::new(move |pid| {
                    check::browser_ownership_changed(&changed_app, pid);
                })));
                browser_link::start(app.handle());
            }
            windows::start_presence_listener();

            let handle = app.handle().clone();
            // Before the first window opens, so none of them changes colour.
            handle.set_theme(handle.state::<AppState>().settings().appearance.theme());
            tray::build(&handle)?;
            log::info!("[gloss] menu bar icon ready after {} ms", launched.elapsed().as_millis());
            shortcuts::register_saved(&handle);
            start_engine(handle.clone(), app_data_dir, preferred_port, secret);
            start_accessibility_monitor(&handle);
            crate::daily_words::start_day_timer(&handle);
            updates::start_timer(&handle);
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
                    windows::close_regular_window(window.app_handle(), window.label());
                }
            }
            WindowEvent::Focused(false) if window.label() == "panel" => check::on_blur(window.app_handle()),
            _ => {}
        })
        // Every command here is declared in `app_commands.rs` and granted per
        // window in `capabilities/`.
        .invoke_handler(tauri::generate_handler![
            commands::get_overview,
            commands::refresh_account,
            commands::save_shortcuts,
            commands::save_dictation_settings,
            commands::set_dictation_enabled,
            commands::stop_dictation,
            commands::dictation_island_state,
            commands::dismiss_dictation_island,
            commands::retry_dictation,
            commands::suspend_shortcuts,
            commands::set_check_as_you_type,
            commands::set_check_for_updates,
            commands::open_app_link,
            commands::login_item_state,
            commands::set_open_at_login,
            commands::save_disabled_programs,
            #[cfg(target_os = "macos")]
            commands::choose_app,
            #[cfg(target_os = "macos")]
            commands::complete_auto_check,
            #[cfg(target_os = "macos")]
            commands::report_local_check,
            #[cfg(target_os = "macos")]
            commands::proofread_auto_check,
            #[cfg(target_os = "macos")]
            commands::warm_writing_model,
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
            commands::add_dictionary_word,
            commands::set_appearance,
            commands::card_undo,
            commands::card_see_more,
            commands::card_open_words,
            commands::card_proofread_details,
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
            commands::resume_shortcuts,
            commands::allow_access,
            commands::first_run_close,
            commands::first_run_state,
            commands::first_run_step,
            commands::first_run_text_edit,
            commands::open_accessibility_settings,
            commands::open_microphone_settings,
            commands::open_settings_page,
            commands::status_retry,
            commands::open_editor,
            commands::open_practice,
            commands::copy_practice_signin_link,
            commands::ai_settings_request,
            #[cfg(target_os = "macos")]
            commands::choose_model_folder,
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
        // The person opened gloss again from Applications or the Dock.
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => windows::reopen(app),
        // macOS hands a `gloss://` link to the running app this way.
        RunEvent::Opened { urls } => {
            if let Some(link) = urls.iter().find(|url| url.scheme() == "gloss") {
                windows::open_settings_link(app, link.as_str());
            }
        }
        _ => {}
    });
}
