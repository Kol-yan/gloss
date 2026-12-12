//! Metadata-only ownership guard for writing assistance.
//!
//! The gloss browser extension owns the fields it checks. It marks every
//! eligible field with one exact DOM class token, which Chromium exposes to
//! Accessibility as `AXDOMClassList` (an array of class strings; Apple SDK
//! `AXWebConstants.h` defines the attribute, Chromium splits the DOM class
//! attribute into tokens). While the marker is visible on the focused field
//! or within a small bounded ancestor chain, the Mac app must not read text,
//! run a local check, ask the model or draw a badge.
//!
//! This module keeps the decision pure and free of AppKit so the native
//! adapter, fixture trees and tests exercise the same algorithm. Every read
//! is metadata only: role and class tokens. No value, selection, text or
//! sibling is requested.

/// The one class token the extension sets on a field it owns. Compared by
/// exact equality, never by substring or prefix.
pub(crate) const MARKER_CLASS: &str = "gloss-extension-owned";

/// How many nodes the ancestor walk may inspect, starting at the focus.
/// Sixteen covers a browser field's usual wrapper chain without touching a
/// whole accessibility tree.
pub(crate) const MAX_ANCESTRY: usize = 16;

/// How many direct children a focused wrapper may offer as fallback
/// candidates. Each candidate's ancestry is still bounded by
/// [`MAX_ANCESTRY`]; the cap keeps a large native group from turning the
/// metadata precheck into a full tree walk.
pub(crate) const MAX_FALLBACK_CANDIDATES: usize = 32;

/// Result of checking the fallback candidates of a wrapper.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CandidateVerdict {
    /// Every candidate was inspected and none carries the marker.
    Clear,
    /// A candidate or its bounded ancestry carries the marker.
    Owned,
    /// The candidate set is too large or a candidate could not be read, so no
    /// value may be probed beneath it.
    Unverified,
}

/// Check a bounded candidate set before any value probe. A set larger than
/// [`MAX_FALLBACK_CANDIDATES`] is `Unverified` without inspecting a single
/// candidate, so a marker beyond the budget can never let a value be read.
/// `owned` returns `None` for a candidate whose metadata could not be read.
pub(crate) fn candidates_verdict(
    count: usize,
    mut owned: impl FnMut(usize) -> Option<bool>,
) -> CandidateVerdict {
    if count > MAX_FALLBACK_CANDIDATES {
        return CandidateVerdict::Unverified;
    }
    for index in 0..count {
        match owned(index) {
            Some(true) => return CandidateVerdict::Owned,
            None => return CandidateVerdict::Unverified,
            Some(false) => {}
        }
    }
    CandidateVerdict::Clear
}

/// Metadata read for one accessibility node: its role and DOM class tokens.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SurfaceMeta {
    pub role: String,
    pub classes: Vec<String>,
}

/// Whether the class list carries the exact ownership marker. `AXDOMClassList`
/// is already split into tokens; a token that merely contains the marker is a
/// different class and does not count.
pub(crate) fn has_marker(classes: &[String]) -> bool {
    classes.iter().any(|class| class == MARKER_CLASS)
}

/// Whether the walk stops after inspecting this node. The marker is checked
/// on the node itself first; the walk never crosses a document, window or
/// application boundary.
fn stops_ancestry(role: &str) -> bool {
    matches!(role, "AXWebArea" | "AXDocument" | "AXWindow" | "AXApplication")
}

/// Walks from `root` through parent metadata only. Returns true when the
/// exact marker appears at the root or within [`MAX_ANCESTRY`] nodes. The
/// walk never asks for children, siblings or values.
pub(crate) fn ancestry_owned<T>(
    root: T,
    parent: &mut impl FnMut(&T) -> Option<T>,
    meta: &mut impl FnMut(&T) -> SurfaceMeta,
) -> bool {
    let mut node = root;
    for _ in 0..MAX_ANCESTRY {
        let current = meta(&node);
        if has_marker(&current.classes) {
            return true;
        }
        if stops_ancestry(&current.role) {
            return false;
        }
        let Some(next) = parent(&node) else {
            return false;
        };
        node = next;
    }
    false
}

