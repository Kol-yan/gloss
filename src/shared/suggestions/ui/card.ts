// One suggestion as one line, shared by the browser extension card and the
// Mac card window. The renderer only touches the elements it is given, so it
// works inside the extension shadow root and in a Tauri webview alike. DOM
// order and class names match the extension: the struck original, then the
// correction as the prominent control, then quiet icons, alternatives or the
// muted reason, then the meaning-change warning.

import { fallbackSettingsTarget } from "./fallback-link";
import {
  changedWordsNeedSeparator,
  diffSentenceWords,
  sameWordsIgnoringPunctuation,
  whitespaceActionLabel,
  type WordPart,
} from "../sentence-groups";

export const DIFF_MARK_CSS = [
  "[data-diff-space] { white-space: break-spaces; border-radius: 1px; }",
  "del[data-diff-space] { background: linear-gradient(currentColor, currentColor) center / 100% 1px no-repeat, #f9ded7; }",
  "ins[data-diff-space] { background: linear-gradient(currentColor, currentColor) bottom / 100% 2px no-repeat, #cdeae0; }",
  "ins[data-diff-punctuation] { box-shadow: inset 0 -2px currentColor; }",
].join("\n");

export const CARD_CSS = [
  ".sl { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 15px; line-height: 1.4; overflow-wrap: anywhere; }",
  ".sl p { margin: 0; }",
  ".sl-main { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1 1 0; min-width: 0; }",
  ".sl del { color: #a03a26; text-decoration: line-through; }",
  DIFF_MARK_CSS,
  ".sl-fix { max-width: 100%; font: inherit; font-weight: 600; line-height: inherit; text-align: start; overflow-wrap: anywhere;",
  "  color: #0b5a43; background: #e3f5ec; border: 0; border-radius: 6px; padding: 2px 8px; cursor: pointer; }",
  ".sl-fix:hover { background: #d6efe8; }",
  ".sl-to { color: #0b5a43; font-weight: 600; }",
  ".sl-text { color: #203139; font-size: 14px; }",
  ".sl-icons { display: flex; align-items: center; gap: 8px; flex: none; }",
  ".sl-ic { position: relative; display: grid; place-items: center; width: 18px; height: 18px; flex: none;",
  "  padding: 0; border: 0; border-radius: 4px; background: none; color: #51656e; cursor: pointer; }",
  ".sl-ic::after { content: \"\"; position: absolute; inset: -5px; }",
  ".sl-ic:hover { color: #203139; }",
  ".sl-ic svg { display: block; width: 18px; height: 18px; }",
  ".sl-more, .sl-why, .sl-warn { flex-basis: 100%; font-size: 12px; color: #51656e; }",
  ".sl-why { min-width: 0; white-space: normal; overflow-wrap: break-word; word-break: normal; }",
  ".sl-alt, .sl-link { font: inherit; line-height: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer;",
  "  text-decoration: underline; text-underline-offset: 2px; }",
  ".sl-alt:hover { color: #203139; }",
  ".sl-link { flex: none; color: #0a665f; font-size: 12px; font-weight: 600; text-underline-offset: 3px; }",
  ".sl-link:disabled { cursor: default; color: #51656e; text-decoration: none; }",
  ".sl-warn { color: #7a4708; background: #fbefd9; border-radius: 6px; padding: 2px 8px; }",
  ".sl-pause-notice { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; box-sizing: border-box; width: 100%; padding: 6px 8px; border-radius: 8px; background: #fbefd9; color: #78350f; font-size: 12px; line-height: 1.4; }",
  ".sl-pause-link { display: inline-flex; align-items: center; flex: none; min-height: 24px; box-sizing: border-box; border: 0; padding: 2px 0; background: transparent; color: #0a665f; font: inherit; font-size: 12px; font-weight: 600; line-height: 1.4; text-align: start; white-space: nowrap; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }",
  ".sl-pause-link:focus-visible { outline: 2px solid #0d7a72; outline-offset: 2px; }",
  ".sl-cat { flex-basis: 100%; font-size: 12px; font-weight: 600; color: #51656e; display: flex; align-items: center; gap: 4px; }",
  ".sl-cat-ic { width: 14px; height: 14px; flex: none; }",
  ".sl-cat-info { color: #8a9aa0; font-weight: 400; }",
  ".sl-rewrite { flex-basis: 100%; margin: 0; font-size: 12px; font-weight: 400; color: #2b5a8a; }",
  ".sl-checking { flex-basis: 100%; margin: 0; font-size: 12px; color: #51656e; }",
  ".sl-diff, .sl-sentfix, .sl-senttext { white-space: break-spaces; }",
  ".sl-diff ins, .sl-sentfix ins { color: #0b5a43; font-weight: 700; text-decoration: none; }",
  ".sl-sentfix { display: inline; }",
  ".sl-sentfix del { color: #a03a26; text-decoration: line-through; }",
  ".sl-row { display: flex; gap: 8px; flex-basis: 100%; }",
  ".sl-dismiss-text { background: none; border: 0; color: #0a665f; font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; padding: 2px 4px; }",
  ".sl-seemore { background: none; border: 0; color: #0a665f; font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; padding: 2px 4px; }",
  ".sl button:focus-visible { outline: 2px solid #0d7a72; outline-offset: 2px; }",
].join("\n");

