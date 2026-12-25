//! "Choose another app…" on the Block list: a program picked from its folder.
//!
//! The list keeps the name macOS gives a running program, because that is the
//! name gloss compares while the person types. The file can be called
//! something else ("Image Playground.app" runs as "Playground"), so the file
//! name is only the last resort.

use std::path::{Path, PathBuf};

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::NSWorkspace;
use objc2_foundation::{NSArray, NSBundle, NSDictionary, NSString, NSURL};

pub const NOT_AN_APP: &str = "That is not an app. Choose one from Applications.";

/// Shows the macOS file dialog; `None` when the person cancels it.
pub fn choose(app: &tauri::AppHandle) -> Result<Option<PathBuf>, String> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSModalResponseOK, NSOpenPanel};

    const UNAVAILABLE: &str = "The list of apps did not open. Try again.";
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            let _ = sender.send(Err(UNAVAILABLE.to_owned()));
            return;
        };
        let panel = NSOpenPanel::openPanel(mtm);
        panel.setCanChooseDirectories(false);
        panel.setCanChooseFiles(true);
        panel.setAllowsMultipleSelection(false);
        panel.setDirectoryURL(Some(&NSURL::fileURLWithPath(&NSString::from_str("/Applications"))));
        panel.setPrompt(Some(&NSString::from_str("Add")));
        #[expect(deprecated, reason = "the replacement needs one more framework crate for the same filter")]
        panel.setAllowedFileTypes(Some(&NSArray::from_retained_slice(&[NSString::from_str("app")])));
        let path = (panel.runModal() == NSModalResponseOK)
            .then(|| panel.URL().and_then(|url| url.path()).map(|path| PathBuf::from(path.to_string())))
            .flatten();
        let _ = sender.send(Ok(path));
    })
    .map_err(|_| UNAVAILABLE.to_owned())?;
    receiver.recv().map_err(|_| UNAVAILABLE.to_owned())?
}

