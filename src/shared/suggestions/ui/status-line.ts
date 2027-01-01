// One notification system for the Mac card, the Mac dictation pill, the
// extension card and panel and the practice answer screen: a dot whose colour
// says how serious it is, at most five words, one action, and a "?" that
// holds the reason in one sentence. Hosts map their own problems to a
// `StatusProblem`; the look and the wording live only here.

/** "info" is a choice, not a trouble: it is said when asked, with no dot on the icon. */
export type StatusSeverity = "warn" | "error" | "good" | "info";

export type StatusActionId = "fallback" | "update-key" | "retry" | "open-microphone" | "open-models" | "open-gloss"
  | "copy-fix" | "open-accessibility" | "change-shortcut" | "open-update" | "open-login-items";

export type StatusLineModel = {
  severity: StatusSeverity;
  /** At most five words. */
  text: string;
  action: { id: StatusActionId; label: string } | null;
  /** One sentence, shown behind the "?". */
  reason: string;
  /** Good news hides itself after this many milliseconds. */
  autoHideMs: number | null;
};

export type StatusProblem =
  | { kind: "paused"; retryAtMs?: number | null; fallbackConfigured?: boolean | null; task?: unknown }
  | { kind: "key_rejected"; provider?: string | null }
  | { kind: "key_missing"; provider?: string | null }
  | { kind: "offline"; reason?: string }
  | { kind: "not_checked" }
  | { kind: "microphone" }
  | { kind: "no_model" }
  // The model on this Mac cannot answer; the reason is the engine's sentence.
  | { kind: "mac_model"; reason: string }
  // Dictation is edited by a text model, and none is connected. "onMac": the
  // Writing model runs on this Mac and does not edit dictation.
  | { kind: "no_text_model"; canChoose: boolean; onMac?: boolean }
  | { kind: "signed_out" }
  | { kind: "update"; target: string }
  | { kind: "ai_off" }
  | { kind: "check_failed"; reason?: string }
  | { kind: "device_unavailable" }
  | { kind: "copy_failed" }
  | { kind: "failed" }
  | { kind: "copied"; reason?: string }
  | { kind: "text_not_changed"; canCopy: boolean }
  // Shown in the row of the thing that has the problem, so none of these
  // repeats its name.
  | { kind: "permission_off"; permission: "microphone" | "accessibility"; settingsFailed?: boolean;
    /** What macOS calls the settings section for access to other apps. */ section?: string;
    /** False when dictation has no key. */ dictationKey?: boolean }
  // Access to a few apps only, which macOS 27.3 and newer offer.
  | { kind: "permission_partial"; dictationKey?: boolean }
  | { kind: "shortcut_not_working"; reason: string }
  | { kind: "new_version"; version: string }
  // macOS keeps "Open at login" and has the last word on it.
  | { kind: "login_item_off" }
  | { kind: "login_item_refused" }
  | { kind: "not_saved"; reason: string }
  | { kind: "not_one_word" }
  | { kind: "not_a_site" }
  // What the browser extension is connected to: gloss for Mac, or the host
  // name of another server.
  | { kind: "connected"; to: "mac" | string }
  | { kind: "connecting" }
  | { kind: "not_connected"; reason: string; canOpen: boolean }
  | { kind: "model_silent"; reason: string }
  | { kind: "test_unfinished"; reason: string };

/** While a pause says "no fallback is set", the person may add one at any
 * time. Hosts ask again after this long instead of waiting out the whole
 * pause; the server still answers from its own pause record without calling
 * the provider, so the extra ask is cheap. */
export const PAUSE_NO_FALLBACK_RECHECK_MS = 60_000;

/** When both the model and its saved fallback asked to wait, a host still
 * asks again after this long, never after the whole wait. The server answers
 * from its own pause record without calling a provider while both are still
 * paused, so the extra ask is cheap, and a model that recovered early is used
 * at once. */
export const PAUSE_BOTH_FAILED_RECHECK_MS = 3 * 60_000;

/** When a host may send the next check after a provider pause. The server's
 * deadline is only an upper bound: the host asks again after one to three
 * minutes, whichever comes first, so a pause never outlives the refusal. */