export type CardSuggestion = {
  original?: string | null;
  replacement?: string | null;
  reason?: string | null;
  source?: string | null;
  category?: string | null;
  origin?: string | null;
  candidates?: string[] | null;
  contextBefore?: string | null;
  contextAfter?: string | null;
  meaningChange?: boolean | null;
  sentenceParts?: Array<{ kind: string; text: string }> | null;
  sentenceCorrected?: string | null;
  /** The sentence as written before any fix: while the model answer is on
   * its way the row shows this plain text, never the unconfirmed fix. */
  sentenceOriginal?: string | null;
  sentenceGroup?: unknown;
  /** The model answer for this sentence is still on its way: the stable
   * local row stays, with a quiet Checking state beside it. */
  checking?: boolean | null;
  /** The sentence fix came from the model, not the local checks: the row
   * says so instead of reading as a plain local correction. */
  includesModelRewrite?: boolean | null;
};

export type CardHandlers = {
  apply?: (replacement?: string) => void;
  dismiss?: () => void;
  seeMore?: () => void;
  addToDictionary?: () => void;
  /** Hosts can request an outlined Dismiss pill in their own stylesheet;
   * the shared default remains a text link. */
  outlinedDismiss?: boolean;
  /** Desktop opt-in: a separate primary Accept control beside the sentence.
   * The shared default keeps the sentence itself as the only apply control,
   * so the extension card renders byte-for-byte as before. */
  explicitAccept?: boolean;
  /** Desktop opt-in: while the model answer is on its way the row shows the
   * original sentence as plain text, never the unconfirmed fix. The shared
   * default keeps the previous checking row, so other hosts look unchanged. */
  plainCheckingOriginal?: boolean;
};

export const KIND_LABELS: Record<string, string> = {
  spelling: "Spelling",
  grammar: "Grammar",
  punctuation: "Punctuation",
  style: "Style",
  correction: "Corrections",
  learning: "From My words",
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? "";
}

const MAX_FRAGMENT = 40;

export function shorten(text: string | null | undefined, max = MAX_FRAGMENT): string {
  const chars = [...String(text ?? "")];
  if (chars.length <= max) return chars.join("");
  const keep = Math.floor((max - 1) / 2);
  return `${chars.slice(0, keep).join("").trimEnd()}…${chars.slice(-keep).join("").trimStart()}`;
}

function spoken(text: string | null | undefined): string {
  if (!text) return "";
  return text.trim() ? text : text.length === 1 ? "a space" : "spaces";
}

/** The kind a finding is listed under. Mirrors the extension content script:
 * device-local spelling findings carry ranked candidates; other local
 * errors that only change punctuation or spacing read as punctuation; AI
 * findings keep their own two categories. */
export function kindOf(suggestion: CardSuggestion): string {
  if (suggestion.origin === "learning") return "learning";
  if (suggestion.source === "local" && Array.isArray(suggestion.candidates) && suggestion.candidates.length) return "spelling";
  if (suggestion.category === "style") return "style";
  if (suggestion.source !== "local") return "correction";
  const bare = (text: string | null | undefined): string => String(text ?? "").replace(/[^\p{L}\p{N}]/gu, "");
  return bare(suggestion.original) === bare(suggestion.replacement) ? "punctuation" : "grammar";
}

