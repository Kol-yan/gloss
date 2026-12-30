//! The settings window and the floating panel. Both are declared in
//! `tauri.conf.json`, created hidden at start-up and reused.

use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, Position, Runtime};

use crate::auto_check::badge_anchor::{self, BadgeGeometry, Scene, Spot};
use crate::logging::HideReason;

#[cfg(target_os = "macos")]
#[path = "windows_source.rs"]
pub(crate) mod windows_source;

const SETTINGS: &str = "settings";
/// The access steps of the first launch, and of every later "Allow".
pub(crate) const FIRST_RUN: &str = "first-run";
const PANEL: &str = "panel";
const BADGE: &str = "badge";
const CARD: &str = "card";
const DICTATION: &str = "dictation";
/// Card window content size: small gray label, one sentence, one row.
pub const CARD_WIDTH: f64 = 320.0;
pub const CARD_MIN_HEIGHT: f64 = 96.0;
pub const CARD_MAX_HEIGHT: f64 = 320.0;
/// Compact mode reuses the panel webview with a narrow width.
pub const COMPACT_WIDTH: f64 = 300.0;
// The badge sits just inside the field's bottom-right corner.
const BADGE_GAP: f64 = 6.0;
/// Badge window content size in logical points (matches tauri.conf.json).
pub const BADGE_SIZE: (f64, f64) = (64.0, 40.0);
/// The round badge, drawn in the middle of the 64x40 badge window (at a
/// fixed inset from its right edge, see badge-shared.css).
pub const BADGE_DOT: f64 = 28.0;
/// Badge window size while the gray badge hover label shows.
pub const BADGE_TIP_SIZE: (f64, f64) = (140.0, 60.0);
// Distance between the pointer and the panel's corner.
const POINTER_GAP: f64 = 14.0;
const PANEL_WIDTH: f64 = 440.0;
const PANEL_MIN_HEIGHT: f64 = 150.0;
const PANEL_MAX_HEIGHT: f64 = 560.0;
/// The dictation window keeps one frame for a whole take: room for the
/// largest pill (420 x 133 points, four lines of words over one row) plus a
/// clear margin for its soft shadow. The visible pill starts as one small
/// row and grows inside this frame from a fixed bottom-centre anchor
/// (island.ts, PILL in island-state.ts); the native window never moves or
/// resizes while the person speaks, and lets clicks through outside the pill.
pub const ISLAND_WINDOW_WIDTH: f64 = 440.0;
pub const ISLAND_WINDOW_HEIGHT: f64 = 152.0;
/// How often the pointer is checked against the visible pill while the
/// dictation window is on screen.
const ISLAND_POINTER_POLL: std::time::Duration = std::time::Duration::from_millis(33);
/// Points of tolerance around the pill's edge for the pointer check.
const ISLAND_POINTER_SLACK: f64 = 1.0;

/// The settings page a `gloss://settings/<page>` link names. Only the AI
/// pages can be linked to; anything else opens the window where it was.
pub fn settings_page_from_url(link: &str) -> Option<&'static str> {
    let url = url::Url::parse(link).ok()?;
    if url.scheme() != "gloss" || url.host_str() != Some("settings") {
        return None;
    }
    match url.path().trim_matches('/') {
        "providers" => Some("providers"),
        "models" => Some("models"),
        "models-dictation-fallback" => Some("models-dictation-fallback"),
        "models-writing" => Some("models-writing"),
        "models-writing-fallback" => Some("models-writing-fallback"),
        "models-practice-fallback" => Some("models-practice-fallback"),
        "usage" => Some("usage"),
        "general" => Some("general"),
        _ => None,
    }
}

/// Opens the settings window on the page a link names. The page is also
/// kept for a window that has not loaded yet, which asks for it on start.
pub fn open_settings_link(app: &AppHandle, link: &str) {
    use tauri::Emitter;
    if let Some(page) = settings_page_from_url(link) {
        *crate::state::lock(&app.state::<crate::state::AppState>().pending_page) = Some(page);
        let _ = app.emit_to(SETTINGS, "settings-page", page);
    }
    show_settings(app);
}

/// The port the extension asks on this Mac to find out the app is running. It
/// gives nobody access: that goes only through [`crate::browser_link`].
pub const PRESENCE_PORT: u16 = 47931;
pub(crate) const PRESENCE_HOST: &str = "127.0.0.1:47931";
const PRESENCE_HEADER_LIMIT: usize = 8_192;

/// Answers three questions on loopback: whether the app runs (the extension
/// asks before it follows a `gloss://` link), whether it knows the browser link,
/// and, to an extension from before that link, that it must be updated. No
/// answer holds a secret, so nobody has to prove who they are.
pub fn start_presence_listener() {
    let listener = match bind_presence_listener(PRESENCE_PORT) {
        Ok(listener) => listener,
        Err(problem) => {
            log::error!("{problem}");
            return;
        }
    };
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            serve_presence(stream, PRESENCE_HOST);
        }
    });
}

/// A refused bind (usually another program, or a second copy of the app) comes
/// back as a line for the log. The extension still connects without the port.
fn bind_presence_listener(port: u16) -> Result<std::net::TcpListener, String> {
    std::net::TcpListener::bind(("127.0.0.1", port))
        .map_err(|error| format!("the presence check is off: 127.0.0.1:{port} could not be opened: {error}"))
}

fn serve_presence(mut stream: std::net::TcpStream, host: &str) {
    use std::io::Write;
    let request = read_presence_request(&mut stream);
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(1)));
    let _ = stream.write_all(&presence_response(request.as_deref(), host));
}

/// The presence check on a free port, for the extension E2E suite.
#[cfg(test)]
pub(crate) fn serve_presence_for_e2e() -> u16 {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback");
    let port = listener.local_addr().expect("address").port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            serve_presence(stream, &format!("127.0.0.1:{port}"));
        }
    });
    port
}

fn read_presence_request(stream: &mut std::net::TcpStream) -> Option<Vec<u8>> {
    use std::io::Read;
    use std::time::{Duration, Instant};
    let deadline = Instant::now() + Duration::from_millis(500);
    let mut raw = Vec::new();
    let mut buffer = [0u8; 512];
    while raw.len() < PRESENCE_HEADER_LIMIT {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        stream.set_read_timeout(Some(remaining)).ok()?;
        let capacity = buffer.len().min(PRESENCE_HEADER_LIMIT - raw.len());
        let read = stream.read(&mut buffer[..capacity]).ok()?;
        if read == 0 {
            break;
        }
        raw.extend_from_slice(&buffer[..read]);
        if raw.windows(4).any(|part| part == b"\r\n\r\n") {
            return Some(raw);
        }
    }
    None
}

/// The engine's address and session for the browser link, or `None` while the
/// engine starts.
#[cfg(target_os = "macos")]
pub(crate) fn engine_connection(app: &AppHandle) -> Option<(String, String)> {
    let state = app.state::<crate::state::AppState>();
    if !state.engine_ready.load(std::sync::atomic::Ordering::Acquire) {
        return None;
    }
    let session = state.session()?;
    let host = session.server.host_str()?;
    if host != "127.0.0.1" || session.server.scheme() != "http" || session.server.port().is_none() {
        return None;
    }
    Some((crate::settings::origin_string(&session.server), session.token))
}

/// What an extension from before the browser link gets instead of a session:
/// this listener as its engine, with a value that opens nothing. The listener
/// then names a contract version that extension does not know, and the
/// extension tells the person to update it.
const OUTDATED_CLIENT_MARK: &str = "update-the-gloss-extension";
const OUTDATED_CLIENT_API: u32 = 1_000_000;

