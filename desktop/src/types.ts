// Payloads from the Rust side (src-tauri/src/state.rs and check.rs). The
// suggestion shape is the server's own (src/shared/contracts.ts).

/** "partial": only some apps are allowed (macOS 27.3 and newer). */
export type Permission = "granted" | "partial" | "missing" | "notRequired";

/** Microphone access as the system reports it; "notAsked" until the first dictation. */
export type MicrophoneAccess = Exclude<Permission, "partial"> | "notAsked";

export interface QuotaState {
  used: number;
  limit: number;
  unlimited?: boolean;
}

export interface Settings {
  serverUrl: string;
  checkShortcut: string;
  /** "Off" when dictation starts only from the menu. */
  dictationShortcut: string;
  /** The key the Dictation switch gives back; empty when none is remembered. */
  dictationKey?: string;
  dictationMaxDurationMinutes: 5 | 15 | 30;
  checkAsYouType: boolean;
  /** Ask GitHub once a day whether a newer version is out. */
  checkForUpdates?: boolean;
  /** Light or dark for every window; "system" follows macOS. */
  appearance?: "system" | "light" | "dark";
  disabledPrograms: string[];
}

export interface Account {
  signedIn: boolean;
  displayName: string | null;
  accessMode: string | null;
  aiEnabled: boolean | null;
  checks: QuotaState | null;
  dictationSeconds: QuotaState | null;
  notice: string | null;
  remembered: boolean;
  shortcutPressed: boolean;
}

export interface Overview {
  settings: Settings;
  currentProgram: string | null;
  /** Regular apps currently running; may be absent from older builds. */
  availablePrograms?: string[];
  account: Account;
  os: string;
  accessibility: Permission;
  /** What macOS calls the settings section for it. */
  accessSection?: string;
  /** Missing from an older app version, which could not read it. */
  microphone?: MicrophoneAccess;
  shortcutError: string | null;
  /** "on" while the right Option monitor runs; "off" otherwise. */
  inputMonitoring: "on" | "off";
  version: string;
  /** The release build number; none in a local build. */
  build?: string | null;
  /** The version the running engine reported; none until it answers. */
  engineVersion?: string | null;
  /** Why the last check did not finish, as the app's own record says. */
  problem?: { kind: string; provider?: string | null; target?: string | null } | null;
  /** Why the engine cannot open the saved data, in one sentence. */
  engineProblem?: string | null;
  /** A newer version of the app; null while looking for one is off. */
  newVersion?: string | null;
  /** Whether the list of versions was read lately. */
  versionChecked?: boolean;
  /** The browser extension's link to the app; macOS only. */
  extensionLink?: "connected" | "reconnecting" | "none";
}

/** What macOS says about opening gloss at login. */
export type LoginItem = "unavailable" | "off" | "on" | "blocked";

export type SuggestionCategory = "error" | "style" | "expression";

export interface Suggestion {
  id: string;
  source: string;
  category: SuggestionCategory;
  start: number;
  end: number;
  original: string;
  replacement: string;
  reason: string;
  meaningChange: boolean;
  meaning: string | null;
  ipa?: string | null;
}

export type PanelAction = "openSettings" | "grantAccessibility" | "openMicrophoneSettings";

export type PanelView =
  | { phase: "idle" }
  | { phase: "checking"; preview: string }
  | { phase: "ready"; text: string; suggestions: Suggestion[]; quota: QuotaState | null; heldBack?: boolean }
  | { phase: "notice"; title: string; detail: string; action: PanelAction | null };

export function remaining(quota: QuotaState | null): number | null {
  return quota && !quota.unlimited ? Math.max(0, Math.floor(quota.limit - quota.used)) : null;
}
