//! Which browser started a process (macOS).
//!
//! The browser starts the app's helper for the extension
//! ([`crate::browser_link`]). The kernel names the helper's parent, so the app
//! asks the kernel (through `browser_peer.c`) instead of trusting anything the
//! helper says.
//!
//! The browser is the main program of its `.app` bundle: the parent itself, or
//! an ancestor of a helper inside the same bundle. Cocoa must also agree that
//! this pid is a running application of that bundle, and the bundle must declare
//! that it opens web addresses, as every browser does and other apps do not. Any
//! doubt returns `None`: no identity, so the connection is refused.
//!
//! Only pids, user ids, start times and executable paths are read. Nothing here
//! reads page content, URLs, window titles or user files.

#![cfg(target_os = "macos")]

use std::fs;
use std::path::Path;

use objc2_app_kit::NSRunningApplication;
use objc2_foundation::{NSArray, NSBundle, NSDictionary, NSString, NSURL};

/// One browser process, identified by pid and start time. The start time keeps
/// the identity unique even after the pid is reused.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct BrowserProcess {
    pub(crate) pid: i32,
    /// Process start time, in microseconds since the Unix epoch.
    pub(crate) started_at: u64,
}

/// Most parent hops from a process up to its browser.
const MAX_ANCESTOR_HOPS: usize = 16;
/// Bytes for one executable path. The shim refuses longer paths.
const PATH_CAPACITY: usize = 4096;

/// Mirrors `gloss_peer_process_info` in `browser_peer.c`.
#[repr(C)]
#[derive(Clone, Copy)]
struct ProcessInfo {
    ppid: i32,
    uid: u32,
    started_at_us: u64,
}

// Safety of the calls below: every pointer refers to a live local value or
// buffer of the stated size, and the shim writes no more than that.
unsafe extern "C" {
    fn gloss_peer_process_info(pid: i32, info: *mut ProcessInfo) -> i32;
    fn gloss_peer_process_path(pid: i32, buffer: *mut u8, capacity: usize) -> i32;
    safe fn geteuid() -> u32;
    safe fn getpid() -> i32;
}

/// The browser that started `pid`, or `None` unless its parent is a same-user
/// process of a running app that opens web addresses, and that app is not
/// this one.
pub(crate) fn browser_that_started(pid: i32) -> Option<BrowserProcess> {
    let child = process_info(pid)?;
    let parent = process_info(child.ppid)?;
    if child.uid != geteuid() || parent.started_at_us > child.started_at_us {
        return None;
    }
    browser_of(child.ppid)
}

/// Verifies the lifetime of an already identified app process. The app bundle
/// is validated once, when the link is established.
pub(crate) fn process_identity(pid: i32) -> Option<BrowserProcess> {
    if pid <= 1 || pid == getpid() {
        return None;
    }
    let info = process_info(pid)?;
    if info.uid != geteuid() {
        return None;
    }
    Some(BrowserProcess { pid, started_at: info.started_at_us })
}

/// Walks from a process up to the main program of its app bundle.
fn browser_of(owner: i32) -> Option<BrowserProcess> {
    let owner_path = executable_path(owner)?;
    let app = app_bundle_of(&owner_path)?;
    let uid = geteuid();
    let mut pid = owner;
    let mut child_started_at_us = u64::MAX;
    for _ in 0..MAX_ANCESTOR_HOPS {
        let info = process_info(pid)?;
        // Same user only, and a parent never starts after its child. A reused
        // pid or a crossed chain fails here.
        if info.uid != uid || info.started_at_us > child_started_at_us {
            return None;
        }
        let path = executable_path(pid)?;
        if is_main_executable(&path, app) {
            return confirm_running_app(pid, info.started_at_us, app);
        }
        // Reparented to launchd, or no parent: the chain no longer leads to the app.
        if info.ppid <= 1 {
            return None;
        }
        child_started_at_us = info.started_at_us;
        pid = info.ppid;
    }
    None
}

/// Whether `executable` is the main program of the bundle `app`, that is
/// `<app>/Contents/MacOS/<name>` with no further directory. Nested helper apps
/// are not main programs.
fn is_main_executable(executable: &str, app: &str) -> bool {
    let Some(name) = executable.strip_prefix(app).and_then(|rest| rest.strip_prefix("/Contents/MacOS/")) else {
        return false;
    };
    !name.is_empty() && !name.contains('/')
}

/// The outermost `*.app` directory above `executable`. A browser and its nested
/// helper apps share this directory.
fn app_bundle_of(executable: &str) -> Option<&str> {
    let mut start = 0;
    for component in executable.split('/') {
        let end = start + component.len();
        if end < executable.len() && component.len() > ".app".len() && component.ends_with(".app") {
            return Some(&executable[..end]);
        }
        start = end + 1;
    }
    None
}

/// Whether `app` is the bundle this process runs from. The app never claims
/// connections from its own bundle, which includes its own helper processes.
fn is_own_bundle(app: &str) -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|exe| app_bundle_of(exe.to_str()?).map(str::to_owned))
        .is_some_and(|own| same_location(&own, app))
}