fn presence_response(request: Option<&[u8]>, host: &str) -> Vec<u8> {
    let forbidden = || http_response(403, "application/json", br#"{"error":"forbidden"}"#, None);
    let Some(request) = request.and_then(parse_presence_request) else {
        return http_response(400, "text/plain", b"bad request", None);
    };
    if request.host.as_deref() != Some(host) || request.forwarded_host {
        return http_response(403, "text/plain", b"forbidden", None);
    }
    let extension_origin = request.origin.as_deref().filter(|origin| is_extension_origin(origin));
    let json = |status: u16, body: serde_json::Value| {
        http_response(status, "application/json", body.to_string().as_bytes(), extension_origin)
    };

    match (request.method.as_str(), request.target.as_str()) {
        ("GET", "/") => http_response(200, "text/plain", b"gloss", extension_origin),
        // An app from before the link answers "not found" here.
        ("GET", "/browser-link") => http_response(200, "text/plain", b"1", extension_origin),
        ("POST", "/connection") if extension_origin.is_some() && request.extension_client => {
            log::warn!("an older browser extension asked for a connection; it must be updated");
            json(200, serde_json::json!({ "origin": format!("http://{host}"), "sessionToken": OUTDATED_CLIENT_MARK }))
        }
        (_, "/connection") => forbidden(),
        ("GET", "/api/meta") => json(200, serde_json::json!({ "api": OUTDATED_CLIENT_API, "minClient": {} })),
        (_, target) if target.starts_with("/api/") => {
            json(426, serde_json::json!({ "error": { "code": "client_outdated" } }))
        }
        _ => http_response(404, "text/plain", b"not found", extension_origin),
    }
}

struct PresenceRequest {
    method: String,
    target: String,
    host: Option<String>,
    /// The only `Origin`; none when the header is missing or repeated.
    origin: Option<String>,
    extension_client: bool,
    forwarded_host: bool,
}

fn parse_presence_request(raw: &[u8]) -> Option<PresenceRequest> {
    let text = std::str::from_utf8(raw).ok()?;
    let mut lines = text.split("\r\n");
    let mut request = lines.next()?.split_whitespace();
    let method = request.next()?.to_owned();
    let target = request.next()?.to_owned();
    if request.next()? != "HTTP/1.1" {
        return None;
    }
    let mut hosts = Vec::new();
    let mut origins = Vec::new();
    let mut extension_clients = Vec::new();
    let mut forwarded_host = false;
    for line in lines {
        if line.is_empty() {
            break;
        }
        let (name, value) = line.split_once(':')?;
        match name.trim().to_ascii_lowercase().as_str() {
            "host" => hosts.push(value.trim().to_owned()),
            "origin" => origins.push(value.trim().to_owned()),
            "x-gloss-extension-client" => extension_clients.push(value.trim().to_owned()),
            "x-forwarded-host" => forwarded_host = true,
            _ => {}
        }
    }
    Some(PresenceRequest {
        method,
        target,
        host: (hosts.len() == 1).then(|| hosts.remove(0)),
        origin: (origins.len() == 1).then(|| origins.remove(0)),
        extension_client: extension_clients.len() == 1 && extension_clients[0] == "gloss",
        forwarded_host,
    })
}

fn is_extension_origin(origin: &str) -> bool {
    let Ok(url) = url::Url::parse(origin) else { return false };
    matches!(url.scheme(), "chrome-extension" | "moz-extension")
        && url.host_str().is_some_and(|host| !host.is_empty())
        && url.username().is_empty()
        && url.password().is_none()
        && (url.path().is_empty() || url.path() == "/")
        && url.query().is_none()
        && url.fragment().is_none()
}

fn http_response(status: u16, content_type: &str, body: &[u8], origin: Option<&str>) -> Vec<u8> {
    let status_text = match status {
        200 => "OK",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        426 => "Upgrade Required",
        _ => "Error",
    };
    let mut headers = format!(
        "HTTP/1.1 {status} {status_text}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\nVary: Origin\r\n",
        body.len()
    );
    if let Some(origin) = origin {
        headers.push_str(&format!("Access-Control-Allow-Origin: {origin}\r\n"));
    }
    headers.push_str("\r\n");
    let mut response = headers.into_bytes();
    response.extend_from_slice(body);
    response
}

/// Loads the settings page anew while nobody sees it. The text check runs
/// there, and a page that stopped answering starts again this way.
#[cfg(target_os = "macos")]
pub fn reload_hidden_settings(app: &AppHandle) {
    let Some(window) = app.get_webview_window(SETTINGS) else { return };
    if !window.is_visible().unwrap_or(true) {
        log::warn!("[gloss] the settings page does not answer, loading it again");
        let _ = window.reload();
    }
}

pub fn show_settings<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(SETTINGS) else { return };
    let state = app.state::<crate::state::AppState>();
    if let Some(focused) = state.platform.focused_app()
        && !state.platform.is_own_app(focused)
    {
        *crate::state::lock(&state.current_program) =
            state.platform.app_name(focused).map(|name| name.trim().to_owned()).filter(|name| !name.is_empty());
    }
    // A menu-bar app's windows cannot take keyboard focus from another app
    // while it stays an accessory, so the settings window brings the app
    // forward like a normal window does.
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

pub(crate) const PRACTICE_HANDOFF_UNAVAILABLE: &str =
    "This Mac has no local sign-in link to copy. Open Practice, then try again.";
pub(crate) const PRACTICE_OPEN_FAILED: &str = "Practice could not be opened. Try again.";
pub(crate) const CLIPBOARD_UNAVAILABLE: &str = "The clipboard is not available. Try again.";

/// Copies a freshly minted sign-in URL to the clipboard (transient, so
/// clipboard-history tools skip it). A failed write is a visible error.
pub(crate) fn copy_signin_url(board: &mut dyn crate::platform::Clipboard, url: &str) -> Result<(), String> {
    if board.write_text(url, true) { Ok(()) } else { Err(CLIPBOARD_UNAVAILABLE.to_string()) }
}

pub(crate) fn copy_signin_url_with_board(
    board: Result<Box<dyn crate::platform::Clipboard>, crate::platform::PlatformError>,
    url: &str,
) -> Result<(), String> {
    let mut board = board.map_err(|_| CLIPBOARD_UNAVAILABLE.to_string())?;
    copy_signin_url(&mut *board, url)
}

/// Mints a fresh one-time sign-in URL for an explicit action. The URL is
/// never returned to the webview, logged or stored: callers either hand it
/// to the OS opener or write it straight to the clipboard.
pub(crate) async fn mint_practice_handoff_url(app: &AppHandle, path: &str) -> Result<String, String> {
    let state = app.state::<crate::state::AppState>();
    let server = state.server();
    // The URL host is fixed to the server captured before the await: a
    // settings change while the mint is in flight can never redirect the
    // fresh code to a different origin.
    let origin = crate::settings::origin_string(&server);
    let secret = crate::state::lock(&state.embedded_local_secret)
        .clone()
        .filter(|secret| crate::api::is_embedded_local_server(&server) && (16..=512).contains(&secret.len()))
        .ok_or_else(|| PRACTICE_HANDOFF_UNAVAILABLE.to_string())?;
    let code = state
        .client
        .create_browser_handoff(&server, &secret, path)
        .await
        .map_err(|_| PRACTICE_HANDOFF_UNAVAILABLE.to_string())?;
    Ok(format!("{}/api/access/local/desktop/open?code={code}&to={path}", origin.trim_end_matches('/')))
}

/// Copies a fresh one-time sign-in link, made only for this click.
pub(crate) async fn copy_practice_signin_link(app: &AppHandle) -> Result<(), String> {
    let url = mint_practice_handoff_url(app, crate::tray::PRACTICE_PATH).await?;
    let state = app.state::<crate::state::AppState>();
    copy_signin_url_with_board(state.platform.clipboard(), &url)
}

/// Opens one of the engine's local pages in the system browser. The
/// embedded engine's learner lives behind its session cookie, which the
/// browser does not have, so with the launch secret the app mints a
/// one-time handoff code and opens that instead: the browser lands signed
/// in as the same local learner. Without an embedded secret (a server run
/// from source) the plain page URL is unchanged.
pub fn open_local_page(app: &AppHandle, path: &str) {
    use tauri_plugin_opener::OpenerExt;

    let app = app.clone();
    let path = path.to_owned();
    tauri::async_runtime::spawn(async move {
        match local_page_target(&app, &path).await {
            Ok(url) => {
                if app.opener().open_url(url, None::<&str>).is_err() {
                    log::warn!("could not open {path} in the browser");
                }
            }
            // A bare page URL has no session and would land in the
            // signed-out fallback. Bring the app forward instead so the
            // user can retry the one-time handoff from General/tray.
            Err(error) => {
                log::warn!("could not create browser handoff for {path}: {}", error.log_code());
                show_settings(&app);
            }
        }
    });
}

/// The address to open for a local page: a one-time sign-in link when this
/// Mac runs the embedded engine, the plain page address otherwise.
async fn local_page_target(app: &AppHandle, path: &str) -> Result<String, crate::api::ApiError> {
    let state = app.state::<crate::state::AppState>();
    let origin = state.origin();
    let server = state.server();
    let secret = crate::state::lock(&state.embedded_local_secret)
        .clone()
        .filter(|secret| crate::api::is_embedded_local_server(&server) && (16..=512).contains(&secret.len()));
    let origin = origin.trim_end_matches('/');
    match secret {
        Some(secret) => {
            let code = state.client.create_browser_handoff(&server, &secret, path).await?;
            Ok(format!("{origin}/api/access/local/desktop/open?code={code}&to={path}"))
        }
        None => Ok(format!("{origin}{path}")),
    }
}

/// Open Practice from Settings: the same link as the tray, in the default
/// browser, with a failure returned so the row can show it.
pub(crate) async fn open_practice(app: &AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let url = local_page_target(app, crate::tray::PRACTICE_PATH).await.map_err(|error| {
        log::warn!("could not create browser handoff for Practice: {}", error.log_code());
        PRACTICE_OPEN_FAILED.to_string()
    })?;
    app.opener().open_url(url, None::<&str>).map_err(|_| PRACTICE_OPEN_FAILED.to_string())
}

pub fn panel_visible(app: &AppHandle) -> bool {
    app.get_webview_window(PANEL).and_then(|window| window.is_visible().ok()).unwrap_or(false)
}

/// Whether a panel show takes keyboard focus or leaves it where it is.
///
/// `Take` is the explicit-check path (hotkey, menu): the panel becomes the
/// key window like before, so shortcuts and Escape work inside it. `Keep`
/// is the badge-click fallback path: the panel appears without activation,
/// like the badge, the card and the compact window.
pub enum PanelFocus {
    Take,
    Keep,
    /// The text-free result of a shortcut redirected to the extension.
    BrowserNotice(u64),
}

/// Shows the panel next to the pointer, kept inside the screen's usable area.
/// An already visible panel stays where it is.
///
/// `Keep` never takes keyboard focus and never activates the app: the
/// non-activating configuration goes on before ordering front (see
/// `show_floating_without_activation`). `Take` restores the previous
/// explicit-check behaviour: show, then the non-activating configuration,
/// then focus; no activation policy or settings change rides along.
pub fn show_panel(app: &AppHandle, focus: PanelFocus) {
    let Some(window) = app.get_webview_window(PANEL) else { return };
    *crate::state::lock(&COMPACT_PLACEMENT) = None;
    if !window.is_visible().unwrap_or(false)
        && let Some(position) = position_near_pointer(app)
    {
        let _ = window.set_position(position);
    }
    match focus {
        PanelFocus::Keep => show_floating_without_activation(app, PANEL),
        PanelFocus::Take => show_panel_with_focus(app, None),
        PanelFocus::BrowserNotice(generation) => show_panel_with_focus(app, Some(generation)),
    }
}

/// Shows the panel and gives it keyboard focus, without touching the app
/// activation policy. The AppKit hook runs on the main thread.
fn show_panel_with_focus(app: &AppHandle, browser_notice: Option<u64>) {
    let Some(window) = app.get_webview_window(PANEL) else { return };
    #[cfg(target_os = "macos")]
    {
        use objc2::MainThreadMarker;
        if MainThreadMarker::new().is_some() {
            order_panel_with_focus(&window, browser_notice);
        } else {
            let _ = app.run_on_main_thread(move || order_panel_with_focus(&window, browser_notice));
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = browser_notice;
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "macos")]
fn order_panel_with_focus(window: &tauri::WebviewWindow, browser_notice: Option<u64>) {
    // A queued handoff may open only its own text-free panel. Ordinary and
    // compact windows still use the browser-ownership guard.
    let can_order = match browser_notice {
        Some(generation) => window
            .try_state::<crate::state::AppState>()
            .is_some_and(|state| crate::check::browser_notice_is_current(&state, generation)),
        None => browser_allows_window_order(window, PANEL),
    };
    if !can_order {
        return;
    }
    let _ = window.show();
    make_non_activating_for_focused_panel(window);
    let _ = window.set_focus();
}

/// Resizes the panel to the height its content needs (in logical pixels) and
/// keeps it on screen.
pub fn fit_panel(app: &AppHandle, height: f64) {
    let owner = app.clone();
    let _ = app.run_on_main_thread(move || {
        if crate::state::lock(&COMPACT_PLACEMENT).is_some() {
            return;
        }
        let Some(window) = owner.get_webview_window(PANEL) else { return };
        let Some(current) = window_frame(&window) else { return };
        let Some(area) = panel_work_area(&window, current) else { return };
        let frame = crate::auto_check::place::floating_frame(
            (current.x, current.y),
            (PANEL_WIDTH, compact_height(height)),
            area,
        );
        if frame != current {
            set_window_frame(&window, frame);
        }
    });
}

/// Shows the dictation island on the source field's monitor. Pointer position
/// is consulted only when the recording has no captured target geometry.
pub fn show_dictation_island(app: &AppHandle, anchor: Option<&crate::island::IslandAnchor>) {
    let Some(window) = app.get_webview_window(DICTATION) else { return };
    // The retained AX frame is in global screen points. On macOS Tao's
    // monitor_from_point checks CGDisplayBounds in the same point space, so
    // do not multiply these coordinates by the Retina scale factor.
    let monitor = match anchor {
        Some(anchor) => app
            .monitor_from_point(anchor.x + anchor.width / 2.0, anchor.y + anchor.height / 2.0)
            .ok()
            .flatten()
            .or_else(|| app.primary_monitor().ok().flatten()),
        None => app
            .cursor_position()
            .ok()
            .and_then(|point| app.monitor_from_point(point.x, point.y).ok().flatten())
            .or_else(|| app.primary_monitor().ok().flatten()),
    };
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let frame = island_frame(
            (area.position.x, area.position.y),
            (area.size.width, area.size.height),
            monitor.scale_factor(),
        );
        let _ = window.set_size(LogicalSize::new(frame.logical_size.0, frame.logical_size.1));
        let _ = window.set_position(PhysicalPosition::new(frame.position.0, frame.position.1));
    }
    if begin_island_pointer_watch() {
        // A fresh take: clicks pass through until the pointer is on the pill.
        listen_for_pill_bounds(app);
        let _ = window.set_ignore_cursor_events(true);
        spawn_island_pointer_watch(app);
    }
    // Tao's `show()` makes the window key, and a press on a plain window
    // (Cancel, Finish) brings gloss forward. The floating show keeps the
    // source application in front, like the badge and the card.
    show_floating_without_activation(app, DICTATION);
}

/// The dictation window's place on a monitor's work area: centred above the
/// Dock in one fixed size. It depends only on the monitor, never on the
/// words, so the window stays put while the pill inside it grows.
#[derive(Debug, Clone, Copy, PartialEq)]
struct IslandFrame {
    logical_size: (f64, f64),
    position: (i32, i32),
}

fn island_frame(origin: (i32, i32), work_size: (u32, u32), scale: f64) -> IslandFrame {
    let scale = scale.max(0.1);
    let (logical_width, logical_height) = island_logical_size(work_size, scale);
    // Center from the size being set, not from `outer_size`, which can still
    // report the previous size right after `set_size`.
    let physical = ((logical_width * scale).round() as u32, (logical_height * scale).round() as u32);
    let position = island_position(origin, work_size, physical, scale, 4.0);
    IslandFrame { logical_size: (logical_width, logical_height), position }
}

fn island_logical_size(work_size: (u32, u32), scale: f64) -> (f64, f64) {
    let scale = scale.max(0.1);
    (
        (f64::from(work_size.0) / scale).clamp(1.0, ISLAND_WINDOW_WIDTH),
        (f64::from(work_size.1) / scale).clamp(1.0, ISLAND_WINDOW_HEIGHT),
    )
}

pub fn hide_dictation_island(app: &AppHandle) {
    end_island_pointer_watch();
    if let Some(window) = app.get_webview_window("dictation") {
        let _ = window.set_ignore_cursor_events(true);
        let _ = window.hide();
    }
}

/// Where the visible pill is inside the dictation window, in points from the
/// window's top-left corner, as the page last reported it.
#[derive(Debug, Clone, Copy, PartialEq, serde::Deserialize)]
struct PillRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl PillRect {
    /// Only a rectangle inside the dictation window counts; anything else
    /// leaves the whole window click-through.
    fn checked(self) -> Option<Self> {
        let finite = [self.x, self.y, self.width, self.height].iter().all(|value| value.is_finite());
        let inside = self.x >= 0.0
            && self.y >= 0.0
            && self.width > 0.0
            && self.height > 0.0
            && self.x + self.width <= ISLAND_WINDOW_WIDTH + 1.0
            && self.y + self.height <= ISLAND_WINDOW_HEIGHT + 1.0;
        (finite && inside).then_some(self)
    }
}

#[derive(Default)]
struct IslandPointer {
    visible: bool,
    watching: bool,
    inside: bool,
    pill: Option<PillRect>,
}

fn island_pointer() -> &'static std::sync::Mutex<IslandPointer> {
    static POINTER: std::sync::OnceLock<std::sync::Mutex<IslandPointer>> = std::sync::OnceLock::new();
    POINTER.get_or_init(|| std::sync::Mutex::new(IslandPointer::default()))
}

/// Marks the window as shown. True for a fresh show (the window was hidden):
/// the pointer starts outside and the page reports its pill again.
fn begin_island_pointer_watch() -> bool {
    let mut pointer = crate::state::lock(island_pointer());
    let fresh = !pointer.visible;
    if fresh {
        pointer.visible = true;
        pointer.inside = false;
        pointer.pill = None;
    }
    fresh
}

fn end_island_pointer_watch() {
    let mut pointer = crate::state::lock(island_pointer());
    pointer.visible = false;
    pointer.inside = false;
    pointer.pill = None;
}

/// The page sends its pill's rectangle whenever the pill's target size
/// changes. Registered once, the first time the dictation window is shown.
fn listen_for_pill_bounds(app: &AppHandle) {
    use tauri::Listener;
    static LISTENING: std::sync::Once = std::sync::Once::new();
    LISTENING.call_once(|| {
        app.listen_any("dictation-pill-bounds", |event| {
            let pill = serde_json::from_str::<PillRect>(event.payload()).ok().and_then(PillRect::checked);
            let mut pointer = crate::state::lock(island_pointer());
            if pointer.visible {
                pointer.pill = pill;
            }
        });
    });
}

/// While the dictation window is on screen, the window ignores the mouse
/// except over the visible pill, so the app underneath stays clickable. The
/// pointer is checked a few dozen times a second and the page is told when
/// it enters or leaves the pill, which shows or hides the hover buttons.
fn spawn_island_pointer_watch(app: &AppHandle) {
    use tauri::Emitter;
    {
        let mut pointer = crate::state::lock(island_pointer());
        if pointer.watching {
            return;
        }
        pointer.watching = true;
    }
    let app = app.clone();
    let spawned = std::thread::Builder::new().name("gloss-island-pointer".into()).spawn(move || {
        loop {
            std::thread::sleep(ISLAND_POINTER_POLL);
            let pill = {
                let mut pointer = crate::state::lock(island_pointer());
                if !pointer.visible {
                    pointer.watching = false;
                    return;
                }
                pointer.pill
            };
            let inside = pill.is_some_and(|pill| pointer_now_on_pill(&app, pill));
            let changed = {
                let mut pointer = crate::state::lock(island_pointer());
                let changed = pointer.visible && pointer.inside != inside;
                if changed {
                    pointer.inside = inside;
                }
                changed
            };
            if changed && let Some(window) = app.get_webview_window("dictation") {
                let _ = window.set_ignore_cursor_events(!inside);
                let _ = window.emit_to("dictation", "dictation-island-pointer", inside);
            }
        }
    });
    if spawned.is_err() {
        crate::state::lock(island_pointer()).watching = false;
    }
}

