// The field on the "gloss is ready" screen: one sentence with one mistake,
// marked and fixed the way gloss does it in other apps. gloss never watches
// its own windows, so the page runs the same offline check itself. The text
// stays in this page: no server, no model, nothing is saved.
import type { Suggestion } from "../../src/shared/contracts";
import { renderStatusLine, statusLineFor } from "../../src/shared/suggestions/ui/status-line";
import { renderSuggestionCard } from "../../src/shared/suggestions/ui/suggestion-card";
import { renderMacBadge } from "./badge-view";

export const TRY_TEXT = "He go to school every day.";
export const TRY_HINT = "Point at the underlined word to see the fix.";
export const TRY_FIXED = "He goes to school every day.";
/** The pause after the last key before the text is checked again. */
export const TRY_PAUSE_MS = 500;
/** The offline check loads once; an answer this late never comes. */
export const TRY_TIMEOUT_MS = 20_000;
const CLOSE_DELAY_MS = 250;
const CARD_WIDTH = 320;

export interface TryWorker {
  postMessage(message: { id: number; text: string }): void;
  onmessage: ((event: { data: { id: number; text: string; suggestions: Suggestion[]; ok: boolean } }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  terminate(): void;
}

export interface TryElements {
  box: HTMLElement;
  field: HTMLTextAreaElement;
  marks: HTMLElement;
  badge: HTMLElement;
  card: HTMLElement;
  problem: HTMLElement;
}

export type TextPart = { text: string; id?: string };

/** The text cut at the marked words, for the layer that draws the lines. */
export function markedParts(text: string, suggestions: Suggestion[]): TextPart[] {
  const parts: TextPart[] = [];
  let cursor = 0;
  for (const suggestion of [...suggestions].sort((a, b) => a.start - b.start)) {
    if (suggestion.start < cursor || suggestion.end > text.length) continue;
    if (suggestion.start > cursor) parts.push({ text: text.slice(cursor, suggestion.start) });
    parts.push({ text: text.slice(suggestion.start, suggestion.end), id: suggestion.id });
    cursor = suggestion.end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor) });
  return parts;
}

export function applyFix(text: string, suggestion: Suggestion, replacement = suggestion.replacement): string {
  return text.slice(0, suggestion.start) + replacement + text.slice(suggestion.end);
}

/** `checked` hears how many fixes a finished check left, or null when there
 * is nothing to check or no answer. */
