// Short, learner-facing status lines for the toolbar popup.

import { UPDATE_MESSAGES } from "./compat.mjs";

const ACCOUNT_ERRORS = {
  ...UPDATE_MESSAGES,
  settings: "Set your gloss server address in Settings.",
  not_allowed: "Allow gloss to reach your server in Settings.",
  unreachable: "Your gloss server is not answering. Check that it is running.",
  unavailable: "Not connected. Your gloss server is not answering.",
  app_closed: "Not connected. Open gloss for Mac.",
  signed_out: "Open gloss to start writing.",
};

// The Mac app's engine answers on this computer; any other server is remote.
function isThisComputer(origin) {
  try {
    const host = new URL(origin).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  } catch {
    return false;
  }
}

export function accountLines(status) {
  if (!status?.ok) {
    return {
      text: status?.starting === true ? "Reconnecting to gloss for Mac…" : ACCOUNT_ERRORS[status?.error] ?? "gloss is not available right now. Please try again.",
      note: "",
      openApp: status?.error === "signed_out",
    };
  }
  // An own-key learner on this computer is the Mac app's engine; a local
  // server with daily checks is a self-hosted one.
  const macApp = Boolean(status.byok) && isThisComputer(status.origin);
  const who = macApp ? "Connected to gloss for Mac" : "Connected to gloss";
  const left = status.checks && !status.byok ? Math.max(0, status.checks.limit - status.checks.used) : null;
  const text = left === null ? who : `${who} · ${left} of ${status.checks.limit} checks left today`;
  let note = "";
  // Keys live in the Mac app now; the website key text is gone. Through the
  // Mac app's own engine the keys are already there.
  if (status.byok && !macApp) note = "AI needs gloss for Mac.";
  else if (!status.aiEnabled) note = "Cloud checks are paused right now.";
  return { text, note, openApp: false };
}

const HIGHLIGHT_ERRORS = {
  ...UPDATE_MESSAGES,
  unsupported: "This browser cannot highlight words yet.",
  signed_out: "Open gloss in this browser to see My words here.",
  settings: "Set your gloss server address in Settings.",
  not_allowed: "Allow gloss to reach your server in Settings.",
  unreachable: "Your gloss server is not answering.",
};

export function highlightLine(state) {
  if (!state?.on) {
    return state?.error
      ? HIGHLIGHT_ERRORS[state.error] ?? "My words could not be loaded. Please try again."
      : "On this page only. Nothing about the page is saved.";
  }
  if (state.words === 0) return "My words is empty. Select a word on a page and choose Add to My words.";
  if (state.matches === 0) return "No words from My words are on this page.";
  return state.matches === 1 ? "1 word from My words is marked on this page." : `${state.matches} words from My words are marked on this page.`;
}

// Model-backed editors need a dedicated adapter before gloss can edit them.
/** @param {string | null} [editor] */
export function checksLine(checks, editor = null) {
  if (!checks) return "";
  if (checks.isApp) return "The gloss editor checks your writing itself.";
  if (checks.globalOff) return "Writing checks are off in this browser.";
  if (checks.offHere) return "gloss does not check text fields on this site.";
  if (checks.pausedHere) return "Checks are paused on this site for a while. They turn back on by themselves.";
  if (["Ace", "Monaco", "CodeMirror"].includes(editor)) return "This kind of editor is not supported yet";
  return "Text fields are checked after you pause typing.";
}

// The extension toolbar's browser-wide switch. It decides which product owns
// text fields in this browser: the extension while on, the Mac app while off.
export function extensionSwitchLine(enabled) {
  return enabled
    ? "The extension handles writing checks in this browser."
    : "Extension checks are off in this browser. gloss for Mac can check text if it is running.";
}