fn pointer_now_on_pill(app: &AppHandle, pill: PillRect) -> bool {
    let Some(window) = app.get_webview_window("dictation") else { return false };
    let (Ok(cursor), Ok(origin), Ok(window_scale)) =
        (app.cursor_position(), window.outer_position(), window.scale_factor())
    else {
        return false;
    };
    // On macOS the cursor position is scaled by the main display's factor
    // and the window position by the window's own display.
    #[cfg(target_os = "macos")]
    let cursor_scale = app.primary_monitor().ok().flatten().map_or(window_scale, |monitor| monitor.scale_factor());
    #[cfg(not(target_os = "macos"))]
    let cursor_scale = window_scale;
    pointer_on_pill((cursor.x, cursor.y), cursor_scale, (origin.x, origin.y), window_scale, pill)
}

/// True when the pointer, in global physical coordinates, is on the pill.
fn pointer_on_pill(
    cursor: (f64, f64),
    cursor_scale: f64,
    window_origin: (i32, i32),
    window_scale: f64,
    pill: PillRect,
) -> bool {
    let cursor_scale = cursor_scale.max(0.1);
    let window_scale = window_scale.max(0.1);
    let x = cursor.0 / cursor_scale - f64::from(window_origin.0) / window_scale;
    let y = cursor.1 / cursor_scale - f64::from(window_origin.1) / window_scale;
    x >= pill.x - ISLAND_POINTER_SLACK
        && x <= pill.x + pill.width + ISLAND_POINTER_SLACK
        && y >= pill.y - ISLAND_POINTER_SLACK
        && y <= pill.y + pill.height + ISLAND_POINTER_SLACK
}

fn island_position(
    origin: (i32, i32),
    work_size: (u32, u32),
    window_size: (u32, u32),
    scale: f64,
    gap_points: f64,
) -> (i32, i32) {
    let work_width = i64::from(work_size.0);
    let work_height = i64::from(work_size.1);
    let width = i64::from(window_size.0).min(work_width);
    let height = i64::from(window_size.1).min(work_height);
    let gap = (gap_points.max(0.0) * scale.max(0.1)).round() as i64;
    let x = i64::from(origin.0) + (work_width - width) / 2;
    let min_y = i64::from(origin.1);
    let max_y = min_y + work_height - height;
    let y = (min_y + work_height - height - gap).clamp(min_y, max_y);
    (x.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32, y.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32)
}

/// What the steps window shows. The page asks for it on load and gets it again
/// with every `first-run` event.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirstRunView {
    access: crate::platform::Permission,
    /// macOS lets the person choose single apps, which takes more steps.
    per_app: bool,
    /// What macOS calls the settings section.
    section: &'static str,
    /// No provider is set up yet, so AI and dictation cannot work.
    needs_key: bool,
    /// Where the steps go on; none once they are over.
    step: Option<crate::first_run::Step>,
    /// TextEdit can show the same check.
    other_app: bool,
    /// The key to hold for dictation; none while dictation cannot work.
    dictation_key: Option<String>,
}

pub fn first_run_view(state: &crate::state::AppState) -> FirstRunView {
    let per_app = state.platform.access_per_app();
    FirstRunView {
        access: state.platform.accessibility(),
        per_app,
        section: crate::accessibility::section_name(per_app),
        needs_key: state.client.needs_provider_key(),
        step: state.settings().first_run_step,
        other_app: crate::first_run::checks_text_edit(&state.settings()),
        dictation_key: crate::first_run::dictation_key(state),
    }
}

/// Something the steps depend on changed, such as the provider keys.
pub fn emit_first_run_if_visible(app: &AppHandle) {
    if first_run_visible(app) {
        emit_first_run(app);
    }
}

fn emit_first_run<R: Runtime>(app: &AppHandle<R>) {
    use tauri::Emitter;
    let _ = app.emit_to(FIRST_RUN, "first-run", first_run_view(&app.state::<crate::state::AppState>()));
}

/// The steps window. Most people need it once, so unlike the other windows it
/// is created when it opens and gone when it closes.
fn first_run_window<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::WebviewWindow<R>> {
    if let Some(window) = app.get_webview_window(FIRST_RUN) {
        return Some(window);
    }
    let config = app.config().app.windows.iter().find(|window| window.label == FIRST_RUN)?;
    tauri::WebviewWindowBuilder::from_config(app, config)
        .and_then(|builder| builder.build())
        .inspect_err(|error| log::warn!("[gloss] the access window could not be created: {error}"))
        .ok()
}

/// Opens the access steps like a normal window (see `show_settings`). False
/// when the window could not be created.
pub fn show_first_run<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(window) = first_run_window(app) else { return false };
    emit_first_run(app);
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    true
}

/// gloss was opened again while it runs. It has no Dock icon, so a window must
/// answer: the access steps while they are open, Settings otherwise.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn reopen(app: &AppHandle) {
    if !(first_run_visible(app) && show_first_run(app)) {
        show_settings(app);
    }
}

pub fn first_run_visible(app: &AppHandle) -> bool {
    app.get_webview_window(FIRST_RUN).and_then(|window| window.is_visible().ok()).unwrap_or(false)
}

/// The steps are read while System Settings is in front, so the window stays
/// above it and leaves the middle of the screen.
pub fn move_first_run_aside<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(FIRST_RUN) else { return };
    let _ = window.set_always_on_top(true);
    let (Ok(Some(monitor)), Ok(size), Ok(place)) =
        (window.current_monitor(), window.outer_size(), window.outer_position())
    else {
        return;
    };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let height = f64::from(size.height) / scale;
    let width = aside_width(f64::from(area.size.width) / scale);
    let _ = window.set_size(LogicalSize::new(width, height));
    let x = right_edge(area.position.x, area.size.width, (width * scale).round() as u32, ASIDE_GAP * scale);
    let _ = window.set_position(PhysicalPosition::new(x, place.y));
}

/// Room between the steps and the right screen edge.
const ASIDE_GAP: f64 = 12.0;
const STEPS_WIDTH: f64 = 480.0;
const STEPS_MIN_WIDTH: f64 = 360.0;
/// Half the width of the sheet System Settings shows in the middle of the screen.
const SETTINGS_SHEET_HALF: f64 = 270.0;

/// On a small screen the steps get narrower, so they do not cover the buttons
/// of the sheet they talk about.
fn aside_width(screen: f64) -> f64 {
    (screen / 2.0 - SETTINGS_SHEET_HALF - ASIDE_GAP).clamp(STEPS_MIN_WIDTH, STEPS_WIDTH)
}

fn restore_steps_width<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    let (Ok(scale), Ok(size), Ok(place)) = (window.scale_factor(), window.outer_size(), window.outer_position()) else {
        return;
    };
    let width = f64::from(size.width) / scale;
    if width >= STEPS_WIDTH {
        return;
    }
    let _ = window.set_size(LogicalSize::new(STEPS_WIDTH, f64::from(size.height) / scale));
    // It stands at the right edge, so it grows to the left.
    let grown = ((STEPS_WIDTH - width) * scale).round() as i32;
    let _ = window.set_position(PhysicalPosition::new(place.x - grown, place.y));
}

/// The left edge of a window that stands `gap` before the right screen edge.
fn right_edge(left: i32, screen: u32, width: u32, gap: f64) -> i32 {
    let room = f64::from(screen) - f64::from(width) - gap;
    left + room.max(0.0).round() as i32
}

/// Access changed while gloss runs: the open steps window follows by itself.
/// With full access it comes back to the front once, because the person is
/// done in System Settings.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn first_run_access_changed(app: &AppHandle, state: crate::accessibility::PermissionState) {
    if !first_run_visible(app) {
        return;
    }
    emit_first_run(app);
    if state == crate::accessibility::PermissionState::Granted
        && let Some(window) = app.get_webview_window(FIRST_RUN)
    {
        let _ = window.set_always_on_top(false);
        restore_steps_width(&window);
        let _ = window.set_focus();
    }
}

/// Hides Settings, or closes the steps window for good. The Dock icon goes
/// with the last one.
pub fn close_regular_window(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.hide();
        if label == FIRST_RUN {
            crate::first_run::window_closed(&app.state::<crate::state::AppState>());
            let _ = window.destroy();
        }
    }
    let other = if label == FIRST_RUN { SETTINGS } else { FIRST_RUN };
    if app.get_webview_window(other).and_then(|window| window.is_visible().ok()).unwrap_or(false) {
        return;
    }
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
}

/// True while gloss's own suggestion window (the panel or the card) holds
/// the keyboard focus: the window is known, visible, and focused. Only the
/// panel and the card count: badge, settings and dictation focus never
/// preserve a reading session. An error, a hidden window or someone else's
/// window reads as not focused, never as focused.
pub fn suggestion_window_focused(app: &AppHandle) -> bool {
    [PANEL, CARD].iter().any(|name| {
        app.get_webview_window(name)
            .is_some_and(|window| window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false))
    })
}

/// Emits the one `window-hide` line for a hide that actually had a visible
/// window: a hide of an already hidden window writes nothing. Extracted so
/// a headless test can drive the same production emitter all three hide
/// callers use and read the real records from its logger.
pub(crate) fn log_window_hide(visible: bool, surface: &str, reason: impl Into<HideReason>) {
    if !visible {
        return;
    }
    let reason = reason.into();
    log::info!("[gloss] window-hide surface={surface} reason={reason}");
}

/// Content-free metadata copied to the thread that actually orders a window.
#[derive(Clone, Copy)]
pub(crate) struct WindowShow {
    pub trigger: &'static str,
    pub check: Option<(u64, usize)>,
}

pub(crate) fn log_window_show(was_visible: bool, visible: bool, surface: &str, show: WindowShow, fixes: Option<usize>) {
    // A successful fresh result counts even when it replaced old marks in
    // place. Ordinary reorders of an already visible window stay quiet.
    if !visible || (was_visible && show.check.is_none()) {
        return;
    }
    let trigger = show.trigger;
    match (show.check, fixes) {
        (Some((id, chars)), Some(fixes)) => log::info!(
            "[gloss] window-show surface={surface} trigger={trigger} check_id={id} chars={chars} fixes={fixes}"
        ),
        (Some((id, chars)), None) => {
            log::info!("[gloss] window-show surface={surface} trigger={trigger} check_id={id} chars={chars}")
        }
        (None, Some(fixes)) => log::info!("[gloss] window-show surface={surface} trigger={trigger} fixes={fixes}"),
        (None, None) => log::info!("[gloss] window-show surface={surface} trigger={trigger}"),
    }
}

pub fn hide_panel<R: Runtime>(app: &AppHandle<R>, reason: impl Into<HideReason>) {
    *crate::state::lock(&COMPACT_PLACEMENT) = None;
    if let Some(window) = app.get_webview_window(PANEL) {
        log_window_hide(window.is_visible().unwrap_or(false), "panel", reason);
        let _ = window.hide();
    }
}

/// The explicit-check path (`check.rs` panel apply after an automatic
/// write): both remaining callers hide the badge exactly there.
pub fn hide_badge(app: &AppHandle) {
    hide_badge_with(app, "apply-accepted");
}

/// Hides the badge window, logging one static reason code and no content.
/// Automatic-check paths name their boundary; explicit Apply uses the
/// `hide_badge` wrapper above.
pub fn hide_badge_with(app: &AppHandle, reason: impl Into<HideReason>) {
    abandon_badge_drag(app);
    if let Some(window) = app.get_webview_window(BADGE) {
        log_window_hide(window.is_visible().unwrap_or(false), "badge", reason);
        let _ = window.hide();
    }
}

/// True while an own window that is not a suggestion surface (settings,
/// dictation) holds the focus: a badge-press preservation never covers
/// those. Focus, not visibility: a background settings window must not
/// block the badge press.
pub fn own_non_suggestion_window_focused(app: &AppHandle) -> bool {
    ["settings", "dictation", "dictation-island"]
        .iter()
        .any(|label| app.get_webview_window(label).is_some_and(|window| window.is_focused().unwrap_or(false)))
}

/// Snapshot of a badge press taken at an own activation, before any async
/// command and before the local monitor record may arrive (the platform
/// promises no order between the two). Main thread only: returns `None`
/// anywhere else. `Some((x, y, number))` carries the AppKit screen point
/// (origin bottom-left) and the top native window number under it, which
/// must equal the recorded badge number. A press whose top window is an
/// own non-suggestion surface is never accepted. Metadata only, no content.
#[cfg(target_os = "macos")]
pub fn capture_badge_press_at_activation(app: &AppHandle) -> Option<(f64, f64, i64)> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSEvent, NSWindow};
    let mtm = MainThreadMarker::new()?;
    // An own non-suggestion surface owns the interaction instead.
    if own_non_suggestion_window_focused(app) {
        return None;
    }
    // The left button must be down right now: the click that brought gloss
    // forward is still held (or was just released into this activation).
    if (NSEvent::pressedMouseButtons() & 1) == 0 {
        return None;
    }
    let badge_window = app.get_webview_window(BADGE)?;
    if !badge_window.is_visible().unwrap_or(false) {
        return None;
    }
    let badge = recorded_badge_window_number()?;
    let point = NSEvent::mouseLocation();
    // SAFETY: class method, main-thread marker held, metadata only. Zero
    // excludes nothing: the top window under the point is wanted.
    let top: i64 = NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(point, 0, mtm) as i64;
    (top == badge).then_some((point.x, point.y, badge))
}