export function createFirstTry(
  elements: TryElements, createWorker: () => TryWorker, checked: (fixes: number | null) => void,
) {
  const { box, field, marks, badge, card, problem } = elements;
  let worker: TryWorker | null = null;
  let request = 0;
  let suggestions: Suggestion[] = [];
  let dismissed = new Set<string>();
  let pause: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let closing: ReturnType<typeof setTimeout> | undefined;
  let openId: string | null = null;

  function drawMarks(): void {
    marks.replaceChildren(...markedParts(field.value, suggestions).map((part) => {
      const node = document.createElement(part.id ? "mark" : "span");
      node.textContent = part.text;
      if (part.id) node.setAttribute("data-id", part.id);
      return node;
    }));
  }

  function closeCard(): void {
    clearTimeout(closing);
    openId = null;
    card.hidden = true;
  }

  function show(checking: boolean): void {
    drawMarks();
    badge.hidden = field.value.trim() === "";
    renderMacBadge(badge, { fixes: suggestions.length, checking });
    if (!checking) checked(field.value.trim() ? suggestions.length : null);
  }

  function fail(): void {
    clearTimeout(deadline);
    request += 1;
    worker?.terminate();
    worker = null;
    suggestions = [];
    closeCard();
    drawMarks();
    badge.hidden = true;
    checked(null);
    const line = statusLineFor({ kind: "device_unavailable" });
    if (line) problem.replaceChildren(renderStatusLine(line, { bare: true }));
    problem.hidden = false;
  }

  function check(): void {
    clearTimeout(pause);
    clearTimeout(deadline);
    problem.hidden = true;
    const id = ++request;
    if (field.value.trim() === "") {
      suggestions = [];
      show(false);
      return;
    }
    show(true);
    if (!worker) {
      worker = createWorker();
      worker.onerror = fail;
      worker.onmessage = ({ data }) => {
        if (data.id !== request) return;
        clearTimeout(deadline);
        if (!data.ok) return fail();
        suggestions = data.suggestions.filter((suggestion) => !dismissed.has(suggestion.id));
        show(false);
      };
    }
    deadline = setTimeout(fail, TRY_TIMEOUT_MS);
    worker.postMessage({ id, text: field.value });
  }

  function markOf(id: string): Element | undefined {
    return Array.from(marks.children).find((node) => node.getAttribute("data-id") === id);
  }

  function openCard(id: string): void {
    clearTimeout(closing);
    const suggestion = suggestions.find((item) => item.id === id);
    if (!suggestion || openId === id) return;
    openId = id;
    renderSuggestionCard(card, suggestion, {
      accept: (replacement?: string) => {
        field.value = applyFix(field.value, suggestion, replacement);
        suggestions = [];
        closeCard();
        field.focus();
        check();
      },
      dismiss: () => {
        dismissed.add(id);
        suggestions = suggestions.filter((item) => item.id !== id);
        closeCard();
        show(false);
      },
    });
    card.hidden = false;
    const word = markOf(id)?.getBoundingClientRect();
    if (word) {
      const around = box.getBoundingClientRect();
      const left = Math.max(0, Math.min(word.left - around.left, around.width - CARD_WIDTH));
      card.style.left = `${left}px`;
      card.style.top = `${word.bottom - around.top + 6}px`;
    }
  }

  function closeSoon(): void {
    clearTimeout(closing);
    closing = setTimeout(closeCard, CLOSE_DELAY_MS);
  }

  // The marks lie under the field, so the pointer is matched by its place.
  function wordAt(x: number, y: number): string | null {
    for (const node of Array.from(marks.children)) {
      const id = node.getAttribute("data-id");
      const inside = id && Array.from(node.getClientRects()).some((rect) =>
        x >= rect.left - 2 && x <= rect.right + 2 && y >= rect.top - 2 && y <= rect.bottom + 4);
      if (inside) return id;
    }
    return null;
  }

  const pointed = (event: PointerEvent) => {
    const id = wordAt(event.clientX, event.clientY);
    if (id) openCard(id);
    else if (openId) closeSoon();
  };
  field.addEventListener("pointermove", pointed);
  field.addEventListener("pointerdown", pointed);
  field.addEventListener("pointerleave", () => { if (openId) closeSoon(); });
  field.addEventListener("scroll", () => { marks.scrollTop = field.scrollTop; });
  card.addEventListener("pointerenter", () => clearTimeout(closing));
  card.addEventListener("pointerleave", closeSoon);
  badge.addEventListener("click", () => {
    if (openId) closeCard();
    else if (suggestions[0]) openCard(suggestions[0].id);
  });
  box.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !openId) return;
    event.preventDefault();
    closeCard();
  });
  field.addEventListener("input", () => {
    // Old lines would stand under the wrong words until the next answer.
    request += 1;
    suggestions = [];
    closeCard();
    show(true);
    clearTimeout(pause);
    pause = setTimeout(check, TRY_PAUSE_MS);
  });

  return {
    start(text = TRY_TEXT): void {
      field.value = text;
      suggestions = [];
      dismissed = new Set();
      closeCard();
      check();
    },
    /** Lets go of the checker: it holds its dictionary in memory. */
    stop(): void {
      clearTimeout(pause);
      clearTimeout(deadline);
      request += 1;
      closeCard();
      worker?.terminate();
      worker = null;
    },
  };
}