/// The native decision: a focus element or its selected fallback is owned
/// when either metadata chain carries the marker. Checking both covers a
/// focused wrapper whose actual field was selected through the fallback.
pub(crate) fn ownership_blocks<T>(
    focus: T,
    fallback: Option<T>,
    parent: &mut impl FnMut(&T) -> Option<T>,
    meta: &mut impl FnMut(&T) -> SurfaceMeta,
) -> bool {
    if ancestry_owned(focus, parent, meta) {
        return true;
    }
    fallback.is_some_and(|fallback| ancestry_owned(fallback, parent, meta))
}

/// The combined writing guard: privacy first, then a secure focus, then the
/// extension marker. A denied privacy surface never reaches the metadata
/// reader, and a secure focus never reaches the ownership walk. Only an
/// allowed, non-secure, unmarked surface returns true.
pub(crate) fn writing_allowed(
    privacy_denied: impl FnOnce() -> bool,
    secure_focus: impl FnOnce() -> bool,
    extension_owned: impl FnOnce() -> bool,
) -> bool {
    if privacy_denied() {
        return false;
    }
    if secure_focus() {
        return false;
    }
    !extension_owned()
}

/// What one metadata scan of the focused element found. `Unfinished` means
/// the scan ran out of nodes, depth or children before it could rule a
/// password field out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ScanOutcome {
    Clear,
    /// A positively identified password field; the label names how.
    Secure(&'static str),
    Unfinished,
}

/// Label for a field whose role says it is a secure text field.
pub(crate) const REASON_SECURE_ROLE: &str = "secure-text-role";
/// Label for a field whose subrole says it is a password field.
pub(crate) const REASON_PASSWORD_SUBROLE: &str = "password-subrole";
/// Label for a focus whose scan could not be finished and is not yet known.
pub(crate) const REASON_SCAN_UNFINISHED: &str = "scan-unfinished";

/// Remembers the focus element that last scanned clear. A click or a caret
/// move inside a rich editor keeps the same focus element, and its scan can
/// run out of budget on a bigger tree without the field becoming a password
/// field; that case stays allowed. Only a positive secure verdict, a focus on
/// a different element or a never-verified element is denied. Pure: the
/// native adapter and the tests share this one decision.
#[derive(Debug)]
pub(crate) struct ScanMemo<T> {
    clear: Option<T>,
}

impl<T> Default for ScanMemo<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> ScanMemo<T> {
    pub(crate) const fn new() -> Self {
        Self { clear: None }
    }

    /// `Ok(())` when the focus may be read or drawn, otherwise the reason
    /// code of the denial (a static label, never field text).
    pub(crate) fn decide(
        &mut self,
        root: T,
        outcome: ScanOutcome,
        same: impl FnOnce(&T, &T) -> bool,
    ) -> Result<(), &'static str> {
        match outcome {
            ScanOutcome::Clear => {
                self.clear = Some(root);
                Ok(())
            }
            ScanOutcome::Secure(reason) => {
                self.clear = None;
                Err(reason)
            }
            ScanOutcome::Unfinished => {
                if self.clear.as_ref().is_some_and(|known| same(known, &root)) {
                    return Ok(());
                }
                self.clear = None;
                Err(REASON_SCAN_UNFINISHED)
            }
        }
    }

    /// Forgets the remembered element (focus left the app or a hard boundary).
    pub(crate) fn forget(&mut self) {
        self.clear = None;
    }
}

/// Logs a denial reason once per change, so a draw guard asked many times per
/// second prints one line for one denial. `None` (allowed) re-arms it.
#[derive(Debug, Default)]
pub(crate) struct ReasonLog {
    last: Option<&'static str>,
}

impl ReasonLog {
    pub(crate) const fn new() -> Self {
        Self { last: None }
    }

