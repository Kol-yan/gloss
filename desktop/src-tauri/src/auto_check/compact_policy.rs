//! Pure compact-window lifecycle policy: which notices close the compact
//! window opened from the badge, and why. No AppKit, no windows, no logging
//! here; the reader maps the decision to a hide with a reason code.

/// Typed reason for every compact close path. The reader logs one line with
/// the static code (`as_str`) on each actual hide, never any field text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompactHideReason {
    SourceEdited,
    SourceFieldChanged,
    SourceClickedOrTyped,
    OtherApp,
    Privacy,
    /// The focus went empty or unreadable while the privacy gate stayed
    /// allowed: a plain loss, never a privacy boundary. Logged as
    /// `focus-lost` so the next live log tells the two apart.
    FocusLost,
    Escape,
    #[cfg(test)]
    AcceptDismiss,
    PanelDismiss,
    /// The observed source field was destroyed or the source window moved or
    /// resized: the drawn geometry no longer matches the screen.
    SourceMoved,
    SourceClosed,
    /// The source window is hidden, minimized, moved or gone, found by the
    /// recheck timer (hiding has no observer notification).
    SourceChanged,
}

impl CompactHideReason {
    pub fn as_str(self) -> &'static str {
        match self {
            CompactHideReason::SourceEdited => "source-edited",
            CompactHideReason::SourceFieldChanged => "source-field-changed",
            CompactHideReason::SourceClickedOrTyped => "source-click-or-type",
            CompactHideReason::OtherApp => "other-app",
            CompactHideReason::Privacy => "privacy",
            CompactHideReason::FocusLost => "focus-lost",
            CompactHideReason::Escape => "escape",
            #[cfg(test)]
            CompactHideReason::AcceptDismiss => "accept-dismiss",
            CompactHideReason::PanelDismiss => "panel-dismiss",
            CompactHideReason::SourceMoved => "source-moved",
            CompactHideReason::SourceClosed => "source-closed",
            CompactHideReason::SourceChanged => "source-changed",
        }
    }
}

/// Input snapshot for one close decision. All pids are Accessibility pids;
/// `own_pid` is gloss itself (badge/compact windows must never close it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompactSnapshot {
    pub compact_open: bool,
    pub observed_pid: Option<i32>,
    pub front_pid: Option<i32>,
    pub own_pid: Option<i32>,
    pub source_token: Option<u64>,
    pub event_token: Option<u64>,
    pub text_changed: bool,
}

/// Whether an AX notice for `event_pid` may close the compact. Notices are
/// honoured only when the source app is still frontmost and the event comes
/// from the observed source process; own-window activations, late notices
/// from a previous source, and refreshes while gloss is front never close.
pub fn notice_closes(notice: NoticeKind, snap: CompactSnapshot) -> Option<CompactHideReason> {
    if !snap.compact_open {
        return None;
    }
    // Frontmost-surface gate: only the observed source app in front counts.
    // Own activation or another app is handled by the activation path, and a
    // notice arriving after the front moved on is stale.
    match (snap.front_pid, snap.observed_pid) {
        (Some(front), Some(observed)) if front == observed => {}
        _ => return None,
    }
    match notice {
        #[cfg(test)]
        NoticeKind::ValueChanged => Some(CompactHideReason::SourceEdited),
        #[cfg(test)]
        NoticeKind::FocusChanged => {
            let same = match (snap.source_token, snap.event_token) {
                (Some(a), Some(b)) => a == b,
                _ => false,
            };
            if same && !snap.text_changed { None } else { Some(CompactHideReason::SourceFieldChanged) }
        }
        // Same-field caret/selection refresh while the notice carries no new
        // text must not close: Chromium reposts selection on focus return.
        NoticeKind::SelectionChanged => {
            if snap.text_changed {
                Some(CompactHideReason::SourceEdited)
            } else {
                None
            }
        }
        // Destroyed and moved geometry is decided by `geometry_closes`, which
        // also holds under gloss's own key window.
        NoticeKind::ElementDestroyed
        | NoticeKind::AppDeactivated
        | NoticeKind::WindowMoved
        | NoticeKind::WindowResized => None,
    }
}

/// Source geometry notices that invalidate what is drawn for the field: the
/// underlines, the hover card, the badge and the field itself. They apply
/// even while gloss's own key window holds focus, because the geometry they
/// describe is gone or has moved. Delayed value and selection notices keep
/// their own rules above.
pub fn geometry_closes(notice: NoticeKind) -> Option<CompactHideReason> {
    match notice {
        NoticeKind::ElementDestroyed => Some(CompactHideReason::SourceClosed),
        NoticeKind::WindowMoved | NoticeKind::WindowResized => Some(CompactHideReason::SourceMoved),
        #[cfg(test)]
        NoticeKind::FocusChanged | NoticeKind::ValueChanged => None,
        NoticeKind::SelectionChanged | NoticeKind::AppDeactivated => None,
    }
}

