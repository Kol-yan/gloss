//! The native messaging manifests: one small file per browser that names the
//! app's helper and the only extension IDs a browser may start it for.
//!
//! A browser looks for these files in its own folder in the home directory.
//! The app writes a file only for browsers that have such a folder already,
//! touches no other file there and never asks for a password.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

/// The name the extension asks for (`HOST_NAME` in
/// `extension/lib/native-link.mjs`).
pub(super) const HOST_NAME: &str = "li.gloss.desktop";

/// The ID the Chrome Web Store gives the listing. It is known once there is a
/// draft: write it here and in `extension/lib/handover.mjs`, and release this
/// app before the listing is published (docs/releasing.md). Empty names nobody.
const CHROME_STORE_ID: &str = "";
/// Chromium extension IDs that may connect. The first follows from the public
/// key the packager writes into every build but the store's
/// (`extension/packaging/build.ts`). A test keeps both in step with the extension.
const EXTENSION_IDS: [&str; 2] = ["eopbffapghhildghekakcmpejicjnfib", CHROME_STORE_ID];
/// The Firefox add-on ID from `extension/manifest.json`. Unlike the random
/// address Firefox gives the add-on's pages, it is the same everywhere.
const FIREFOX_ID: &str = "{e29035ac-6fe1-400e-9267-aadecd6a5123}";

struct Browser {
    name: &'static str,
    /// Exists once the browser has run on this Mac.
    folder: &'static str,
    /// Where it looks for manifests.
    manifests: &'static str,
    firefox: bool,
}

const fn chromium(name: &'static str, folder: &'static str, manifests: &'static str) -> Browser {
    Browser { name, folder, manifests, firefox: false }
}

/// Paths in `~/Library/Application Support`. Chromium looks in
/// `NativeMessagingHosts` of its user data folder; the folders of Chrome,
/// Chromium and Edge and the one of Firefox are in the browsers' own
/// documentation, the others are the user data folders those browsers use.
const BROWSERS: [Browser; 8] = [
    chromium("Chrome", "Google/Chrome", "Google/Chrome/NativeMessagingHosts"),
    chromium("Chromium", "Chromium", "Chromium/NativeMessagingHosts"),
    chromium("Edge", "Microsoft Edge", "Microsoft Edge/NativeMessagingHosts"),
    chromium("Brave", "BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser/NativeMessagingHosts"),
    chromium("Arc", "Arc/User Data", "Arc/User Data/NativeMessagingHosts"),
    chromium("Dia", "Dia/User Data", "Dia/User Data/NativeMessagingHosts"),
    chromium("Vivaldi", "Vivaldi", "Vivaldi/NativeMessagingHosts"),
    Browser { name: "Firefox", folder: "Firefox", manifests: "Mozilla/NativeMessagingHosts", firefox: true },
];

fn extension_ids() -> impl Iterator<Item = &'static str> {
    EXTENSION_IDS.into_iter().filter(|id| !id.is_empty())
}

/// Whether the browser started the helper for this extension.
pub(super) fn is_gloss_extension(caller: &str) -> bool {
    caller == FIREFOX_ID
        || caller
            .strip_prefix("chrome-extension://")
            .is_some_and(|id| extension_ids().any(|known| known == id.strip_suffix('/').unwrap_or(id)))
}

fn manifest(firefox: bool, helper: &str) -> String {
    let mut manifest = serde_json::json!({
        "name": HOST_NAME,
        "description": "Connects the gloss extension with gloss for Mac",
        "path": helper,
        "type": "stdio",
    });
    if firefox {
        manifest["allowed_extensions"] = serde_json::json!([FIREFOX_ID]);
    } else {
        let origins: Vec<String> = extension_ids().map(|id| format!("chrome-extension://{id}/")).collect();
        manifest["allowed_origins"] = serde_json::json!(origins);
    }
    format!("{manifest:#}\n")
}

/// Keeps the manifests right while the app runs. A browser that failed once is
/// left alone until the next start, so a refusal by macOS is not asked again.
#[derive(Default)]
pub(super) struct Manifests {
    given_up: Vec<&'static str>,
}

impl Manifests {
    /// Writes the manifest of every browser on this Mac whose file is missing
    /// or names another place, and returns the browsers it wrote.
    pub(super) fn refresh(&mut self, support: &Path, helper: &Path) -> Vec<&'static str> {
        let Some(helper) = helper.to_str() else { return Vec::new() };
        let mut written = Vec::new();
        for browser in &BROWSERS {
            if self.given_up.contains(&browser.name) || !support.join(browser.folder).is_dir() {
                continue;
            }
            match put(&support.join(browser.manifests), &manifest(browser.firefox, helper)) {
                Ok(true) => written.push(browser.name),
                Ok(false) => {}
                Err(error) => {
                    log::warn!("{} cannot connect the extension: {error}", browser.name);
                    self.given_up.push(browser.name);
                }
            }
        }
        written
    }
}

