//! The gloss log and crash reporting.
//!
//! Two promises live here:
//! - a panic is written to the log once, with the thread name and the source
//!   place, and never with the panic message (a slicing panic quotes the text
//!   the person was writing);
//! - the log keeps at least a day of normal use, in a handful of rotated files
//!   of bounded size.
//!
//! The release profile unwinds (see `Cargo.toml`), so a panic on a background
//! thread ends that thread or, where the thread wraps its work in [`guarded`],
//! only the event being handled.

use std::collections::HashMap;
use std::panic::{self, AssertUnwindSafe};
use std::sync::{Mutex, Once};

use tauri_plugin_log::RotationStrategy;

use crate::state::lock;

/// Size at which the active log file is archived.
pub const LOG_FILE_BYTES: u128 = 1_000_000;
/// Files kept on disk: the active one plus the archived ones.
pub const LOG_FILES_KEPT: usize = 5;
/// Generous upper bound of one log line, used to size the log.
pub const LOG_LINE_BYTES: u128 = 160;
/// Busy upper bound of lines per hour: normal use writes up to three lines
/// when the person switches app or field (about every twenty seconds in the
/// busiest case); typing writes none.
pub const LOG_LINES_PER_HOUR: u128 = 600;

/// The log plugin with gloss's size and rotation: old files are archived with
/// a date, and only the oldest is dropped once [`LOG_FILES_KEPT`] is reached.
pub fn plugin_builder() -> tauri_plugin_log::Builder {
    tauri_plugin_log::Builder::new()
        .level(log::LevelFilter::Info)
        .max_file_size(LOG_FILE_BYTES)
        .rotation_strategy(RotationStrategy::KeepSome(LOG_FILES_KEPT))
}

/// How many panics at one source place are written in full before the log
/// only notes every hundredth, so a loop of panics cannot push the history
/// out of the rotated files.
const FULL_REPORTS_PER_SITE: u32 = 3;
const REPEAT_REPORT_EVERY: u32 = 100;

/// One log line for a panic. The panic message is deliberately not an
/// argument: it can quote the person's text.
pub fn panic_line(thread: Option<&str>, file: Option<&str>, line: Option<u32>, seen: u32) -> String {
    let thread = thread.unwrap_or("unnamed");
    let place = match (file, line) {
        (Some(file), Some(line)) => format!("{}:{line}", short_path(file)),
        (Some(file), None) => short_path(file),
        _ => "unknown place".to_owned(),
    };
    if seen > 1 {
        format!("[gloss] panic in thread \"{thread}\" at {place} (occurrence {seen})")
    } else {
        format!("[gloss] panic in thread \"{thread}\" at {place}")
    }
}

/// The last two path components, so a log never carries a build machine's
/// home folder.
fn short_path(file: &str) -> String {
    let parts: Vec<&str> = file.split(['/', '\\']).filter(|part| !part.is_empty()).collect();
    let keep = parts.len().min(if parts.contains(&"src") && parts.len() > 2 { 3 } else { 2 });
    parts[parts.len() - keep..].join("/")
}

/// Replaces the default panic hook, which prints the message, with one that
/// reports through `report`. Installed once; later calls are ignored.
pub fn install_panic_hook_with(report: impl Fn(String) + Send + Sync + 'static) {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(|| {
        let sites: Mutex<HashMap<(String, u32), u32>> = Mutex::new(HashMap::new());
        panic::set_hook(Box::new(move |info| {
            let location = info.location();
            let file = location.map(|place| place.file());
            let line = location.map(|place| place.line());
            let seen = {
                let mut sites = lock(&sites);
                let count = sites.entry((file.unwrap_or_default().to_owned(), line.unwrap_or_default())).or_insert(0);
                *count += 1;
                *count
            };
            if seen > FULL_REPORTS_PER_SITE && seen % REPEAT_REPORT_EVERY != 0 {
                return;
            }
            let thread = std::thread::current();
            report(panic_line(thread.name(), file, line, seen));
        }));
    });
}

/// The production hook: the line goes to the gloss log and is flushed at once,
/// because the next thing to happen may be the process ending.
pub fn install_panic_hook() {
    install_panic_hook_with(|line| {
        log::error!("{line}");
        log::logger().flush();
    });
}

/// Runs one unit of background work so that a panic in it costs only that unit.
/// Returns `None` after a panic. The panic itself is reported by the hook; the
/// payload is dropped unread because it can hold the person's text.
pub fn guarded<R>(what: &'static str, work: impl FnOnce() -> R) -> Option<R> {
    match panic::catch_unwind(AssertUnwindSafe(work)) {
        Ok(value) => Some(value),
        Err(_) => {
            log::warn!("[gloss] {what}: recovered after a panic");
            None
        }
    }
}

