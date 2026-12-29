// The suggestion card under an underlined word, and the item body the
// suggestion window reuses, for the browser extension and the Mac app. One
// renderer, one stylesheet (`styles.ts`). The person accepts by clicking the
// green sentence ("Click to accept"); Dismiss and See more stay quiet links.
// While the model answer for a sentence is still on its way nothing can be
// accepted: the card says so and offers no unconfirmed fix.

import { appendDiffParts, kindOf, sentenceOriginalText, sentencePreviewParts, shorten } from "./card";
import { uiIcon, type IconName } from "./icons";
import { CLARITY_REWRITE_LABEL, KIND_SOURCE_LABELS, suggestionKind, type SuggestionKind } from "../kinds";
import {
  diffPhraseWhitespace,
  diffSentenceWords,
  sameWordsIgnoringPunctuation,
  whitespaceActionLabel,
  type WordPart,
} from "../sentence-groups";

export type SuggestionView = {
  id?: string;
  /** Optional override; otherwise derived from origin, source and category. */
  kind?: SuggestionKind | null;
  original?: string | null;
  replacement?: string | null;
  reason?: string | null;
  source?: string | null;
  category?: string | null;
  origin?: string | null;
  candidates?: string[] | null;
  meaningChange?: boolean | null;
  clarityRewrite?: boolean;
  sentenceGroup?: unknown;
  sentenceParts?: Array<{ kind: string; text: string }> | null;
  sentenceCorrected?: string | null;
  sentenceOriginal?: string | null;
  /** The model answer is still on its way. With a fix: the fix shows but
   * cannot be accepted. Without one: the card shows the checking state. */
  checking?: boolean | null;
  ipa?: string | null;
  meaning?: string | null;
  /** The rest of the sentence around a short AI suggestion, so its green
   * block reads as the whole sentence like a sentence fix does. Shown only;
   * Accept still writes the suggestion's own words. */
  contextBefore?: string | null;
  contextAfter?: string | null;
};

export type SuggestionActions = {
  /** Accepts the fix; a local spelling alternative passes its replacement. */
  accept?: (replacement?: string) => void;
  dismiss?: () => void;
  seeMore?: () => void;
  addToDictionary?: () => void;
  /** Words to learn: opens the saved word in My words. */
  openWords?: () => void;
  /** Words to learn: speaks the word with a local voice. */
  listen?: (button: Element) => void;
  listenAvailable?: boolean;
};

export const ACCEPT_HINT = "Click to accept";
export const CHECKING_SENTENCE = "Checking this sentence…";

const KIND_ICONS: Record<SuggestionKind, IconName> = { correction: "shield", ai: "sparkle", learning: "book" };

const FIX_ACTIONS: Record<string, string> = {
  spelling: "Fix the spelling",
  grammar: "Fix the grammar",
  punctuation: "Fix the punctuation",
  style: "Improve the wording",
  correction: "Fix the mistake",
};

type Doc = Pick<Document, "createElement" | "createTextNode">;

function doc(): Doc {
  return globalThis.document as unknown as Doc;
}

export function el(tag: string, className = "", text?: string): Element {
  const node = doc().createElement(tag);
  if (className) node.setAttribute("class", className);
  if (text !== undefined) node.textContent = text;
  return node;
}

function text(value: string): Node {
  return doc().createTextNode(value) as unknown as Node;
}

/** A button that keeps focus in the page field on mouse press, so a click
 * never steals the caret, and still works from the keyboard. */
export function actionButton(className: string, label: string, onClick: () => void, attrs: Record<string, string> = {}): Element {
  const node = el("button", className, label);
  node.setAttribute("type", "button");
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  node.addEventListener("mousedown", (event: Event) => event.preventDefault());
  node.addEventListener("click", () => onClick());
  return node;
}

/** The kind one view is shown as. */
export function viewKind(view: SuggestionView): SuggestionKind {
  return view.kind ?? suggestionKind(view);
}

/** "What to do" after the source word in the category line. */
export function suggestionActionLabel(view: SuggestionView): string {
  if (view.clarityRewrite) return CLARITY_REWRITE_LABEL;
  const kind = viewKind(view);
  if (kind === "learning") return "A word you are learning";
  const spacing = spacingLabel(view);
  if (spacing) return spacing;
  if (view.sentenceGroup) return "Correct the sentence";
  if (kind === "ai") return view.category === "expression" ? "Use a more natural phrase" : "Improve the wording";
  return FIX_ACTIONS[kindOf(view)] ?? FIX_ACTIONS.correction;
}

