// The compact window: one suggestion, category line, Accept/Dismiss,
// previous/next arrows and Show more. Hosts (the extension rail, the Mac
// compact window) only place the rendered view; the index math lives in the
// shared view model so both hosts step through rows the same way.

import { firstIndexOfKind, type KindSource } from "../kinds";

export const COULD_NOT_CHANGE = "Couldn't change the text here";
export const COPY_FIX = "Copy fix";

export const COMPACT_CSS = [
  ".compact { display: flex; flex-direction: column; gap: 10px; width: min(300px, calc(100vw - 16px)); padding: 12px 14px; }",
  ".compact .chead { display: flex; align-items: center; justify-content: space-between; gap: 8px; }",
  ".compact .ctitlerow { display: flex; align-items: center; gap: 8px; }",
  ".compact .ctitle { font-size: 14px; font-weight: 700; }",
  ".compact .ccount { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; background: #e4e0d8; color: #51656e; font-size: 12px; font-weight: 700; }",
  ".compact .ctitlerow .lnk { margin-left: auto; }",
  ".compact .cicons { display: flex; align-items: center; gap: 4px; }",
  ".compact .cnav { display: flex; align-items: center; justify-content: space-between; gap: 8px; }",
  ".compact .caccept { flex: 1; border: 1px solid #0a665f; border-radius: 999px; padding: 6px 12px; color: #fff; background: #0a665f; font-weight: 650; }",
  ".compact .cnavbtn { border: 0; background: none; font-size: 18px; padding: 2px 8px; color: #0a665f; }",
  ".compact .cnotice { margin: 0; color: #a03a26; font-size: 12px; font-weight: 600; }",
  ".compact .ccopy { align-self: flex-start; border: 1px solid #0a665f; border-radius: 999px; padding: 4px 12px; color: #0a665f; background: transparent; font-size: 12px; font-weight: 650; }",
  ".compact .ccopy:disabled { color: #51656e; border-color: #c9c3b8; }",
  ".lnk { flex: none; padding: 0; border: 0; background: none; color: #0a665f; font-size: 12px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }",
  ".empty { margin: 12px 0; color: #51656e; text-align: center; font-size: 13px; }",
].join("\n");

export type CompactHandlers = {
  onApply?: (id: string) => void;
  onDismiss?: (id: string) => void;
  onShowMore?: () => void;
  onClose?: () => void;
  onPreview?: (id: string) => void;
  onCopyFix?: (id: string) => void;
  renderLine?: (item: { id: string }, host: Element) => void;
  /** The Mac compact window wants Dismiss as an outlined pill. The host
   * stylesheet draws it; the shared CSS and every other host keep the text
   * link. */
  outlinedDismiss?: boolean;
};

export type CompactModel = {
  items: Array<{ id: string; /** The sentence's model answer is still on its
   * way: the Accept control is disabled until the answer lands. */
    checking?: boolean | null }>;
  index: number;
  emptyText?: string;
  failedId?: string;
};

function el(tag: string, className?: string, text?: string): Element {
  const node = globalThis.document.createElement(tag);
  if (className) node.setAttribute("class", className);
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className: string, text: string, label: string, onClick: () => void): Element {
  const node = el("button", className, text);
  node.setAttribute("type", "button");
  node.setAttribute("aria-label", label);
  node.addEventListener("click", onClick);
  return node;
}

/** Keeps the selected sentence across model updates: the same id stays
 * selected at its new position; otherwise the previous index clamps. */
export function compactIndexFor(
  items: Array<{ id: string } & KindSource>, previousId: string | null, previousIndex: number,
): number {
  if (!items.length) return 0;
  if (previousId === null && previousIndex === 0) {
    const firstCorrection = firstIndexOfKind(items, "correction");
    if (firstCorrection >= 0) return firstCorrection;
  }
  if (previousId !== null) {
    const at = items.findIndex((item) => item.id === previousId);
    if (at >= 0) return at;
  }
  return Math.max(0, Math.min(previousIndex, items.length - 1));
}