fn same_location(a: &str, b: &str) -> bool {
    matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

/// Cocoa must agree that `pid` runs the bundle `app` as an application. The
/// bundle must also be a real app package with an `Info.plist`.
fn confirm_running_app(pid: i32, started_at_us: u64, app: &str) -> Option<BrowserProcess> {
    if !Path::new(app).join("Contents").join("Info.plist").is_file() || is_own_bundle(app) {
        return None;
    }
    let running = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)?;
    if running.processIdentifier() != pid {
        return None;
    }
    let bundle_url = running.bundleURL()?;
    let bundle = bundle_url.path()?.to_string();
    (same_location(&bundle, app) && opens_web_addresses(&bundle_url))
        .then_some(BrowserProcess { pid, started_at: started_at_us })
}

/// Whether the bundle's `Info.plist` lists `http` among the address schemes it
/// opens. macOS offers only such apps as the default browser. This keeps chat
/// apps, editors and other programs that merely embed a web engine out.
fn opens_web_addresses(bundle: &NSURL) -> bool {
    let declared = || {
        let types = NSBundle::bundleWithURL(bundle)?
            .objectForInfoDictionaryKey(&NSString::from_str("CFBundleURLTypes"))?
            .downcast::<NSArray>()
            .ok()?;
        let schemes_key = NSString::from_str("CFBundleURLSchemes");
        Some(types.iter().any(|entry| {
            entry
                .downcast_ref::<NSDictionary>()
                .and_then(|entry| entry.objectForKey(&schemes_key))
                .and_then(|schemes| schemes.downcast::<NSArray>().ok())
                .is_some_and(|schemes| {
                    schemes.iter().any(|scheme| {
                        scheme
                            .downcast_ref::<NSString>()
                            .is_some_and(|name| name.to_string().eq_ignore_ascii_case("http"))
                    })
                })
        }))
    };
    declared().unwrap_or(false)
}

fn process_info(pid: i32) -> Option<ProcessInfo> {
    let mut info = ProcessInfo { ppid: 0, uid: 0, started_at_us: 0 };
    // SAFETY: `info` is a valid, writable `ProcessInfo` with the layout the shim writes.
    let status = unsafe { gloss_peer_process_info(pid, &mut info) };
    (status == 0).then_some(info)
}

fn executable_path(pid: i32) -> Option<String> {
    let mut buffer = [0_u8; PATH_CAPACITY];
    // SAFETY: `buffer` is writable for `PATH_CAPACITY` bytes, and the shim
    // NUL-terminates within that size.
    let length = unsafe { gloss_peer_process_path(pid, buffer.as_mut_ptr(), buffer.len()) };
    let length = usize::try_from(length).ok()?;
    String::from_utf8(buffer.get(..length)?.to_vec()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "/Applications/Google Chrome.app";
    const MAIN: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const RENDERER: &str = "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/Current/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)";

    #[test]
    fn this_process_info_is_readable_and_missing_pids_are_not() {
        let info = process_info(getpid()).expect("own process info");
        assert_eq!(info.uid, geteuid());
        assert!(info.ppid > 0);
        assert!(info.started_at_us > 0);
        assert!(process_info(i32::MAX).is_none());
        assert!(process_info(-1).is_none());
    }

    #[test]
    fn this_process_is_never_a_browser() {
        assert_eq!(process_identity(getpid()), None);
        assert_eq!(process_identity(1), None);
        assert_eq!(process_identity(0), None);
        assert_eq!(process_identity(i32::MAX), None);
        // The test binary does not run from an app bundle, so no ancestor is a browser.
        assert_eq!(browser_of(getpid()), None);
        assert_eq!(browser_that_started(getpid()), None, "a terminal or a test runner started it");
        assert_eq!(browser_that_started(i32::MAX), None);
    }

    #[test]
    fn executable_path_of_this_process_is_known() {
        assert!(executable_path(getpid()).is_some_and(|path| path.starts_with('/')));
        assert!(executable_path(i32::MAX).is_none());
    }

    /// Safari and TextEdit come with macOS.
    #[test]
    fn only_a_bundle_that_opens_web_addresses_counts_as_a_browser() {
        let bundle = |path: &str| NSURL::fileURLWithPath(&NSString::from_str(path));
        assert!(opens_web_addresses(&bundle("/Applications/Safari.app")));
        assert!(!opens_web_addresses(&bundle("/System/Applications/TextEdit.app")));
        assert!(!opens_web_addresses(&bundle("/Applications/No Such App.app")));
    }

    #[test]
    fn helper_and_main_program_share_the_outer_bundle() {
        assert_eq!(app_bundle_of(MAIN), Some(APP));
        assert_eq!(app_bundle_of(RENDERER), Some(APP));
        assert_eq!(app_bundle_of("/usr/bin/true"), None);
        assert_eq!(app_bundle_of("/Applications/Google Chrome.app"), None);
        assert_eq!(app_bundle_of("/tmp/.app/Contents/MacOS/tool"), None);
        assert_eq!(app_bundle_of("/tmp/Evil.app.backup/Contents/MacOS/tool"), None);
    }

    #[test]
    fn only_the_bundle_main_program_is_a_main_executable() {
        assert!(is_main_executable(MAIN, APP));
        assert!(!is_main_executable(RENDERER, APP));
        assert!(!is_main_executable("/Applications/Google Chrome.app/Contents/MacOS/", APP));
        assert!(!is_main_executable("/Applications/Google Chrome.app/Contents/MacOS/a/b", APP));
        assert!(!is_main_executable("/Applications/Google Chrome.app.evil/Contents/MacOS/x", APP));
        assert!(!is_main_executable("/Applications/Other.app/Contents/MacOS/Other", APP));
    }
}