/// Puts one manifest in place. Returns whether the file changed.
fn put(folder: &Path, text: &str) -> io::Result<bool> {
    let file = folder.join(format!("{HOST_NAME}.json"));
    match fs::symlink_metadata(&file) {
        Ok(found) if !found.is_file() => return Err(io::Error::other("the manifest is not an ordinary file")),
        Ok(_) => {
            let mut current = Vec::new();
            fs::File::open(&file)?.take(64 * 1024).read_to_end(&mut current)?;
            if current == text.as_bytes() {
                return Ok(false);
            }
            if !may_replace(&current) {
                return Err(io::Error::other("the manifest belongs to another program"));
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    fs::create_dir_all(folder)?;
    // A browser may read at any moment: the new file appears complete.
    let draft: PathBuf = folder.join(format!(".{HOST_NAME}.{}", std::process::id()));
    let _ = fs::remove_file(&draft);
    let written = fs::File::create_new(&draft)
        .and_then(|mut target| target.write_all(text.as_bytes()))
        .and_then(|()| fs::rename(&draft, &file));
    if written.is_err() {
        let _ = fs::remove_file(&draft);
    }
    written.map(|()| true)
}

/// A file under our name that says it is someone else's stays. A broken one is
/// an interrupted write.
fn may_replace(current: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(current).map_or(true, |manifest| manifest["name"] == HOST_NAME)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser_link::tests::TestFolder;

    fn read(file: &Path) -> serde_json::Value {
        serde_json::from_slice(&fs::read(file).expect("manifest")).expect("JSON")
    }

    #[test]
    fn every_installed_browser_gets_a_manifest_and_no_other() {
        let home = TestFolder::new("hosts");
        for browser in &BROWSERS[1..] {
            fs::create_dir_all(home.path().join(browser.folder)).expect("browser folder");
        }
        let helper = Path::new("/Applications/gloss.app/Contents/MacOS/gloss-browser-link");
        let mut manifests = Manifests::default();
        assert_eq!(manifests.refresh(home.path(), helper).len(), 7);
        assert!(!home.path().join("Google").exists(), "Chrome is not installed");
        for browser in &BROWSERS[1..] {
            let found = read(&home.path().join(browser.manifests).join("li.gloss.desktop.json"));
            assert_eq!(found["name"], "li.gloss.desktop");
            assert_eq!(found["type"], "stdio");
            assert_eq!(found["path"], helper.to_str().unwrap());
            let allowed = if browser.firefox { &found["allowed_extensions"] } else { &found["allowed_origins"] };
            let expected = if browser.firefox {
                serde_json::json!([FIREFOX_ID])
            } else {
                let ids = extension_ids().map(|id| format!("chrome-extension://{id}/"));
                serde_json::json!(ids.collect::<Vec<_>>())
            };
            assert_eq!(*allowed, expected, "{}", browser.name);
            let files = fs::read_dir(home.path().join(browser.manifests)).expect("folder").count();
            assert_eq!(files, 1, "no draft stays behind for {}", browser.name);
        }
        assert!(manifests.refresh(home.path(), helper).is_empty(), "nothing to do the second time");
    }

    #[test]
    fn a_moved_app_and_a_browser_installed_later_are_picked_up() {
        let home = TestFolder::new("hosts-moved");
        fs::create_dir_all(home.path().join("Vivaldi")).expect("browser folder");
        let mut manifests = Manifests::default();
        manifests.refresh(home.path(), Path::new("/old/gloss-browser-link"));
        fs::create_dir_all(home.path().join("Firefox")).expect("browser folder");
        assert_eq!(manifests.refresh(home.path(), Path::new("/new/gloss-browser-link")), ["Vivaldi", "Firefox"]);
        for folder in ["Vivaldi", "Mozilla"] {
            let found = read(&home.path().join(folder).join("NativeMessagingHosts/li.gloss.desktop.json"));
            assert_eq!(found["path"], "/new/gloss-browser-link");
        }
    }

    #[test]
    fn files_of_other_programs_stay_as_they_are() {
        let home = TestFolder::new("hosts-foreign");
        let folder = home.path().join("Vivaldi/NativeMessagingHosts");
        fs::create_dir_all(&folder).expect("folder");
        fs::write(folder.join("com.example.other.json"), "theirs").expect("other file");
        let ours = folder.join("li.gloss.desktop.json");
        fs::write(&ours, r#"{"name":"com.example.other"}"#).expect("foreign content");
        let helper = Path::new("/a/gloss-browser-link");
        assert!(Manifests::default().refresh(home.path(), helper).is_empty());
        assert_eq!(fs::read_to_string(&ours).unwrap(), r#"{"name":"com.example.other"}"#);

        // A link is never followed to a file somewhere else.
        let elsewhere = home.path().join("elsewhere.json");
        fs::write(&elsewhere, "keep").expect("target");
        fs::remove_file(&ours).expect("remove");
        std::os::unix::fs::symlink(&elsewhere, &ours).expect("link");
        assert!(Manifests::default().refresh(home.path(), helper).is_empty());
        assert_eq!(fs::read_to_string(&elsewhere).unwrap(), "keep");

        // Half a file is our own interrupted write.
        fs::remove_file(&ours).expect("remove");
        fs::write(&ours, r#"{"name":"li.gl"#).expect("broken");
        assert_eq!(Manifests::default().refresh(home.path(), helper), ["Vivaldi"]);
        assert_eq!(fs::read_to_string(folder.join("com.example.other.json")).unwrap(), "theirs");
    }

    #[test]
    fn only_the_gloss_extension_is_named() {
        for (caller, allowed) in [
            ("chrome-extension://eopbffapghhildghekakcmpejicjnfib/", true),
            ("chrome-extension://eopbffapghhildghekakcmpejicjnfib", true),
            ("{e29035ac-6fe1-400e-9267-aadecd6a5123}", true),
            ("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/", false),
            ("eopbffapghhildghekakcmpejicjnfib", false),
            ("moz-extension://3f8a1c52-6f0e-4b7e-9d55-0c1f2a3b4d5e", false),
            ("chrome-extension:///", false),
            ("chrome-extension://", false),
            ("", false),
        ] {
            assert_eq!(is_gloss_extension(caller), allowed, "{caller}");
        }
    }

    #[test]
    fn the_ids_are_the_ones_the_extension_ships_with() {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../../../../extension/manifest.json")).expect("extension manifest");
        assert_eq!(manifest["browser_specific_settings"]["gecko"]["id"], FIREFOX_ID);
    }
}
