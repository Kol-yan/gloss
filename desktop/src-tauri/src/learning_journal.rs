use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};

pub const MAX_LEARNING_JOURNAL_BYTES: u64 = 8 * 1024 * 1024;

pub fn read_journal_file(path: &Path) -> Result<String, ()> {
    let file = File::open(path).map_err(|_| ())?;
    let mut contents = Vec::with_capacity(64 * 1024);
    file.take(MAX_LEARNING_JOURNAL_BYTES + 1).read_to_end(&mut contents).map_err(|_| ())?;
    if contents.len() as u64 > MAX_LEARNING_JOURNAL_BYTES {
        return Err(());
    }
    String::from_utf8(contents).map_err(|_| ())
}

#[cfg(target_os = "macos")]
pub fn choose_save_path(app: &tauri::AppHandle, file_name: String) -> Result<Option<PathBuf>, String> {
    use std::sync::mpsc::sync_channel;

    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponseOK, NSSavePanel};
    use objc2_foundation::NSString;

    let (sender, receiver) = sync_channel(1);
    app.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = sender.send(Err("native dialog is unavailable".to_owned()));
            return;
        };
        let panel = NSSavePanel::savePanel(mtm);
        panel.setNameFieldStringValue(&NSString::from_str(&file_name));
        let path = if panel.runModal() == NSModalResponseOK {
            panel.URL().and_then(|url| url.path()).map(|path| PathBuf::from(path.to_string()))
        } else {
            None
        };
        let _ = sender.send(Ok(path));
    })
    .map_err(|_| "native dialog is unavailable".to_owned())?;
    Ok(receiver.recv().map_err(|_| "native dialog is unavailable".to_owned())??)
}

#[cfg(target_os = "macos")]
pub fn choose_open_path(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    use std::sync::mpsc::sync_channel;

    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};

    let (sender, receiver) = sync_channel(1);
    app.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = sender.send(Err("native dialog is unavailable".to_owned()));
            return;
        };
        let panel = NSOpenPanel::openPanel(mtm);
        panel.setCanChooseDirectories(false);
        panel.setCanChooseFiles(true);
        panel.setAllowsMultipleSelection(false);
        let path = if panel.runModal() == NSModalResponseOK {
            panel.URL().and_then(|url| url.path()).map(|path| PathBuf::from(path.to_string()))
        } else {
            None
        };
        let _ = sender.send(Ok(path));
    })
    .map_err(|_| "native dialog is unavailable".to_owned())?;
    Ok(receiver.recv().map_err(|_| "native dialog is unavailable".to_owned())??)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_files_over_the_learning_journal_limit() {
        let path = std::env::temp_dir().join(format!("gloss-journal-{}.json", uuid::Uuid::new_v4()));
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(MAX_LEARNING_JOURNAL_BYTES + 1).unwrap();
        assert!(read_journal_file(&path).is_err());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn reads_utf8_learning_journal_contents() {
        let path = std::env::temp_dir().join(format!("gloss-journal-{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&path, "{\"formatVersion\":2}").unwrap();
        assert_eq!(read_journal_file(&path).unwrap(), "{\"formatVersion\":2}");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn rejects_non_utf8_learning_journal_contents() {
        let path = std::env::temp_dir().join(format!("gloss-journal-{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&path, [0xff, 0xfe]).unwrap();
        assert!(read_journal_file(&path).is_err());
        std::fs::remove_file(path).unwrap();
    }
}
