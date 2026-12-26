//! Terminal programs: checks start switched off there.
//!
//! What stands in a terminal is commands and program output, not writing. Each
//! terminal is put on the Block list once, under the name macOS gives it, and
//! from then on the list is the person's: a terminal they take off stays off
//! the list. Dictation does not use the list and works everywhere.

use crate::settings::{Settings, normalize_program_names, program_is_disabled};

/// Known by bundle id, because the name can be translated or changed.
pub const TERMINALS: &[&str] = &[
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.mitchellh.ghostty",
    "dev.warp.Warp-Stable",
    "dev.warp.Warp-Preview",
    "com.github.wez.wezterm",
    "net.kovidgoyal.kitty",
    "org.alacritty",
    "io.alacritty",
    "co.zeit.hyper",
    "org.tabby",
    "com.raphaelamorim.rio",
    "dev.commandline.waveterm",
    "com.cmuxterm.app",
    "fun.tw93.kaku",
    "com.termius-dmg.mac",
    "com.termius.mac",
    "org.electerm.electerm",
    "com.yourcompany.cool-retro-term",
];

/// Switches checks off in the terminal `bundle`, which runs as `name`, unless
/// that was settled before. True when the settings changed.
pub fn settle(settings: &mut Settings, bundle: &str, name: &str) -> bool {
    let Some(known) = TERMINALS.iter().find(|terminal| terminal.eq_ignore_ascii_case(bundle)) else { return false };
    let name = name.trim();
    if name.is_empty() || settings.settled_terminals.iter().any(|settled| settled == known) {
        return false;
    }
    settings.settled_terminals.push((*known).to_owned());
    // Whoever moved the badge in a terminal wants it there.
    let wanted = settings.badge_places.contains_key(*known);
    if !wanted && !program_is_disabled(name, &settings.disabled_programs) {
        // In front: a full list drops its last names.
        settings.disabled_programs.insert(0, name.to_owned());
        settings.disabled_programs = normalize_program_names(std::mem::take(&mut settings.disabled_programs));
    }
    true
}

/// Settles every terminal installed on this Mac, so all of them are on the
/// Block list before the first text is read.
#[cfg(target_os = "macos")]
pub fn settle_installed(settings: &mut Settings) -> bool {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;

    let mut changed = false;
    for bundle in TERMINALS {
        if settings.settled_terminals.iter().any(|settled| settled == bundle) {
            continue;
        }
        let name = NSWorkspace::sharedWorkspace()
            .URLForApplicationWithBundleIdentifier(&NSString::from_str(bundle))
            .and_then(|url| url.path())
            .and_then(|path| crate::app_choice::running_name(std::path::Path::new(&path.to_string())));
        if let Some(name) = name {
            changed |= settle(settings, bundle, &name);
        }
    }
    changed
}

/// Settles a terminal installed later, the moment it comes to the front and
/// before anything in it is read.
#[cfg(target_os = "macos")]
pub fn settle_front(state: &crate::state::AppState, bundle: &str, name: &str) -> bool {
    let mut settings = crate::state::lock(&state.settings);
    if !settle(&mut settings, bundle, name) {
        return false;
    }
    // Not saved means the same step runs again after a restart.
    if state.store.save(&settings).is_err() {
        log::warn!("[gloss] terminals: the Block list could not be saved");
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::checking_suppressed;

    #[test]
    fn a_terminal_is_switched_off_once_and_stays_as_the_person_leaves_it() {
        let mut settings = Settings::default();
        assert!(settle(&mut settings, "com.apple.Terminal", "Terminal"));
        assert!(settle(&mut settings, "com.googlecode.iterm2", "iTerm2"));
        assert_eq!(settings.disabled_programs, ["iTerm2", "Terminal"]);
        assert!(checking_suppressed("Terminal", &settings));
        let read = crate::auto_check::read_if_enabled("Terminal", &settings, || panic!("the text was read"));
        assert!(read.is_none());

        // Taken off the list, saved, loaded by a later version.
        settings.disabled_programs.retain(|name| name != "Terminal");
        let stored = serde_json::to_string(&settings).unwrap();
        let mut later: Settings = serde_json::from_str(&stored).unwrap();
        assert!(!settle(&mut later, "com.apple.Terminal", "Terminal"));
        assert!(!checking_suppressed("Terminal", &later));
        assert!(checking_suppressed("iTerm2", &later));
    }

    #[test]
    fn an_earlier_decision_about_a_terminal_is_kept() {
        let mut settings = Settings { disabled_programs: vec!["Notes".into(), "ghostty".into()], ..Default::default() };
        settings.badge_places.insert("com.apple.Terminal".into(), "field-right".into());
        assert!(settle(&mut settings, "com.mitchellh.ghostty", "Ghostty"));
        assert!(settle(&mut settings, "com.apple.Terminal", "Terminal"));
        assert_eq!(settings.disabled_programs, ["Notes", "ghostty"], "blocked once, and the moved badge stays");
        assert!(!settle(&mut settings, "com.apple.Terminal", "Terminal"));
    }

    #[test]
    fn the_name_macos_gives_counts_and_other_apps_are_left_alone() {
        let mut settings = Settings::default();
        let translated = "\u{7ec8}\u{7aef}";
        assert!(settle(&mut settings, "com.apple.Terminal", translated));
        assert!(checking_suppressed(translated, &settings));
        assert!(!settle(&mut settings, "com.apple.TextEdit", "TextEdit"));
        assert!(!settle(&mut settings, "org.alacritty", " "), "a program without a name is asked again");
        assert_eq!(settings.disabled_programs, [translated]);
    }

    #[test]
    fn a_full_list_still_takes_the_terminal() {
        let mut settings =
            Settings { disabled_programs: (0..100).map(|at| format!("App {at}")).collect(), ..Default::default() };
        assert!(settle(&mut settings, "org.tabby", "Tabby"));
        assert!(checking_suppressed("Tabby", &settings));
    }

    /// Every Mac has Terminal; its name depends on the language of the Mac.
    #[cfg(target_os = "macos")]
    #[test]
    fn terminals_on_this_mac_are_found_by_bundle_id() {
        let mut settings = Settings::default();
        assert!(settle_installed(&mut settings));
        assert!(settings.settled_terminals.contains(&"com.apple.Terminal".to_owned()));
        assert_eq!(settings.settled_terminals.len(), settings.disabled_programs.len());
        assert!(!settle_installed(&mut settings), "once is enough");
    }
}
