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

// The state of the browser extension, beside the address it can use.
export function extensionLinkLabel(link: Overview["extensionLink"]): string {
  if (link === "connected") return "Extension connected";
  if (link === "reconnecting") return "Extension reconnecting…";
  return link === "none" ? "Extension not connected" : "";
}

// How far a "?" text must move sideways to stay inside the window, for every
// "?" of the settings window. Zero when it already fits or is not shown.
export function tipShift(box: { left: number; right: number; width: number }, windowWidth: number, margin = 8): number {
  if (box.width === 0) return 0;
  if (box.left < margin) return Math.round(margin - box.left);
  if (box.right > windowWidth - margin) return Math.round(windowWidth - margin - box.right);
  return 0;
}

// The version line of the sidebar: "gloss 0.1.0 Alpha (build 12)". The channel
// comes from the build's own version (CARGO_PKG_VERSION via the overview), so
// nothing is edited by hand for a release. A local build has no build number.
export function versionLine(overview: Pick<Overview, "version" | "build">): string {
  const numbers = overview.version.trim().split("-")[0];
  const channel = /-(alpha|preview|beta|rc)(?:\.|-|$)/i.exec(overview.version.trim())?.[1].toLowerCase();
  const name = channel === "rc" ? " RC" : channel ? ` ${channel[0].toUpperCase()}${channel.slice(1)}` : "";
  return `gloss ${numbers}${name}${overview.build ? ` (build ${overview.build})` : ""}`;
}

// What "Copy version" puts on the clipboard for a bug report: the exact
// versions, on one line.
export function versionDetails(overview: Pick<Overview, "version" | "build" | "engineVersion" | "os">): string {
  return [
    `gloss ${overview.version}${overview.build ? ` (build ${overview.build})` : ""}`,
    ...(overview.engineVersion ? [`engine ${overview.engineVersion}`] : []),
    overview.os === "macos" ? "macOS" : overview.os,
  ].join(", ");
}
