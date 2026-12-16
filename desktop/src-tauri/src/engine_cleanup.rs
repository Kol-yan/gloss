//! Removes stale copies of the embedded server from the engine data folder.
//!
//! Every installed build unpacks its own `server-<hash>` folder. Nothing used to
//! delete the old ones, so they piled up. Only direct children of the engine
//! folder whose name starts with `server-` are ever touched.

use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

/// A folder younger than this may still be in use by another gloss process
/// (for example a second instance during an update), so it is kept.
pub const KEEP_YOUNGER_THAN: Duration = Duration::from_secs(24 * 60 * 60);

const PREFIX: &str = "server-";

#[derive(Debug, Default, PartialEq, Eq)]
pub struct PruneReport {
    pub removed: usize,
    pub bytes: u64,
}

/// Removes `server-*` folders in `engine_dir` other than `current` that were last
/// modified more than `min_age` before `now`. Failures are skipped silently.
pub fn prune_old_server_copies(engine_dir: &Path, current: &str, now: SystemTime, min_age: Duration) -> PruneReport {
    let mut report = PruneReport::default();
    let Ok(entries) = fs::read_dir(engine_dir) else {
        return report;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with(PREFIX) || name == current {
            continue;
        }
        let Ok(kind) = entry.file_type() else { continue };
        if !kind.is_dir() || kind.is_symlink() {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        // A modification time in the future counts as young.
        let old_enough = now.duration_since(modified).map(|age| age > min_age).unwrap_or(false);
        if !old_enough {
            continue;
        }
        let size = directory_size(&entry.path());
        if fs::remove_dir_all(entry.path()).is_ok() {
            report.removed += 1;
            report.bytes += size;
        }
    }
    report
}

/// Runs the cleanup for the real clock and logs one line when something was removed.
pub fn prune_and_log(engine_dir: &Path, current: &str) {
    let report = prune_old_server_copies(engine_dir, current, SystemTime::now(), KEEP_YOUNGER_THAN);
    if report.removed > 0 {
        log::info!(
            "[gloss] engine cleanup: removed {} old server cop{} ({} MB)",
            report.removed,
            if report.removed == 1 { "y" } else { "ies" },
            report.bytes / (1024 * 1024)
        );
    }
}

fn directory_size(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else { return 0 };
    entries
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => directory_size(&entry.path()),
            Ok(kind) if kind.is_file() => entry.metadata().map(|meta| meta.len()).unwrap_or(0),
            _ => 0,
        })
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root(label: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let root = env::temp_dir().join(format!("gloss-cleanup-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn make_copy(root: &Path, name: &str, bytes: usize) {
        let dir = root.join(name);
        fs::create_dir_all(dir.join("nested")).unwrap();
        fs::write(dir.join("server.js"), vec![b'x'; bytes]).unwrap();
        fs::write(dir.join("nested").join("a.bin"), vec![b'y'; bytes]).unwrap();
    }

    fn later(by: Duration) -> SystemTime {
        SystemTime::now() + by
    }

    #[test]
    fn removes_old_copies_and_keeps_the_current_one() {
        let root = temp_root("old");
        make_copy(&root, "server-current", 10);
        make_copy(&root, "server-old1", 2048);
        make_copy(&root, "server-old2", 2048);
        let report =
            prune_old_server_copies(&root, "server-current", later(Duration::from_secs(3 * 86_400)), KEEP_YOUNGER_THAN);
        assert_eq!(report.removed, 2);
        assert_eq!(report.bytes, 2 * 4096);
        assert!(root.join("server-current").join("server.js").is_file());
        assert!(!root.join("server-old1").exists());
        assert!(!root.join("server-old2").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn keeps_copies_younger_than_one_day() {
        let root = temp_root("young");
        make_copy(&root, "server-current", 10);
        make_copy(&root, "server-fresh", 10);
        let report =
            prune_old_server_copies(&root, "server-current", later(Duration::from_secs(3600)), KEEP_YOUNGER_THAN);
        assert_eq!(report, PruneReport::default());
        assert!(root.join("server-fresh").is_dir());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn never_touches_anything_else_in_the_folder() {
        let root = temp_root("others");
        make_copy(&root, "server-current", 10);
        make_copy(&root, "server-old", 10);
        make_copy(&root, "other-folder", 10);
        fs::write(root.join("gloss.sqlite"), b"data").unwrap();
        fs::write(root.join("server-note.txt"), b"a file, not a folder").unwrap();
        let report =
            prune_old_server_copies(&root, "server-current", later(Duration::from_secs(3 * 86_400)), KEEP_YOUNGER_THAN);
        assert_eq!(report.removed, 1);
        assert!(root.join("other-folder").join("server.js").is_file());
        assert!(root.join("gloss.sqlite").is_file());
        assert!(root.join("server-note.txt").is_file());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_missing_engine_folder_is_not_an_error() {
        let root = temp_root("missing");
        let report = prune_old_server_copies(&root.join("nope"), "server-x", SystemTime::now(), KEEP_YOUNGER_THAN);
        assert_eq!(report, PruneReport::default());
        fs::remove_dir_all(&root).unwrap();
    }
}