function replaceLabel(original: string, replacement: string): string {
  if (!original) return `Insert ${spoken(replacement)}`;
  if (!replacement) return `Remove ${spoken(original)}`;
  return `Replace ${spoken(original)} with ${spoken(replacement)}`;
}

type Doc = {
  createElement(tag: string): Element;
  createElementNS(ns: string, tag: string): Element;
  createTextNode(text: string): Element;
};

function ownerDoc(): Doc {
  return globalThis.document as unknown as Doc;
}

function setAttrs(node: Element, attrs: Record<string, string>): void {
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "text") node.textContent = value;
    else if (key === "className") node.setAttribute("class", value);
    else node.setAttribute(key, value);
  }
}

function el(tag: string, attrs: Record<string, string> = {}, children: Array<Element | string> = []): Element {
  const doc = ownerDoc();
  const node = doc.createElement(tag);
  setAttrs(node, attrs);
  node.append(...(children as never[]));
  return node;
}

function wire(node: Element, onClick: () => void): void {
  node.addEventListener("mousedown", (event: unknown) => (event as { preventDefault(): void }).preventDefault());
  node.addEventListener("click", onClick);
}

/** A provider pause keeps the deterministic local checker available. The
 * deadline is formatted in the learner's local time; provider errors stay
 * on the server. */
export function renderProviderPauseNotice(
  retryAtMs: number | null | undefined,
  onSetFallback: (page: string) => void,
  task?: unknown,
  fallbackConfigured?: boolean | null,
): Element | null {
  const message = providerPauseNoticeMessage(retryAtMs, Date.now(), fallbackConfigured);
  if (!message) return null;
  const notice = el("div", { className: "sl-pause-notice", role: "status" });
  notice.append(el("span", { text: message }));
  if (fallbackConfigured === false) {
    const target = fallbackSettingsTarget(task);
    const link = el("button", {
      className: "sl-pause-link",
      type: "button",
      "aria-label": target.ariaLabel,
      text: "Set a fallback",
    });
    wire(link, () => onSetFallback(target.page));
    notice.append(link);
  }
  return notice;
}

export function providerPauseNoticeMessage(
  retryAtMs: number | null | undefined,
  nowMs: number | null = Date.now(),
  fallbackConfigured?: boolean | null,
): string | null {
  if (typeof retryAtMs !== "number" || !Number.isFinite(retryAtMs)
    || (nowMs !== null && retryAtMs <= nowMs)) return null;
  const deadline = new Date(retryAtMs);
  const now = nowMs === null ? null : new Date(nowMs);
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(deadline);
  const today = now !== null && deadline.getFullYear() === now.getFullYear()
    && deadline.getMonth() === now.getMonth()
    && deadline.getDate() === now.getDate();
  const date = now === null || today ? "" : `${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(deadline)} at `;
  if (fallbackConfigured === false) return `AI checks paused until ${date}${time}; no fallback is set.`;
  if (fallbackConfigured === true) return `AI checks paused until ${date}${time}.`;
  return `AI checks paused until ${date}${time} because your provider hit a limit. Spelling and grammar checks still work.`;
}

function fragment(tag: string, text: string | null | undefined, className = ""): Element {
  const node = el(tag, className ? { className } : {});
  const value = String(text ?? "");
  node.textContent = shorten(value);
  if ([...value].length > MAX_FRAGMENT) node.setAttribute("title", value);
  return node;
}

export function appendDiffParts(host: Element, parts: readonly WordPart[]): void {
  let previous: WordPart | undefined;
  for (const part of parts) {
    if (previous && changedWordsNeedSeparator(previous, part)) {
      host.append(el("span", { "aria-hidden": "true", "data-diff-separator": "", text: " " }));
    }
    if (part.kind === "same") {
      host.append(ownerDoc().createTextNode(part.text));
    } else if (part.text) {
      const change = el(part.kind === "removed" ? "del" : "ins", { text: part.text });
      if (/^\s+$/u.test(part.text)) change.setAttribute("data-diff-space", "");
      if (part.kind === "inserted" && /^\p{P}+$/u.test(part.text)) {
        change.setAttribute("data-diff-punctuation", "");
      }
      host.append(change);
    }
    previous = part;
  }
}

