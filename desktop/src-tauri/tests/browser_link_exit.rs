//! Removing gloss leaves no process behind: the helper a browser started ends
//! with the browser's connection and also when the app is deleted.
#![cfg(target_os = "macos")]

use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// Only stops a hang; the helper looks for its app every two seconds.
const HANG: Duration = Duration::from_secs(60);

struct Helper {
    home: PathBuf,
    program: PathBuf,
    process: Child,
}

impl Helper {
    /// Starts a copy of the real helper with an empty home folder, as a
    /// browser does while the app is closed, and waits for its first message.
    fn start(label: &str) -> Self {
        let home = std::env::temp_dir().join(format!("gloss-helper-{label}-{}", std::process::id()));
        fs::create_dir_all(&home).expect("home folder");
        let program = home.join("gloss-browser-link");
        fs::copy(env!("CARGO_BIN_EXE_gloss-browser-link"), &program).expect("copy of the helper");
        let mut process = Command::new(&program)
            .arg("chrome-extension://eopbffapghhildghekakcmpejicjnfib/")
            .env("HOME", &home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the helper starts");
        let output = process.stdout.as_mut().expect("output");
        let mut length = [0; 4];
        output.read_exact(&mut length).expect("the length of the first message");
        let mut message = vec![0; u32::from_ne_bytes(length) as usize];
        output.read_exact(&mut message).expect("the first message");
        assert_eq!(message, br#"{"type":"app","running":false}"#);
        assert!(process.try_wait().expect("status").is_none(), "the helper waits for the app");
        Self { home, program, process }
    }

    fn ends(&mut self) -> bool {
        let started = Instant::now();
        while started.elapsed() < HANG {
            if self.process.try_wait().expect("status").is_some() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
        let _ = fs::remove_dir_all(&self.home);
    }
}

#[test]
fn the_helper_ends_when_the_browser_closes_the_connection() {
    let mut helper = Helper::start("closed");
    drop(helper.process.stdin.take());
    assert!(helper.ends());
}

#[test]
fn the_helper_ends_when_the_app_is_deleted() {
    let mut helper = Helper::start("deleted");
    fs::remove_file(&helper.program).expect("delete the program");
    assert!(helper.ends());
}