/** The text the suggestion is about, as written: a list row shows it. */
export function suggestionSubject(view: SuggestionView): string {
  if (view.sentenceGroup) {
    const saved = String(view.sentenceOriginal ?? view.original ?? "");
    if (saved) return saved;
  }
  return String(view.original || view.replacement || "");
}

/** Whether taking the suggestion changes the text. A word to learn does when
 * it is offered in place of the person's own words. */
export function offersChange(view: SuggestionView): boolean {
  return viewKind(view) !== "learning" || bare(view.original) !== bare(view.replacement);
}

function hasFix(view: SuggestionView): boolean {
  return typeof view.replacement === "string" || typeof view.sentenceCorrected === "string";
}

/** Category line: source icon, "Source · What to do" (a correction says only
 * what to do) and, except for words to learn, a quiet info icon whose tooltip
 * carries the reason. */
export function renderCategoryRow(view: SuggestionView): Element {
  const kind = viewKind(view);
  const row = el("p", "gs-cat");
  row.append(uiIcon(KIND_ICONS[kind], `gs-ic gs-kind-${kind}`));
  row.append(el("span", "gs-cat-text", [view.clarityRewrite ? "" : KIND_SOURCE_LABELS[kind], suggestionActionLabel(view)].filter(Boolean).join(" · ")));
  if (!view.clarityRewrite && (kind !== "learning" || offersChange(view))) {
    const why = view.sentenceGroup ? "One suggestion per sentence" : String(view.reason ?? "").trim();
    const info = el("span", "gs-infowrap");
    if (why) info.setAttribute("title", why);
    info.append(uiIcon("info", "gs-ic gs-info"));
    row.append(info);
  }
  return row;
}

function checkingRow(label: string): Element {
  const row = el("p", "gs-cat");
  row.setAttribute("role", "status");
  row.append(uiIcon("ring", "gs-ic gs-spin"));
  row.append(el("span", "gs-cat-text", label));
  return row;
}

// A struck fragment of a single finding may be shortened in the middle (the
// full text stays in its tooltip); inserted words and the words of a
// sentence diff are always shown in full, because clicking the block writes
// exactly them.
function fragment(tag: string, value: string, short = true): Element {
  const node = el(tag);
  node.textContent = short ? shorten(value) : value;
  if (short && [...value].length > 40) node.setAttribute("title", value);
  return node;
}

type WordRun = { same: number } | { removed: number; inserted: number };

/** Word diff of an AI rewrite of several words: unchanged words stay plain
 * and each run of changed words becomes one struck phrase followed by one
 * bold phrase, preserving the spaces in both versions. Words are matched
 * from the end, so a repeated word ("the") keeps its place next to the words
 * it belongs to, and a single unchanged word between two changes joins them,
 * so the rewrite reads as whole phrases rather than a word-by-word strike. */