function mutedReason(text: string | null | undefined): Element {
  const reason = String(text ?? "");
  const node = el("p", { className: "sl-why", text: reason });
  if (reason) node.setAttribute("title", reason);
  return node;
}

/** One finding as one line: struck original, correction control, quiet
 * icons, alternatives or muted reason, meaning-change warning. Controls
 * carry `data-focus` so a list that redraws can keep focus. */
export function renderSuggestionLine(suggestion: CardSuggestion, handlers: CardHandlers = {}): Element {
  const original = String(suggestion.original ?? "");
  const hasReplacement = typeof suggestion.replacement === "string";
  const replacement = hasReplacement ? String(suggestion.replacement) : "";
  const kind = kindOf(suggestion);
  if (!hasReplacement) {
    const line = el("div", { className: "sl advice", "data-kind": kind });
    const main = el("div", { className: "sl-main" });
    main.append(el("span", { className: "sl-text", text: String(suggestion.reason || "Review this text.") }));
    line.append(main);
    if (typeof handlers.dismiss === "function") {
      const icons = el("span", { className: "sl-icons" });
      const button = el("button", {
        className: "sl-ic", type: "button",
        "aria-label": `Dismiss suggestion for ${original ? spoken(original) : "this text"}`,
        title: "Dismiss", "data-focus": "dismiss",
      });
      wire(button, () => handlers.dismiss?.());
      icons.append(button);
      line.append(icons);
    }
    return line;
  }
  const main = el("div", { className: "sl-main" });
  const spacing = whitespaceActionLabel(original, replacement);
  const punctuationParts = kind !== "learning" && original !== replacement
    && (spacing || sameWordsIgnoringPunctuation(original, replacement))
    ? diffSentenceWords(original, replacement)
    : null;
  if (punctuationParts) {
    const host = typeof handlers.apply === "function"
      ? el("button", {
        className: "sl-fix sl-diff", type: "button",
        "aria-label": spacing ?? replaceLabel(original, replacement), "data-focus": "fix",
      })
      : el("span", { className: "sl-diff" });
    if (typeof handlers.apply === "function") wire(host, () => handlers.apply?.());
    if (suggestion.contextBefore) host.append(suggestion.contextBefore);
    appendDiffParts(host, punctuationParts);
    if (suggestion.contextAfter) host.append(suggestion.contextAfter);
    main.append(host);
  } else if (original) main.append(fragment("del", original));
  if (!punctuationParts && typeof handlers.apply === "function") {
    const fix = el("button", {
      className: "sl-fix", type: "button",
      "aria-label": replaceLabel(original, replacement), "data-focus": "fix",
    });
    wire(fix, () => handlers.apply?.());
    fix.append(replacement ? fragment("span", replacement) : el("span", { text: "Remove" }));
    main.append(fix);
  } else if (!punctuationParts) {
    main.append(fragment("span", replacement, "sl-to"));
  }
  const line = el("div", { className: "sl", "data-kind": kind });
  line.append(main);
  const icons = el("span", { className: "sl-icons" });
  if (kind === "spelling" && typeof handlers.addToDictionary === "function") {
    const button = el("button", {
      className: "sl-ic", type: "button",
      "aria-label": `Add ${original} to dictionary`, title: "Add to dictionary", "data-focus": "add",
    });
    wire(button, () => handlers.addToDictionary?.());
    icons.append(button);
  }
  if (typeof handlers.dismiss === "function") {
    const button = el("button", {
      className: "sl-ic", type: "button",
      "aria-label": `Dismiss suggestion for ${original ? spoken(original) : `inserting ${spoken(replacement)}`}`,
      title: "Dismiss", "data-focus": "dismiss",
    });
    wire(button, () => handlers.dismiss?.());
    icons.append(button);
  }
  if (icons.childElementCount) line.append(icons);
  const alternatives =
    typeof handlers.apply === "function" && suggestion.source === "local" && Array.isArray(suggestion.candidates)
      ? [...new Set(suggestion.candidates)].filter((candidate) => candidate !== suggestion.replacement).slice(0, 2)
      : [];
  if (alternatives.length) {
    const more = el("p", { className: "sl-more" });
    more.append("or ");
    alternatives.forEach((candidate, index) => {
      if (index) more.append(", ");
      const alt = el("button", {
        className: "sl-alt", type: "button",
        "aria-label": replaceLabel(original, candidate), "data-focus": `alt:${candidate}`, text: candidate,
      });
      wire(alt, () => handlers.apply?.(candidate));
      more.append(alt);
    });
    line.append(more);
  } else if (kind !== "spelling" && kind !== "learning" && suggestion.reason) {
    line.append(mutedReason(suggestion.reason));
  }
  if (suggestion.meaningChange) {
    line.append(el("p", { className: "sl-warn", text: "This may change what you mean. Check it before applying." }));
  }
  return line;
}