/// False while a lock screen or a system password prompt is frontmost, the
/// session is locked or the focus is secure: a queued show must not draw
/// over it. Hide paths stay allowed. A missing app state fails closed.
#[cfg(target_os = "macos")]
fn showing_is_allowed(app: &AppHandle) -> bool {
    app.try_state::<crate::state::AppState>().is_some_and(|state| state.platform.writing_access_allowed())
}

/// Shows the one-suggestion card under `word` (Accessibility points, top-left
/// origin). The panel webview is NOT used: the card is its own window so the
/// compact/full list can stay open separately.
pub(crate) fn show_card(
    app: &AppHandle,
    view_json: &str,
    word: (f64, f64, f64, f64),
    screen: (f64, f64, f64, f64),
    show: WindowShow,
) {
    #[cfg(target_os = "macos")]
    if !showing_is_allowed(app) {
        return;
    }
    use tauri::Emitter;
    let Some(window) = app.get_webview_window(CARD) else { return };
    let word = crate::auto_check::underlines::Rect { x: word.0, y: word.1, width: word.2, height: word.3 };
    let screen = crate::auto_check::underlines::Rect { x: screen.0, y: screen.1, width: screen.2, height: screen.3 };
    let screen = usable_screen(word).unwrap_or(screen);
    // A refresh of the same word on the same screen while the card is up only
    // renews its content: the card keeps its size, side and place.
    let current = *crate::state::lock(&CARD_PLACEMENT);
    let live = current.filter(|placed| {
        window.is_visible().unwrap_or(false)
            && crate::auto_check::place::same_anchor(placed.word, placed.screen, word, screen)
    });
    if live.is_some() {
        let _ = app.emit_to(CARD, "card-view", view_json.to_owned());
        return;
    }
    // A new anchor, or a card that is not up, takes its side once, from the
    // screen and the card's largest height; later fits keep that side.
    let side = crate::auto_check::place::card_side(word, CARD_MAX_HEIGHT, screen);
    let frame = crate::auto_check::place::card_frame_on_side(word, (CARD_WIDTH, CARD_MIN_HEIGHT), side, screen);
    let Some(frame) = set_window_frame(&window, frame) else { return };
    *crate::state::lock(&CARD_PLACEMENT) = Some(CardPlacement { word, screen, side, frame });
    let _ = app.emit_to(CARD, "card-view", view_json.to_owned());
    show_floating_without_activation_logged(app, CARD, Some((show, None)));
    #[cfg(target_os = "macos")]
    CARD_ESCAPE_WATCH.with(|watch| {
        watch
            .borrow_mut()
            .get_or_insert_with(|| crate::platform::events::watch_escape(crate::auto_check::runtime::card_escape));
    });
}

/// Where the round badge is on screen (Accessibility points, top-left
/// origin), read from the badge window, so the compact window opens right
/// over it, wherever the learner dragged it.
pub fn badge_dot_rect(app: &AppHandle) -> Option<(f64, f64, f64, f64)> {
    let window = app.get_webview_window(BADGE)?;
    let scale = window.scale_factor().ok()?;
    let position = window.outer_position().ok()?;
    Some(badge_dot_at(position.x as f64 / scale, position.y as f64 / scale))
}

/// The round badge inside a badge window whose corner is at (`left`, `top`).
pub fn badge_dot_at(left: f64, top: f64) -> (f64, f64, f64, f64) {
    (left + (BADGE_SIZE.0 - BADGE_DOT) / 2.0, top + (BADGE_SIZE.1 - BADGE_DOT) / 2.0, BADGE_DOT, BADGE_DOT)
}

#[derive(Clone, Copy)]
struct CompactPlacement {
    badge: Rect,
    caret: Rect,
    screen: Rect,
    content_height: f64,
    frame: Rect,
    /// Remember the user's corner even when the list temporarily pushes it up.
    dragged: Option<Rect>,
}

static COMPACT_PLACEMENT: std::sync::Mutex<Option<CompactPlacement>> = std::sync::Mutex::new(None);

fn moved_by_person(placed: Option<(f64, f64)>, now: Option<(f64, f64)>) -> bool {
    const SLACK: f64 = 2.0;
    matches!((placed, now), (Some(a), Some(b)) if (a.0 - b.0).abs() > SLACK || (a.1 - b.1).abs() > SLACK)
}

fn panel_work_area(window: &tauri::WebviewWindow, anchor: Rect) -> Option<Rect> {
    usable_screen(anchor).or_else(|| {
        let monitor = window.current_monitor().ok()??;
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let origin = area.position.to_logical::<f64>(scale);
        let size = area.size.to_logical::<f64>(scale);
        Some(Rect { x: origin.x, y: origin.y, width: size.width, height: size.height })
    })
}

/// The hover card's placement while it is up: its anchor word and screen,
/// the side it was shown on and the frame it was last given. Set by show and
/// fit, cleared by hide.
#[derive(Debug, Clone, Copy)]
struct CardPlacement {
    word: Rect,
    screen: Rect,
    side: crate::auto_check::place::CardSide,
    frame: Rect,
}

static CARD_PLACEMENT: std::sync::Mutex<Option<CardPlacement>> = std::sync::Mutex::new(None);

#[cfg(target_os = "macos")]
thread_local! {
    // The non-activating card does not take the editor's keyboard focus.
    static CARD_ESCAPE_WATCH: std::cell::RefCell<Option<crate::platform::events::EscapeWatch>> =
        const { std::cell::RefCell::new(None) };
}

type Rect = crate::auto_check::underlines::Rect;

/// Snapshot of the native frame for this underline, in Accessibility points.
pub fn card_pointer_frame(word: Rect) -> Option<Rect> {
    let placed = (*crate::state::lock(&CARD_PLACEMENT))?;
    (placed.word == word).then_some(placed.frame)
}

/// The screen around `anchor` without its menu bar and Dock.
#[cfg(target_os = "macos")]
fn usable_screen(anchor: Rect) -> Option<Rect> {
    crate::auto_check::place::usable_area(anchor, &crate::platform::text_geometry::usable_screens())
}

#[cfg(not(target_os = "macos"))]
fn usable_screen(_anchor: Rect) -> Option<Rect> {
    None
}

#[cfg(target_os = "macos")]
fn window_frame(window: &tauri::WebviewWindow) -> Option<Rect> {
    objc2::MainThreadMarker::new()?;
    let ptr = window.ns_window().ok()?;
    // SAFETY: Tauri owns the live window and this runs on the main thread.
    let native = unsafe { &*ptr.cast::<objc2_app_kit::NSWindow>() };
    let actual = native.frame();
    Some(Rect {
        x: actual.origin.x,
        y: crate::platform::text_geometry::main_screen_height() - actual.origin.y - actual.size.height,
        width: actual.size.width,
        height: actual.size.height,
    })
}

#[cfg(not(target_os = "macos"))]
fn window_frame(window: &tauri::WebviewWindow) -> Option<Rect> {
    let scale = window.scale_factor().ok()?;
    let at = window.outer_position().ok()?.to_logical::<f64>(scale);
    let size = window.outer_size().ok()?.to_logical::<f64>(scale);
    Some(Rect { x: at.x, y: at.y, width: size.width, height: size.height })
}

#[cfg(target_os = "macos")]
fn set_window_frame(window: &tauri::WebviewWindow, frame: Rect) -> Option<Rect> {
    objc2::MainThreadMarker::new()?;
    let ptr = window.ns_window().ok()?;
    let height = crate::platform::text_geometry::main_screen_height();
    let rect = crate::auto_check::underlines::to_appkit(frame, height);
    let native = objc2_foundation::NSRect::new(
        objc2_foundation::NSPoint::new(rect.x, rect.y),
        objc2_foundation::NSSize::new(rect.width, rect.height),
    );
    // SAFETY: Tauri owns the live window and this runs on the main thread.
    unsafe { &*ptr.cast::<objc2_app_kit::NSWindow>() }.setFrame_display(native, true);
    window_frame(window)
}

#[cfg(not(target_os = "macos"))]
fn set_window_frame(window: &tauri::WebviewWindow, frame: Rect) -> Option<Rect> {
    window.set_size(LogicalSize::new(frame.width, frame.height)).ok()?;
    place_window_at_logical(window, frame.x, frame.y);
    Some(frame)
}

/// The card height for the content height the card page measured.
pub fn card_height(content: f64) -> f64 {
    if content.is_finite() { content.ceil().clamp(CARD_MIN_HEIGHT, CARD_MAX_HEIGHT) } else { CARD_MIN_HEIGHT }
}

/// The compact window height for the content height the panel page measured.
pub fn compact_height(content: f64) -> f64 {
    if content.is_finite() { content.ceil().clamp(PANEL_MIN_HEIGHT, PANEL_MAX_HEIGHT) } else { PANEL_MIN_HEIGHT }
}

/// Resizes the card window to its content, keeping the side it was shown on
/// and the edge that touches its word. Ignored while no card is placed.
pub fn fit_card(app: &AppHandle, content: f64) {
    let owner = app.clone();
    let _ = app.run_on_main_thread(move || fit_card_on_main(&owner, content));
}

fn fit_card_on_main(app: &AppHandle, content: f64) {
    let Some(window) = app.get_webview_window(CARD) else { return };
    let Some(current) = *crate::state::lock(&CARD_PLACEMENT) else { return };
    let height = card_height(content);
    let frame =
        crate::auto_check::place::card_frame_on_side(current.word, (CARD_WIDTH, height), current.side, current.screen);
    if height == current.frame.height {
        return;
    }
    if let Some(frame) = set_window_frame(&window, frame) {
        *crate::state::lock(&CARD_PLACEMENT) = Some(CardPlacement { frame, ..current });
    }
}

/// Resizes the compact window (or the full list it grew into) to its
/// content, at the compact width, and places it again off the caret line.
pub fn fit_compact(app: &AppHandle, content: f64) {
    let owner = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(mut placed) = *crate::state::lock(&COMPACT_PLACEMENT) else { return };
        placed.content_height = compact_height(content);
        update_compact_frame(&owner, placed);
    });
}

fn update_compact_frame(app: &AppHandle, mut placed: CompactPlacement) {
    use crate::auto_check::place::{compact_frame, floating_frame};
    let Some(window) = app.get_webview_window(PANEL) else { return };
    let Some(current) = window_frame(&window) else { return };
    if moved_by_person(Some((placed.frame.x, placed.frame.y)), Some((current.x, current.y))) {
        placed.dragged = Some(current);
    }
    let size = (COMPACT_WIDTH, placed.content_height);
    let frame = match placed.dragged {
        Some(anchor) => {
            let screen = panel_work_area(&window, anchor).unwrap_or(placed.screen);
            floating_frame((anchor.x, anchor.y), size, screen)
        }
        None => {
            let screen = usable_screen(placed.badge).unwrap_or(placed.screen);
            compact_frame(placed.badge, size, placed.caret, screen)
        }
    };
    if frame != current {
        let Some(actual) = set_window_frame(&window, frame) else { return };
        placed.frame = actual;
    } else {
        placed.frame = current;
    }
    let mut active = crate::state::lock(&COMPACT_PLACEMENT);
    if active.is_some() {
        *active = Some(placed);
    }
}

/// Shows the compact one-at-a-time window: the shared panel webview with a
/// narrow width, placed by `compact_frame` so it avoids the caret line.
pub fn show_compact(
    app: &AppHandle,
    view_json: &str,
    badge: (f64, f64, f64, f64),
    caret: (f64, f64, f64, f64),
    screen: (f64, f64, f64, f64),
) {
    #[cfg(target_os = "macos")]
    if !showing_is_allowed(app) {
        return;
    }
    use tauri::Emitter;
    let Some(window) = app.get_webview_window(PANEL) else { return };
    let rect =
        |t: (f64, f64, f64, f64)| crate::auto_check::underlines::Rect { x: t.0, y: t.1, width: t.2, height: t.3 };
    let (badge, caret, screen) = (native_badge(app).unwrap_or_else(|| rect(badge)), rect(caret), rect(screen));
    let screen = usable_screen(badge).unwrap_or(screen);
    let frame = crate::auto_check::place::compact_frame(badge, (COMPACT_WIDTH, PANEL_MIN_HEIGHT), caret, screen);
    let Some(frame) = set_window_frame(&window, frame) else { return };
    *crate::state::lock(&COMPACT_PLACEMENT) =
        Some(CompactPlacement { badge, caret, screen, content_height: PANEL_MIN_HEIGHT, frame, dragged: None });
    let _ = app.emit_to(PANEL, "compact-view", view_json.to_owned());
    show_floating_without_activation(app, PANEL);
}

/// The field of the open compact window moved: the window keeps its size and
/// goes to the badge again, unless the person has put it elsewhere.
#[cfg(target_os = "macos")]
pub fn move_compact(
    app: &AppHandle,
    badge: (f64, f64, f64, f64),
    caret: (f64, f64, f64, f64),
    screen: (f64, f64, f64, f64),
) {
    let Some(placed) = *crate::state::lock(&COMPACT_PLACEMENT) else { return };
    let rect =
        |t: (f64, f64, f64, f64)| crate::auto_check::underlines::Rect { x: t.0, y: t.1, width: t.2, height: t.3 };
    let (badge, caret, screen) = (native_badge(app).unwrap_or_else(|| rect(badge)), rect(caret), rect(screen));
    update_compact_frame(app, CompactPlacement { badge, caret, screen, ..placed });
}

fn native_badge(app: &AppHandle) -> Option<Rect> {
    let frame = window_frame(&app.get_webview_window(BADGE)?)?;
    let (x, y, width, height) = badge_dot_at(frame.x, frame.y);
    Some(Rect { x, y, width, height })
}

pub fn hide_card(app: &AppHandle, reason: impl Into<HideReason>) {
    *crate::state::lock(&CARD_PLACEMENT) = None;
    #[cfg(target_os = "macos")]
    CARD_ESCAPE_WATCH.with(|watch| drop(watch.borrow_mut().take()));
    if let Some(window) = app.get_webview_window(CARD) {
        log_window_hide(window.is_visible().unwrap_or(false), "card", reason);
        let _ = window.hide();
    }
}

