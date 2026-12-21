import type { MicrophoneAccess, Overview } from "./types";

// Notices that General no longer shows: the first is outdated (the app sends
// your own keys now), the second repeats the Accessibility alert above it.
const HIDDEN_NOTICES = new Set([
  "This workspace uses your own OpenRouter key, which the desktop app cannot send yet.",
  "Allow gloss to control your computer for checks and the dictation key, then try again.",
]);

export function hiddenGeneralNotice(notice: string): boolean {
  return HIDDEN_NOTICES.has(notice);
}

// The one status line on General: a shortcut error first, then a notice.
// Quota numbers are never shown here.
export function generalStatus(
  overview: Pick<Overview, "shortcutError" | "account">,
): { text: string; kind: "error" | "notice" } | null {
  if (overview.shortcutError) return { text: overview.shortcutError, kind: "error" };
  const notice = overview.account.notice;
  if (notice && !hiddenGeneralNotice(notice)) return { text: notice, kind: "notice" };
  return null;
}

// What the Microphone row shows. An app version that cannot read the access
// offers only the way to System Settings, never a guessed "Allowed".
export type MicrophoneView = "allowed" | "off" | "notAsked" | "unknown" | "none";

function microphoneView(access: MicrophoneAccess | undefined): MicrophoneView {
  switch (access) {
    case "granted": return "allowed";
    case "missing": return "off";
    case "notAsked": return "notAsked";
    case "notRequired": return "none";
    default: return "unknown";
  }
}

// The Check as I type switch is the user's on/off preference; macOS consent
// is separate. While consent is off the preference stays saved and checking
// resumes by itself on grant (the native permission monitor restarts the
// field watcher), so General only notes that checking is waiting.
export function checkAsYouTypeNote(
  overview: Pick<Overview, "os" | "accessibility" | "settings">,
): string {
  if (overview.os !== "macos" || overview.accessibility !== "missing" || !overview.settings.checkAsYouType) return "";
  return "Waiting for Accessibility";
}

// Only a missing permission needs the person; a platform that does not ask
// for it has nothing to fix.
export function permissionView(
  overview: Pick<Overview, "os" | "accessibility" | "microphone">,
): { accessibility: "allowed" | "off"; microphone: MicrophoneView; macos: boolean } {
  return {
    accessibility: overview.accessibility === "missing" ? "off" : "allowed",
    microphone: microphoneView(overview.microphone),
    macos: overview.os === "macos",
  };
}

// How far a "?" text must move sideways to stay inside the window, for every
// "?" of the settings window. Zero when it already fits or is not shown.
export function tipShift(box: { left: number; right: number; width: number }, windowWidth: number, margin = 8): number {
  if (box.width === 0) return 0;
  if (box.left < margin) return Math.round(margin - box.left);
  if (box.right > windowWidth - margin) return Math.round(windowWidth - margin - box.right);
  return 0;
}

// The channel comes from the build's own version (CARGO_PKG_VERSION via the
// overview): a prerelease suffix such as -alpha or -preview marks the build.
// No suffix, no badge — nothing to edit by hand in a release manifest.
export function buildChannelLabel(versionText: string): string {
  const suffix = /-(alpha|preview|beta|rc)(?:\.|-|$)/i.exec(versionText.trim());
  return suffix ? suffix[1].toUpperCase() : "";
}