/** Renders the compact window into `root`: title row with count, the
 * current row (drawn by the host through `renderLine`), one primary Accept,
 * Dismiss (an outlined pill on the Mac) and the previous/next arrows with
 * wrap-around. While the selected sentence waits for the model, its Accept
 * stays natively disabled and Dismiss stays usable. With no rows the window
 * reads a single empty line and offers no Show more. */
export function renderCompact(root: Element, model: CompactModel, handlers: CompactHandlers = {}): void {
  root.replaceChildren();
  root.classList.add("compact");
  const items = Array.isArray(model.items) ? model.items : [];
  const titleRow = el("div", "ctitlerow");
  titleRow.append(el("span", "ctitle", "Review suggestions"));
  if (items.length) {
    const count = el("span", "ccount", String(items.length));
    count.setAttribute("aria-label", `${items.length} suggestions`);
    titleRow.append(count);
  }
  if (items.length) {
    const more = el("button", "lnk", "Show more");
    more.setAttribute("type", "button");
    more.addEventListener("click", () => handlers.onShowMore?.());
    titleRow.append(more);
  }
  root.append(titleRow);
  if (!items.length) {
    root.append(el("p", "empty", model.emptyText || "No suggestions."));
    return;
  }
  const index = Math.max(0, Math.min(model.index, items.length - 1));
  const current = items[index];
  const slot = el("div", "crow");
  slot.setAttribute("role", "listitem");
  slot.setAttribute("data-id", current.id);
  handlers.renderLine?.(current, slot);
  root.append(slot);
  handlers.onPreview?.(current.id);
  if (model.failedId !== undefined && current.id === model.failedId) {
    const notice = el("p", "cnotice", COULD_NOT_CHANGE);
    notice.setAttribute("role", "status");
    root.append(notice);
    const copy = el("button", "ccopy", COPY_FIX);
    copy.setAttribute("type", "button");
    copy.setAttribute("aria-label", "Copy the corrected sentence");
    copy.addEventListener("click", () => {
      handlers.onCopyFix?.(current.id);
      copy.textContent = "Copied";
      (copy as HTMLButtonElement).disabled = true;
    });
    root.append(copy);
  }
  const nav = el("div", "cnav");
  const checking = current.checking === true;
  const prev = button("cnavbtn", "‹", "Previous suggestion", () => {
    const next = (index + items.length - 1) % items.length;
    renderCompact(root, { ...model, index: next }, handlers);
  });
  const accept = el("button", "caccept", "Accept");
  accept.setAttribute("type", "button");
  accept.setAttribute(
    "aria-label",
    checking
      ? `Accept suggestion ${index + 1} of ${items.length}, checking`
      : `Accept suggestion ${index + 1} of ${items.length}`,
  );
  (accept as HTMLButtonElement).disabled = checking;
  if (checking) {
    // Accept must not send an unconfirmed local fix while the model answer
    // is in flight; the visible Checking state explains the wait.
    accept.setAttribute("aria-disabled", "true");
  } else {
    accept.addEventListener("click", () => handlers.onApply?.(current.id));
  }
  const dismiss = button(
    handlers.outlinedDismiss ? "lnk sl-dismiss-outline" : "lnk",
    "Dismiss",
    `Dismiss suggestion ${index + 1} of ${items.length}`,
    () => handlers.onDismiss?.(current.id),
  );
  const next = button("cnavbtn", "›", "Next suggestion", () => {
    const following = (index + 1) % items.length;
    renderCompact(root, { ...model, index: following }, handlers);
  });
  if (items.length < 2) {
    (prev as HTMLButtonElement).disabled = true;
    (next as HTMLButtonElement).disabled = true;
  }
  nav.append(prev, accept, dismiss, next);
  root.append(nav);
}