/// Which app activation closes the compact: any real switch away from the
/// source counts, except gloss's own badge/panel activation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[expect(clippy::enum_variant_names, reason = "variant names mirror the AppKit notifications")]
pub enum ActivationKind {
    SourceFront,
    OwnFront,
    OtherFront,
}

pub fn activation_closes(kind: ActivationKind, compact_open: bool) -> Option<CompactHideReason> {
    if !compact_open {
        return None;
    }
    match kind {
        ActivationKind::OtherFront => Some(CompactHideReason::OtherApp),
        // Back in the source after own focus means the person clicked back
        // into the text: the compact closes. Same-field AX noise arriving
        // without an activation never closes (see `notice_closes`).
        ActivationKind::SourceFront => Some(CompactHideReason::SourceClickedOrTyped),
        ActivationKind::OwnFront => None,
    }
}

/// Position-only click/typing signals (no key text) close the compact only
/// when they target the still-front source app and never gloss's own window.
pub fn pointer_closes_source_click(
    compact_open: bool,
    source_front: bool,
    own_window: bool,
) -> Option<CompactHideReason> {
    if compact_open && source_front && !own_window { Some(CompactHideReason::SourceClickedOrTyped) } else { None }
}

/// Snapshot for one position-only press: the origin pid captured at the
/// callback moment plus the still-current front pid at handling time. Both
/// must be the source: a queued source press arriving after an own
/// activation (or any switch) must not close the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PressSnapshot {
    pub compact_open: bool,
    pub source_pid: Option<i32>,
    pub observed_pid: Option<i32>,
    pub origin_pid: Option<i32>,
    pub current_pid: Option<i32>,
    pub current_is_own: bool,
}

pub fn press_closes(snap: PressSnapshot) -> Option<CompactHideReason> {
    if !snap.compact_open || snap.current_is_own {
        return None;
    }
    let (Some(origin), Some(current)) = (snap.origin_pid, snap.current_pid) else {
        return None;
    };
    if origin != current {
        return None;
    }
    let known = snap.source_pid == Some(origin) || snap.observed_pid == Some(origin);
    pointer_closes_source_click(true, known, false)
}

