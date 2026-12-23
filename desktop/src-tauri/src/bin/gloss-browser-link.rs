//! The program a browser starts to connect the gloss extension with the app
//! (native messaging). The browser starts it only for the extension IDs named
//! in the manifest the app installs, which a web page or another extension
//! cannot forge.
//!
//! It only passes messages on between the browser (standard input and output)
//! and the app (a socket in the app's own folder). It writes no file and no
//! log, never starts the app, and ends with the browser's connection. While the
//! app is closed it waits for it, so the extension connects as soon as the app
//! opens.

#[cfg(target_os = "macos")]
#[path = "../browser_link/wire.rs"]
#[allow(dead_code)] // The app and the helper each use a part of this file.
mod wire;

#[cfg(target_os = "macos")]
fn main() {
    link::run();
}

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
mod link {
    use std::io;
    use std::os::unix::net::UnixStream;
    use std::process::exit;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use super::wire;

    const RETRY: Duration = Duration::from_secs(2);
    const ANSWER_TIMEOUT: Duration = Duration::from_secs(5);
    const RUNNING: &[u8] = br#"{"type":"app","running":true}"#;
    const NOT_RUNNING: &[u8] = br#"{"type":"app","running":false}"#;

    type AppSocket = Arc<Mutex<Option<UnixStream>>>;

    /// Who asked, as the browser says it: Chromium passes the extension's
    /// origin, Firefox the manifest path and then the add-on ID.
    fn caller() -> String {
        let arguments: Vec<String> = std::env::args().skip(1).collect();
        arguments
            .iter()
            .find(|argument| argument.starts_with("chrome-extension://"))
            .or(arguments.get(1))
            .cloned()
            .unwrap_or_default()
    }

    pub fn run() {
        let Some(home) = std::env::home_dir() else { exit(1) };
        let socket = wire::socket_path(&home);
        let hello = serde_json::json!({ "type": "hello", "link": wire::LINK_VERSION, "caller": caller() }).to_string();
        let app: AppSocket = Arc::default();
        pass_browser_messages(Arc::clone(&app));

        let mut announced = false;
        loop {
            if let Ok(stream) = UnixStream::connect(&socket) {
                pass_app_messages(stream, &hello, &app);
                announced = false;
            }
            // The app was moved, replaced or deleted. The browser starts the
            // helper of the new place when the extension connects again.
            if !std::env::current_exe().is_ok_and(|program| program.exists()) {
                exit(0);
            }
            if !announced {
                tell_browser(NOT_RUNNING);
                announced = true;
            }
            std::thread::sleep(RETRY);
        }
    }

    /// Browser to app. What arrives while the app is closed has no reader; the
    /// extension asks again when it hears that the app is running.
    fn pass_browser_messages(app: AppSocket) {
        std::thread::spawn(move || {
            let mut input = io::stdin().lock();
            // The end of input is the browser closing the connection.
            while let Ok(message) = wire::read_frame(&mut input) {
                let mut app = app.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(stream) = app.as_mut() {
                    let _ = wire::write_frame(stream, &message);
                }
            }
            exit(0);
        });
    }

    /// App to browser, until the app closes the socket.
    fn pass_app_messages(mut stream: UnixStream, hello: &str, app: &AppSocket) {
        let Ok(writer) = stream.try_clone() else { return };
        // Messages, and with them the text to check, go only to the app this
        // helper belongs to. An app that refuses the helper closes the socket
        // without a welcome: usually the helper is an older copy, and the
        // browser starts the right one next time.
        if !belongs_to_same_app(&stream)
            || stream.set_write_timeout(Some(ANSWER_TIMEOUT)).is_err()
            || stream.set_read_timeout(Some(ANSWER_TIMEOUT)).is_err()
            || wire::write_frame(&mut stream, hello.as_bytes()).is_err()
            || !wire::read_frame(&mut stream).is_ok_and(|answer| is_welcome(&answer))
            || stream.set_read_timeout(None).is_err()
        {
            exit(1);
        }
        *app.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(writer);
        tell_browser(RUNNING);
        while let Ok(message) = wire::read_frame(&mut stream) {
            tell_browser(&message);
        }
        *app.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }

    fn is_welcome(answer: &[u8]) -> bool {
        serde_json::from_slice::<serde_json::Value>(answer).is_ok_and(|answer| answer["type"] == "welcome")
    }

    fn belongs_to_same_app(stream: &UnixStream) -> bool {
        let folder = |pid: i32| wire::program_of(pid).and_then(|program| program.parent().map(ToOwned::to_owned));
        let own = folder(i32::try_from(std::process::id()).unwrap_or_default());
        own.is_some() && wire::peer_pid(stream).and_then(folder) == own
    }

    fn tell_browser(message: &[u8]) {
        if wire::write_frame(&mut io::stdout().lock(), message).is_err() {
            exit(0);
        }
    }
}
