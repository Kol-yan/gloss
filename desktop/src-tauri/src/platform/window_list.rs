//! The stacking rule of the badge and the underlines, and the window-server
//! metadata that verifies it.
//!
//! Records contain only a window number, an owner process, a window level and
//! screen bounds.
//! Titles and window contents are intentionally outside this model.

use std::ffi::c_void;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use objc2_app_kit::{NSNormalWindowLevel, NSWindow, NSWindowLevel};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    CGRectMakeWithDictionaryRepresentation, CGWindowListCopyWindowInfo, CGWindowListOption, kCGWindowBounds,
    kCGWindowLayer, kCGWindowNumber, kCGWindowOwnerPID,
};

use crate::auto_check::underlines::Rect;
#[cfg(test)]
use crate::auto_check::underlines::intersect;

/// The level used by the badge and the underline overlay: one above ordinary
/// windows and below floating ones (level 3). On the ordinary level a click
/// into the checked app raises its window over both, while they still count as
/// visible. They are drawn only while that app is in front.
pub const FIELD_SURFACE_LEVEL: NSWindowLevel = NSNormalWindowLevel + 1;

/// The metadata retained from one on-screen window-list record.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WindowMetadata {
    pub number: i64,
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

/// The field surfaces of gloss (`own_pid`) that a window of the checked app
/// covers completely, as (surface number, level of the window over it).
/// `windows` is in the window server's order, front to back.
pub fn covered_surfaces(windows: &[WindowMetadata], own_pid: i32, source_pid: i32) -> Vec<(i64, i32)> {
    let covers = |outer: Rect, inner: Rect| {
        outer.x <= inner.x
            && outer.y <= inner.y
            && outer.x + outer.width >= inner.x + inner.width
            && outer.y + outer.height >= inner.y + inner.height
    };
    windows
        .iter()
        .enumerate()
        .filter(|(_, surface)| surface.owner_pid == own_pid && surface.level == FIELD_SURFACE_LEVEL as i32)
        .filter_map(|(index, surface)| {
            let cover = windows[..index]
                .iter()
                .find(|window| window.owner_pid == source_pid && covers(window.bounds, surface.bounds))?;
            Some((surface.number, cover.level))
        })
        .collect()
}

/// The windows on screen now, front to back. Needs no permission: titles are
/// the only protected part of these records and are never asked for.
fn on_screen_windows() -> Vec<WindowMetadata> {
    let options = CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
    let Some(list) = CGWindowListCopyWindowInfo(options, 0) else { return Vec::new() };
    (0..list.count())
        .filter_map(|index| {
            // SAFETY: the list holds dictionaries and outlives this closure.
            let record = unsafe { list.value_at_index(index).cast::<CFDictionary>().as_ref() }?;
            // SAFETY: the keys are constants of the window server.
            unsafe {
                Some(WindowMetadata {
                    number: number_of(record, kCGWindowNumber)?,
                    owner_pid: number_of(record, kCGWindowOwnerPID)? as i32,
                    level: number_of(record, kCGWindowLayer)? as i32,
                    bounds: bounds_of(record)?,
                })
            }
        })
        .collect()
}

/// One value of a window record, retained while it is read.
fn value_of(record: &CFDictionary, key: &CFString) -> Option<CFRetained<CFType>> {
    // SAFETY: a lookup by a live string key; the value belongs to the record.
    let value = unsafe { record.value((key as *const CFString).cast::<c_void>()) };
    // SAFETY: every value of a window record is a CoreFoundation object.
    let value = unsafe { value.cast::<CFType>().as_ref() }?;
    Some(value.into())
}

fn number_of(record: &CFDictionary, key: &CFString) -> Option<i64> {
    value_of(record, key)?.downcast::<CFNumber>().ok()?.as_i64()
}

fn bounds_of(record: &CFDictionary) -> Option<Rect> {
    // SAFETY: a constant of the window server.
    let bounds = value_of(record, unsafe { kCGWindowBounds })?.downcast::<CFDictionary>().ok()?;
    let mut rect = CGRect { origin: CGPoint { x: 0.0, y: 0.0 }, size: CGSize { width: 0.0, height: 0.0 } };
    // SAFETY: the dictionary is a rectangle record and `rect` is writable.
    unsafe { CGRectMakeWithDictionaryRepresentation(Some(&bounds), &mut rect) }.then_some(Rect {
        x: rect.origin.x,
        y: rect.origin.y,
        width: rect.size.width,
        height: rect.size.height,
    })
}

/// How often the drawn surfaces are compared with the window list.
const COVERED_CHECK: Duration = Duration::from_secs(1);

#[derive(Default)]
struct CoveredLog {
    checked_at: Option<Instant>,
    covered: Vec<(i64, i32)>,
}

