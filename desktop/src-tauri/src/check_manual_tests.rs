use super::*;
use crate::platform::{Clipboard, EditKey, Permission, Platform, PlatformError};
use std::sync::Mutex;

struct ManualField {
    value: Mutex<TextField>,
    undo: Mutex<Option<TextField>>,
    reject_accessibility_write: Mutex<bool>,
    clipboard_attempts: Mutex<usize>,
}

impl ManualField {
    fn new(value: &str, selection: (usize, usize)) -> Self {
        Self {
            value: Mutex::new(TextField {
                value: value.into(),
                selection: Some(selection),
                frame: None,
                editable: true,
                token: 41,
                slice: None,
                dom_backed: false,
                #[cfg(target_os = "macos")]
                lease: None,
            }),
            undo: Mutex::new(None),
            reject_accessibility_write: Mutex::new(false),
            clipboard_attempts: Mutex::new(0),
        }
    }

    fn update_while_panel_is_open(&self, value: &str, selection: (usize, usize)) {
        let mut field = self.value.lock().unwrap();
        field.value = value.into();
        field.selection = Some(selection);
    }

    fn undo(&self) {
        if let Some(before) = self.undo.lock().unwrap().take() {
            *self.value.lock().unwrap() = before;
        }
    }

    fn reject_accessibility_write(&self) {
        *self.reject_accessibility_write.lock().unwrap() = true;
    }
}

impl Platform for ManualField {
    fn focused_app(&self) -> Option<FocusedApp> {
        Some(FocusedApp { pid: 41 })
    }

    fn read_text_field(&self, field: &TextField) -> Option<TextField> {
        let current = self.value.lock().unwrap().clone();
        (current.token == field.token).then_some(current)
    }

    fn write_field_text(&self, _field: &TextField, text: &str) -> bool {
        let mut field = self.value.lock().unwrap();
        *self.undo.lock().unwrap() = Some(field.clone());
        field.value = text.into();
        field.selection = Some((crate::text::utf16_len(text), 0));
        true
    }

    fn select_field_range(&self, field: &TextField, start: usize, length: usize) -> bool {
        let mut current = self.value.lock().unwrap();
        if current.token != field.token || start + length > crate::text::utf16_len(&current.value) {
            return false;
        }
        current.selection = Some((start, length));
        true
    }

    fn replace_field_selection(&self, field: &TextField, text: &str) -> bool {
        if *self.reject_accessibility_write.lock().unwrap() {
            return false;
        }
        let mut current = self.value.lock().unwrap();
        if current.token != field.token {
            return false;
        }
        let Some((start, length)) = current.selection else { return false };
        let units: Vec<u16> = current.value.encode_utf16().collect();
        let end = start + length;
        if end > units.len() {
            return false;
        }
        let Ok(before) = String::from_utf16(&units[..start]) else { return false };
        let Ok(after) = String::from_utf16(&units[end..]) else { return false };
        *self.undo.lock().unwrap() = Some(current.clone());
        current.value = format!("{before}{text}{after}");
        current.selection = Some((start + crate::text::utf16_len(text), 0));
        true
    }

    fn focused_field_is_secure(&self) -> bool {
        false
    }

    fn is_own_app(&self, _app: FocusedApp) -> bool {
        false
    }

    fn activate(&self, _app: FocusedApp) -> bool {
        false
    }

    fn selected_text(&self) -> Option<String> {
        let field = self.value.lock().unwrap();
        selection::selected_range(&field.value, field.selection)
    }

    fn wait_for_modifier_release(&self) {}

    fn send_edit_key(&self, _key: EditKey) -> Result<(), PlatformError> {
        Err(PlatformError::Keystroke)
    }

    fn clipboard(&self) -> Result<Box<dyn Clipboard>, PlatformError> {
        *self.clipboard_attempts.lock().unwrap() += 1;
        Err(PlatformError::Clipboard)
    }

    fn accessibility(&self) -> Permission {
        Permission::Granted
    }

    fn request_accessibility(&self) {}

    fn open_privacy_settings(&self, _pane: PrivacyPane) -> bool {
        false
    }
}

fn selected_case(field_text: &str, selected: &str) -> (ManualField, TextField, CheckResult) {
    let byte_start = field_text.rfind(selected).expect("selected occurrence is present");
    let start = crate::text::utf16_len(&field_text[..byte_start]);
    let field = ManualField::new(field_text, (start, crate::text::utf16_len(selected)));
    let captured_field = field.value.lock().unwrap().clone();
    let selected_text = selection::capture(&field, Some(&captured_field)).expect("capture the exact selection");
    assert_eq!(selected_text, selected);
    let fix_start = selected_text.find("go").expect("selected text contains the target");
    let suggestion = Suggestion {
        id: "manual-go".into(),
        source: "ai".into(),
        category: crate::api::SuggestionCategory::Error,
        start: crate::text::utf16_len(&selected_text[..fix_start]),
        end: crate::text::utf16_len(&selected_text[..fix_start + 2]),
        original: "go".into(),
        replacement: "went".into(),
        reason: String::new(),
        meaning_change: false,
        meaning: None,
        decision_key: None,
        ipa: None,
        origin: None,
        word: None,
        quiet: false,
    };
    let result = CheckResult {
        text: crate::text::normalize(&selected_text),
        response: ProofreadResponse {
            text_hash: "manual-selection".into(),
            suggestions: vec![suggestion],
            unknown: None,
            outdated: None,
            held_back: None,
            text_epoch: None,
            decisions_revision: None,
            settings_revision: None,
        },
        session: None,
        recordable_ids: Vec::new(),
        source: Source::Field { field: captured_field.clone(), previous: captured_field.value.clone() },
        automatic: false,
    };
    (field, captured_field, result)
}