    /// The reason to log now, or `None` when it repeats the last one or the
    /// surface is allowed.
    pub(crate) fn changed(&mut self, reason: Option<&'static str>) -> Option<&'static str> {
        if self.last == reason {
            return None;
        }
        self.last = reason;
        reason
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(role: &str, classes: &[&str]) -> SurfaceMeta {
        SurfaceMeta { role: role.to_owned(), classes: classes.iter().map(|class| (*class).to_owned()).collect() }
    }

    fn owned_path(path: &[SurfaceMeta]) -> bool {
        let mut parent = |index: &usize| (*index + 1 < path.len()).then_some(*index + 1);
        let mut metadata = |index: &usize| path[*index].clone();
        ancestry_owned(0usize, &mut parent, &mut metadata)
    }

    fn fixture(name: &str) -> (Vec<SurfaceMeta>, Option<Vec<SurfaceMeta>>) {
        let text = match name {
            "chrome_marked" => include_str!("../../tests/fixtures/accessibility/chrome_ownership_marked.json"),
            "chrome_unmarked" => include_str!("../../tests/fixtures/accessibility/chrome_ownership_unmarked.json"),
            "dia_marked" => include_str!("../../tests/fixtures/accessibility/dia_ownership_marked.json"),
            "dia_unmarked" => include_str!("../../tests/fixtures/accessibility/dia_ownership_unmarked.json"),
            "nested_ancestor" => include_str!("../../tests/fixtures/accessibility/ownership_nested_ancestor.json"),
            "fallback_wrapper" => include_str!("../../tests/fixtures/accessibility/ownership_fallback_wrapper.json"),
            "secure_marked" => include_str!("../../tests/fixtures/accessibility/ownership_secure_marked.json"),
            "secure_unmarked" => include_str!("../../tests/fixtures/accessibility/ownership_secure_unmarked.json"),
            "native_unmarked" => include_str!("../../tests/fixtures/accessibility/ownership_native_unmarked.json"),
            "focused_window_only" => include_str!("../../tests/fixtures/accessibility/ownership_focused_window_only.json"),
            _ => panic!("unknown ownership fixture"),
        };
        let value: serde_json::Value = serde_json::from_str(text).expect("fixture parses");
        let parse = |nodes: &serde_json::Value| -> Vec<SurfaceMeta> {
            nodes
                .as_array()
                .expect("path array")
                .iter()
                .map(|node| SurfaceMeta {
                    role: node.get("role").and_then(|role| role.as_str()).unwrap_or_default().to_owned(),
                    classes: node
                        .get("classes")
                        .and_then(|classes| classes.as_array())
                        .map(|classes| classes.iter().filter_map(|class| class.as_str().map(str::to_owned)).collect())
                        .unwrap_or_default(),
                })
                .collect()
        };
        let focus = parse(value.get("focus").expect("focus path"));
        let fallback = value.get("fallback").map(parse);
        (focus, fallback)
    }

    fn fixture_owned(name: &str) -> bool {
        let (focus, fallback) = fixture(name);
        owned_path(&focus) || fallback.as_deref().is_some_and(owned_path)
    }

    #[test]
    fn exact_class_token_matches_only_the_marker() {
        assert!(has_marker(&["gloss-extension-owned".to_owned()]));
        assert!(has_marker(&["other".to_owned(), "gloss-extension-owned".to_owned()]));
        assert!(!has_marker(&["gloss-extension-owned-other".to_owned()]));
        assert!(!has_marker(&["not-gloss-extension-owned".to_owned()]));
        assert!(!has_marker(&["GLOSS-EXTENSION-OWNED".to_owned()]));
        assert!(!has_marker(&[]));
    }

    #[test]
    fn marked_browser_fields_are_owned_and_unmarked_pairs_are_not() {
        assert!(fixture_owned("chrome_marked"), "Chrome field marker owns the surface");
        assert!(!fixture_owned("chrome_unmarked"), "the same Chrome tree without the marker stays available");
        assert!(fixture_owned("dia_marked"), "Dia contenteditable marker owns the surface");
        assert!(!fixture_owned("dia_unmarked"), "the same Dia tree without the marker stays available");
    }

    #[test]
    fn a_marker_on_a_nested_ancestor_is_found() {
        assert!(fixture_owned("nested_ancestor"));
    }

    #[test]
    fn a_marker_on_the_selected_fallback_element_is_found() {
        assert!(fixture_owned("fallback_wrapper"));
        // The focused wrapper alone has no marker, so the fallback is what
        // makes the decision.
        let (focus, fallback) = fixture("fallback_wrapper");
        assert!(!owned_path(&focus), "the focused wrapper is unmarked");
        assert!(fallback.as_deref().is_some_and(owned_path), "the selected fallback carries the marker");
    }

    #[test]
    fn secure_marked_and_unmarked_fixtures_classify_by_marker_only() {
        assert!(fixture_owned("secure_marked"));
        assert!(!fixture_owned("secure_unmarked"));
        // Secure always wins before ownership is consulted.
        let mut ownership_calls = 0;
        assert!(!writing_allowed(
            || false,
            || true,
            || {
                ownership_calls += 1;
                true
            }
        ));
        assert_eq!(ownership_calls, 0, "a secure focus never reaches the ownership walk");
    }

    #[test]
    fn a_marked_focused_window_root_is_owned() {
        assert!(fixture_owned("focused_window_only"), "a window-only root marker owns the surface");
    }

    #[test]
    fn native_fields_without_a_marker_stay_available() {
        assert!(!fixture_owned("native_unmarked"));
    }

    #[test]
    fn the_walk_stops_at_document_window_and_application_roles() {
        for role in ["AXWebArea", "AXDocument", "AXWindow", "AXApplication"] {
            let path = [meta("AXGroup", &[]), meta(role, &[]), meta("AXGroup", &[MARKER_CLASS])];
            assert!(!owned_path(&path), "the marker above {role} is never inspected");
        }
        // A marker on the boundary node itself still counts.
        let path = [meta("AXGroup", &[]), meta("AXWindow", &[MARKER_CLASS])];
        assert!(owned_path(&path));
    }

    #[test]
    fn the_ancestor_walk_is_bounded() {
        let mut path: Vec<SurfaceMeta> = (0..MAX_ANCESTRY).map(|_| meta("AXGroup", &[])).collect();
        path.push(meta("AXGroup", &[MARKER_CLASS]));
        assert!(!owned_path(&path), "a marker beyond the bounded chain is not inspected");
        path[MAX_ANCESTRY - 1] = meta("AXGroup", &[MARKER_CLASS]);
        assert!(owned_path(&path), "the last inspected node still counts");
    }

    #[test]
    fn privacy_and_secure_checks_run_before_ownership() {
        let mut secure_calls = 0;
        let mut ownership_calls = 0;
        assert!(!writing_allowed(
            || true,
            || {
                secure_calls += 1;
                true
            },
            || {
                ownership_calls += 1;
                true
            },
        ));
        assert_eq!((secure_calls, ownership_calls), (0, 0), "privacy denial stops the guard first");

        let mut ownership_calls = 0;
        assert!(!writing_allowed(
            || false,
            || true,
            || {
                ownership_calls += 1;
                true
            },
        ));
        assert_eq!(ownership_calls, 0, "secure focus stops the guard before ownership");

        assert!(writing_allowed(|| false, || false, || false), "an unmarked surface allows writing");
        assert!(!writing_allowed(|| false, || false, || true), "the marker blocks writing");
    }

    #[test]
    fn a_candidate_set_over_budget_denies_before_a_late_marker_is_seen() {
        let mut visited = 0usize;
        let verdict = candidates_verdict(MAX_FALLBACK_CANDIDATES + 1, |index| {
            visited += 1;
            Some(index == MAX_FALLBACK_CANDIDATES)
        });
        assert_eq!(verdict, CandidateVerdict::Unverified, "an unverified set denies");
        assert_eq!(visited, 0, "no candidate is inspected, so no value probe can follow");
    }

    #[test]
    fn a_candidate_set_at_budget_finds_the_last_marker() {
        let mut visited = 0usize;
        let verdict = candidates_verdict(MAX_FALLBACK_CANDIDATES, |index| {
            visited += 1;
            Some(index == MAX_FALLBACK_CANDIDATES - 1)
        });
        assert_eq!(verdict, CandidateVerdict::Owned, "the last inspected candidate counts");
        assert_eq!(visited, MAX_FALLBACK_CANDIDATES);
    }

    #[test]
    fn an_unreadable_candidate_denies() {
        let verdict = candidates_verdict(2, |index| if index == 1 { None } else { Some(false) });
        assert_eq!(verdict, CandidateVerdict::Unverified);
    }

    #[test]
    fn ownership_blocks_checks_the_focus_and_then_the_fallback() {
        let nodes = [
            meta("AXGroup", &[]),
            meta("AXWebArea", &[]),
            meta("AXTextField", &[MARKER_CLASS]),
            meta("AXGroup", &[]),
            meta("AXWebArea", &[]),
        ];
        let mut parent = |index: &usize| match *index {
            0 => Some(1),
            1 => None,
            2 => Some(3),
            3 => Some(4),
            _ => None,
        };
        let mut metadata = |index: &usize| nodes[*index].clone();
        assert!(ownership_blocks(0usize, Some(2usize), &mut parent, &mut metadata));
        let mut metadata = |index: &usize| nodes[*index].clone();
        assert!(!ownership_blocks(0usize, None, &mut parent, &mut metadata));
    }

    #[test]
    fn a_known_clear_element_stays_allowed_when_a_rescan_is_unfinished() {
        let mut memo = ScanMemo::<u32>::default();
        let same = |a: &u32, b: &u32| a == b;
        assert_eq!(memo.decide(7, ScanOutcome::Clear, same), Ok(()));
        assert_eq!(memo.decide(7, ScanOutcome::Unfinished, same), Ok(()), "a click in the same field");
        assert_eq!(memo.decide(7, ScanOutcome::Unfinished, same), Ok(()), "and again");
    }

    #[test]
    fn an_unfinished_scan_of_a_new_element_is_denied() {
        let mut memo = ScanMemo::<u32>::default();
        let same = |a: &u32, b: &u32| a == b;
        assert_eq!(memo.decide(1, ScanOutcome::Unfinished, same), Err(REASON_SCAN_UNFINISHED));
        assert_eq!(memo.decide(7, ScanOutcome::Clear, same), Ok(()));
        assert_eq!(memo.decide(8, ScanOutcome::Unfinished, same), Err(REASON_SCAN_UNFINISHED));
        assert_eq!(memo.decide(7, ScanOutcome::Unfinished, same), Err(REASON_SCAN_UNFINISHED), "the memo was dropped");
    }

    #[test]
    fn a_positive_secure_verdict_always_denies_and_forgets() {
        let mut memo = ScanMemo::<u32>::default();
        let same = |a: &u32, b: &u32| a == b;
        assert_eq!(memo.decide(7, ScanOutcome::Clear, same), Ok(()));
        assert_eq!(memo.decide(7, ScanOutcome::Secure(REASON_PASSWORD_SUBROLE), same), Err(REASON_PASSWORD_SUBROLE));
        assert_eq!(memo.decide(7, ScanOutcome::Unfinished, same), Err(REASON_SCAN_UNFINISHED));
    }

    #[test]
    fn the_reason_log_prints_a_denial_once_until_the_surface_is_allowed() {
        let mut log = ReasonLog::default();
        assert_eq!(log.changed(None), None);
        assert_eq!(log.changed(Some("scan-unfinished")), Some("scan-unfinished"));
        assert_eq!(log.changed(Some("scan-unfinished")), None);
        assert_eq!(log.changed(Some("password-subrole")), Some("password-subrole"));
        assert_eq!(log.changed(None), None);
        assert_eq!(log.changed(Some("password-subrole")), Some("password-subrole"));
    }
}