/// Whether the badge window is grown for the gray badge hover label.
static BADGE_TIP_OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The badge window frame (left, top, width, height) when the hover label
/// opens or closes. The badge sits at a fixed inset from the window's right
/// edge (badge-shared.css), so the window grows to the LEFT and down: the
/// badge does not move under the pointer and the label stays over the field.
pub fn badge_tip_frame(left: f64, top: f64, show: bool) -> (f64, f64, f64, f64) {
    let grow = BADGE_TIP_SIZE.0 - BADGE_SIZE.0;
    if show {
        (left - grow, top, BADGE_TIP_SIZE.0, BADGE_TIP_SIZE.1)
    } else {
        (left + grow, top, BADGE_SIZE.0, BADGE_SIZE.1)
    }
}

/// Grows the badge window while the gray badge hover label shows and
/// shrinks it back when hidden, keeping the badge in place.
pub fn set_badge_tip(app: &AppHandle, show: bool) {
    use std::sync::atomic::Ordering;
    let Some(window) = app.get_webview_window(BADGE) else { return };
    if badge_drag_active(app) {
        return;
    }
    if BADGE_TIP_OPEN.swap(show, Ordering::SeqCst) == show {
        return;
    }
    let (Ok(scale), Ok(position)) = (window.scale_factor(), window.outer_position()) else { return };
    let (left, top, width, height) = badge_tip_frame(position.x as f64 / scale, position.y as f64 / scale, show);
    let _ = window.set_size(LogicalSize::new(width, height));
    let _ = window.set_position(Position::Logical(LogicalPosition::new(left, top)));
}

#[cfg(not(target_os = "macos"))]
fn place_window_at_logical(window: &tauri::WebviewWindow, x: f64, y: f64) {
    // Position is in logical pixels; Tauri converts using the monitor scale.
    let _ = window.set_position(Position::Logical(LogicalPosition::new(x, y)));
    make_non_activating(window);
}

/// Makes card/panel/badge non-activating so TextEdit stays frontmost.
///
/// A full NSPanel swap of a Tauri-created window is unsafe (Tauri owns the
/// NSWindow and its delegate chain), so the hook applies the panel-equivalent
/// subset from `platform::panel` on every show: the `NonactivatingPanel`
/// style-mask bit plus `hidesOnDeactivate = false`. The mask alone does not
/// synchronize activation prevention on an existing NSWindow. The floating
/// surfaces (badge, card, compact
/// panel) synchronize the prevention flag as true after the mask change; the
/// explicit hotkey/menu panel path actively synchronizes it as false (the
/// panel window is reused after compact) and then takes focus. It is
/// idempotent, so calling it lazily on each show also
/// covers windows created hidden at start-up.
#[cfg(target_os = "macos")]
fn make_non_activating(window: &tauri::WebviewWindow) {
    make_non_activating_with_prevention(window, true);
}

/// Focused variant for the explicit hotkey/menu panel path: applies the same
/// mask subset, then actively synchronizes the prevention flag as false so a
/// window reused after compact can become key, then the caller takes focus.
#[cfg(target_os = "macos")]
fn make_non_activating_for_focused_panel(window: &tauri::WebviewWindow) {
    make_non_activating_with_prevention(window, false);
}