export function rewriteParts(original: string, replacement: string): WordPart[] {
  const a = [...original.matchAll(/\S+/gu)].reverse();
  const b = [...replacement.matchAll(/\S+/gu)].reverse();
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i][0] === b[j][0] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  // Runs in reading order: the walk goes over the reversed words, so each
  // word is put in front of what is already there.
  const runs: WordRun[] = [];
  const front = (kind: WordPart["kind"]) => {
    const first = runs[0];
    if (kind === "same") {
      if (first && "same" in first) first.same += 1;
      else runs.unshift({ same: 1 });
      return;
    }
    const change = first && !("same" in first) ? first : { removed: 0, inserted: 0 };
    if (change !== first) runs.unshift(change);
    change[kind] += 1;
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i][0] === b[j][0]) {
      front("same");
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) {
      front("removed");
      i += 1;
    } else {
      front("inserted");
      j += 1;
    }
  }
  for (let at = 1; at < runs.length - 1; at += 1) {
    const before = runs[at - 1];
    const run = runs[at];
    const after = runs[at + 1];
    if (!("same" in run) || run.same !== 1 || "same" in before || "same" in after) continue;
    runs.splice(at - 1, 3, {
      removed: before.removed + 1 + after.removed,
      inserted: before.inserted + 1 + after.inserted,
    });
    at -= 1;
  }
  const parts: WordPart[] = [];
  const append = (part: WordPart) => {
    const last = parts[parts.length - 1];
    if (last?.kind === part.kind) last.text += part.text;
    else parts.push(part);
  };
  let originalWord = a.length - 1;
  let replacementWord = b.length - 1;
  let originalOffset = 0;
  let replacementOffset = 0;
  for (const run of runs) {
    if (!("same" in run)) {
      originalWord -= run.removed;
      replacementWord -= run.inserted;
      continue;
    }
    for (let count = 0; count < run.same; count += 1) {
      const oldMatch = a[originalWord--];
      const newMatch = b[replacementWord--];
      diffPhraseWhitespace(
        original.slice(originalOffset, oldMatch.index),
        replacement.slice(replacementOffset, newMatch.index),
      ).forEach(append);
      append({ kind: "same", text: oldMatch[0] });
      originalOffset = oldMatch.index + oldMatch[0].length;
      replacementOffset = newMatch.index + newMatch[0].length;
    }
  }
  diffPhraseWhitespace(original.slice(originalOffset), replacement.slice(replacementOffset)).forEach(append);
  return parts;
}