impl CoveredLog {
    fn due(&mut self, now: Instant) -> bool {
        if self.checked_at.is_some_and(|at| now.saturating_duration_since(at) < COVERED_CHECK) {
            return false;
        }
        self.checked_at = Some(now);
        true
    }

    /// The surfaces that became covered since the last look.
    fn changed(&mut self, covered: Vec<(i64, i32)>) -> Vec<(i64, i32)> {
        let fresh = covered.iter().copied().filter(|item| !self.covered.contains(item)).collect();
        self.covered = covered;
        fresh
    }
}

static COVERED_LOG: Mutex<CoveredLog> = Mutex::new(CoveredLog { checked_at: None, covered: Vec::new() });

/// Logs a badge or underline window that is on screen but hidden behind a
/// window of the checked app. AppKit calls such a window visible, so nothing
/// else in the log would show it. One line per change, at most once a second.
pub fn log_covered_surfaces(source_pid: i32) {
    let mut log = COVERED_LOG.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if !log.due(Instant::now()) {
        return;
    }
    let covered = covered_surfaces(&on_screen_windows(), std::process::id() as i32, source_pid);
    for (number, level) in log.changed(covered) {
        let badge = crate::windows::recorded_badge_window_number() == Some(number);
        let surface = if badge { "badge" } else { "overlay" };
        log::warn!("[gloss] window-covered surface={surface} by=checked-app level={level}");
    }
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
                    number: window["number"].as_i64().unwrap_or_default(),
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

    /// The levels of one click into the checked app: its window goes to the
    /// front of its own level. The window server sorts by level first.
    #[test]
    fn a_click_into_the_checked_app_never_covers_the_field_surfaces() {
        let text = Rect { x: 100.0, y: 100.0, width: 800.0, height: 600.0 };
        let badge = Rect { x: 830.0, y: 640.0, width: 64.0, height: 40.0 };
        let lines = Rect { x: 120.0, y: 140.0, width: 700.0, height: 400.0 };
        let after_click = |surface_level: i32| {
            let mut windows = vec![
                WindowMetadata { number: 1, owner_pid: 200, level: 0, bounds: text },
                WindowMetadata { number: 2, owner_pid: 100, level: surface_level, bounds: badge },
                WindowMetadata { number: 3, owner_pid: 100, level: surface_level, bounds: lines },
            ];
            windows.sort_by_key(|window| std::cmp::Reverse(window.level));
            windows
        };
        assert!(covered_surfaces(&after_click(FIELD_SURFACE_LEVEL as i32), 100, 200).is_empty());
        let front = after_click(FIELD_SURFACE_LEVEL as i32)[0];
        assert_eq!(front.owner_pid, 100, "the surfaces stay in front of the clicked window");
    }

    #[test]
    fn the_field_surfaces_sit_between_ordinary_and_floating_windows() {
        use objc2_app_kit::NSFloatingWindowLevel;
        assert!(FIELD_SURFACE_LEVEL > NSNormalWindowLevel);
        assert!(FIELD_SURFACE_LEVEL < NSFloatingWindowLevel);
    }

    #[test]
    fn only_a_window_of_the_checked_app_in_front_counts_as_covering() {
        let level = FIELD_SURFACE_LEVEL as i32;
        let area = Rect { x: 0.0, y: 0.0, width: 500.0, height: 500.0 };
        let small = Rect { x: 10.0, y: 10.0, width: 64.0, height: 40.0 };
        let window = |number, owner_pid, level, bounds| WindowMetadata { number, owner_pid, level, bounds };
        let badge = window(9, 100, level, small);
        assert_eq!(covered_surfaces(&[window(1, 200, 3, area), badge], 100, 200), [(9, 3)]);
        assert!(covered_surfaces(&[badge, window(1, 200, 0, area)], 100, 200).is_empty(), "behind it");
        assert!(covered_surfaces(&[window(1, 300, 3, area), badge], 100, 200).is_empty(), "another app");
        let beside = Rect { x: 40.0, ..area };
        assert!(covered_surfaces(&[window(1, 200, 3, beside), badge], 100, 200).is_empty(), "only a part");
    }

    #[test]
    fn a_covered_surface_is_logged_once_per_change() {
        let mut log = CoveredLog::default();
        assert_eq!(log.changed(vec![(9, 0)]), [(9, 0)]);
        assert!(log.changed(vec![(9, 0)]).is_empty());
        assert!(log.changed(Vec::new()).is_empty());
        assert_eq!(log.changed(vec![(9, 0)]), [(9, 0)]);
        let now = Instant::now();
        assert!(log.due(now) && !log.due(now + COVERED_CHECK / 2) && log.due(now + COVERED_CHECK));
    }

    /// The native read works without a permission and asks for no title.
    #[test]
    fn the_window_list_reads_without_a_permission() {
        for window in on_screen_windows() {
            assert!(window.number > 0 && window.owner_pid > 0);
        }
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