/// The name this app has, or will have, while it runs. `None` for a file that
/// is not an app.
pub fn running_name(path: &Path) -> Option<String> {
    if path.extension().is_none_or(|extension| !extension.eq_ignore_ascii_case("app")) {
        return None;
    }
    let url = NSURL::fileURLWithPath(&NSString::from_str(path.to_str()?));
    let bundle = NSBundle::bundleWithURL(&url)?;
    bundle.bundleIdentifier().or_else(|| bundle.executablePath())?;
    let name = name_while_running(path)
        .or_else(|| bundle_name(&bundle))
        .or_else(|| path.file_stem().map(|stem| stem.to_string_lossy().into_owned()))?;
    let name = name.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

/// What macOS itself says while the program is open.
fn name_while_running(path: &Path) -> Option<String> {
    let wanted = std::fs::canonicalize(path).ok()?;
    NSWorkspace::sharedWorkspace().runningApplications().iter().find_map(|running| {
        let at = running.bundleURL()?.path()?.to_string();
        if std::fs::canonicalize(at).ok()? != wanted {
            return None;
        }
        running.localizedName().map(|name| name.to_string())
    })
}

/// The same order macOS uses for a running program: the display name, then
/// the bundle name, each in the person's language first. The lookup is done
/// here because `localizedInfoDictionary` answers in the language of gloss.
fn bundle_name(bundle: &NSBundle) -> Option<String> {
    let translated = translated_info(bundle);
    let plain = bundle.infoDictionary();
    ["CFBundleDisplayName", "CFBundleName"].into_iter().find_map(|key| {
        translated
            .iter()
            .find_map(|table| text(table, key))
            .or_else(|| plain.as_ref().and_then(|table| text(table, key)))
    })
}

type InfoTable = NSDictionary<NSString, AnyObject>;

fn translated_info(bundle: &NSBundle) -> Vec<Retained<InfoTable>> {
    // Without a second list this takes the languages the person chose in macOS.
    let Some(language) =
        NSBundle::preferredLocalizationsFromArray_forPreferences(&bundle.localizations(), None).firstObject()
    else {
        return Vec::new();
    };
    let file = |kind: &str, language: Option<&NSString>| {
        let (name, kind) = (NSString::from_str("InfoPlist"), NSString::from_str(kind));
        let path = match language {
            Some(language) => bundle.pathForResource_ofType_inDirectory_forLocalization(
                Some(&name),
                Some(&kind),
                None,
                Some(language),
            ),
            None => bundle.pathForResource_ofType(Some(&name), Some(&kind)),
        }?;
        read_table(&path)
    };
    let strings = file("strings", Some(&language));
    // Apple's own apps keep every language in one table.
    let table = file("loctable", None)
        .and_then(|all| all.objectForKey(&language))
        .and_then(|table| table.downcast::<NSDictionary>().ok())
        // SAFETY: the keys of a property list are always strings.
        .map(|table| unsafe { Retained::cast_unchecked::<InfoTable>(table) });
    strings.into_iter().chain(table).collect()
}

fn read_table(path: &NSString) -> Option<Retained<InfoTable>> {
    let url = NSURL::fileURLWithPath(path);
    // SAFETY: a property list has string keys and object values.
    #[expect(deprecated, reason = "the replacement only adds an error value")]
    unsafe {
        NSDictionary::<NSString, AnyObject>::dictionaryWithContentsOfURL(&url)
    }
}

fn text(table: &InfoTable, key: &str) -> Option<String> {
    let value = table.objectForKey(&NSString::from_str(key))?.downcast::<NSString>().ok()?.to_string();
    (!value.trim().is_empty()).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempApp(PathBuf);

    impl TempApp {
        fn new(file: &str, info: &str) -> Self {
            let root = std::env::temp_dir().join(format!("gloss-chosen-{}", uuid::Uuid::new_v4()));
            let app = root.join(file);
            std::fs::create_dir_all(app.join("Contents/Resources/en.lproj")).unwrap();
            let plist = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>example.{}</string>{info}</dict></plist>"#,
                uuid::Uuid::new_v4()
            );
            std::fs::write(app.join("Contents/Info.plist"), plist).unwrap();
            Self(app)
        }
    }

    impl Drop for TempApp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
        }
    }

    fn entry(key: &str, value: &str) -> String {
        format!("<key>{key}</key><string>{value}</string>")
    }

    #[test]
    fn a_program_is_known_by_the_name_it_runs_under_not_by_its_file() {
        let both = entry("CFBundleName", "Editor Core") + &entry("CFBundleDisplayName", "Code");
        assert_eq!(running_name(&TempApp::new("Visual Editor.app", &both).0).as_deref(), Some("Code"));
        let only_name = TempApp::new("Visual Editor.app", &entry("CFBundleName", "Code"));
        assert_eq!(running_name(&only_name.0).as_deref(), Some("Code"));
        assert_eq!(running_name(&TempApp::new("Visual Editor.app", "").0).as_deref(), Some("Visual Editor"));
    }

    #[test]
    fn a_translated_name_comes_first() {
        let info = entry("CFBundleDisplayName", "Plain") + &entry("CFBundleDevelopmentRegion", "en");
        let strings = TempApp::new("File.app", &info);
        std::fs::write(
            strings.0.join("Contents/Resources/en.lproj/InfoPlist.strings"),
            "\"CFBundleDisplayName\" = \"Translated\";\n",
        )
        .unwrap();
        assert_eq!(running_name(&strings.0).as_deref(), Some("Translated"));

        let table = TempApp::new("File.app", &info);
        std::fs::write(
            table.0.join("Contents/Resources/InfoPlist.loctable"),
            r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>en</key><dict><key>CFBundleDisplayName</key><string>From the table</string></dict></dict></plist>"#,
        )
        .unwrap();
        assert_eq!(running_name(&table.0).as_deref(), Some("From the table"));
    }

    #[test]
    fn anything_but_an_app_has_no_name() {
        let folder = TempApp::new("Folder", "");
        assert_eq!(running_name(&folder.0), None);
        assert_eq!(running_name(Path::new("/nowhere/Missing.app")), None);
    }

    /// The rule against this Mac: every open app must be found under the name
    /// macOS shows for it. By hand, because it depends on what is open.
    #[test]
    #[ignore = "reads the apps open on this Mac"]
    fn the_bundle_name_matches_every_app_open_now() {
        let mut different_file = 0;
        for running in NSWorkspace::sharedWorkspace().runningApplications().iter() {
            if running.activationPolicy() != objc2_app_kit::NSApplicationActivationPolicy::Regular {
                continue;
            }
            let (Some(url), Some(name)) = (running.bundleURL(), running.localizedName()) else { continue };
            let Some(bundle) = NSBundle::bundleWithURL(&url) else { continue };
            let file = url.lastPathComponent().map(|file| file.to_string()).unwrap_or_default();
            let name = name.to_string();
            let found = bundle_name(&bundle).unwrap_or_else(|| file.trim_end_matches(".app").to_owned());
            println!("{file}: {name}");
            assert_eq!(found, name, "{file}");
            different_file += usize::from(file.trim_end_matches(".app") != name);
        }
        for (path, name) in [
            ("/System/Applications/Image Playground.app", "Playground"),
            ("/System/Applications/VoiceMemos.app", "Voice Memos"),
        ] {
            println!("{path}: {:?}, expected {name} in English", running_name(Path::new(path)));
        }
        println!("{different_file} open apps have another file name");
    }
}