export function pauseHoldUntilMs(
  retryAtMs: number,
  fallbackConfigured: boolean | null | undefined,
  nowMs: number = Date.now(),
): number {
  const recheckMs = fallbackConfigured === true ? PAUSE_BOTH_FAILED_RECHECK_MS : PAUSE_NO_FALLBACK_RECHECK_MS;
  return Math.min(retryAtMs, nowMs + recheckMs);
}

/** How long good news such as "Copied" stays visible. */
export const STATUS_GOOD_NEWS_MS = 4000;
export const STATUS_MAX_WORDS = 5;

function sentence(text: string): string {
  const trimmed = text.trim();
  return !trimmed || /[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

function wordCount(text: string): number {
  return text.trim().split(/\s+/u).filter(Boolean).length;
}

/** The provider name as a short label, or "" when it is missing or too long
 * to fit the five-word limit. */
function providerLabel(provider: string | null | undefined): string {
  const label = String(provider ?? "").replace(/\s+/gu, " ").trim();
  return label.length > 0 && label.length <= 24 && wordCount(label) <= 2 ? label : "";
}

function resumeTime(retryAtMs: number | null | undefined, nowMs: number): string | null {
  if (typeof retryAtMs !== "number" || !Number.isFinite(retryAtMs) || retryAtMs <= nowMs) return null;
  const deadline = new Date(retryAtMs);
  const now = new Date(nowMs);
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(deadline);
  const today = deadline.getFullYear() === now.getFullYear()
    && deadline.getMonth() === now.getMonth()
    && deadline.getDate() === now.getDate();
  if (today) return time;
  return `${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(deadline)} at ${time}`;
}

/** Maps one problem to the line every surface shows. Returns null when there
 * is nothing to say (a pause that already ended). */
export function statusLineFor(problem: StatusProblem, nowMs: number = Date.now()): StatusLineModel | null {
  switch (problem.kind) {
    case "paused": {
      const until = resumeTime(problem.retryAtMs, nowMs);
      if (problem.retryAtMs !== undefined && problem.retryAtMs !== null && until === null) return null;
      const bothAsked = problem.fallbackConfigured === true;
      const when = until ? `AI checks resume by ${until}.` : "AI checks resume soon.";
      const needsFallback = problem.fallbackConfigured === false;
      return {
        severity: "warn",
        text: "AI asked to wait",
        action: needsFallback ? { id: "fallback", label: "Set a fallback" } : null,
        reason: needsFallback
          ? `${when} No fallback is set. Spelling and grammar checks still work.`
          : bothAsked
            ? `${when} Your model and its fallback both asked to wait. Spelling and grammar checks still work.`
            : `${when} Spelling and grammar checks still work.`,
        autoHideMs: null,
      };
    }
    case "key_rejected": {
      const name = providerLabel(problem.provider);
      return {
        severity: "error",
        text: name ? `${name} key not working` : "Key not working",
        action: { id: "update-key", label: "Update key" },
        reason: "The provider did not accept this key. Update it in Settings.",
        autoHideMs: null,
      };
    }
    case "key_missing": {
      const name = providerLabel(problem.provider);
      return {
        // Without any key gloss still checks spelling and grammar: nothing is broken.
        severity: name ? "warn" : "info",
        text: name ? `${name} key missing` : "AI is off",
        action: { id: "update-key", label: "Add key" },
        reason: "Spelling and basic grammar checks work without AI. Add a key or a model in Settings.",
        autoHideMs: null,
      };
    }
    case "offline":
      return {
        severity: "warn",
        text: "Offline",
        action: { id: "retry", label: "Try again" },
        reason: problem.reason ?? "gloss could not reach its server. Check that it is running.",
        autoHideMs: null,
      };
    case "not_checked":
      return {
        severity: "warn",
        text: "Not checked",
        action: { id: "retry", label: "Try again" },
        reason: "AI could not check this answer, so it was not counted.",
        autoHideMs: null,
      };
    case "signed_out":
      return {
        severity: "warn",
        text: "Not connected",
        action: { id: "open-gloss", label: "Open gloss" },
        reason: "Open gloss in this browser to use AI checks.",
        autoHideMs: null,
      };
    case "update":
      return {
        severity: "warn",
        text: problem.target === "update_extension" ? "Update the gloss extension" : "Update gloss for Mac",
        action: { id: "retry", label: "Try again" },
        reason: "This version of gloss and the server it uses are too far apart to work together.",
        autoHideMs: null,
      };
    case "device_unavailable":
      return {
        severity: "warn",
        text: "Device checks off",
        action: null,
        reason: "Checks on this device are not available right now.",
        autoHideMs: null,
      };
    case "ai_off":
      return {
        severity: "warn",
        text: "AI checks are off",
        action: null,
        reason: "AI checking isn't available today. Checks on this device still work.",
        autoHideMs: null,
      };
    case "check_failed":
      return {
        severity: "warn",
        text: "Check didn't finish",
        action: { id: "retry", label: "Try again" },
        reason: problem.reason ? sentence(problem.reason) : "This AI check could not finish. Try it again.",
        autoHideMs: null,
      };
    case "microphone":
      return {
        severity: "error",
        text: "Microphone off",
        action: { id: "open-microphone", label: "Allow" },
        reason: "gloss needs microphone access to dictate.",
        autoHideMs: null,
      };
    case "no_model":
      return {
        severity: "warn",
        text: "No model chosen",
        action: { id: "open-models", label: "Choose" },
        reason: "Choose a model in Settings, Models.",
        autoHideMs: null,
      };
    case "mac_model":
      return {
        severity: "warn",
        text: "Model not available",
        action: { id: "open-models", label: "Open Models" },
        reason: `${sentence(problem.reason)} Spelling and basic grammar checks still work.`.trim(),
        autoHideMs: null,
      };
    case "no_text_model":
      return {
        severity: "error",
        text: "No text model",
        action: { id: "open-models", label: problem.canChoose ? "Choose" : "Add provider" },
        reason: problem.onMac
          ? "Dictation is inserted as you said it. The model on this Mac only checks writing."
          : "Dictation is inserted as you said it. Editing starts when a text model is connected.",
        autoHideMs: null,
      };
    case "copy_failed":
      return {
        severity: "error",
        text: "Not copied",
        action: null,
        reason: "gloss could not copy the dictation to the clipboard.",
        autoHideMs: null,
      };
    case "failed":
      return {
        severity: "error",
        text: "Didn't finish",
        action: { id: "retry", label: "Try again" },
        reason: "Dictation could not finish. Your words are not lost.",
        autoHideMs: null,
      };
    case "copied":
      return {
        severity: "good",
        text: "Copied",
        action: null,
        reason: problem.reason ?? "",
        autoHideMs: STATUS_GOOD_NEWS_MS,
      };
    case "text_not_changed":
      return {
        severity: "error",
        text: "Text not changed",
        action: problem.canCopy ? { id: "copy-fix", label: "Copy fix" } : null,
        reason: `gloss could not change the text here.${problem.canCopy ? " Copy the fix and paste it yourself." : ""}`,
        autoHideMs: null,
      };
    case "permission_off": {
      const microphone = problem.permission === "microphone";
      return {
        severity: "error",
        text: problem.settingsFailed ? "Settings did not open" : "Off",
        action: { id: microphone ? "open-microphone" : "open-accessibility", label: "Allow" },
        reason: problem.settingsFailed
          ? `Open System Settings, Privacy & Security, ${microphone ? "Microphone" : problem.section ?? "Accessibility"} yourself and allow gloss.`
          : microphone ? "Dictation needs it to hear you."
            : `gloss needs it to check text in other apps${problem.dictationKey === false ? "" : " and to hear the dictation key"}.`,
        autoHideMs: null,
      };
    }
    case "permission_partial":
      return {
        severity: "warn",
        text: "Some apps",
        action: { id: "open-accessibility", label: "Allow all apps" },
        reason: `gloss stays off in the other apps, and ${problem.dictationKey === false ? "" : "the dictation key and "}pasting may not work.`,
        autoHideMs: null,
      };
    case "new_version":
      return {
        severity: "good",
        text: `Version ${problem.version} is out`,
        action: { id: "open-update", label: "Update" },
        reason: "Opens the download page. You install it yourself.",
        autoHideMs: null,
      };
    case "login_item_off":
      return {
        severity: "warn",
        text: "Off in macOS",
        action: { id: "open-login-items", label: "Open System Settings" },
        reason: "It was turned off in System Settings, General, Login Items. Turn it on there.",
        autoHideMs: null,
      };
    case "login_item_refused":
      return {
        severity: "warn",
        text: "Not saved",
        action: { id: "open-login-items", label: "Open System Settings" },
        reason: "macOS did not accept the change. Make it in System Settings, General, Login Items.",
        autoHideMs: null,
      };
    case "shortcut_not_working":
      return {
        severity: "error",
        text: "Not working",
        action: { id: "change-shortcut", label: "Change" },
        reason: sentence(problem.reason),
        autoHideMs: null,
      };
    // The previous choice stays in place, so gloss still works.
    case "not_saved":
      return {
        severity: "warn",
        text: "Not saved",
        action: { id: "retry", label: "Try again" },
        reason: sentence(problem.reason),
        autoHideMs: null,
      };
    case "not_one_word":
      return {
        severity: "warn",
        text: "One word at a time",
        action: null,
        reason: "A dictionary word has letters only: no spaces and no numbers.",
        autoHideMs: null,
      };
    case "not_a_site":
      return {
        severity: "warn",
        text: "Not a site address",
        action: null,
        reason: "Write it the way the browser shows it, such as example.com.",
        autoHideMs: null,
      };
    case "connected":
      return {
        severity: "good",
        text: problem.to === "mac" ? "Connected to gloss for Mac" : `Connected to ${problem.to}`,
        action: null,
        reason: problem.to === "mac" ? "" : "The text you check goes to this server.",
        autoHideMs: null,
      };
    case "connecting":
      return { severity: "warn", text: "Connecting to gloss for Mac", action: null, reason: "", autoHideMs: null };
    case "not_connected":
      return {
        severity: "warn",
        text: "Not connected",
        action: problem.canOpen ? { id: "open-gloss", label: "Open gloss" } : null,
        reason: sentence(problem.reason),
        autoHideMs: null,
      };
    case "model_silent":
      return {
        severity: "error",
        text: "Did not answer",
        action: { id: "retry", label: "Try again" },
        reason: `${sentence(problem.reason)} Try again or pick another model.`,
        autoHideMs: null,
      };
    case "test_unfinished":
      return {
        severity: "warn",
        text: "Test didn't finish",
        action: { id: "retry", label: "Try again" },
        reason: sentence(problem.reason),
        autoHideMs: null,
      };
  }
}

/** The five-word rule as a check hosts and tests can call. */
export function statusLineIsShort(model: StatusLineModel): boolean {
  return wordCount(model.text) <= STATUS_MAX_WORDS;
}

/** Whether a problem keeps the dot on the menu bar or toolbar icon: only
 * problems that last do, never good news. */
export function statusKeepsIconDot(model: StatusLineModel | null): boolean {
  return model !== null && model.severity !== "good" && model.severity !== "info" && model.autoHideMs === null;
}

export const STATUS_LINE_CSS = [
  ".st-line { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; min-height: 28px;",
  "  margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--st-hair, #eeebe6); font-size: 13px; line-height: 1.4; color: var(--st-ink, #203139); }",
  ".st-line.is-bare { margin-top: 0; padding-top: 0; border-top: 0; }",
  // In the row of the thing that has the problem: as wide as its words.
  ".st-line.is-row { display: inline-flex; width: auto; max-width: 100%; min-height: 24px; margin: 0; padding: 0; border: 0; }",
  // One message at a time in the suggestion window: what the last click did
  // comes first, and a lasting problem returns after it. The problem line also
  // replaces the sentence that would say the same thing above it.
  ".gs-window:has(> .gs-status) > .st-line, .gs-window:has(> .st-line.is-last-click) > .st-line:not(.is-last-click) { display: none; }",
  ".gs-window:has(> .st-line) > .gs-empty:not(:has(button, .gs-spin)) { display: none; }",
  ".st-dot { display: inline-block; width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--st-warn, #b7791f); }",
  ".st-dot.is-error, .st-line[data-severity=\"error\"] .st-dot { background: var(--st-error, #a03a26); }",
  ".st-line[data-severity=\"good\"] .st-dot { background: var(--st-good, #0a665f); }",
  ".st-line[data-severity=\"info\"] .st-dot { display: none; }",
  ".st-text { min-width: 0; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
  ".st-action { display: inline-flex; align-items: center; flex: none; min-height: 24px; box-sizing: border-box; border: 0;",
  "  padding: 2px 0; background: transparent; color: var(--st-action, #0a665f); font: inherit; font-size: 13px; font-weight: 600;",
  "  white-space: nowrap; cursor: pointer; }",
  ".st-action:hover:not(:disabled) { background: transparent; border-color: transparent; text-decoration: underline; text-underline-offset: 2px; }",
  ".st-action:focus-visible, .st-q:focus-visible { outline: 2px solid var(--st-action, #0d7a72); outline-offset: 2px; }",
  ".st-sp { flex: 1; }",
  ".st-q { display: inline-grid; place-items: center; flex: none; width: 16px; height: 16px; box-sizing: border-box; padding: 0;",
  "  border-radius: 50%; border: 1px solid var(--st-q-edge, #8a9aa0); background: transparent; color: var(--st-q, #51656e); font: 700 10px system-ui; cursor: help; }",
  ".st-line.is-dark { border-top: 0; margin-top: 0; padding-top: 0; color: #fff; }",
  ".st-line.is-dark .st-action { color: #8fe0d4; }",
  ".st-line.is-dark .st-q { border-color: #8a9aa0; color: #cfd8db; }",
].join("\n");

function escapeHtml(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

/** The same line as HTML text, for the settings pages, which are built from
 * strings. It sits in the row that has the problem; its "?" is the one the
 * settings pages use everywhere. `actionData` names what the action is for. */
export function statusRowHtml(model: StatusLineModel, actionData: Record<string, string> = {}): string {
  const data = Object.entries(actionData).map(([name, value]) => ` data-${name}="${escapeHtml(value)}"`).join("");
  const reason = escapeHtml(model.reason);
  return `<span class="st-line is-row" role="status" data-severity="${model.severity}"><i class="st-dot" aria-hidden="true"></i>` +
    `<span class="st-text">${escapeHtml(model.text)}</span>` +
    (model.action ? `<button type="button" class="st-action" data-status-action="${model.action.id}"${data}>${escapeHtml(model.action.label)}</button>` : "") +
    (reason ? `<span class="q" tabindex="0" role="note" aria-label="${reason}">?<span class="tb" role="tooltip">${reason}</span></span>` : "") +
    `</span>`;
}

/** The dot beside a section or tab name whose page holds a problem. */
export const PROBLEM_DOT_HTML = `<i class="st-dot is-error" role="img" aria-label="needs attention"></i>`;

type Doc = {
  createElement(tag: string): Element;
};

function create(tag: string, className: string, text?: string): Element {
  const node = (globalThis.document as unknown as Doc).createElement(tag);
  node.setAttribute("class", className);
  if (text !== undefined) node.textContent = text;
  return node;
}

export type StatusLineOptions = {
  /** Light text on a dark surface (the dictation pill). */
  dark?: boolean;
  /** No rule above the line (it is the only content). */
  bare?: boolean;
  onAction?: (id: StatusActionId) => void;
};

/** Draws the line. Good news removes its own node after `autoHideMs`. */
export function renderStatusLine(model: StatusLineModel, options: StatusLineOptions = {}): Element {
  const classes = ["st-line", options.dark ? "is-dark" : "", options.bare ? "is-bare" : ""].filter(Boolean).join(" ");
  const line = create("div", classes);
  line.setAttribute("role", "status");
  line.setAttribute("data-severity", model.severity);
  const dot = create("i", "st-dot");
  dot.setAttribute("aria-hidden", "true");
  line.append(dot, create("span", "st-text", model.text));
  if (model.action) {
    const action = create("button", "st-action", model.action.label);
    action.setAttribute("type", "button");
    action.setAttribute("data-status-action", model.action.id);
    const id = model.action.id;
    action.addEventListener("mousedown", (event: unknown) => (event as { preventDefault(): void }).preventDefault());
    action.addEventListener("click", () => options.onAction?.(id));
    line.append(action);
  }
  line.append(create("span", "st-sp"));
  if (model.reason) {
    const why = create("button", "st-q", "?");
    why.setAttribute("type", "button");
    why.setAttribute("aria-label", `Why: ${model.reason}`);
    why.setAttribute("title", model.reason);
    line.append(why);
  }
  if (model.autoHideMs !== null) {
    const timer = setTimeout(() => line.remove(), model.autoHideMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  }
  return line;
}
