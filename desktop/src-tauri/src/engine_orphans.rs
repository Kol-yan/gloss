//! Stops embedded servers of this app that an earlier run left behind.
//!
//! A gloss that was killed, replaced during an update or crashed can leave its
//! engine server running without a parent, holding the live database open. On
//! start, before the new engine launches, such a process is found and stopped.
//! A process counts only when all of these hold: its parent is gone (pid 1), it
//! is a Next.js server (`next-server ...` as the process shows itself, or a
//! `node .../server.js`), and its working folder is a `server-*` folder directly
//! inside this app's own engine data folder. Nothing else is ever touched.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

/// How long a stopped orphan gets to exit after the polite request before it
/// is forced.
pub const STOP_GRACE: Duration = Duration::from_secs(3);

const POLL: Duration = Duration::from_millis(50);

/// One row of the process table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessRow {
    pub pid: u32,
    pub parent: u32,
    pub command: String,
}

/// The operating system, behind a trait so tests can use a fake.
pub trait ProcessTable {
    fn rows(&mut self) -> Vec<ProcessRow>;
    /// Working folder of a process, when it can be read.
    fn cwd(&mut self, pid: u32) -> Option<PathBuf>;
    fn alive(&mut self, pid: u32) -> bool;
    /// `force` false asks politely (SIGTERM), true cannot be ignored (SIGKILL).
    fn signal(&mut self, pid: u32, force: bool);
    fn sleep(&mut self, duration: Duration);
    fn now(&mut self) -> Instant;
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct OrphanReport {
    pub stopped: Vec<u32>,
    pub forced: Vec<u32>,
}

/// True when the command line looks like an embedded engine server. A running
/// Next.js server renames itself to `next-server (vX.Y.Z)`.
fn looks_like_engine_server(command: &str) -> bool {
    command.starts_with("next-server") || command.ends_with("/server.js") || command.ends_with(" server.js")
}

/// True when `row` could be an orphaned engine server (cheap check before the
/// working folder is looked up).
pub fn is_candidate(row: &ProcessRow, own_pid: u32) -> bool {
    row.parent == 1 && row.pid != own_pid && row.pid > 1 && looks_like_engine_server(&row.command)
}

/// True when `cwd` is exactly `<engine>/server-<id>`.
pub fn cwd_is_engine_server(cwd: &Path, engine_dir: &Path) -> bool {
    let Ok(rest) = cwd.strip_prefix(engine_dir) else { return false };
    let mut parts = rest.components();
    match (parts.next(), parts.next()) {
        (Some(first), None) => first.as_os_str().to_string_lossy().starts_with("server-"),
        _ => false,
    }
}

/// Stops every orphan of this app found in the table and waits for each to exit.
pub fn stop_orphans(table: &mut dyn ProcessTable, engine_dir: &Path, own_pid: u32, grace: Duration) -> OrphanReport {
    let mut report = OrphanReport::default();
    // Working folders are reported without links.
    let engine_dir = std::fs::canonicalize(engine_dir).unwrap_or_else(|_| engine_dir.to_path_buf());
    let is_ours = |table: &mut dyn ProcessTable, pid: u32| {
        table.cwd(pid).is_some_and(|cwd| cwd_is_engine_server(&cwd, &engine_dir))
    };
    let candidates: Vec<u32> =
        table.rows().iter().filter(|row| is_candidate(row, own_pid)).map(|row| row.pid).collect();
    for pid in candidates {
        if !is_ours(table, pid) {
            continue;
        }
        table.signal(pid, false);
        let deadline = table.now() + grace;
        let mut exited = false;
        while table.now() < deadline {
            if !table.alive(pid) {
                exited = true;
                break;
            }
            table.sleep(POLL);
        }
        // The number may belong to another program by now.
        if !exited && table.alive(pid) && is_ours(table, pid) {
            table.signal(pid, true);
            report.forced.push(pid);
            let deadline = table.now() + grace;
            while table.alive(pid) && table.now() < deadline {
                table.sleep(POLL);
            }
        }
        report.stopped.push(pid);
    }
    report
}

/// Runs the cleanup against the real process table and logs one line when
/// something was stopped.
pub fn stop_orphans_and_log(engine_dir: &Path) {
    let report = stop_orphans(&mut SystemTable, engine_dir, std::process::id(), STOP_GRACE);
    if !report.stopped.is_empty() {
        log::info!(
            "[gloss] engine cleanup: stopped {} leftover server process{} from an earlier run (pids {:?}{})",
            report.stopped.len(),
            if report.stopped.len() == 1 { "" } else { "es" },
            report.stopped,
            if report.forced.is_empty() { String::new() } else { format!(", forced {:?}", report.forced) }
        );
    }
}

struct SystemTable;

#[cfg(unix)]
impl ProcessTable for SystemTable {
    fn rows(&mut self) -> Vec<ProcessRow> {
        let Ok(output) = Command::new("/bin/ps").args(["-axww", "-o", "pid=,ppid=,command="]).output() else {
            return Vec::new();
        };
        String::from_utf8_lossy(&output.stdout).lines().filter_map(parse_row).collect()
    }