fn apply_confirmed(platform: &ManualField, result: &CheckResult) -> Result<(String, String), String> {
    match apply_manual_selection(platform, result, &["manual-go".into()])? {
        Some(crate::auto_check::accept::Applied::Written { text, before, .. }) => Ok((text, before)),
        Some(crate::auto_check::accept::Applied::Refused(_)) => {
            Err("the source field refused or could not confirm the selected write".into())
        }
        None => Err("the exact source selection was not available".into()),
    }
}

#[test]
fn manual_check_updates_only_the_selected_copy_of_a_repeated_phrase_and_undo_restores_it() {
    let original = "Keep 😀 this. She go home. The middle stays. She go home. End stays.";
    let selected = "She go home.";
    let expected = "Keep 😀 this. She go home. The middle stays. She went home. End stays.";
    let (platform, _field, result) = selected_case(original, selected);

    let (confirmed, _before) = apply_confirmed(&platform, &result).expect("write_back confirms the selected fix");
    assert_eq!(confirmed, expected, "the exact selected occurrence changes and the surrounding field remains");
    platform.undo();
    assert_eq!(platform.value.lock().unwrap().value, original, "Undo restores the field as it was");
}

#[test]
fn manual_check_keeps_text_around_a_selection_in_the_middle_of_the_field() {
    let original = "Prefix remains. She go home. Suffix remains.";
    let selected = "She go home.";
    let expected = "Prefix remains. She went home. Suffix remains.";
    let (platform, _field, result) = selected_case(original, selected);

    let (confirmed, _before) = apply_confirmed(&platform, &result).expect("write_back confirms the selected fix");
    assert_eq!(confirmed, expected, "Apply preserves the prefix and suffix around the selection");
}

#[test]
fn manual_check_shifts_a_proven_selection_after_a_prefix_edit_while_the_panel_is_open() {
    let original = "Prefix. She go home. Suffix.";
    let selected = "She go home.";
    let (platform, _field, result) = selected_case(original, selected);
    let changed = "New 😀 prefix. Prefix. She go home. Suffix.";
    let expected = "New 😀 prefix. Prefix. She went home. Suffix.";
    let new_start = crate::text::utf16_len("New 😀 prefix. Prefix. ");
    platform.update_while_panel_is_open(changed, (new_start, crate::text::utf16_len(selected)));

    let (confirmed, _before) = apply_confirmed(&platform, &result).expect("write_back proves and shifts the selection");
    assert_eq!(confirmed, expected, "the new prefix remains and the exact unchanged selection is corrected");
}

#[test]
fn manual_check_refuses_if_the_selected_text_changed_while_the_panel_was_open() {
    let original = "Prefix. She go home. Suffix.";
    let selected = "She go home.";
    let (platform, _field, result) = selected_case(original, selected);
    let changed = "Prefix. She went home. Suffix.";
    let selection_start = crate::text::utf16_len("Prefix. ");
    platform.update_while_panel_is_open(changed, (selection_start, crate::text::utf16_len("She went home.")));

    let applied = apply_manual_selection(&platform, &result, &["manual-go".into()])
        .expect("preparing the original selection is valid");
    assert!(
        matches!(
            applied,
            Some(crate::auto_check::accept::Applied::Refused(crate::auto_check::write_back::Refusal::SentenceChanged))
        ),
        "a changed selected sentence must be refused"
    );
    assert_eq!(platform.value.lock().unwrap().value, changed, "refusal writes nothing");
}

#[test]
fn manual_check_does_not_send_global_paste_when_accessibility_rejects_the_write() {
    let original = "Prefix. She go home. Suffix.";
    let (platform, _field, result) = selected_case(original, "She go home.");
    platform.reject_accessibility_write();

    let applied = apply_manual_selection(&platform, &result, &["manual-go".into()])
        .expect("preparing the captured selection is valid");
    assert!(matches!(
        applied,
        Some(crate::auto_check::accept::Applied::Refused(crate::auto_check::write_back::Refusal::AppRefused))
    ));
    assert_eq!(*platform.clipboard_attempts.lock().unwrap(), 0, "manual check never sends a global paste");
    assert_eq!(platform.value.lock().unwrap().value, original, "refusal leaves the field unchanged");
}
