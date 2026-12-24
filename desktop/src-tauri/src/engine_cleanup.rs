//! Removes stale copies of the embedded server from the engine data folder.
//!
//! Every installed build unpacks its own `server-<hash>` folder of about
//! 100 MB. Once the new server answers, the copies of earlier builds go. Only
//! direct children of the engine folder whose name starts with `server-` are
//! ever touched, and never one that a running process works in: every engine
//! server runs with its copy as the working folder.

use std::fs;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;
use std::thread;
use std::time::{Duration, SystemTime};

/// A folder younger than this may still be on its way to its first start.
/// Windows does not tell which folders are in use, so it waits a day.
pub const KEEP_YOUNGER_THAN: Duration =
    if cfg!(unix) { Duration::from_secs(10 * 60) } else { Duration::from_secs(24 * 60 * 60) };

const PREFIX: &str = "server-";

#[derive(Debug, Default, PartialEq, Eq)]
pub struct PruneReport {
    pub removed: usize,
    pub bytes: u64,
}

/// Removes `server-*` folders in `engine_dir` other than `current` that no
/// working folder in `in_use` belongs to and that were last modified more than
/// `min_age` before `now`. Failures are skipped silently.
pub fn prune_old_server_copies(
    engine_dir: &Path,
    current: &str,
    in_use: &[PathBuf],
    now: SystemTime,
    min_age: Duration,
) -> PruneReport {
    let mut report = PruneReport::default();
    // Working folders are reported without links.
    let Ok(engine_dir) = fs::canonicalize(engine_dir) else {
        return report;
    };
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
        if in_use.iter().any(|folder| folder.starts_with(entry.path())) {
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

/// Removes the copies of earlier builds on a thread of its own. Called only
/// after the server in `server_dir` answered, so a failed start loses nothing.
pub fn prune_in_background(server_dir: PathBuf) {
    thread::spawn(move || {
        let (Some(engine_dir), Some(current)) =
            (server_dir.parent(), server_dir.file_name().and_then(|name| name.to_str()))
        else {
            return;
        };
        // Without the list nobody knows which copy is still used.
        let Some(in_use) = working_folders() else {
            log::info!("[gloss] engine cleanup: skipped, the running programs are not known");
            return;
        };
        let report = prune_old_server_copies(engine_dir, current, &in_use, SystemTime::now(), KEEP_YOUNGER_THAN);
        if report.removed > 0 {
            log::info!(
                "[gloss] engine cleanup: removed {} old server cop{} ({} MB)",
                report.removed,
                if report.removed == 1 { "y" } else { "ies" },
                report.bytes / (1024 * 1024)
            );
        }
    });
}

/// The working folders of all running programs of this user. None when the
/// answer is not complete: this program must be in it.
#[cfg(unix)]
fn working_folders() -> Option<Vec<PathBuf>> {
    let lsof = if cfg!(target_os = "macos") { "/usr/sbin/lsof" } else { "lsof" };
    let output = Command::new(lsof).args(["-w", "-a", "-d", "cwd", "-Fpn"]).output().ok()?;
    let own = format!("p{}", std::process::id());
    let output = String::from_utf8_lossy(&output.stdout);
    output
        .lines()
        .any(|line| line == own)
        .then(|| output.lines().filter_map(|line| line.strip_prefix('n')).map(PathBuf::from).collect())
}

#[cfg(not(unix))]
fn working_folders() -> Option<Vec<PathBuf>> {
    Some(Vec::new())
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
        let report = prune_old_server_copies(
            &root,
            "server-current",
            &[],
            later(Duration::from_secs(3 * 86_400)),
            KEEP_YOUNGER_THAN,
        );
        assert_eq!(report.removed, 2);
        assert_eq!(report.bytes, 2 * 4096);
        assert!(root.join("server-current").join("server.js").is_file());
        assert!(!root.join("server-old1").exists());
        assert!(!root.join("server-old2").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn keeps_a_copy_that_was_made_a_moment_ago() {
        let root = temp_root("young");
        make_copy(&root, "server-current", 10);
        make_copy(&root, "server-fresh", 10);
        let report =
            prune_old_server_copies(&root, "server-current", &[], later(Duration::from_secs(60)), KEEP_YOUNGER_THAN);
        assert_eq!(report, PruneReport::default());
        assert!(root.join("server-fresh").is_dir());
        fs::remove_dir_all(&root).unwrap();
    }

    /// The owner of many builds a day had six copies: a day is far too long.
    #[cfg(unix)]
    #[test]
    fn a_copy_of_an_hour_ago_goes() {
        let root = temp_root("hour");
        make_copy(&root, "server-current", 10);
        make_copy(&root, "server-morning", 10);
        let report =
            prune_old_server_copies(&root, "server-current", &[], later(Duration::from_secs(3600)), KEEP_YOUNGER_THAN);
        assert_eq!(report.removed, 1);
        assert!(root.join("server-current").is_dir());
        fs::remove_dir_all(&root).unwrap();
    }

    /// A real process that works in an old copy keeps it, whatever its age.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_copy_that_a_running_process_uses_stays() {
        let root = temp_root("in-use");
        for name in ["server-current", "server-used", "server-unused"] {
            make_copy(&root, name, 10);
        }
        let mut process = Command::new("/bin/sleep").arg("30").current_dir(root.join("server-used")).spawn().unwrap();
        let in_use = working_folders();
        let prune = |in_use: &[PathBuf]| {
            prune_old_server_copies(&root, "server-current", in_use, later(Duration::from_secs(86_400)), Duration::ZERO)
        };
        let first = prune(&in_use.expect("the running programs are known"));
        let used = root.join("server-used").join("server.js").is_file();
        process.kill().unwrap();
        process.wait().unwrap();
        assert!(used, "the copy of a live process stays");
        assert_eq!(first.removed, 1);
        assert!(!root.join("server-unused").exists());
        assert_eq!(prune(&working_folders().unwrap()).removed, 1, "it goes once the process is gone");
        assert!(root.join("server-current").is_dir());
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
        let report = prune_old_server_copies(
            &root,
            "server-current",
            &[],
            later(Duration::from_secs(3 * 86_400)),
            KEEP_YOUNGER_THAN,
        );
        assert_eq!(report.removed, 1);
        assert!(root.join("other-folder").join("server.js").is_file());
        assert!(root.join("gloss.sqlite").is_file());
        assert!(root.join("server-note.txt").is_file());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_missing_engine_folder_is_not_an_error() {
        let root = temp_root("missing");
        let report = prune_old_server_copies(&root.join("nope"), "server-x", &[], SystemTime::now(), KEEP_YOUNGER_THAN);
        assert_eq!(report, PruneReport::default());
        fs::remove_dir_all(&root).unwrap();
    }
}
