//! The settings window and the floating panel. Both are declared in
//! `tauri.conf.json`, created hidden at start-up and reused.

use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition};

const SETTINGS: &str = "settings";
const PANEL: &str = "panel";
const BADGE: &str = "badge";
// The badge sits just inside the field's bottom-right corner.
const BADGE_GAP: f64 = 6.0;
// Distance between the pointer and the panel's corner.
const POINTER_GAP: f64 = 14.0;
const PANEL_WIDTH: f64 = 440.0;
const PANEL_MIN_HEIGHT: f64 = 150.0;
const PANEL_MAX_HEIGHT: f64 = 560.0;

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
        "usage" => Some("usage"),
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

/// The port the extension asks on this Mac to find out the app is installed.
pub const PRESENCE_PORT: u16 = 47931;

/// Answers `GET http://127.0.0.1:47931/` with "gloss" so the browser
/// extension knows the app is here. Local only; it reveals nothing else.
pub fn start_presence_listener() {
    use std::io::{Read, Write};
    let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", PRESENCE_PORT)) else { return };
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let mut buffer = [0u8; 512];
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(500)));
            let _ = stream.read(&mut buffer);
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Type: text/plain\r\nContent-Length: 5\r\nConnection: close\r\n\r\ngloss",
            );
        }
    });
}

pub fn show_settings(app: &AppHandle) {
    let Some(window) = app.get_webview_window(SETTINGS) else { return };
    // A menu-bar app's windows cannot take keyboard focus from another app
    // while it stays an accessory, so the settings window brings the app
    // forward like a normal window does.
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

pub fn panel_visible(app: &AppHandle) -> bool {
    app.get_webview_window(PANEL).and_then(|window| window.is_visible().ok()).unwrap_or(false)
}

/// Shows the panel next to the pointer, kept inside the screen's usable area.
/// An already visible panel stays where it is.
pub fn show_panel(app: &AppHandle) {
    let Some(window) = app.get_webview_window(PANEL) else { return };
    if !window.is_visible().unwrap_or(false)
        && let Some(position) = position_near_pointer(app)
    {
        let _ = window.set_position(position);
    }
    let _ = window.show();
    let _ = window.set_focus();
}

/// Resizes the panel to the height its content needs (in logical pixels) and
/// keeps it on screen.
pub fn fit_panel(app: &AppHandle, height: f64) {
    let Some(window) = app.get_webview_window(PANEL) else { return };
    let height = height.clamp(PANEL_MIN_HEIGHT, PANEL_MAX_HEIGHT);
    if window.set_size(LogicalSize::new(PANEL_WIDTH, height)).is_err() {
        return;
    }
    let (Ok(position), Ok(size), Ok(Some(monitor))) =
        (window.outer_position(), window.outer_size(), window.current_monitor())
    else {
        return;
    };
    let area = monitor.work_area();
    let bottom = area.position.y + area.size.height as i32;
    if position.y + size.height as i32 > bottom {
        let y = (bottom - size.height as i32).max(area.position.y);
        let _ = window.set_position(PhysicalPosition::new(position.x, y));
    }
}

/// Shows the dictation island on the source field's monitor. Pointer position
/// is consulted only when the recording has no captured target geometry.
pub fn show_dictation_island(app: &AppHandle, anchor: Option<&crate::island::IslandAnchor>) {
    let Some(window) = app.get_webview_window("dictation") else { return };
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
        let scale = monitor.scale_factor();
        let (logical_width, logical_height) = island_logical_size((area.size.width, area.size.height), scale);
        let _ = window.set_size(LogicalSize::new(logical_width, logical_height));
        let size = window.outer_size().unwrap_or(tauri::PhysicalSize::new(420, 190));
        let (x, y) = island_position(
            (area.position.x, area.position.y),
            (area.size.width, area.size.height),
            (size.width, size.height),
            scale,
            12.0,
        );
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    // `focus: false` and `focusable: false` in tauri.conf keep this show from
    // activating gloss or moving focus away from the source application.
    let _ = window.show();
}

fn island_logical_size(work_size: (u32, u32), scale: f64) -> (f64, f64) {
    let scale = scale.max(0.1);
    ((f64::from(work_size.0) / scale).min(420.0).max(1.0), (f64::from(work_size.1) / scale).min(190.0).max(1.0))
}

pub fn hide_dictation_island(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("dictation") {
        let _ = window.hide();
    }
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

/// The settings window was closed: back to the menu bar, no Dock icon.
pub fn settings_closed(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

pub fn hide_panel(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(PANEL) {
        let _ = window.hide();
    }
}

pub fn hide_badge(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(BADGE) {
        let _ = window.hide();
    }
}

/// Shows the badge at the bottom-right corner of the field at
/// `(x, y, width, height)` in global points. The window never takes focus.
pub fn show_badge(app: &AppHandle, fixes: usize) {
    let Some(window) = app.get_webview_window(BADGE) else { return };
    let _ = fixes;
    if let Some(field) = crate::auto_check::runtime::last_field() {
        log::info!("[gloss] as-you-type: badge at frame {:?}", field.frame);
    }
    if let Some(field) = crate::auto_check::runtime::last_field()
        && let Some((x, y, width, height)) = field.frame
        && let Some(monitor) = app.monitor_from_point(x, y).ok().flatten()
    {
        let scale = monitor.scale_factor();
        let size = window.outer_size().unwrap_or(tauri::PhysicalSize::new(64, 40));
        // Cocoa's origin is bottom-left; the window server's is top-left.
        let left = (x + width - size.width as f64 / scale) * scale;
        let top = (y + height - size.height as f64 / scale - BADGE_GAP) * scale;
        let area = monitor.work_area();
        let left = left.max(area.position.x as f64);
        let top = top.max(area.position.y as f64);
        let _ = window.set_position(PhysicalPosition::new(left.round() as i32, top.round() as i32));
    }
    let _ = window.show();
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
mod dictation_island_tests {
    use super::{island_logical_size, island_position};

    #[test]
    fn island_is_centered_above_the_dock_and_clamped_on_small_work_areas() {
        assert_eq!(island_position((100, 50), (1200, 800), (420, 190), 2.0, 12.0), (490, 636));
        assert_eq!(island_position((10, 20), (200, 100), (420, 190), 1.0, 12.0), (10, 20));
    }

    #[test]
    fn island_window_resizes_to_the_available_work_area_then_restores_its_normal_size() {
        assert_eq!(island_logical_size((200, 100), 1.0), (200.0, 100.0));
        assert_eq!(island_logical_size((1600, 1000), 2.0), (420.0, 190.0));
    }
}

#[cfg(test)]
mod link_tests {
    use super::settings_page_from_url;

    #[test]
    fn links_name_the_ai_pages_only() {
        assert_eq!(settings_page_from_url("gloss://settings/providers"), Some("providers"));
        assert_eq!(settings_page_from_url("gloss://settings/providers/"), Some("providers"));
        assert_eq!(settings_page_from_url("gloss://settings/usage"), Some("usage"));
        assert_eq!(settings_page_from_url("gloss://settings/general"), None);
        assert_eq!(settings_page_from_url("gloss://other/providers"), None);
        assert_eq!(settings_page_from_url("https://settings/providers"), None);
        assert_eq!(settings_page_from_url("not a url"), None);
    }
}
