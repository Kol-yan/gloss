// Short, learner-facing status lines for the toolbar popup.

import { UPDATE_MESSAGES } from "./compat.mjs";

// The one line about AI and My words on Windows, Linux and ChromeOS.
export const MAC_ONLY = "AI and My words work only with gloss for Mac.";

// A copy installed by hand, after the one from the store took over.
export const REPLACED = "The copy from the Chrome Web Store checks your text now. You can remove this one.";

const ACCOUNT_ERRORS = {
  ...UPDATE_MESSAGES,
  settings: "The address under Advanced in Settings is not valid.",
  not_allowed: "Allow gloss to reach websites in your browser's extension settings.",
  unreachable: "gloss is not answering. Check that it is running.",
  unavailable: "Not connected. gloss is not answering.",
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

/** @param {any} status @param {boolean} [checksOn] The browser-wide switch of the popup. */
export function accountLines(status, checksOn = true) {
  if (status?.error === "no_app") {
    const needed = "AI and My words need gloss for Mac.";
    return { text: checksOn ? "Spelling and grammar work." : needed, note: checksOn ? needed : "", openApp: false, getMac: true };
  }
  if (status?.error === "mac_only") {
    return { text: checksOn ? "Spelling and grammar work." : MAC_ONLY, note: checksOn ? MAC_ONLY : "", openApp: false, macOnly: true };
  }
  if (!status?.ok) {
    return {
      text: status?.starting === true ? "Reconnecting to gloss for Mac…" : ACCOUNT_ERRORS[status?.error] ?? "gloss is not available right now. Please try again.",
      note: "",
      openApp: status?.error === "signed_out",
    };
  }
  // An own-key learner on this computer is the Mac app's engine.
  const macApp = Boolean(status.byok) && isThisComputer(status.origin);
  const text = macApp ? "Connected to gloss for Mac" : "Connected to gloss";
  const note = status.aiEnabled ? "" : "AI checks are off in gloss.";
  return { text, note, openApp: false };
}

// The same answer as a problem of the shared status line, for the settings page.
/** @param {any} status @param {boolean} usesMac Whether the saved address leads to gloss for Mac first. */
export function connectionProblem(status, usesMac) {
  if (status?.ok) {
    if (accountLines(status).text === "Connected to gloss for Mac") return { kind: "connected", to: "mac" };
    let host = "the address under Advanced";
    try {
      host = new URL(status.origin).host;
    } catch {
      // An older background script names no address.
    }
    return { kind: "connected", to: host };
  }
  if (status?.starting === true) return { kind: "connecting" };
  const error = status?.error;
  if (error === "mac_unlinked") return { kind: "not_connected", reason: UPDATE_MESSAGES.mac_unlinked, canOpen: false };
  if (Object.hasOwn(UPDATE_MESSAGES, error ?? "")) return { kind: "update", target: error };
  if (error === "signed_out") return { kind: "signed_out" };
  if (error === "settings") return { kind: "not_connected", reason: "The server address in Advanced is not valid.", canOpen: false };
  if (error === "not_allowed") {
    return { kind: "not_connected", reason: "Allow gloss to reach websites in your browser's extension settings.", canOpen: false };
  }
  return usesMac
    ? { kind: "not_connected", reason: "Open gloss on this Mac. Until then only spelling and grammar checks inside the browser work.", canOpen: true }
    : { kind: "offline" };
}

const HIGHLIGHT_ERRORS = {
  ...UPDATE_MESSAGES,
  unsupported: "This browser cannot highlight words yet.",
  signed_out: "Open gloss in this browser to see My words here.",
  settings: "The address under Advanced in Settings is not valid.",
  not_allowed: "Allow gloss to reach websites in your browser's extension settings.",
  unreachable: "gloss is not answering.",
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

// Why the field with the cursor is left alone (content/field-policy.js).
const FIELD_REFUSALS = {
  secret: "This field is not checked. It looks like a field for a password, card or code.",
  personal: "This field is not checked. It is for a name, address or contact.",
  structured: "This field is not checked. It is for a search, number or date.",
  site: "This field is not checked. The site turned writing checks off in it.",
  small: "This field is not checked. It is too small for underlines.",
};

// Model-backed editors need a dedicated adapter before gloss can edit them.
/** @param {any} checks @param {string | null} [editor] @param {boolean} [mac] Whether this computer is a Mac. @param {string | null} [refused] Why the field with the cursor is not checked. */
export function checksLine(checks, editor = null, mac = true, refused = null) {
  if (!checks) return "";
  if (checks.isApp) return "The gloss editor checks your writing itself.";
  if (checks.globalOff) return "Writing checks are off in this browser.";
  if (checks.offHere) return `Writing checks are off on this site${mac ? " in both the extension and the Mac app" : ""}.`;
  if (checks.pausedHere) return `Writing checks are paused on this site${mac ? " in both the extension and the Mac app" : ""}. They resume automatically.`;
  if (["Ace", "Monaco", "CodeMirror"].includes(editor)) return "This kind of editor is not supported yet";
  if (Object.hasOwn(FIELD_REFUSALS, refused ?? "")) return FIELD_REFUSALS[refused];
  return "Text fields are checked after you pause typing.";
}

// The extension toolbar's browser-wide switch. It decides which product owns
// text fields in this browser: the extension while on, the Mac app while off.
export function extensionSwitchLine(enabled, mac = true) {
  if (!mac) return enabled ? "" : "Writing checks are off in this browser.";
  return enabled
    ? "The extension handles writing checks in this browser."
    : "Extension checks are off in this browser. gloss for Mac can check text if it is running.";
}