/** The sentence as written, without any unconfirmed fix: the checking row
 * reads this plain text, so nothing looks like a fix before the model
 * confirms it. Hosts pass the saved original; otherwise the untouched parts
 * of the local diff are joined and inserted words are left out. */
export function sentenceOriginalText(suggestion: CardSuggestion): string {
  const saved = String(suggestion.sentenceOriginal ?? "");
  if (saved) return saved;
  const parts = Array.isArray(suggestion.sentenceParts) ? suggestion.sentenceParts : null;
  if (parts) return parts.filter((part) => part.kind !== "inserted").map((part) => part.text).join("");
  return "";
}

export function sentencePreviewParts(suggestion: CardSuggestion): WordPart[] | null {
  if (!Array.isArray(suggestion.sentenceParts)) return null;
  const original = sentenceOriginalText(suggestion);
  const corrected = String(suggestion.sentenceCorrected ?? suggestion.replacement ?? "");
  if (whitespaceActionLabel(original, corrected) || sameWordsIgnoringPunctuation(original, corrected)) {
    return diffSentenceWords(original, corrected);
  }
  return suggestion.sentenceParts.filter((part): part is WordPart =>
    part.kind === "same" || part.kind === "removed" || part.kind === "inserted");
}

/** One sentence suggestion: category line, the sentence with the fix
 * (removed struck through, inserted bold), one deliberate Accept, Dismiss
 * (a quiet text link unless the host asks for the Mac outlined pill) and a
 * See more text link. Desktop hosts opt in to a non-button sentence body
 * with a separate Accept control (`explicitAccept`); the shared default
 * keeps the sentence itself as the apply control, so the extension card and
 * its checking row render exactly as before. While the model answer is on
 * its way the desktop row shows the original sentence as plain text
 * (`plainCheckingOriginal`) with a quiet Checking state; the shared default
 * keeps the previous checking row. A model rewrite says so in the category
 * line, and a group-level meaning warning reads once under the row. */