/// One step of a background loop: runs `work` on `state`, and when it panics
/// runs `recover` so the loop can go on with the next event. Returns whether
/// the step finished without a panic.
pub fn guarded_step<S>(
    state: &mut S,
    what: &'static str,
    work: impl FnOnce(&mut S),
    recover: impl FnOnce(&mut S),
) -> bool {
    if guarded(what, || work(state)).is_some() {
        return true;
    }
    if guarded(what, || recover(state)).is_none() {
        log::warn!("[gloss] {what}: recovery failed too");
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn panic_line_names_thread_and_place_but_takes_no_message() {
        let line = panic_line(Some("gloss-field-reader"), Some("src/auto_check/ai_schedule.rs"), Some(141), 1);
        assert_eq!(line, "[gloss] panic in thread \"gloss-field-reader\" at src/auto_check/ai_schedule.rs:141");
    }

    #[test]
    fn panic_line_drops_a_build_machine_folder() {
        let home = ["", "builder", "work", "gloss", "desktop", "src-tauri", "src", "text.rs"].join("/");
        let line = panic_line(None, Some(&home), Some(7), 1);
        assert_eq!(line, "[gloss] panic in thread \"unnamed\" at src-tauri/src/text.rs:7");
        assert!(!line.contains("builder"));
    }

    #[test]
    fn repeated_panics_say_how_often() {
        let line = panic_line(Some("t"), Some("src/a.rs"), Some(1), 100);
        assert!(line.ends_with("(occurrence 100)"), "{line}");
    }

    #[test]
    fn the_hook_reports_the_place_and_never_the_message() {
        let lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&lines);
        install_panic_hook_with(move |line| sink.lock().unwrap().push(line));

        // Other tests may panic on purpose; only this thread's lines count.
        let handle = std::thread::Builder::new()
            .name("hook-probe-thread".into())
            .spawn(|| {
                let secret = "private\u{a0}sentence \u{1F600} \u{41f}\u{440}\u{438}\u{432}\u{435}\u{442}";
                let _ = guarded("probe", || -> () { panic!("quoted text: {secret}") });
            })
            .unwrap();
        handle.join().unwrap();

        let lines = lines.lock().unwrap();
        let mine: Vec<&String> = lines.iter().filter(|line| line.contains("hook-probe-thread")).collect();
        assert_eq!(mine.len(), 1, "one panic, one line: {mine:?}");
        assert!(mine[0].contains("logging.rs:"), "the source place is named: {}", mine[0]);
        assert!(!mine[0].contains("private") && !mine[0].contains("quoted"), "no message: {}", mine[0]);
    }

    #[test]
    fn guarded_work_survives_a_panic_and_the_next_unit_runs() {
        assert_eq!(guarded("first", || -> u8 { panic!("boom") }), None);
        assert_eq!(guarded("second", || 7u8), Some(7));
    }

    #[test]
    fn a_loop_goes_on_with_the_next_event_after_a_panic() {
        #[derive(Default)]
        struct Reader {
            handled: Vec<u32>,
            recovered: u32,
        }
        let mut reader = Reader::default();
        for event in [1u32, 2, 3] {
            guarded_step(
                &mut reader,
                "probe loop",
                |reader| {
                    if event == 2 {
                        panic!("event two broke");
                    }
                    reader.handled.push(event);
                },
                |reader| reader.recovered += 1,
            );
        }
        assert_eq!(reader.handled, [1, 3], "the loop kept watching after the panic");
        assert_eq!(reader.recovered, 1, "recovery ran once, for the failed event");
    }

    #[test]
    fn the_log_keeps_a_day_and_stays_small() {
        let kept_bytes = LOG_FILE_BYTES * LOG_FILES_KEPT as u128;
        let day_bytes = LOG_LINES_PER_HOUR * 24 * LOG_LINE_BYTES;
        assert!(kept_bytes >= day_bytes, "{kept_bytes} bytes kept, {day_bytes} needed for a busy day");
        assert!(kept_bytes <= 8_000_000, "the log stays within a few megabytes: {kept_bytes}");
        assert!(LOG_FILES_KEPT >= 3, "old files are rotated, not dropped at the first limit");
    }

    #[test]
    fn release_builds_unwind_so_a_panic_cannot_quit_the_app() {
        let manifest = include_str!("../Cargo.toml");
        assert!(!manifest.contains("panic = \"abort\""), "panic = abort quits the app on any panic");
    }
}