/// Which notification arrived, without AppKit types (mirrors `Notice`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeKind {
    #[cfg(test)]
    FocusChanged,
    #[cfg(test)]
    ValueChanged,
    SelectionChanged,
    WindowMoved,
    WindowResized,
    ElementDestroyed,
    AppDeactivated,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open() -> CompactSnapshot {
        CompactSnapshot {
            compact_open: true,
            observed_pid: Some(100),
            front_pid: Some(100),
            own_pid: Some(200),
            source_token: Some(7),
            event_token: Some(7),
            text_changed: false,
        }
    }

    #[test]
    fn own_activation_and_late_selection_do_not_close() {
        // Failing-before demonstration: the old code closed unconditionally on
        // AppDeactivated and SelectionChanged; the policy keeps both open.
        assert_eq!(notice_closes(NoticeKind::AppDeactivated, open()), None);
        assert_eq!(notice_closes(NoticeKind::SelectionChanged, open()), None);
        assert_eq!(activation_closes(ActivationKind::OwnFront, true), None);
        // Returning to the source after own focus (click back) closes.
        assert_eq!(activation_closes(ActivationKind::SourceFront, true), Some(CompactHideReason::SourceClickedOrTyped));
        // Stale notice after the front moved on never closes.
        let stale = CompactSnapshot { front_pid: Some(300), ..open() };
        assert_eq!(notice_closes(NoticeKind::ValueChanged, stale), None);
        // Delayed old-source event arriving while gloss's own window is
        // front never closes either; the activation path owns that case.
        let delayed_own = CompactSnapshot { front_pid: Some(200), ..open() };
        assert_eq!(notice_closes(NoticeKind::ValueChanged, delayed_own), None);
        assert_eq!(notice_closes(NoticeKind::AppDeactivated, delayed_own), None);
        assert_eq!(notice_closes(NoticeKind::SelectionChanged, delayed_own), None);
        // Own-front refresh with the same field never closes.
        let own = CompactSnapshot { front_pid: Some(200), ..open() };
        assert_eq!(notice_closes(NoticeKind::ValueChanged, own), None);
    }

    #[test]
    fn real_source_edits_clicks_and_other_apps_close() {
        assert_eq!(notice_closes(NoticeKind::ValueChanged, open()), Some(CompactHideReason::SourceEdited));
        let edited = CompactSnapshot { text_changed: true, ..open() };
        assert_eq!(notice_closes(NoticeKind::SelectionChanged, edited), Some(CompactHideReason::SourceEdited));
        let other_field = CompactSnapshot { event_token: Some(9), ..open() };
        assert_eq!(notice_closes(NoticeKind::FocusChanged, other_field), Some(CompactHideReason::SourceFieldChanged));
        assert_eq!(activation_closes(ActivationKind::OtherFront, true), Some(CompactHideReason::OtherApp));
        assert_eq!(pointer_closes_source_click(true, true, false), Some(CompactHideReason::SourceClickedOrTyped));
        assert_eq!(pointer_closes_source_click(true, true, true), None, "own window clicks never close");
        assert_eq!(pointer_closes_source_click(true, false, false), None, "background clicks never close");
        // Press gate: origin and still-current front must both be the source.
        let press = |origin: Option<i32>, current: Option<i32>, own: bool| {
            press_closes(PressSnapshot {
                compact_open: true,
                source_pid: Some(100),
                observed_pid: Some(100),
                origin_pid: origin,
                current_pid: current,
                current_is_own: own,
            })
        };
        assert_eq!(press(Some(100), Some(100), false), Some(CompactHideReason::SourceClickedOrTyped));
        // Queued source press arriving after own activation must not close.
        assert_eq!(press(Some(100), Some(200), true), None);
        assert_eq!(press(Some(100), Some(100), true), None, "own current front never closes");
        assert_eq!(press(Some(100), Some(300), false), None, "front moved on meanwhile");
        assert_eq!(press(Some(300), Some(300), false), None, "foreign press never closes");
        assert_eq!(press(None, Some(100), false), None);
        assert_eq!(notice_closes(NoticeKind::ValueChanged, CompactSnapshot { compact_open: false, ..open() }), None);
    }

    #[test]
    fn chromium_badge_to_compact_sequence_stays_open_until_source_click() {
        // Synthetic Chromium sequence: badge opens compact while the source
        // stays front; own badge activation, late selection and refresh carry
        // the same token and no new text, so nothing closes; a real source
        // click (position-only) closes with a typed reason.
        let snap = open();
        assert_eq!(activation_closes(ActivationKind::OwnFront, snap.compact_open), None);
        assert_eq!(notice_closes(NoticeKind::AppDeactivated, snap), None);
        assert_eq!(notice_closes(NoticeKind::SelectionChanged, snap), None);
        assert_eq!(notice_closes(NoticeKind::FocusChanged, snap), None, "same-field return carries no new text");
        assert_eq!(
            pointer_closes_source_click(snap.compact_open, true, false),
            Some(CompactHideReason::SourceClickedOrTyped)
        );
    }

    #[test]
    fn every_reason_has_a_stable_code_and_no_text() {
        let reasons = [
            (CompactHideReason::SourceEdited, "source-edited"),
            (CompactHideReason::SourceFieldChanged, "source-field-changed"),
            (CompactHideReason::SourceClickedOrTyped, "source-click-or-type"),
            (CompactHideReason::OtherApp, "other-app"),
            (CompactHideReason::Privacy, "privacy"),
            (CompactHideReason::FocusLost, "focus-lost"),
            (CompactHideReason::Escape, "escape"),
            (CompactHideReason::AcceptDismiss, "accept-dismiss"),
            (CompactHideReason::PanelDismiss, "panel-dismiss"),
            (CompactHideReason::SourceMoved, "source-moved"),
            (CompactHideReason::SourceClosed, "source-closed"),
            (CompactHideReason::SourceChanged, "source-changed"),
        ];
        for (reason, code) in reasons {
            assert_eq!(reason.as_str(), code);
        }
    }

    #[test]
    fn destroyed_and_moved_geometry_closes_even_under_the_own_key() {
        // The geometry notices are not part of `notice_closes`: they hold
        // without the front or key gates, because the drawn position is gone.
        assert_eq!(geometry_closes(NoticeKind::ElementDestroyed), Some(CompactHideReason::SourceClosed));
        assert_eq!(geometry_closes(NoticeKind::WindowMoved), Some(CompactHideReason::SourceMoved));
        assert_eq!(geometry_closes(NoticeKind::WindowResized), Some(CompactHideReason::SourceMoved));
        assert_eq!(notice_closes(NoticeKind::ElementDestroyed, open()), None);
        assert_eq!(notice_closes(NoticeKind::WindowMoved, open()), None);
        // Delayed value and selection notices keep their rules: no geometry close.
        assert_eq!(geometry_closes(NoticeKind::ValueChanged), None);
        assert_eq!(geometry_closes(NoticeKind::SelectionChanged), None);
        assert_eq!(geometry_closes(NoticeKind::FocusChanged), None);
        assert_eq!(geometry_closes(NoticeKind::AppDeactivated), None);
    }
}
