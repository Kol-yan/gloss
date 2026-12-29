import { statusLineFor, type StatusLineModel } from "../../src/shared/suggestions/ui/status-line";
import type { LoginItem, MicrophoneAccess, Overview } from "./types";

// Notices that General no longer shows: the first is outdated (the app sends
// your own keys now), the second repeats the Accessibility alert above it.
const HIDDEN_NOTICES = new Set([
  "This workspace uses your own OpenRouter key, which the desktop app cannot send yet.",
  "Allow gloss again for checks and the dictation key.",
]);

export function hiddenGeneralNotice(notice: string): boolean {
  return HIDDEN_NOTICES.has(notice);
}

const UPDATE_TARGETS: Record<string, string> = {
  "Update gloss for Mac.": "update_app",
  "Update gloss at the address in use.": "update_server",
};

// The one line at the bottom of the window. It is only for what has no row of
// its own: a version that no longer fits first, then the engine and the
// account, and last, while nothing is wrong, a newer version. Everything else
// is said in the row that has the problem.
export function windowNotice(
  overview: Pick<Overview, "account" | "engineProblem" | "newVersion">,
): StatusLineModel | null {
  const line = (severity: StatusLineModel["severity"], text: string, reason: string, retry = true): StatusLineModel =>
    ({ severity, text, action: retry ? { id: "retry", label: "Try again" } : null, reason, autoHideMs: null });
  const newer = overview.newVersion ? statusLineFor({ kind: "new_version", version: overview.newVersion }) : null;
  const notice = overview.account.notice;
  if (notice && UPDATE_TARGETS[notice]) {
    const update = statusLineFor({ kind: "update", target: UPDATE_TARGETS[notice] });
    // "Try again" would sound as if the update itself had failed.
    const wayOut = UPDATE_TARGETS[notice] === "update_app" ? newer?.action : null;
    return update && { ...update, action: wayOut ?? { id: "retry", label: "Check again" } };
  }
  const engine = overview.engineProblem;
  if (engine && /newer version of gloss/i.test(engine)) {
    return { ...line("error", "Update gloss for Mac", engine, false), action: newer?.action ?? null };
  }
  if (!notice || hiddenGeneralNotice(notice)) return newer;
  if (/^Can't reach gloss/.test(notice)) return statusLineFor({ kind: "offline" });
  if (/^Cloud checking is switched off/.test(notice)) return line("warn", "AI checks are off", notice, false);
  if (/workspace has ended/.test(notice)) return line("warn", "Signed out", notice);
  return line("warn", "gloss needs attention", notice);
}

// The quiet answer beside "Check for updates". A newer version is said by the
// line at the bottom instead.
export function updateNote(overview: Pick<Overview, "newVersion" | "versionChecked" | "settings">): string {
  return overview.settings.checkForUpdates !== false && overview.versionChecked && !overview.newVersion ? "Up to date" : "";
}

// The line in the "Open at login" row. `wanted` is what the person just asked
// for, null when the state was only read.
export function loginLine(state: LoginItem, wanted: boolean | null): StatusLineModel | null {
  if (state === "blocked") return statusLineFor({ kind: "login_item_off" });
  if (wanted === null || state === "unavailable" || (state === "on") === wanted) return null;
  return statusLineFor({ kind: "login_item_refused" });
}

// Which shortcut rows a failed registration belongs to. The app reports one
// sentence without naming the key. A right-side key is watched by the app
// itself and never registered, so then the check shortcut is the only suspect.
export function shortcutProblemRows(
  overview: Pick<Overview, "shortcutError" | "settings">,
): Array<"check" | "dictation"> {
  if (!overview.shortcutError) return [];
  return ["RightCommand", "RightOption", "RightControl", "Off"].includes(overview.settings.dictationShortcut)
    ? ["check"] : ["check", "dictation"];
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
  return "Waiting for access";
}

// Only a missing permission needs the person; a platform that does not ask
// for it has nothing to fix.
export function permissionView(
  overview: Pick<Overview, "os" | "accessibility" | "microphone">,
): { accessibility: "allowed" | "some" | "off"; microphone: MicrophoneView; macos: boolean } {
  return {
    accessibility: overview.accessibility === "missing" ? "off" : overview.accessibility === "partial" ? "some" : "allowed",
    microphone: microphoneView(overview.microphone),
    macos: overview.os === "macos",
  };
}

// The line in the "Access to your apps" row; null when every app is allowed.
export function accessLine(
  overview: Pick<Overview, "os" | "accessibility" | "accessSection"> & { settings?: Pick<Overview["settings"], "dictationShortcut"> }, settingsFailed: boolean,
): StatusLineModel | null {
  if (overview.os !== "macos") return null;
  const dictationKey = overview.settings?.dictationShortcut !== "Off";
  switch (permissionView(overview).accessibility) {
    case "allowed": return null;
    case "some": return statusLineFor({ kind: "permission_partial", dictationKey });
    case "off": return statusLineFor({
      kind: "permission_off", permission: "accessibility", settingsFailed, section: overview.accessSection, dictationKey,
    });
  }
}

// macOS renamed the section, and its name says little by itself, so it stays
// behind the "?".
export function accessSectionTip(section: string | undefined): string {
  return `In macOS this is ${section ?? "Accessibility"}.`;
}

// The state of the browser extension, beside the address it can use.
export function extensionLinkLabel(link: Overview["extensionLink"]): string {
  if (link === "connected") return "Extension connected";
  if (link === "reconnecting") return "Extension reconnecting…";
  return link === "none" ? "Extension not connected" : "";
}

// How far a "?" text must move sideways to stay inside the window, for every
// "?" of the settings window. `start` is where the page begins, right of the
// sidebar. Zero when it already fits or is not shown.
export function tipShift(box: { left: number; right: number; width: number }, windowWidth: number, margin = 8, start = 0): number {
  if (box.width === 0) return 0;
  if (box.left < start + margin) return Math.round(start + margin - box.left);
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