function bare(value: string | null | undefined): string {
  return String(value ?? "").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

function spacingLabel(view: SuggestionView): string | null {
  if (!hasFix(view)) return null;
  if (view.sentenceGroup) {
    return whitespaceActionLabel(sentenceOriginalText(view), String(view.sentenceCorrected ?? view.replacement ?? ""));
  }
  return whitespaceActionLabel(String(view.original ?? ""), String(view.replacement ?? ""));
}

function fragmentUsesDiff(view: SuggestionView, original: string, replacement: string): boolean {
  return viewKind(view) !== "learning" && original !== replacement
    && (Boolean(spacingLabel(view)) || sameWordsIgnoringPunctuation(original, replacement));
}

// Around an AI suggestion at most this much of its sentence is shown on each
// side; a longer side is cut at a word with an ellipsis.
const CONTEXT_CHARS = 60;

function contextText(value: string | null | undefined, side: "before" | "after"): string {
  const raw = String(value ?? "");
  if (raw.length <= CONTEXT_CHARS) return raw;
  if (side === "before") {
    const tail = raw.slice(-CONTEXT_CHARS);
    const cut = tail.indexOf(" ");
    return `\u2026${cut >= 0 ? tail.slice(cut + 1) : tail}`;
  }
  const head = raw.slice(0, CONTEXT_CHARS);
  const cut = head.lastIndexOf(" ");
  return `${cut > 0 ? head.slice(0, cut) : head}\u2026`;
}

function sentenceContext(view: SuggestionView): { before: string; after: string } {
  if (view.sentenceGroup || (viewKind(view) !== "ai"
    && !fragmentUsesDiff(view, String(view.original ?? ""), String(view.replacement ?? "")))) {
    return { before: "", after: "" };
  }
  return { before: contextText(view.contextBefore, "before"), after: contextText(view.contextAfter, "after") };
}

function fillFragment(block: Element, view: SuggestionView): void {
  const original = String(view.original ?? "");
  const replacement = String(view.replacement ?? "");
  if (view.clarityRewrite || (viewKind(view) === "learning" && bare(original) === bare(replacement))) {
    block.append(el("ins", "", replacement || original));
    return;
  }
  const { before, after } = sentenceContext(view);
  if (before) block.append(text(before));
  // An AI rewrite of several words reads as one phrase with the changed
  // words struck and bold, like the sentence of a correction.
  if (fragmentUsesDiff(view, original, replacement)) {
    appendDiffParts(block, diffSentenceWords(original, replacement));
  } else if (viewKind(view) === "ai" && /\s/u.test(original.trim()) && replacement.trim()) {
    appendDiffParts(block, rewriteParts(original, replacement));
  } else {
    if (original) block.append(fragment("del", original, !before && !after));
    if (original && replacement) block.append(text(" "));
    if (replacement) block.append(fragment("ins", replacement, false));
  }
  if (after) block.append(text(after));
}

/** The plain-words description of the fix, for screen readers. */
export function fixedText(view: SuggestionView): string {
  if (view.clarityRewrite) return String(view.replacement ?? "");
  const spacing = spacingLabel(view);
  if (spacing) return spacing;
  if (view.sentenceGroup) return String(view.sentenceCorrected ?? view.replacement ?? "");
  const original = String(view.original ?? "");
  const replacement = String(view.replacement ?? "");
  if (!original) return `insert ${replacement.trim() ? replacement : "a space"}`;
  if (!replacement) return `remove ${original}`;
  return `${original} to ${replacement}`;
}

/** The change a sentence suggestion shows. A host that sends the parts gets
 * them (with the spacing and punctuation rules of the card); a host that
 * sends only the two texts, or only the word and its fix, still gets the true
 * change computed here, never the bare fixed text. */
function sentenceChangeParts(view: SuggestionView): WordPart[] | null {
  if (!view.sentenceGroup) return null;
  const parts = sentencePreviewParts(view);
  if (parts) return parts;
  const original = sentenceOriginalText(view) || String(view.original ?? "");
  const corrected = String(view.sentenceCorrected ?? view.replacement ?? "");
  if (!original || !corrected || original === corrected) return null;
  return diffSentenceWords(original, corrected);
}

/** The green block. A suggestion that changes the text is a button that accepts
 * on click with a "Click to accept" hint; a word the person already wrote reads
 * as plain text. While the model answer is on its way the
 * button is natively disabled, so click, Enter and Space do nothing. */
export function renderFixBlock(view: SuggestionView, actions: SuggestionActions = {}): Element {
  const wrap = el("div", "gs-fixwrap");
  const parts = sentenceChangeParts(view);
  const context = sentenceContext(view);
  const inline = !view.sentenceGroup && !context.before && !context.after;
  const canAccept = offersChange(view) && typeof actions.accept === "function";
  const block = el(canAccept ? "button" : "div", inline ? "gs-fix gs-fix-inline" : "gs-fix");
  if (parts) appendDiffParts(block, parts);
  else if (view.sentenceGroup) block.append(text(String(view.sentenceCorrected ?? view.replacement ?? "")));
  else fillFragment(block, view);
  wrap.append(block);
  if (!canAccept) return wrap;
  block.setAttribute("type", "button");
  block.setAttribute("data-focus", "fix");
  const checking = view.checking === true;
  (block as HTMLButtonElement).disabled = checking;
  if (checking) {
    block.setAttribute("aria-disabled", "true");
    block.setAttribute("aria-label", `Checking, cannot accept yet: ${fixedText(view)}`);
    return wrap;
  }
  block.setAttribute("aria-label", `Accept: ${fixedText(view)}`);
  block.addEventListener("mousedown", (event: Event) => event.preventDefault());
  block.addEventListener("click", () => actions.accept?.());
  const hint = el("span", "gs-hint", ACCEPT_HINT);
  hint.setAttribute("aria-hidden", "true");
  wrap.append(hint);
  return wrap;
}

function alternatives(view: SuggestionView, actions: SuggestionActions): Element | null {
  if (view.source !== "local" || !Array.isArray(view.candidates) || typeof actions.accept !== "function") return null;
  const others = [...new Set(view.candidates)].filter((candidate) => candidate !== view.replacement).slice(0, 2);
  if (!others.length) return null;
  const line = el("p", "gs-alts", "or ");
  others.forEach((candidate, index) => {
    if (index) line.append(text(", "));
    line.append(actionButton("gs-alt", candidate, () => actions.accept?.(candidate), {
      "aria-label": `Replace ${view.original ?? ""} with ${candidate}`, "data-focus": `alt:${candidate}`,
    }));
  });
  return line;
}

function learningLine(view: SuggestionView, actions: SuggestionActions): Element | null {
  const ipa = typeof view.ipa === "string" && view.ipa.length > 0 && view.ipa.length <= 100 ? view.ipa : "";
  const meaning = String(view.meaning ?? "").trim();
  if (!ipa && !meaning && typeof actions.listen !== "function") return null;
  const line = el("p", "gs-learnline");
  if (ipa) line.append(el("span", "gs-ipa", ipa));
  if (typeof actions.listen === "function") {
    const word = String(view.replacement || view.original || "");
    const speaker = el("button", "gs-speaker");
    speaker.setAttribute("type", "button");
    speaker.setAttribute("data-focus", "listen");
    const available = actions.listenAvailable !== false;
    speaker.setAttribute("aria-label", available ? `Listen to ${word}` : "No local English voice is available");
    speaker.setAttribute("title", available ? "Listen" : "No local English voice is available");
    (speaker as HTMLButtonElement).disabled = !available;
    speaker.append(uiIcon("speaker", "gs-ic"));
    speaker.addEventListener("mousedown", (event: Event) => event.preventDefault());
    speaker.addEventListener("click", () => actions.listen?.(speaker));
    line.append(speaker);
  }
  if (meaning) line.append(el("span", "gs-meaning", `· ${meaning}`));
  return line;
}

/** The item body shared by the card and the window: category line, green
 * block, local alternatives, the word line for words to learn and the
 * meaning-change warning. Links are added by the card only. */
export function renderSuggestionBody(view: SuggestionView, actions: SuggestionActions = {}): Element[] {
  if (view.checking === true && !hasFix(view)) {
    const long = el("div", "gs-skel gs-skel-long");
    const short = el("div", "gs-skel gs-skel-short");
    long.setAttribute("aria-hidden", "true");
    short.setAttribute("aria-hidden", "true");
    return [checkingRow(CHECKING_SENTENCE), long, short];
  }
  const nodes: Element[] = [renderCategoryRow(view)];
  if (hasFix(view)) nodes.push(renderFixBlock(view, actions));
  else nodes.push(el("p", "gs-reason", String(view.reason || "Review this text.")));
  if (view.clarityRewrite && view.reason) nodes.push(el("p", "gs-reason", view.reason));
  if (view.checking === true) {
    const pending = el("p", "gs-status", "Checking…");
    pending.setAttribute("role", "status");
    nodes.push(pending);
  }
  const alts = alternatives(view, actions);
  if (alts) nodes.push(alts);
  if (viewKind(view) === "learning") {
    const line = learningLine(view, actions);
    if (line) nodes.push(line);
  }
  if (view.meaningChange) nodes.push(el("p", "gs-warn", "This may change what you mean. Check it before applying."));
  return nodes;
}

/** Card links: Dismiss and See more for corrections and AI suggestions
 * (plus Add to dictionary for a spelling finding); Not now and Open in My
 * words for a word to learn. Nothing while the sentence is being checked. */
export function renderCardLinks(view: SuggestionView, actions: SuggestionActions = {}): Element | null {
  if (view.checking === true && !hasFix(view)) return null;
  const row = el("div", "gs-links");
  const learning = viewKind(view) === "learning";
  if (typeof actions.dismiss === "function") {
    row.append(actionButton("gs-link", learning ? "Not now" : "Dismiss", () => actions.dismiss?.(), {
      "data-focus": "dismiss", "aria-label": learning ? "Not now" : "Dismiss",
    }));
  }
  if (learning && typeof actions.openWords === "function") {
    row.append(actionButton("gs-link", "Open in My words", () => actions.openWords?.(), { "data-focus": "words" }));
  }
  if (!learning && typeof actions.seeMore === "function") {
    row.append(actionButton("gs-link", "See more", () => actions.seeMore?.(), { "data-focus": "seemore" }));
  }
  if (!learning && kindOf(view) === "spelling" && typeof actions.addToDictionary === "function") {
    row.append(actionButton("gs-link", "Add to dictionary", () => actions.addToDictionary?.(), {
      "data-focus": "add", "aria-label": `Add ${view.original ?? ""} to dictionary`,
    }));
  }
  return row.childElementCount ? row : null;
}

/** Renders the whole card into `root` (the host keeps its role, label and
 * position): category line, the green block that accepts on click, links. */
export function renderSuggestionCard(root: Element, view: SuggestionView, actions: SuggestionActions = {}): void {
  root.replaceChildren();
  const classes = (root.getAttribute("class") ?? "").split(/\s+/u).filter(Boolean);
  if (!classes.includes("gs-card")) root.setAttribute("class", [...classes, "gs-card"].join(" "));
  root.setAttribute("data-kind", viewKind(view));
  root.append(...renderSuggestionBody(view, actions));
  const links = renderCardLinks(view, actions);
  if (links) root.append(links);
}
