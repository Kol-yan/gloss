//! Window-server metadata used to verify the field-overlay stacking rule.
//!
//! Records contain only an owner process, a window level and screen bounds.
//! Titles and window contents are intentionally outside this model.

use objc2_app_kit::{NSNormalWindowLevel, NSWindow, NSWindowLevel};

#[cfg(test)]
use crate::auto_check::underlines::{Rect, intersect};

/// The level used by the badge and the underline overlay.
pub const FIELD_SURFACE_LEVEL: NSWindowLevel = NSNormalWindowLevel;

/// The metadata retained from one on-screen window-list record.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WindowMetadata {
    pub owner_pid: i32,
    pub level: i32,
    pub bounds: Rect,
}

/// Whether a foreign window above normal intersects any part of the surface.
#[cfg(test)]
pub fn overlaps_foreign_floating_window(windows: &[WindowMetadata], surface_owner_pid: i32, targets: &[Rect]) -> bool {
    windows.iter().any(|window| {
        window.owner_pid != surface_owner_pid
            && window.level > NSNormalWindowLevel as i32
            && targets.iter().any(|target| intersect(window.bounds, *target).is_some())
    })
}

/// Whether every overlapping foreign floating window is above the surface.
#[cfg(test)]
pub fn is_below_overlapping_floating_windows(
    windows: &[WindowMetadata],
    surface_owner_pid: i32,
    targets: &[Rect],
    surface_level: i32,
) -> bool {
    windows.iter().all(|window| {
        window.owner_pid == surface_owner_pid
            || window.level <= NSNormalWindowLevel as i32
            || !targets.iter().any(|target| intersect(window.bounds, *target).is_some())
            || surface_level < window.level
    })
}

/// Applies the shared field-surface level to a live AppKit window.
/// The marker proves this call runs on the main thread; the pointer is
/// borrowed only for the setter call.
pub fn set_field_surface_level(ns_window: *mut std::ffi::c_void, _mtm: objc2::MainThreadMarker) {
    if ns_window.is_null() {
        return;
    }
    // SAFETY: Tauri supplies a live NSWindow on the main thread; the pointer
    // is borrowed for the duration of this call and never retained.
    let window: &NSWindow = unsafe { &*ns_window.cast::<NSWindow>() };
    window.setLevel(FIELD_SURFACE_LEVEL);
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_app_kit::NSNormalWindowLevel;

    fn recorded(name: &str) -> Vec<WindowMetadata> {
        let data = match name {
            "overlapping-floating" => include_str!("../../tests/fixtures/window-list/overlapping-floating.json"),
            "overlapping-normal" => include_str!("../../tests/fixtures/window-list/overlapping-normal.json"),
            "floating-away" => include_str!("../../tests/fixtures/window-list/floating-away.json"),
            "own-floating" => include_str!("../../tests/fixtures/window-list/own-floating.json"),
            _ => panic!("unknown window-list fixture"),
        };
        let value: serde_json::Value = serde_json::from_str(data).expect("recorded list parses");
        value["windows"]
            .as_array()
            .expect("window records")
            .iter()
            .map(|window| {
                let bounds = &window["bounds"];
                WindowMetadata {
                    owner_pid: window["owner_pid"].as_i64().expect("owner pid") as i32,
                    level: window["level"].as_i64().expect("level") as i32,
                    bounds: Rect {
                        x: bounds["x"].as_f64().expect("x"),
                        y: bounds["y"].as_f64().expect("y"),
                        width: bounds["width"].as_f64().expect("width"),
                        height: bounds["height"].as_f64().expect("height"),
                    },
                }
            })
            .collect()
    }

    #[test]
    fn overlapping_foreign_floats_stay_above_badges_and_underline_lines() {
        let windows = recorded("overlapping-floating");
        let badge = Rect { x: 300.0, y: 200.0, width: 28.0, height: 28.0 };
        let underline = Rect { x: 300.0, y: 230.0, width: 24.0, height: 2.0 };
        assert!(overlaps_foreign_floating_window(&windows, 100, &[badge]));
        assert!(overlaps_foreign_floating_window(&windows, 100, &[underline]));
        assert!(is_below_overlapping_floating_windows(&windows, 100, &[badge, underline], FIELD_SURFACE_LEVEL as i32,));
        assert!(is_below_overlapping_floating_windows(&windows, 100, &[badge, underline], NSNormalWindowLevel as i32,));
    }

    #[test]
    fn normal_windows_and_nonoverlapping_floats_do_not_trigger_the_rule() {
        let normal = recorded("overlapping-normal");
        let away = recorded("floating-away");
        let badge = Rect { x: 300.0, y: 200.0, width: 28.0, height: 28.0 };
        assert!(!overlaps_foreign_floating_window(&normal, 100, &[badge]));
        assert!(!overlaps_foreign_floating_window(&away, 100, &[badge]));
        assert!(is_below_overlapping_floating_windows(&normal, 100, &[badge], FIELD_SURFACE_LEVEL as i32));
        assert!(is_below_overlapping_floating_windows(&away, 100, &[badge], FIELD_SURFACE_LEVEL as i32));
    }

    #[test]
    fn a_dragged_badge_window_and_its_dots_stay_below_foreign_floating_windows() {
        use crate::auto_check::badge_anchor::{Scene, anchors, drag_area};
        // The recorded chat field (tests/fixtures/badge-place/chat-multiline.json):
        // while dragged, the badge window grows over the field's whole window
        // and keeps the field-surface level, so a floating window of another
        // app on top of it stays on top.
        let rect = |x: f64, y: f64, width: f64, height: f64| Rect { x, y, width, height };
        let scene = Scene {
            field: rect(406.0, 708.0, 700.0, 128.0),
            window: Some(rect(156.0, 60.0, 1200.0, 860.0)),
            text: None,
            screen: rect(0.0, 37.0, 1512.0, 945.0),
        };
        let found = anchors(&scene, 28.0);
        let area = drag_area(&scene, &found, rect(1110.0, 808.0, 28.0, 28.0));
        let mut targets = vec![area];
        targets.extend(found.iter().map(|anchor| anchor.dot));
        let windows = recorded("overlapping-floating");
        assert!(overlaps_foreign_floating_window(&windows, 100, &[area]));
        assert!(is_below_overlapping_floating_windows(&windows, 100, &targets, FIELD_SURFACE_LEVEL as i32));
        assert!(!overlaps_foreign_floating_window(&recorded("own-floating"), 100, &targets));
    }

    #[test]
    fn gloss_owned_windows_are_excluded_from_recorded_overlaps() {
        let windows = recorded("own-floating");
        let badge = Rect { x: 300.0, y: 200.0, width: 28.0, height: 28.0 };
        assert!(!overlaps_foreign_floating_window(&windows, 100, &[badge]));
        assert!(is_below_overlapping_floating_windows(&windows, 100, &[badge], FIELD_SURFACE_LEVEL as i32));
    }
}
