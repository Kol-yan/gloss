// One notification system for the Mac card, the Mac dictation pill, the
// extension card and panel and the practice answer screen: a dot whose colour
// says how serious it is, at most five words, one action, and a "?" that
// holds the reason in one sentence. Hosts map their own problems to a
// `StatusProblem`; the look and the wording live only here.

export type StatusSeverity = "warn" | "error" | "good";

export type StatusActionId = "fallback" | "update-key" | "retry" | "open-microphone" | "open-models" | "open-gloss";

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
  | { kind: "quota" }
  | { kind: "microphone" }
  | { kind: "no_model" }
  | { kind: "signed_out" }
  | { kind: "update"; target: string }
  | { kind: "check_failed" }
  | { kind: "device_unavailable" }
  | { kind: "copy_failed" }
  | { kind: "failed" }
  | { kind: "copied"; reason?: string };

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

export const STATUS_DOT_COLORS: Record<StatusSeverity, string> = {
  warn: "#b7791f",
  error: "#a03a26",
  good: "#0a665f",
};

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
      const when = until ? `AI checks resume ${bothAsked ? "by" : "at"} ${until}.` : "AI checks resume soon.";
      const needsFallback = problem.fallbackConfigured === false;
      return {
        severity: "warn",
        text: "AI paused",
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
        severity: "warn",
        text: name ? `${name} key missing` : "Key missing",
        action: { id: "update-key", label: "Add key" },
        reason: "AI checks need a provider key. Add it in Settings.",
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
    case "quota":
      return {
        severity: "warn",
        text: "Checks used up",
        action: null,
        reason: "Today's free checks are used up. They start again tomorrow.",
        autoHideMs: null,
      };
    case "signed_out":
      return {
        severity: "warn",
        text: "Signed out",
        action: { id: "open-gloss", label: "Open gloss" },
        reason: "Open gloss in this browser to sign in and use AI checks.",
        autoHideMs: null,
      };
    case "update":
      return {
        severity: "warn",
        text: problem.target === "update_app" ? "Update gloss for Mac"
          : problem.target === "update_server" ? "Update your gloss server" : "Update the gloss extension",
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
    case "check_failed":
      return {
        severity: "warn",
        text: "Check didn't finish",
        action: { id: "retry", label: "Try again" },
        reason: "This AI check could not finish. Try it again.",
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
  }
}

/** The five-word rule as a check hosts and tests can call. */
export function statusLineIsShort(model: StatusLineModel): boolean {
  return wordCount(model.text) <= STATUS_MAX_WORDS;
}

/** Whether a problem keeps the dot on the menu bar or toolbar icon: only
 * problems that last do, never good news. */
export function statusKeepsIconDot(model: StatusLineModel | null): boolean {
  return model !== null && model.severity !== "good" && model.autoHideMs === null;
}

export const STATUS_LINE_CSS = [
  ".st-line { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; min-height: 28px;",
  "  margin-top: 8px; padding-top: 8px; border-top: 1px solid #eeebe6; font-size: 13px; line-height: 1.4; color: #203139; }",
  ".st-line.is-bare { margin-top: 0; padding-top: 0; border-top: 0; }",
  ".st-dot { width: 8px; height: 8px; flex: none; border-radius: 50%; background: #b7791f; }",
  ".st-line[data-severity=\"error\"] .st-dot { background: #a03a26; }",
  ".st-line[data-severity=\"good\"] .st-dot { background: #0a665f; }",
  ".st-text { min-width: 0; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
  ".st-action { display: inline-flex; align-items: center; flex: none; min-height: 24px; box-sizing: border-box; border: 0;",
  "  padding: 2px 0; background: transparent; color: #0a665f; font: inherit; font-size: 13px; font-weight: 600;",
  "  white-space: nowrap; cursor: pointer; }",
  ".st-action:hover:not(:disabled) { background: transparent; border-color: transparent; text-decoration: underline; text-underline-offset: 2px; }",
  ".st-action:focus-visible, .st-q:focus-visible { outline: 2px solid #0d7a72; outline-offset: 2px; }",
  ".st-sp { flex: 1; }",
  ".st-q { display: inline-grid; place-items: center; flex: none; width: 16px; height: 16px; box-sizing: border-box; padding: 0;",
  "  border-radius: 50%; border: 1px solid #8a9aa0; background: transparent; color: #51656e; font: 700 10px system-ui; cursor: help; }",
  ".st-line.is-dark { border-top: 0; margin-top: 0; padding-top: 0; color: #fff; }",
  ".st-line.is-dark .st-action { color: #8fe0d4; }",
  ".st-line.is-dark .st-q { border-color: #8a9aa0; color: #cfd8db; }",
].join("\n");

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