#[cfg(target_os = "macos")]
fn make_non_activating_with_prevention(window: &tauri::WebviewWindow, sync_prevents: bool) {
    if let Ok(ptr) = window.ns_window() {
        if sync_prevents {
            crate::platform::panel::apply_to_ns_window(ptr);
        } else {
            crate::platform::panel::apply_for_focused_window(ptr);
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn make_non_activating(_window: &tauri::WebviewWindow) {}

/// The suggestion-surface native window numbers, recorded on the main thread
/// whenever a suggestion surface is ordered front (each window is created
/// once, so its number is stable). The badge and card need not take focus,
/// so the number is the exact identity of a surface press (matched against
/// the local mousedown's event window), never coordinates alone. Zero means
/// none recorded yet. Settings and dictation windows are never recorded.
static BADGE_WINDOW_NUMBER: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static CARD_WINDOW_NUMBER: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
static PANEL_WINDOW_NUMBER: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);

/// The badge native window number, when one was recorded. Metadata only.
/// Kept for the existing badge-press reader; new code should prefer
/// `is_suggestion_window_number`.
pub fn recorded_badge_window_number() -> Option<i64> {
    let number = BADGE_WINDOW_NUMBER.load(std::sync::atomic::Ordering::SeqCst);
    (number != 0).then_some(number)
}

/// Whether a native window number is exactly one of the recorded
/// suggestion-surface numbers (badge, card, compact panel). Zero never
/// matches. Settings and dictation are excluded. The explicit-check panel
/// shares the compact's native identity; its keyboard-focus policy remains
/// separate. No coordinates or focus state stand in for window identity.
pub fn is_suggestion_window_number(number: i64) -> bool {
    use std::sync::atomic::Ordering;
    matches_recorded_suggestion_number(
        number,
        &[
            BADGE_WINDOW_NUMBER.load(Ordering::SeqCst),
            CARD_WINDOW_NUMBER.load(Ordering::SeqCst),
            PANEL_WINDOW_NUMBER.load(Ordering::SeqCst),
        ],
    )
}

/// Pure matcher behind `is_suggestion_window_number`, unit-testable without
/// AppKit: matches only exact nonzero recorded numbers.
pub fn matches_recorded_suggestion_number(number: i64, recorded: &[i64]) -> bool {
    number != 0 && recorded.iter().any(|known| *known != 0 && *known == number)
}

/// Records a suggestion-surface native window number. Main thread only: the
/// caller owns dispatch (every `order_front_non_activating` call site is
/// main-thread). Only the exact known suggestion labels (badge, card, panel)
/// are recorded; settings, dictation and any unknown label are ignored.
#[cfg(target_os = "macos")]
fn record_window_number(label: &'static str, window: &tauri::WebviewWindow) {
    let slot = if label == BADGE {
        &BADGE_WINDOW_NUMBER
    } else if label == CARD {
        &CARD_WINDOW_NUMBER
    } else if label == PANEL {
        &PANEL_WINDOW_NUMBER
    } else {
        return;
    };
    if let Ok(ptr) = window.ns_window() {
        // SAFETY: main thread, live window, borrowed for the call only.
        let number: i64 = unsafe {
            let object: &objc2::runtime::AnyObject = &*ptr.cast::<objc2::runtime::AnyObject>();
            objc2::msg_send![object, windowNumber]
        };
        slot.store(number, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Shows a floating window (badge, card, compact panel, regular panel)
/// without activating gloss and without taking keyboard focus.
///
/// On macOS the non-activating configuration goes on first, then the native
/// window is ordered front with `orderFrontRegardless` instead of Tauri's
/// `window.show()`: Tao's show always calls `makeKeyAndOrderFront:`, which
/// makes the window key even for a window configured as non-activating.
/// Never calls `set_focus` or any `activate` API. AppKit calls run on the
/// main thread; off it the work is queued with `run_on_main_thread`.
/// Other platforms keep Tauri's `show()`.
pub fn show_floating_without_activation(app: &AppHandle, label: &'static str) {
    show_floating_without_activation_logged(app, label, None);
}

fn show_floating_without_activation_logged(
    app: &AppHandle,
    label: &'static str,
    diagnostics: Option<(WindowShow, Option<usize>)>,
) {
    let Some(window) = app.get_webview_window(label) else { return };
    #[cfg(target_os = "macos")]
    {
        use objc2::MainThreadMarker;
        if let Some(mtm) = MainThreadMarker::new() {
            order_front_non_activating(label, &window, mtm, diagnostics);
        } else if app
            .run_on_main_thread({
                let window = window.clone();
                move || {
                    if let Some(mtm) = MainThreadMarker::new() {
                        order_front_non_activating(label, &window, mtm, diagnostics);
                    }
                }
            })
            .is_err()
        {
            // Nothing to show on this platform after a failed dispatch.
        }
    }
    #[cfg(not(target_os = "macos"))]
    order_floating(
        || {},
        || {
            let was_visible = diagnostics.is_some() && window.is_visible().unwrap_or(false);
            let shown = window.show().is_ok();
            if let Some((show, fixes)) = diagnostics {
                log_window_show(was_visible, shown && window.is_visible().unwrap_or(false), label, show, fixes);
            }
        },
    );
}

/// The floating-show sequence: configure the window as non-activating
/// first, then order it front. Production wires the real steps at each
/// call site; tests record the call order, including repeated shows. The
/// seam takes exactly these two steps, so no focus, activation or
/// main-window step can ride along.
fn order_floating(configure: impl FnOnce(), order_front: impl FnOnce()) {
    configure();
    order_front();
}

/// Applies a badge's AppKit level in the same main-thread show turn before
/// ordering the window front. The setter must not run from the field reader.
fn order_badge_floating(set_level: impl FnOnce(), configure: impl FnOnce(), order_front: impl FnOnce()) {
    set_level();
    order_floating(configure, order_front);
}

/// Applies the non-activating configuration, then orders the native window
/// front without making it key. Main thread only: the caller owns dispatch.
/// The native window number is recorded for exact press identity.
#[cfg(target_os = "macos")]
fn order_front_non_activating(
    label: &'static str,
    window: &tauri::WebviewWindow,
    mtm: objc2::MainThreadMarker,
    diagnostics: Option<(WindowShow, Option<usize>)>,
) {
    if !browser_allows_window_order(window, label) {
        return;
    }
    record_window_number(label, window);
    if label == BADGE {
        order_badge_floating(
            move || {
                if let Ok(ptr) = window.ns_window() {
                    crate::platform::window_list::set_field_surface_level(ptr, mtm);
                }
            },
            || make_non_activating(window),
            || order_ns_window_front(window, label, diagnostics),
        );
    } else {
        order_floating(|| make_non_activating(window), || order_ns_window_front(window, label, diagnostics));
    }
}

/// A queued AppKit show may run after the extension claimed the browser.
/// Check the process again on the main thread without reading AX attributes.
#[cfg(target_os = "macos")]
fn browser_allows_window_order(window: &tauri::WebviewWindow, label: &str) -> bool {
    if !matches!(label, BADGE | CARD | PANEL) {
        return true;
    }
    let Some(state) = window.try_state::<crate::state::AppState>() else { return false };
    if label == PANEL && crate::check::panel_source_owned(&state) {
        return false;
    }
    let automatic = label != PANEL || crate::state::lock(&COMPACT_PLACEMENT).is_some();
    !automatic
        || (!state.platform.focused_app().is_some_and(|app| state.platform.writing_app_owned(app))
            && !crate::auto_check::runtime::last_field_app_owned(state.platform.as_ref()))
}

/// Orders one Tauri window's native window front without making it key.
/// Main thread only.
#[cfg(target_os = "macos")]
fn order_ns_window_front(window: &tauri::WebviewWindow, label: &str, diagnostics: Option<(WindowShow, Option<usize>)>) {
    if let Ok(ptr) = window.ns_window() {
        // SAFETY: the pointer comes from Tauri's `ns_window()` for a live
        // window on the main thread; it is only borrowed for the duration of
        // this call and never retained or released.
        let ns_window: &objc2_app_kit::NSWindow = unsafe { &*ptr.cast::<objc2_app_kit::NSWindow>() };
        let was_visible = diagnostics.is_some() && ns_window.isVisible();
        ns_window.orderFrontRegardless();
        if label == BADGE && ns_window.isVisible() {
            crate::auto_check::runtime::badge_on_screen();
        }
        if let Some((show, fixes)) = diagnostics {
            log_window_show(was_visible, ns_window.isVisible(), label, show, fixes);
        }
    }
}

/// The badge window and its round badge, as badge placement sees them.
pub const BADGE_GEOMETRY: BadgeGeometry = BadgeGeometry { window: BADGE_SIZE, dot: BADGE_DOT, gap: BADGE_GAP };
/// A drag that saw no release for this long is over: the badge window
/// goes back to its normal size at the next placement.
const BADGE_DRAG_STALE: std::time::Duration = std::time::Duration::from_secs(30);

/// One rectangle as the badge page receives it (points, top-left origin).
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
pub struct BadgeFrame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl From<Rect> for BadgeFrame {
    fn from(rect: Rect) -> Self {
        Self { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    }
}

/// One anchor point as the badge page draws it during a drag.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct BadgeAnchorView {
    pub spot: &'static str,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// What the badge page needs to draw a drag: the frame the badge window
/// covers while dragged, the badge's place before the drag, the anchor
/// points and the snap distance (all in points, top-left origin).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BadgeDragLayout {
    pub area: BadgeFrame,
    pub home: BadgeFrame,
    pub anchors: Vec<BadgeAnchorView>,
    pub snap_radius: f64,
}

/// The badge while it is dragged: where it was, its anchors, the key its
/// place is saved under and, once released, where it lands.
struct BadgeDrag {
    home: Rect,
    anchors: Vec<badge_anchor::Anchor>,
    key: Option<String>,
    landing: Option<Rect>,
    started: std::time::Instant,
}

static BADGE_DRAG: std::sync::Mutex<Option<BadgeDrag>> = std::sync::Mutex::new(None);

#[cfg(target_os = "macos")]
thread_local! {
    // Main thread only: the Escape watch of the running drag.
    static ESCAPE_WATCH: std::cell::RefCell<Option<crate::platform::events::EscapeWatch>> =
        const { std::cell::RefCell::new(None) };
}

/// Pure: the drag layout for one scene and the badge's current place, or
/// None when the scene offers no anchor to drag to.
pub fn badge_drag_layout(scene: &Scene, home: Rect) -> Option<(BadgeDragLayout, Vec<badge_anchor::Anchor>)> {
    let anchors = badge_anchor::anchors(scene, BADGE_DOT);
    if anchors.is_empty() {
        return None;
    }
    let area = badge_anchor::drag_area(scene, &anchors, home);
    let layout = BadgeDragLayout {
        area: area.into(),
        home: home.into(),
        anchors: anchors
            .iter()
            .map(|anchor| BadgeAnchorView {
                spot: anchor.spot.name(),
                x: anchor.dot.x,
                y: anchor.dot.y,
                width: anchor.dot.width,
                height: anchor.dot.height,
            })
            .collect(),
        snap_radius: badge_anchor::SNAP_RADIUS,
    };
    Some((layout, anchors))
}

/// Pure: where a released badge lands and the spot to save. A release far
/// from every anchor, or a cancelled drag (`released` is None), goes back
/// home and saves nothing.
pub fn badge_drag_landing(
    anchors: &[badge_anchor::Anchor],
    home: Rect,
    released: Option<(f64, f64)>,
) -> (Rect, Option<Spot>) {
    match released.and_then(|point| badge_anchor::snap(anchors, point, badge_anchor::SNAP_RADIUS)) {
        Some(anchor) => (anchor.dot, Some(anchor.spot)),
        None => (home, None),
    }
}

/// Whether a drag is running. A drag without a release for
/// `BADGE_DRAG_STALE` is ended here, so a lost release never leaves the
/// badge window large.
fn badge_drag_active(app: &AppHandle) -> bool {
    let stale = {
        let mut drag = crate::state::lock(&BADGE_DRAG);
        match drag.as_ref() {
            None => return false,
            Some(running) if running.started.elapsed() <= BADGE_DRAG_STALE => return true,
            Some(_) => drag.take().is_some(),
        }
    };
    if stale {
        log::info!("[gloss] badge: drag ended reason=stale");
        end_badge_drag_watch(app);
        tell_badge_drag_reset(app);
    }
    false
}

/// Tells the badge page that Rust ended the drag: it drops the dots and
/// goes back to the normal badge layout.
fn tell_badge_drag_reset(app: &AppHandle) {
    use tauri::Emitter;
    let _ = app.emit_to(BADGE, "badge-drag-reset", ());
}

/// What the badge is placed against right now, and the key its dragged
/// place is saved under. None when no field is known or no screen holds it.
#[cfg(target_os = "macos")]
fn badge_scene(app: &AppHandle) -> Option<(Scene, Option<String>)> {
    let (x, y, width, height) = crate::auto_check::runtime::badge_frame()?;
    let around = crate::auto_check::runtime::badge_surroundings();
    let monitor = app.monitor_from_point(x, y).ok().flatten()?;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let screen = Rect {
        x: area.position.x as f64 / scale,
        y: area.position.y as f64 / scale,
        width: area.size.width as f64 / scale,
        height: area.size.height as f64 / scale,
    };
    let field = Rect { x, y, width, height };
    Some((Scene { field, window: around.window, text: around.text, screen }, around.key))
}

#[cfg(not(target_os = "macos"))]
fn badge_scene(_app: &AppHandle) -> Option<(Scene, Option<String>)> {
    None
}

/// The place key of the app in front, when it is the program the menu
/// shows (a key left from another app never resets this one).
fn front_place_key(app: &AppHandle) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let (name, key) = crate::auto_check::runtime::front_place_key()?;
        let state = app.try_state::<crate::state::AppState>()?;
        let front = crate::state::lock(&state.current_program).clone()?;
        (front.trim() == name.trim()).then_some(key)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        None
    }
}

/// Saves (or with None forgets) the badge place of one key. True when the
/// saved places hold the wish afterwards.
fn save_badge_place(app: &AppHandle, key: &str, spot: Option<Spot>) -> bool {
    let Some(state) = app.try_state::<crate::state::AppState>() else { return false };
    let mut stored = state.settings();
    if !stored.set_badge_place(key, spot) {
        return stored.badge_place(key) == spot;
    }
    if state.store.save(&stored).is_err() {
        log::warn!("[gloss] badge: place could not be saved");
        return false;
    }
    *crate::state::lock(&state.settings) = stored;
    crate::tray::refresh(app);
    true
}

/// Whether the app in front has a badge place the learner chose by dragging.
pub fn badge_place_saved(app: &AppHandle) -> bool {
    let Some(key) = front_place_key(app) else { return false };
    app.try_state::<crate::state::AppState>().is_some_and(|state| state.settings().badge_place(&key).is_some())
}

/// Forgets the dragged badge place of the app in front (menu bar "Reset
/// badge position"): its badge goes back to the default place.
pub fn reset_badge_place(app: &AppHandle) {
    let Some(key) = front_place_key(app) else { return };
    if !save_badge_place(app, &key, None) {
        return;
    }
    log::info!("[gloss] badge: place reset");
    if let Some(window) = app.get_webview_window(BADGE)
        && window.is_visible().unwrap_or(false)
        && !badge_drag_active(app)
    {
        place_badge(app, &window);
    }
}

/// The learner started dragging the badge: the badge window grows over the
/// field's window so the page can draw the anchor dots and move the badge
/// under the pointer. None when there is nothing to drag to; the page then
/// leaves the badge where it is.
pub fn begin_badge_drag(app: &AppHandle) -> Option<BadgeDragLayout> {
    let window = app.get_webview_window(BADGE)?;
    if !window.is_visible().unwrap_or(false) {
        return None;
    }
    let tip_open = BADGE_TIP_OPEN.load(std::sync::atomic::Ordering::SeqCst);
    let (scene, key) = badge_scene(app)?;
    // Home is where the badge sits now: the place `place_badge` gives it,
    // or, when that cannot be worked out, the window's own position.
    let saved = app
        .try_state::<crate::state::AppState>()
        .and_then(|state| key.as_deref().and_then(|key| state.settings().badge_place(key)));
    let home = match badge_anchor::placed_dot(&scene, saved, BADGE_GEOMETRY) {
        Some(home) => home,
        None => {
            let scale = window.scale_factor().ok()?;
            let position = window.outer_position().ok()?;
            let grown = if tip_open { BADGE_TIP_SIZE.0 - BADGE_SIZE.0 } else { 0.0 };
            BADGE_GEOMETRY.dot_in_window(position.x as f64 / scale + grown, position.y as f64 / scale)
        }
    };
    let (layout, anchors) = badge_drag_layout(&scene, home)?;
    // The grey badge's hover label goes away for the drag.
    BADGE_TIP_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
    let area = Rect { x: layout.area.x, y: layout.area.y, width: layout.area.width, height: layout.area.height };
    let replaced = crate::state::lock(&BADGE_DRAG)
        .replace(BadgeDrag { home, anchors, key, landing: None, started: std::time::Instant::now() })
        .is_some();
    if !replaced {
        watch_badge_drag_escape(app);
        #[cfg(target_os = "macos")]
        crate::auto_check::runtime::badge_drag_changed(true);
    }
    set_badge_frame(app, &window, area);
    log::info!("[gloss] badge: drag started anchors={}", layout.anchors.len());
    Some(layout)
}

/// The learner released the dragged badge with its centre at (`x`, `y`)
/// (or pressed Escape: `cancel`). Returns where the badge lands so the page
/// can move it there; a snapped place is saved for the app in front.
pub fn release_badge_drag(app: &AppHandle, x: f64, y: f64, cancel: bool) -> Option<BadgeFrame> {
    let (landing, spot, key) = {
        let mut drag = crate::state::lock(&BADGE_DRAG);
        let running = drag.as_mut()?;
        let released = (!cancel).then_some((x, y));
        let (landing, spot) = badge_drag_landing(&running.anchors, running.home, released);
        running.landing = Some(landing);
        (landing, spot, running.key.clone())
    };
    match (spot, key) {
        (Some(spot), Some(key)) => {
            let saved = save_badge_place(app, &key, Some(spot));
            log::info!("[gloss] badge: drag snapped spot={} saved={saved}", spot.name());
        }
        (Some(spot), None) => log::info!("[gloss] badge: drag snapped spot={} saved=false", spot.name()),
        (None, _) if cancel => log::info!("[gloss] badge: drag cancelled"),
        (None, _) => log::info!("[gloss] badge: drag returned"),
    }
    Some(landing.into())
}

/// The page finished the snap movement: the badge window goes back to its
/// normal size around the landed badge.
pub fn finish_badge_drag(app: &AppHandle) {
    let Some(ended) = crate::state::lock(&BADGE_DRAG).take() else { return };
    end_badge_drag_watch(app);
    let Some(window) = app.get_webview_window(BADGE) else { return };
    let landed = ended.landing.unwrap_or(ended.home);
    set_badge_frame(app, &window, BADGE_GEOMETRY.window_for_dot(landed));
    make_non_activating(&window);
}

/// Ends a running drag without a landing (the badge was hidden): the Escape
/// watch stops and the reader no longer keeps the badge for the drag.
fn abandon_badge_drag(app: &AppHandle) {
    if crate::state::lock(&BADGE_DRAG).take().is_some() {
        log::info!("[gloss] badge: drag ended reason=hidden");
        end_badge_drag_watch(app);
        tell_badge_drag_reset(app);
    }
}

fn end_badge_drag_watch(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        crate::auto_check::runtime::badge_drag_changed(false);
        run_badge_main(app, |_| ESCAPE_WATCH.with(|slot| drop(slot.borrow_mut().take())));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Escape during a drag sends the badge back where it was. The badge window
/// never takes the keyboard, so the key is watched while the drag runs.
fn watch_badge_drag_escape(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    run_badge_main(app, |owner| {
        let emitter = owner.clone();
        let watch = crate::platform::events::watch_escape(move || {
            use tauri::Emitter;
            let _ = emitter.emit_to(BADGE, "badge-drag-cancel", ());
        });
        ESCAPE_WATCH.with(|slot| *slot.borrow_mut() = Some(watch));
    });
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// Runs `work` on the main thread: now when already there, queued otherwise.
#[cfg(target_os = "macos")]
fn run_badge_main(app: &AppHandle, work: impl FnOnce(&AppHandle) + Send + 'static) {
    if objc2::MainThreadMarker::new().is_some() {
        work(app);
    } else {
        let owner = app.clone();
        let _ = app.run_on_main_thread(move || work(&owner));
    }
}

/// Moves and resizes the badge window in one step (`frame` in points,
/// top-left origin), so it never shows a half-moved frame.
#[cfg(target_os = "macos")]
fn set_badge_frame(app: &AppHandle, window: &tauri::WebviewWindow, frame: Rect) {
    let window = window.clone();
    run_badge_main(app, move |_| {
        let Ok(ptr) = window.ns_window() else { return };
        let main_height = crate::platform::text_geometry::main_screen_height();
        let rect = objc2_foundation::NSRect::new(
            objc2_foundation::NSPoint::new(frame.x, main_height - frame.y - frame.height),
            objc2_foundation::NSSize::new(frame.width, frame.height),
        );
        // SAFETY: main thread, live window from Tauri, borrowed for the call.
        let ns_window: &objc2_app_kit::NSWindow = unsafe { &*ptr.cast::<objc2_app_kit::NSWindow>() };
        ns_window.setFrame_display(rect, true);
    });
}

#[cfg(not(target_os = "macos"))]
fn set_badge_frame(_app: &AppHandle, window: &tauri::WebviewWindow, frame: Rect) {
    let _ = window.set_size(LogicalSize::new(frame.width, frame.height));
    let _ = window.set_position(Position::Logical(LogicalPosition::new(frame.x, frame.y)));
}

/// Shows the badge with the number of fixes at the bottom-right corner of
/// the visible part of the field.
pub(crate) fn show_badge(app: &AppHandle, fixes: usize, show: WindowShow) {
    #[cfg(target_os = "macos")]
    if !showing_is_allowed(app) {
        return;
    }
    let Some(window) = app.get_webview_window(BADGE) else { return };
    if !place_badge(app, &window) {
        log::info!("[gloss] window-show-refused surface=badge reason=placement-unavailable");
        hide_badge_with(app, "placement-unavailable");
        return;
    }
    show_floating_without_activation_logged(app, BADGE, Some((show, Some(fixes))));
}

/// Brings a badge that is on screen to where its field is now.
#[cfg(target_os = "macos")]
pub(crate) fn move_badge(app: &AppHandle) {
    let Some(window) = app.get_webview_window(BADGE) else { return };
    if window.is_visible().unwrap_or(false) && !place_badge(app, &window) {
        hide_badge_with(app, "placement-unavailable");
    }
}

/// Shows the gray badge of a field whose text gloss cannot read; it says
/// `No text available` on hover and does nothing else.
#[cfg(target_os = "macos")]
pub(crate) fn show_unavailable_badge(app: &AppHandle, show: WindowShow) {
    if !showing_is_allowed(app) {
        return;
    }
    use tauri::Emitter;
    let Some(window) = app.get_webview_window(BADGE) else { return };
    if !place_badge(app, &window) {
        log::info!("[gloss] window-show-refused surface=badge reason=placement-unavailable");
        hide_badge_with(app, "placement-unavailable");
        return;
    }
    let _ = app.emit_to(BADGE, "badge-unavailable", ());
    show_floating_without_activation_logged(app, BADGE, Some((show, None)));
}

fn place_badge(app: &AppHandle, window: &tauri::WebviewWindow) -> bool {
    // A badge being dragged keeps the drag's frame until the release.
    if badge_drag_active(app) {
        return true;
    }
    let Some((scene, key)) = badge_scene(app) else { return false };
    // A dragged badge keeps the place the learner chose in this app.
    let saved = app
        .try_state::<crate::state::AppState>()
        .and_then(|state| key.as_deref().and_then(|key| state.settings().badge_place(key)));
    let Some(dot) = badge_anchor::placed_dot(&scene, saved, BADGE_GEOMETRY) else { return false };
    // A re-placed badge starts without the hover label.
    BADGE_TIP_OPEN.store(false, std::sync::atomic::Ordering::SeqCst);
    set_badge_frame(app, window, BADGE_GEOMETRY.window_for_dot(dot));
    make_non_activating(window);
    true
}

fn position_near_pointer(app: &AppHandle) -> Option<PhysicalPosition<i32>> {
    let window = app.get_webview_window(PANEL)?;
    let pointer = app.cursor_position().ok()?;
    let monitor = app.monitor_from_point(pointer.x, pointer.y).ok().flatten()?;
    let size = window.outer_size().ok()?;
    let area = monitor.work_area();
    let gap = POINTER_GAP * monitor.scale_factor();
    let (left, top) = (area.position.x as f64, area.position.y as f64);
    let (right, bottom) = (left + area.size.width as f64, top + area.size.height as f64);
    let (width, height) = (size.width as f64, size.height as f64);

    // Below and to the right of the pointer, flipped when that would not fit.
    let mut x = pointer.x + gap;
    if x + width > right {
        x = pointer.x - gap - width;
    }
    let mut y = pointer.y + gap;
    if y + height > bottom {
        y = pointer.y - gap - height;
    }
    let x = x.clamp(left, (right - width).max(left));
    let y = y.clamp(top, (bottom - height).max(top));
    Some(PhysicalPosition::new(x.round() as i32, y.round() as i32))
}

#[cfg(test)]
mod first_run_tests {
    #[test]
    fn the_steps_stand_at_the_right_edge_and_never_leave_the_screen() {
        assert_eq!(super::aside_width(1280.0), 360.0);
        assert_eq!(super::aside_width(1470.0), 453.0);
        assert_eq!(super::aside_width(1920.0), 480.0);
        assert_eq!(super::right_edge(0, 1440, 480, 16.0), 944);
        assert_eq!(super::right_edge(-1920, 1920, 960, 32.0), -992);
        assert_eq!(super::right_edge(100, 400, 480, 16.0), 100);
    }
}

#[cfg(test)]
mod dictation_island_tests {
    use super::{
        ISLAND_WINDOW_HEIGHT, ISLAND_WINDOW_WIDTH, PillRect, island_frame, island_logical_size, island_position,
        pointer_on_pill,
    };

    #[test]
    fn island_is_centered_above_the_dock_and_clamped_on_small_work_areas() {
        assert_eq!(island_position((100, 50), (1200, 800), (420, 40), 2.0, 12.0), (490, 786));
        assert_eq!(island_position((10, 20), (200, 100), (420, 40), 1.0, 12.0), (10, 68));
    }

    #[test]
    fn island_window_resizes_to_the_available_work_area_then_restores_its_normal_size() {
        assert_eq!(island_logical_size((160, 100), 1.0), (160.0, 100.0));
        assert_eq!(island_logical_size((1600, 1000), 2.0), (440.0, 152.0));
    }

    #[test]
    fn island_window_holds_the_largest_pill_with_a_clear_shadow_margin() {
        // The largest pill is 420 x 133 points (PILL in island-state.ts),
        // drawn 8 points above the window's bottom edge.
        let (largest_width, largest_height, bottom_gap) = (420.0, 133.0, 8.0);
        let side_margin = (ISLAND_WINDOW_WIDTH - largest_width) / 2.0;
        let top_margin = ISLAND_WINDOW_HEIGHT - largest_height - bottom_gap;
        assert!(side_margin >= 8.0, "side margin {side_margin}");
        assert!(top_margin >= 8.0, "top margin {top_margin}");
        assert!(bottom_gap >= 8.0);
    }

    #[test]
    fn island_frame_depends_only_on_the_monitor_never_on_the_words() {
        // A Retina work area of 1512 x 944 points below a 38-point menu bar.
        let work = ((0, 76), (3024, 1888));
        let first = island_frame(work.0, work.1, 2.0);
        assert_eq!(first.logical_size, (440.0, 152.0));
        // Bottom-centre: centred horizontally, 4 points above the work area's bottom.
        assert_eq!(first.position, ((3024 - 880) / 2, 76 + 1888 - 304 - 8));
        // Every later placement of the same take lands on the same frame.
        for _ in 0..40 {
            assert_eq!(island_frame(work.0, work.1, 2.0), first);
        }
    }

    fn pill(width: f64, height: f64) -> PillRect {
        PillRect { x: (440.0 - width) / 2.0, y: 152.0 - 8.0 - height, width, height }
    }

    #[test]
    fn pointer_hits_only_the_visible_pill_on_a_retina_display() {
        // Window at (1072, 1612) physical pixels on a 2x display: 536 x 806 points.
        let origin = (1072, 1612);
        let rest = pill(180.0, 40.0);
        // The pill spans x 130..310 and y 104..144 in window points.
        let at = |x: f64, y: f64| ((536.0 + x) * 2.0, (806.0 + y) * 2.0);
        assert!(pointer_on_pill(at(220.0, 124.0), 2.0, origin, 2.0, rest));
        assert!(pointer_on_pill(at(131.0, 105.0), 2.0, origin, 2.0, rest));
        // Inside the window but outside the small pill: clicks pass through.
        assert!(!pointer_on_pill(at(20.0, 20.0), 2.0, origin, 2.0, rest));
        assert!(!pointer_on_pill(at(100.0, 124.0), 2.0, origin, 2.0, rest));
        assert!(!pointer_on_pill(at(220.0, 60.0), 2.0, origin, 2.0, rest));
        // The grown pill covers more of the same window.
        assert!(pointer_on_pill(at(220.0, 60.0), 2.0, origin, 2.0, pill(420.0, 134.0)));
    }

    #[test]
    fn pointer_check_converts_each_display_scale_on_its_own() {
        // A 1x window while the main display is 2x (macOS scales the cursor
        // by the main display): the same point in both spaces.
        let origin = (2000, 300);
        let point = ((2000.0 + 220.0) * 2.0, (300.0 + 124.0) * 2.0);
        assert!(pointer_on_pill(point, 2.0, origin, 1.0, pill(180.0, 40.0)));
        assert!(!pointer_on_pill(point, 1.0, origin, 1.0, pill(180.0, 40.0)));
    }

    #[test]
    fn only_a_pill_inside_the_window_is_accepted() {
        assert!(pill(180.0, 40.0).checked().is_some());
        assert!(pill(420.0, 134.0).checked().is_some());
        assert!(PillRect { x: -1.0, y: 0.0, width: 10.0, height: 10.0 }.checked().is_none());
        assert!(PillRect { x: 0.0, y: 0.0, width: 900.0, height: 10.0 }.checked().is_none());
        assert!(PillRect { x: 0.0, y: 0.0, width: f64::NAN, height: 10.0 }.checked().is_none());
        assert!(PillRect { x: 0.0, y: 0.0, width: 0.0, height: 10.0 }.checked().is_none());
    }
}

#[cfg(test)]
mod card_tests {
    #[test]
    fn a_dragged_compact_window_stays_where_the_person_put_it() {
        use super::moved_by_person;
        assert!(moved_by_person(Some((100.0, 80.0)), Some((160.0, 80.0))));
        assert!(!moved_by_person(Some((100.0, 80.0)), Some((101.0, 80.5))), "rounding is not a drag");
        assert!(!moved_by_person(None, Some((160.0, 80.0))), "nothing was placed yet");
        assert!(!moved_by_person(Some((100.0, 80.0)), None));
    }

    use super::{
        BADGE_DOT, BADGE_SIZE, BADGE_TIP_SIZE, CARD_MAX_HEIGHT, CARD_MIN_HEIGHT, CARD_WIDTH, PANEL_MAX_HEIGHT,
        PANEL_MIN_HEIGHT, badge_dot_at, badge_drag_landing, badge_drag_layout, badge_tip_frame, card_height,
        compact_height,
    };
    use crate::auto_check::badge_anchor::{SNAP_RADIUS, Scene, Spot};
    use crate::auto_check::underlines::Rect;

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    /// A multi-line field in a window on a laptop screen.
    fn scene() -> Scene {
        Scene {
            field: rect(400.0, 500.0, 500.0, 160.0),
            window: Some(rect(100.0, 80.0, 1100.0, 760.0)),
            text: None,
            screen: rect(0.0, 25.0, 1440.0, 875.0),
        }
    }

    #[test]
    fn card_window_stays_small() {
        const { assert!(CARD_WIDTH <= 340.0) }
        const { assert!(CARD_MIN_HEIGHT >= 80.0 && CARD_MAX_HEIGHT <= 400.0) }
    }

    #[test]
    fn a_drag_sends_the_page_every_anchor_inside_the_frame_it_covers() {
        let home = rect(904.0, 632.0, 28.0, 28.0);
        let (layout, anchors) = badge_drag_layout(&scene(), home).expect("anchors to drag to");
        assert_eq!(layout.anchors.len(), 12);
        assert_eq!(anchors.len(), 12);
        assert_eq!(layout.snap_radius, SNAP_RADIUS);
        assert_eq!(layout.home, home.into());
        let area = layout.area;
        for anchor in &layout.anchors {
            assert!(anchor.x >= area.x && anchor.y >= area.y, "{anchor:?}");
            assert!(anchor.x + anchor.width <= area.x + area.width, "{anchor:?}");
            assert!(anchor.y + anchor.height <= area.y + area.height, "{anchor:?}");
        }
        // The page reads camelCase names and the stable spot names.
        let sent = serde_json::to_value(&layout).unwrap();
        assert_eq!(sent["snapRadius"], serde_json::json!(SNAP_RADIUS));
        assert_eq!(sent["anchors"][0]["spot"], "field-right");
        assert_eq!(sent["area"]["width"], serde_json::json!(1100.0));
        // A field too small to measure offers nothing to drag to.
        let unusable = Scene { field: rect(f64::NAN, 0.0, 10.0, 10.0), ..scene() };
        assert!(badge_drag_layout(&unusable, home).is_none());
    }

    #[test]
    fn a_release_near_an_anchor_lands_there_and_a_far_or_cancelled_one_goes_home() {
        let home = rect(904.0, 632.0, 28.0, 28.0);
        let (_, anchors) = badge_drag_layout(&scene(), home).unwrap();
        let corner = anchors.iter().find(|anchor| anchor.spot == Spot::WindowBottomRight).unwrap();
        let (x, y) = corner.center();
        assert_eq!(
            badge_drag_landing(&anchors, home, Some((x - 10.0, y + 6.0))),
            (corner.dot, Some(Spot::WindowBottomRight))
        );
        assert_eq!(badge_drag_landing(&anchors, home, Some((650.0, 300.0))), (home, None), "far from every anchor");
        assert_eq!(badge_drag_landing(&anchors, home, None), (home, None), "Escape");
    }

    #[test]
    fn card_and_compact_heights_follow_their_content_within_bounds() {
        assert_eq!(card_height(151.2), 152.0);
        assert_eq!(card_height(10.0), CARD_MIN_HEIGHT);
        assert_eq!(card_height(5_000.0), CARD_MAX_HEIGHT);
        assert_eq!(card_height(f64::NAN), CARD_MIN_HEIGHT);
        assert_eq!(compact_height(230.4), 231.0);
        assert_eq!(compact_height(f64::INFINITY), PANEL_MIN_HEIGHT);
        assert_eq!(compact_height(9_000.0), PANEL_MAX_HEIGHT);
    }

    #[test]
    fn the_compact_window_anchors_on_the_round_badge_not_the_window() {
        assert_eq!(badge_dot_at(800.0, 500.0), (818.0, 506.0, BADGE_DOT, BADGE_DOT));
        assert!(BADGE_DOT <= BADGE_SIZE.0 && BADGE_DOT <= BADGE_SIZE.1, "the badge fits its window");
    }

    #[test]
    fn the_hover_label_grows_the_badge_window_left_without_moving_the_badge() {
        let (left, top, width, height) = badge_tip_frame(800.0, 500.0, true);
        assert_eq!((width, height), BADGE_TIP_SIZE);
        assert_eq!(left + width, 800.0 + BADGE_SIZE.0, "the right edge stays on the field corner");
        assert_eq!(top, 500.0);
        assert_eq!(
            badge_tip_frame(left, top, false),
            (800.0, 500.0, BADGE_SIZE.0, BADGE_SIZE.1),
            "closing restores it"
        );
    }

    #[test]
    fn badge_tip_window_fits_the_hover_label() {
        assert!(BADGE_TIP_SIZE.0 >= BADGE_SIZE.0);
        assert!(BADGE_TIP_SIZE.1 >= BADGE_SIZE.1);
        assert!(BADGE_TIP_SIZE.0 >= 120.0);
    }
}

#[cfg(test)]
mod suggestion_identity_tests {
    use super::matches_recorded_suggestion_number;

    #[test]
    fn matcher_accepts_only_exact_nonzero_recorded_numbers() {
        assert!(matches_recorded_suggestion_number(42, &[42, 7, 9]));
        assert!(matches_recorded_suggestion_number(7, &[42, 7, 9]));
        assert!(matches_recorded_suggestion_number(9, &[42, 7, 9]));
        assert!(!matches_recorded_suggestion_number(0, &[42, 7, 9]));
        assert!(!matches_recorded_suggestion_number(42, &[0, 7, 9]));
        assert!(!matches_recorded_suggestion_number(43, &[42, 7, 9]));
        assert!(!matches_recorded_suggestion_number(42, &[]));
        assert!(!matches_recorded_suggestion_number(0, &[0, 0, 0]));
    }
}

#[cfg(test)]
mod link_tests {
    use super::settings_page_from_url;

    #[test]
    fn links_name_the_ai_pages_only() {
        assert_eq!(settings_page_from_url("gloss://settings/providers"), Some("providers"));
        assert_eq!(settings_page_from_url("gloss://settings/providers/"), Some("providers"));
        assert_eq!(
            settings_page_from_url("gloss://settings/models-dictation-fallback"),
            Some("models-dictation-fallback")
        );
        assert_eq!(settings_page_from_url("gloss://settings/models-writing"), Some("models-writing"));
        assert_eq!(settings_page_from_url("gloss://settings/models-writing-fallback"), Some("models-writing-fallback"));
        assert_eq!(
            settings_page_from_url("gloss://settings/models-practice-fallback"),
            Some("models-practice-fallback")
        );
        assert_eq!(settings_page_from_url("gloss://settings/usage"), Some("usage"));
        assert_eq!(settings_page_from_url("gloss://settings/general"), Some("general"));
        assert_eq!(settings_page_from_url("gloss://settings/general/"), Some("general"));
        assert_eq!(settings_page_from_url("gloss://other/providers"), None);
        assert_eq!(settings_page_from_url("https://settings/providers"), None);
        assert_eq!(settings_page_from_url("not a url"), None);
    }
}

#[cfg(test)]
mod presence_tests {
    use super::{PRESENCE_HOST, bind_presence_listener, presence_response, serve_presence};

    const EXTENSION: &str = "chrome-extension://eopbffapghhildghekakcmpejicjnfib";

    fn ask(method: &str, path: &str, host: &str, headers: &[(&str, &str)]) -> String {
        let mut request = format!("{method} {path} HTTP/1.1\r\nHost: {host}\r\n");
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("Connection: close\r\n\r\n");
        String::from_utf8(presence_response(Some(request.as_bytes()), host)).expect("text response")
    }

    fn body(response: &str) -> serde_json::Value {
        serde_json::from_str(response.split_once("\r\n\r\n").expect("body").1).expect("JSON")
    }

    #[test]
    fn root_presence_check_still_answers_the_extension() {
        let response = ask("GET", "/", PRESENCE_HOST, &[("Origin", "moz-extension://abc")]);
        assert!(response.starts_with("HTTP/1.1 200 OK"));
        assert!(response.ends_with("gloss"));
        assert!(ask("GET", "/browser-link", PRESENCE_HOST, &[]).starts_with("HTTP/1.1 200 OK"));
    }

    /// The answer an extension from before the link gets has the form it
    /// expects, points back here and opens nothing.
    #[test]
    fn an_older_extension_is_told_to_update_and_gets_no_access() {
        let asked =
            ask("POST", "/connection", PRESENCE_HOST, &[("Origin", EXTENSION), ("X-Gloss-Extension-Client", "gloss")]);
        assert!(asked.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(
            body(&asked),
            serde_json::json!({ "origin": "http://127.0.0.1:47931", "sessionToken": "update-the-gloss-extension" })
        );
        let meta = ask("GET", "/api/meta", PRESENCE_HOST, &[]);
        assert_eq!(body(&meta)["api"], 1_000_000);
        for path in ["/api/me", "/api/proofread", "/api/expressions"] {
            assert!(ask("POST", path, PRESENCE_HOST, &[]).starts_with("HTTP/1.1 426 "), "{path}");
        }
    }

    #[test]
    fn nobody_else_gets_a_connection_answer() {
        for headers in [
            &[][..],
            &[("Origin", EXTENSION)][..],
            &[("X-Gloss-Extension-Client", "gloss")][..],
            &[("Origin", "https://evil.example"), ("X-Gloss-Extension-Client", "gloss")][..],
        ] {
            let response = ask("POST", "/connection", PRESENCE_HOST, headers);
            assert!(response.starts_with("HTTP/1.1 403 Forbidden"), "{headers:?}");
            assert!(!response.contains("Access-Control-Allow-Origin"));
        }
        assert!(ask("OPTIONS", "/connection", PRESENCE_HOST, &[]).starts_with("HTTP/1.1 403 Forbidden"));
    }

    #[test]
    fn a_wrong_host_or_a_proxy_is_refused() {
        let elsewhere = b"GET / HTTP/1.1\r\nHost: evil.example\r\n\r\n";
        assert!(presence_response(Some(elsewhere), PRESENCE_HOST).starts_with(b"HTTP/1.1 403 Forbidden"));
        let forwarded = ask("GET", "/", PRESENCE_HOST, &[("X-Forwarded-Host", "evil.example")]);
        assert!(forwarded.starts_with("HTTP/1.1 403 Forbidden"));
    }

    #[test]
    fn a_request_on_the_socket_is_answered() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback");
        let mut client = std::net::TcpStream::connect(listener.local_addr().expect("address")).expect("connect");
        client.write_all(format!("GET / HTTP/1.1\r\nHost: {PRESENCE_HOST}\r\n\r\n").as_bytes()).expect("send");
        let (server, _) = listener.accept().expect("accept");
        serve_presence(server, PRESENCE_HOST);
        let mut response = String::new();
        client.read_to_string(&mut response).expect("answer");
        assert!(response.ends_with("gloss"), "{response}");
    }

    #[test]
    fn a_taken_port_gives_a_line_for_the_log() {
        let taken = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind loopback");
        let port = taken.local_addr().expect("address").port();
        let problem = bind_presence_listener(port).expect_err("the port is taken");
        assert!(problem.contains(&format!("127.0.0.1:{port}")), "{problem}");
        assert!(problem.contains("in use"), "{problem}");
    }
}

#[cfg(test)]
mod floating_capability_tests {
    use tauri::Manager;
    /// The card window's event listener goes through the real Tauri IPC
    /// dispatch with the real generated ACL (`generate_context!` embeds
    /// `capabilities/card.json`). The card label is covered, so
    /// `plugin:event|listen` for `card-view` succeeds; a label outside every
    /// capability is rejected. Native mock only: no window is ever shown.
    /// `test = true` keeps the real generated ACL and config but skips the
    /// second `embed_info_plist!`, which would duplicate the symbol the
    /// crate's main `generate_context!()` in `lib.rs` already emits.
    fn listen_response(label: &str) -> Result<tauri::ipc::InvokeResponseBody, serde_json::Value> {
        let app = tauri::test::mock_builder().build(tauri::generate_context!(test = true)).unwrap();
        let webview = app
            .get_webview_window(label)
            .unwrap_or_else(|| tauri::WebviewWindowBuilder::new(&app, label, Default::default()).build().unwrap());
        // The generated local ACL matches desktop origins: `tauri://localhost`
        // on macOS, `http://tauri.localhost` elsewhere.
        #[cfg(target_os = "macos")]
        let url = "tauri://localhost";
        #[cfg(not(target_os = "macos"))]
        let url = "http://tauri.localhost";
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: "plugin:event|listen".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(
                    serde_json::json!({ "event": "card-view", "target": { "kind": "Any" }, "handler": 0 }),
                ),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
    }

    #[test]
    fn card_window_may_listen_for_its_view_event() {
        assert!(listen_response("card").is_ok(), "the card window lost its event-listener capability");
    }

    #[test]
    fn uncovered_window_labels_cannot_listen() {
        assert!(listen_response("intruder").is_err(), "an uncovered label must not pass the event ACL");
    }
}

/// Every window against every command, through the real Tauri IPC dispatch and
/// the access lists the build generated. No command runs: the mock app has no
/// handler, so an allowed call ends in "not found" and a refused one is
/// stopped earlier, by the access list.
#[cfg(test)]
mod window_permission_tests {
    use std::collections::BTreeSet;
    use tauri::Manager;

    include!("../app_commands.rs");

    const CAPABILITIES: [(&str, &str); 6] = [
        ("first-run", include_str!("../capabilities/first-run.json")),
        ("settings", include_str!("../capabilities/settings.json")),
        ("panel", include_str!("../capabilities/panel.json")),
        ("card", include_str!("../capabilities/card.json")),
        ("badge", include_str!("../capabilities/badge.json")),
        ("dictation", include_str!("../capabilities/dictation.json")),
    ];

    /// Keys, learning data and preferences: the settings window's alone.
    const SETTINGS_ONLY: [&str; 23] = [
        "set_check_for_updates",
        "ai_settings_request",
        "open_key_page",
        "forget_texts",
        "export_learning_journal",
        "choose_app",
        "choose_learning_journal",
        "choose_model_folder",
        "import_learning_journal",
        "get_overview",
        "refresh_account",
        "save_shortcuts",
        "save_dictation_settings",
        "set_dictation_enabled",
        "save_disabled_programs",
        "set_check_as_you_type",
        "suspend_shortcuts",
        "resume_shortcuts",
        "proofread_auto_check",
        "warm_writing_model",
        "complete_auto_check",
        "report_local_check",
        "copy_practice_signin_link",
    ];

    fn mock_app() -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder().build(tauri::generate_context!(test = true)).unwrap()
    }

    fn passes(app: &tauri::App<tauri::test::MockRuntime>, label: &str, command: &str) -> bool {
        let webview = app
            .get_webview_window(label)
            .unwrap_or_else(|| tauri::WebviewWindowBuilder::new(app, label, Default::default()).build().unwrap());
        #[cfg(target_os = "macos")]
        let url = "tauri://localhost";
        #[cfg(not(target_os = "macos"))]
        let url = "http://tauri.localhost";
        let error = tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: command.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: url.parse().unwrap(),
                body: tauri::ipc::InvokeBody::default(),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
        .expect_err("no command is registered in this app");
        let message = error.as_str().expect("Tauri refuses with a sentence").to_owned();
        if message.contains("not allowed") {
            return false;
        }
        assert_eq!(message, format!("Command {command} not found"));
        true
    }

    #[test]
    fn keys_data_and_preferences_are_refused_outside_the_settings_window() {
        let app = mock_app();
        for command in SETTINGS_ONLY {
            assert!(APP_COMMANDS.contains(&command), "{command} is not a command any more");
            assert!(passes(&app, "settings", command), "the settings window lost {command}");
            for label in ["panel", "card", "badge", "dictation", "first-run", "intruder"] {
                assert!(!passes(&app, label, command), "the {label} window may call {command}");
            }
        }
    }

    #[test]
    fn every_window_passes_only_the_commands_on_its_own_list() {
        let app = mock_app();
        for (label, capability) in CAPABILITIES {
            let capability: serde_json::Value = serde_json::from_str(capability).unwrap();
            let listed: BTreeSet<String> = capability["permissions"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|permission| permission.as_str()?.strip_prefix("allow-"))
                .map(|name| name.replace('-', "_"))
                .collect();
            let passed: BTreeSet<String> = APP_COMMANDS
                .iter()
                .filter(|command| passes(&app, label, command))
                .map(|command| command.to_string())
                .collect();
            assert_eq!(passed, listed, "the {label} window");
        }
        assert!(!passes(&app, "settings", "a_command_nobody_declared"));
    }
}

#[cfg(test)]
mod floating_sequence_tests {
    use super::{order_badge_floating, order_floating};
    use std::cell::{Cell, RefCell};

    /// Records the seam's steps the way production wires them: configure
    /// first, then order front. `RefCell` because both step closures share
    /// the log within one show.
    fn record_twice() -> Vec<&'static str> {
        let effects: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        // First badge click and the repeat: every show configures before it
        // orders, so the non-activating state never lags one show behind.
        for _ in 0..2 {
            order_floating(|| effects.borrow_mut().push("configure"), || effects.borrow_mut().push("order"));
        }
        effects.into_inner()
    }

    #[test]
    fn first_and_repeated_shows_configure_before_ordering() {
        assert_eq!(record_twice(), ["configure", "order", "configure", "order"]);
    }

    #[test]
    fn repeated_shows_reapply_configuration_instead_of_skipping_it() {
        // The old wiring configured the window after (or independently of)
        // the show, so the first show went out activating. Every show must
        // carry its own configure step, not just the first one.
        let configures = Cell::new(0);
        let orders = Cell::new(0);
        for _ in 0..3 {
            order_floating(|| configures.set(configures.get() + 1), || orders.set(orders.get() + 1));
        }
        assert_eq!((configures.get(), orders.get()), (3, 3));
    }

    #[test]
    fn badge_level_is_applied_before_each_order_front() {
        let effects: RefCell<Vec<&'static str>> = RefCell::new(Vec::new());
        for _ in 0..2 {
            order_badge_floating(
                || effects.borrow_mut().push("level"),
                || effects.borrow_mut().push("configure"),
                || effects.borrow_mut().push("order"),
            );
        }
        assert_eq!(effects.into_inner(), ["level", "configure", "order", "level", "configure", "order"]);
    }
}

#[cfg(test)]
mod practice_browser_tests {
    use super::{CLIPBOARD_UNAVAILABLE, copy_signin_url, copy_signin_url_with_board};
    use crate::platform::{ClipItem, ClipSnapshot, Clipboard, PlatformError};
    use std::sync::Mutex;

    struct FakeClipboard {
        writable: bool,
        written: Mutex<Vec<(String, bool)>>,
    }

    impl Clipboard for FakeClipboard {
        fn snapshot(&mut self) -> ClipSnapshot {
            Vec::<ClipItem>::new()
        }
        fn restore(&mut self, _snapshot: ClipSnapshot) {}
        fn clear(&mut self) {}
        fn read_text(&mut self) -> Option<String> {
            None
        }
        fn write_text(&mut self, text: &str, transient: bool) -> bool {
            self.written.lock().unwrap().push((text.to_string(), transient));
            self.writable
        }
        fn change_count(&mut self) -> Option<i64> {
            None
        }
    }

    #[test]
    fn copied_link_is_written_transiently_with_the_exact_url() {
        let mut board = FakeClipboard { writable: true, written: Mutex::new(Vec::new()) };
        assert_eq!(copy_signin_url(&mut board, "local://practice?code=x"), Ok(()));
        assert_eq!(board.written.into_inner().unwrap(), [("local://practice?code=x".to_string(), true)]);
    }

    #[test]
    fn clipboard_write_failure_is_a_visible_error() {
        let mut board = FakeClipboard { writable: false, written: Mutex::new(Vec::new()) };
        assert_eq!(copy_signin_url(&mut board, "local://practice"), Err(CLIPBOARD_UNAVAILABLE.to_string()));
    }

    #[test]
    fn unavailable_clipboard_is_a_visible_error() {
        let result = copy_signin_url_with_board(Err(PlatformError::Clipboard), "local://practice");
        assert_eq!(result, Err(CLIPBOARD_UNAVAILABLE.to_string()));
    }
}
