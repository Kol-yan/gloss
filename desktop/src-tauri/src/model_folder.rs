use std::ffi::CStr;
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;

/// Shows the macOS folder picker; `None` means the person cancelled it.
pub fn choose(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};
    use objc2_foundation::NSString;

    const UNAVAILABLE: &str = "The folder window did not open. Try again.";
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = sender.send(Err(UNAVAILABLE.to_owned()));
            return;
        };
        let panel = NSOpenPanel::openPanel(mtm);
        panel.setCanChooseDirectories(true);
        panel.setCanChooseFiles(false);
        panel.setCanCreateDirectories(true);
        panel.setAllowsMultipleSelection(false);
        panel.setMessage(Some(&NSString::from_str("Choose where gloss keeps the models on this Mac.")));
        panel.setPrompt(Some(&NSString::from_str("Choose")));
        let path = (panel.runModal() == NSModalResponseOK)
            .then(|| {
                panel.URL().map(|url| {
                    let representation = url.fileSystemRepresentation();
                    // NSURL owns this null-terminated filesystem path.
                    let bytes = unsafe { CStr::from_ptr(representation.as_ptr()) }.to_bytes();
                    PathBuf::from(std::ffi::OsStr::from_bytes(bytes))
                })
            })
            .flatten();
        let _ = sender.send(Ok(path));
    })
    .map_err(|_| UNAVAILABLE.to_owned())?;
    receiver.recv().map_err(|_| UNAVAILABLE.to_owned())?
}