    fn cwd(&mut self, pid: u32) -> Option<PathBuf> {
        let output =
            Command::new("/usr/sbin/lsof").args(["-a", "-d", "cwd", "-Fn", "-p", &pid.to_string()]).output().ok()?;
        String::from_utf8_lossy(&output.stdout).lines().find_map(|line| line.strip_prefix('n').map(PathBuf::from))
    }

    fn alive(&mut self, pid: u32) -> bool {
        Command::new("/bin/kill")
            .args(["-0", &pid.to_string()])
            .output()
            .map(|out| out.status.success())
            .unwrap_or(false)
    }

    fn signal(&mut self, pid: u32, force: bool) {
        let name = if force { "-KILL" } else { "-TERM" };
        let _ = Command::new("/bin/kill").args([name, &pid.to_string()]).output();
    }

    fn sleep(&mut self, duration: Duration) {
        thread::sleep(duration);
    }

    fn now(&mut self) -> Instant {
        Instant::now()
    }
}

#[cfg(not(unix))]
impl ProcessTable for SystemTable {
    fn rows(&mut self) -> Vec<ProcessRow> {
        Vec::new()
    }
    fn cwd(&mut self, _pid: u32) -> Option<PathBuf> {
        None
    }
    fn alive(&mut self, _pid: u32) -> bool {
        false
    }
    fn signal(&mut self, _pid: u32, _force: bool) {}
    fn sleep(&mut self, duration: Duration) {
        thread::sleep(duration);
    }
    fn now(&mut self) -> Instant {
        Instant::now()
    }
}

#[cfg(unix)]
fn parse_row(line: &str) -> Option<ProcessRow> {
    let line = line.trim_start();
    let (pid, rest) = line.split_once(char::is_whitespace)?;
    let (parent, command) = rest.trim_start().split_once(char::is_whitespace)?;
    Some(ProcessRow { pid: pid.parse().ok()?, parent: parent.parse().ok()?, command: command.trim().to_owned() })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ENGINE: &str = "/home/test/data/Application Support/app.gloss/engine";
    /// The row shape `ps` really prints for a running engine.
    const REAL_COMMAND: &str = "next-server (v16.4.5)";

    fn row(pid: u32, parent: u32, command: &str) -> ProcessRow {
        ProcessRow { pid, parent, command: command.to_owned() }
    }

    fn server_cwd(id: &str) -> PathBuf {
        PathBuf::from(format!("{ENGINE}/server-{id}"))
    }

    /// A fake process table: signals decide who dies, the clock is virtual.
    struct Fake {
        rows: Vec<ProcessRow>,
        cwds: Vec<(u32, PathBuf)>,
        alive: Vec<u32>,
        ignores_term: Vec<u32>,
        signals: Vec<(u32, bool)>,
        /// The number goes to another program right after the first signal.
        reused: Vec<u32>,
        clock: Instant,
    }

    impl Fake {
        fn new(rows: Vec<ProcessRow>, cwds: Vec<(u32, PathBuf)>) -> Self {
            let alive = rows.iter().map(|row| row.pid).collect();
            Self {
                rows,
                cwds,
                alive,
                ignores_term: Vec::new(),
                signals: Vec::new(),
                reused: Vec::new(),
                clock: Instant::now(),
            }
        }
    }

    impl ProcessTable for Fake {
        fn rows(&mut self) -> Vec<ProcessRow> {
            self.rows.clone()
        }
        fn cwd(&mut self, pid: u32) -> Option<PathBuf> {
            self.cwds.iter().find(|(p, _)| *p == pid).map(|(_, cwd)| cwd.clone())
        }
        fn alive(&mut self, pid: u32) -> bool {
            self.alive.contains(&pid)
        }
        fn signal(&mut self, pid: u32, force: bool) {
            self.signals.push((pid, force));
            if self.reused.contains(&pid) {
                self.cwds.retain(|(number, _)| *number != pid);
                return;
            }
            if force || !self.ignores_term.contains(&pid) {
                self.alive.retain(|alive| *alive != pid);
            }
        }
        fn sleep(&mut self, duration: Duration) {
            self.clock += duration;
        }
        fn now(&mut self) -> Instant {
            self.clock
        }
    }

    fn engine_dir() -> PathBuf {
        PathBuf::from(ENGINE)
    }

    fn one_orphan() -> Fake {
        Fake::new(vec![row(500, 1, REAL_COMMAND)], vec![(500, server_cwd("aaa"))])
    }

    #[test]
    fn stops_an_orphaned_next_server_of_this_app_and_waits_for_it() {
        let mut table = one_orphan();
        let report = stop_orphans(&mut table, &engine_dir(), 900, STOP_GRACE);
        assert_eq!(report.stopped, vec![500]);
        assert!(report.forced.is_empty());
        assert_eq!(table.signals, vec![(500, false)]);
        assert!(!table.alive(500));
    }

    #[test]
    fn forces_a_server_that_ignores_the_polite_request() {
        let mut table = one_orphan();
        table.ignores_term.push(500);
        let report = stop_orphans(&mut table, &engine_dir(), 900, STOP_GRACE);
        assert_eq!(report.forced, vec![500]);
        assert_eq!(table.signals, vec![(500, false), (500, true)]);
        assert!(!table.alive(500));
    }

    #[test]
    fn never_forces_a_program_that_took_over_the_number() {
        let mut table = one_orphan();
        table.reused.push(500);
        let report = stop_orphans(&mut table, &engine_dir(), 900, STOP_GRACE);
        assert!(report.forced.is_empty());
        assert_eq!(table.signals, vec![(500, false)]);
    }

    /// Real processes without a parent, in a temporary folder: the one that
    /// works in an engine copy is stopped, the same program elsewhere is not.
    #[cfg(target_os = "macos")]
    #[test]
    fn finds_and_stops_a_real_server_left_by_a_crash() {
        let root = std::env::temp_dir().join(format!("gloss-orphans-{}", uuid::Uuid::new_v4()));
        let engine = root.join("engine");
        // The shell exits at once, so its child gets the system as parent.
        let leave_behind = |folder: PathBuf| -> u32 {
            std::fs::create_dir_all(&folder).unwrap();
            let script = "(exec -a 'next-server (v16.4.5)' /bin/sleep 60) >/dev/null 2>&1 & echo $!";
            let output = Command::new("/bin/bash").args(["-c", script]).current_dir(folder).output().unwrap();
            String::from_utf8_lossy(&output.stdout).trim().parse().unwrap()
        };
        let ours = leave_behind(engine.join("server-aaa"));
        let foreign = leave_behind(root.join("other").join("server-aaa"));
        let ready = Instant::now() + Duration::from_secs(5);
        while Instant::now() < ready {
            let rows = SystemTable.rows();
            let left = |pid| rows.iter().any(|row| row.pid == pid && is_candidate(row, std::process::id()));
            if left(ours) && left(foreign) {
                break;
            }
            thread::sleep(POLL);
        }
        let report = stop_orphans(&mut SystemTable, &engine, std::process::id(), STOP_GRACE);
        let (ours_alive, foreign_alive) = (SystemTable.alive(ours), SystemTable.alive(foreign));
        SystemTable.signal(foreign, true);
        if ours_alive {
            SystemTable.signal(ours, true);
        }
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(report.stopped, vec![ours]);
        assert!(!ours_alive);
        assert!(foreign_alive, "a program in another folder is never touched");
    }

    #[test]
    fn keeps_servers_that_still_have_a_parent() {
        let mut table = Fake::new(vec![row(500, 777, REAL_COMMAND)], vec![(500, server_cwd("aaa"))]);
        assert_eq!(stop_orphans(&mut table, &engine_dir(), 900, STOP_GRACE), OrphanReport::default());
        assert!(table.signals.is_empty());
    }

    #[test]
    fn never_touches_other_programs() {
        let mut table = Fake::new(
            vec![
                row(10, 1, "/usr/sbin/cfprefsd agent"),
                // a next-server of another app or another folder
                row(11, 1, REAL_COMMAND),
                row(12, 1, REAL_COMMAND),
                row(13, 1, REAL_COMMAND),
                row(14, 1, REAL_COMMAND),
                // right folder, but not an engine server
                row(15, 1, "vim notes.txt"),
                // right folder, unknown working folder
                row(16, 1, REAL_COMMAND),
            ],
            vec![
                (10, server_cwd("aaa")),
                (11, PathBuf::from("/home/test/other/engine/server-aaa")),
                (12, PathBuf::from(format!("{ENGINE}-other/server-aaa"))),
                (13, PathBuf::from(format!("{ENGINE}/server-aaa/nested"))),
                (14, PathBuf::from(format!("{ENGINE}/notes"))),
                (15, server_cwd("aaa")),
            ],
        );
        assert_eq!(stop_orphans(&mut table, &engine_dir(), 900, STOP_GRACE), OrphanReport::default());
        assert!(table.signals.is_empty());
    }

    #[test]
    fn never_stops_itself() {
        let mut table = Fake::new(vec![row(900, 1, REAL_COMMAND)], vec![(900, server_cwd("aaa"))]);
        assert_eq!(stop_orphans(&mut table, &engine_dir(), 900, STOP_GRACE), OrphanReport::default());
    }

    #[test]
    fn stops_several_orphans_from_different_builds() {
        let mut table = Fake::new(
            vec![row(501, 1, REAL_COMMAND), row(502, 1, REAL_COMMAND), row(503, 1, "node server.js")],
            vec![(501, server_cwd("aaa")), (502, server_cwd("bbb")), (503, server_cwd("ccc"))],
        );
        let report = stop_orphans(&mut table, &engine_dir(), 900, STOP_GRACE);
        assert_eq!(report.stopped, vec![501, 502, 503]);
    }

    #[cfg(unix)]
    #[test]
    fn parses_the_real_ps_line_of_a_running_engine() {
        let parsed = parse_row(" 32525     1 next-server (v16.4.5) ").unwrap();
        assert_eq!(parsed.pid, 32525);
        assert_eq!(parsed.parent, 1);
        assert!(is_candidate(&parsed, 1));
    }
}
