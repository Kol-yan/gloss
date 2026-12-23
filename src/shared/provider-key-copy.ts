// Every sentence the website shows about a provider key. Which one fits depends
// on where the key lives (`MeResponse.keySource`): a key kept in this browser
// is added in Settings, a key kept on the server is managed in the Mac app, and
// this website must then never ask for one.
import { modelSetupErrorMessage, type MeResponse } from "./contracts";

export type KeySource = MeResponse["keySource"];

const ADD_OWN_KEY = "Add your own provider key";
const GUEST_UNAVAILABLE = "Free guest access is unavailable right now.";

export const OWN_KEY_HEADING = "Continue with your own provider key";
export const TURNSTILE_ACCESS_LEDE =
  "Complete the security check to use free guest access, or continue with your own provider key.";
export const VERIFICATION_OR_OWN_KEY =
  `Free guest access needs verification in this browser. ${ADD_OWN_KEY} to continue.`;

/** Why the key form is shown instead of the page: "… to see your words." */
export function guestUnavailableLede(goal: string): string {
  return `${GUEST_UNAVAILABLE} ${ADD_OWN_KEY} to ${goal}.`;
}

// API messages and other places that cannot hold a link.
export const ADD_KEY_TO_KEEP_GOING = `${ADD_OWN_KEY} in Settings to keep going.`;
export const GUEST_UNAVAILABLE_ADD_KEY = `${GUEST_UNAVAILABLE} ${ADD_KEY_TO_KEEP_GOING}`;
export const GUEST_LIMIT_ADD_KEY = `Free guest access is limited for today. ${ADD_KEY_TO_KEEP_GOING}`;
export const DEMO_USED_UP = "The free demo is used up.";
export const DEMO_USED_UP_ADD_KEY = `${DEMO_USED_UP} ${ADD_KEY_TO_KEEP_GOING}`;
export const GUEST_UNAVAILABLE_OPEN_SETTINGS =
  "Free guest access is unavailable. Open Settings to use your own provider key.";
export const NO_WORKSPACE_ADD_KEY =
  "You can keep writing and using on-device checks. Open Settings to add your own provider key for cloud features.";

// The form. It takes OpenRouter keys only, and says so once.
export const KEY_FORM = {
  title: "Use your own provider key",
  label: "Provider key",
  placeholder: "Paste your OpenRouter key",
  ready: "Your key is ready.",
  sameAsServer: "This server already uses this key for its own requests. Paste a different one.",
  notSaved: "Your shared demo workspace is already active. Your key was not saved.",
} as const;

export const BROWSER_KEY_READY = "Your provider key is ready in this browser.";
export const BROWSER_KEY_REJECTED = "Your provider key isn't working. Paste a new one.";
export const SERVER_HAS_NO_KEY = "Add your provider key to use AI checks and practice.";
export const BROWSER_KEY_MISSING = "Add your provider key to continue this workspace.";

// Where a server-kept key is managed: the app's own window and page names.
export const SERVER_KEY_PLACE = "Settings → Providers";
export const SERVER_KEY_LINK = "gloss://settings/providers";
export const SERVER_TASK_COPY = {
  ready: "ready",
  missing_key: "add a key in the Gloss app",
  model_not_selected: "choose a model in the Gloss app",
  ai_disabled: "paused",
} as const;
export const SERVER_KEY_HINT = `Your provider keys are in the Gloss app, under ${SERVER_KEY_PLACE}.`;

export type KeyProblem = "provider_key_missing" | "provider_key_rejected";

// One plain line for places without their own wording. The contract's sentence
// names a page of the Mac app, which a key kept in this browser does not have.
const BROWSER_SETUP_COPY: Record<KeyProblem, string> = {
  provider_key_missing: "Add your provider key in Settings.",
  provider_key_rejected: "Your provider key isn't working. Update it in Settings.",
};

export function setupMessage(code: string, source?: KeySource): string | undefined {
  if (source === "browser" && (code === "provider_key_missing" || code === "provider_key_rejected")) {
    return BROWSER_SETUP_COPY[code];
  }
  return modelSetupErrorMessage(code);
}

// Under the editor, next to a link to Settings.
const CHECK_KEY_COPY: Record<KeyProblem, { text: string; action: string }> = {
  provider_key_missing: { text: "AI checking needs your provider key.", action: "Add key" },
  provider_key_rejected: { text: "Your provider key isn't working.", action: "Update key" },
};

export function checkKeyCopy(problem: KeyProblem, source?: KeySource) {
  return source === "server" ? { ...CHECK_KEY_COPY[problem], action: "See what to do" } : CHECK_KEY_COPY[problem];
}

const PRACTICE_KEY_COPY: Record<KeyProblem, { title: string; notice: string; action: string }> = {
  provider_key_missing: {
    title: "Practice needs your provider key.",
    notice: "Add your provider key in Settings.",
    action: "Add key",
  },
  provider_key_rejected: {
    title: "Your provider key isn't working.",
    notice: "Update your provider key in Settings.",
    action: "Update key",
  },
};
const PRACTICE_SERVER_KEY_COPY: typeof PRACTICE_KEY_COPY = {
  provider_key_missing: {
    title: "Practice needs a provider from the Gloss app.",
    notice: `Add a key in the Gloss app, under ${SERVER_KEY_PLACE}.`,
    action: "Providers help",
  },
  provider_key_rejected: {
    title: "Your provider key isn't working.",
    notice: `Update the key in the Gloss app, under ${SERVER_KEY_PLACE}.`,
    action: "Providers help",
  },
};

export function practiceKeyCopy(problem: KeyProblem, source?: KeySource) {
  return (source === "server" ? PRACTICE_SERVER_KEY_COPY : PRACTICE_KEY_COPY)[problem];
}

const SPEECH_KEY_COPY: Record<KeyProblem, { title: string; body: string; short: string; action: string }> = {
  provider_key_missing: {
    title: "Speech needs your provider key",
    body: "Add it in Settings, or type your answer instead. Nothing was counted.",
    short: "Speech needs your provider key. Add it in Settings, or type.",
    action: "Add key",
  },
  provider_key_rejected: {
    title: "Your provider key isn't working",
    body: "Update it in Settings, or type your answer instead. Nothing was counted.",
    short: "Your provider key isn't working. Update it in Settings, or type.",
    action: "Update key",
  },
};
const SPEECH_SERVER_KEY_COPY: typeof SPEECH_KEY_COPY = {
  provider_key_missing: {
    title: "Speech needs a provider from the Gloss app",
    body: `Add a key in the app, under ${SERVER_KEY_PLACE}, or type your answer instead. Nothing was counted.`,
    short: `Add a speech provider in the Gloss app, under ${SERVER_KEY_PLACE}, or type.`,
    action: "Providers help",
  },
  provider_key_rejected: {
    title: "Your provider key isn't working",
    body: `Update it in the Gloss app, under ${SERVER_KEY_PLACE}, or type your answer instead. Nothing was counted.`,
    short: `Update the key in the Gloss app, under ${SERVER_KEY_PLACE}, or type.`,
    action: "Providers help",
  },
};

export function speechKeyCopy(problem: KeyProblem, source?: KeySource) {
  return (source === "server" ? SPEECH_SERVER_KEY_COPY : SPEECH_KEY_COPY)[problem];
}