export function renderSentenceLine(suggestion: CardSuggestion, handlers: CardHandlers = {}): Element {
  const checking = suggestion.checking === true;
  const line = el("div", { className: "sl", "data-kind": "correction" });
  const cat = el("p", { className: "sl-cat" });
  const originalText = sentenceOriginalText(suggestion);
  const fixedText = String(suggestion.sentenceCorrected ?? suggestion.replacement ?? "");
  const spacing = whitespaceActionLabel(originalText, fixedText);
  cat.append(`Correctness · ${spacing ?? "Correct the sentence"} `);
  const info = el("span", { className: "sl-cat-info", title: "One suggestion per sentence", text: "ⓘ" });
  info.setAttribute("aria-hidden", "true");
  cat.append(info);
  line.append(cat);
  if (suggestion.includesModelRewrite) {
    // Its own line under the category: the full sentence already wraps on a
    // 320px card, so the rewrite note never joins that row.
    const rewrite = el("p", { className: "sl-rewrite", text: "Includes a model rewrite" });
    rewrite.setAttribute("title", "Part of this fix was rewritten by the model");
    line.append(rewrite);
  }
  const parts = sentencePreviewParts(suggestion);
  const desktopBody = handlers.explicitAccept === true;
  const plainOriginal = checking && handlers.plainCheckingOriginal === true;
  if (desktopBody) {
    // The sentence reads as text, never as a button: one deliberate Accept
    // below applies it, natively disabled while the model answer is away.
    const body = el("div", { className: "sl-text sl-senttext" });
    if (plainOriginal || !parts) {
      // While checking: the original sentence as written, no struck or
      // inserted words. Ready without parts: the corrected sentence text.
      body.append(ownerDoc().createTextNode(plainOriginal ? originalText : fixedText));
    } else {
      appendDiffParts(body, parts);
    }
    line.append(body);
  } else {
    const fix = el("button", {
      className: "sl-fix sl-sentfix", type: "button",
      "aria-label": spacing ?? `Apply fix for sentence: ${fixedText}`,
      "data-focus": "fix",
    });
    (fix as HTMLButtonElement).disabled = checking;
    if (checking) {
      // The local row is only a preview until the model confirms it: a native
      // disabled control keeps the click, Enter and Space from applying it.
      fix.setAttribute("aria-disabled", "true");
    } else {
      wire(fix, () => handlers.apply?.());
    }
    if (parts) {
      appendDiffParts(fix, parts);
    } else {
      fix.append(fragment("span", fixedText));
    }
    line.append(fix);
  }
  if (checking) {
    const pending = el("p", { className: "sl-checking", text: "Checking…" });
    pending.setAttribute("role", "status");
    line.append(pending);
  }
  if (suggestion.meaningChange) {
    line.append(el("p", { className: "sl-warn", text: "This may change what you mean. Check it before applying." }));
  }
  const row = el("div", { className: "sl-row" });
  if (typeof handlers.apply === "function" && handlers.explicitAccept === true) {
    // Desktop opt-in: one deliberate Accept control with the fix in its
    // label — present but natively disabled while the model answer is on
    // its way, so no unconfirmed fix can slip in. The shared default keeps
    // the sentence as the only apply control, so other hosts render as
    // before.
    const accept = el("button", {
      className: "sl-fix sl-accept", type: "button",
      "aria-label": checking
        ? `Accept suggestion, checking: ${originalText}`
        : `Accept fix: ${fixedText}`,
      "data-focus": "accept", text: "Accept",
    });
    (accept as HTMLButtonElement).disabled = checking;
    if (checking) accept.setAttribute("aria-disabled", "true");
    else wire(accept, () => handlers.apply?.());
    row.append(accept);
  }
  if (typeof handlers.dismiss === "function") {
    // The outlined pill is Mac-only: the host asks for it and styles the
    // extra class in its own stylesheet, so the shared text link and the
    // extension look stay unchanged. Dismiss stays enabled while checking.
    const dismiss = el("button", {
      className: handlers.outlinedDismiss ? "sl-dismiss-text sl-dismiss-outline" : "sl-dismiss-text",
      type: "button", "aria-label": "Dismiss", "data-focus": "dismiss", text: "Dismiss",
    });
    wire(dismiss, () => handlers.dismiss?.());
    row.append(dismiss);
  }
  if (typeof handlers.seeMore === "function") {
    const more = el("button", {
      className: "sl-seemore", type: "button", "aria-label": "See more", "data-focus": "seemore", text: "See more",
    });
    wire(more, () => handlers.seeMore?.());
    row.append(more);
  }
  if (row.childElementCount) line.append(row);
  return line;
}

/** Card content for one suggestion: sentence layout for sentence groups,
 * the single-finding line otherwise. Order matches the extension card. */
export function renderCardLine(suggestion: CardSuggestion, handlers: CardHandlers = {}): Element {
  if (suggestion.sentenceGroup) return renderSentenceLine(suggestion, handlers);
  if (handlers.explicitAccept === true && typeof suggestion.replacement === "string") {
    // A fragment can arrive without a sentence group. It uses the same
    // waiting and action rules while the other hosts keep their own layout.
    return renderSentenceLine({
      ...suggestion,
      sentenceOriginal: String(suggestion.original ?? ""),
      sentenceCorrected: suggestion.replacement,
      sentenceParts: [
        { kind: "removed", text: String(suggestion.original ?? "") },
        { kind: "inserted", text: suggestion.replacement },
      ],
    }, handlers);
  }
  return renderSuggestionLine(suggestion, handlers);
}
