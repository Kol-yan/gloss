// The full suggestion list: Checks/AI/Learning tabs with per-tab counts.
// Hosts (the extension rail, the Mac panel) only place the rendered tabs;
// rows themselves come from the shared card renderer through `renderRow`.

export const LIST_CSS = [
  ".tabs { display: grid; grid-template-columns: repeat(3, 1fr); margin-top: 8px; border-bottom: 1px solid #d6cec1; }",
  ".tab { padding: 7px 0; border: 0; border-bottom: 2px solid transparent; background: transparent; font-size: 13px; font-weight: 400; }",
  '.tab[aria-selected="true"] { color: #0a665f; border-bottom-color: #0a665f; font-weight: 600; }',
  ".count { margin-left: 4px; }",
  ".body { overflow: auto; overscroll-behavior: contain; padding: 0 14px 6px; }",
  ".status { margin: 0 0 10px; color: #51656e; font-size: 12px; }",
  ".gl { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0 2px; color: #a03a26; font-size: 12px; font-weight: 600; }",
  ".gl.style { color: #2b5a8a; }",
  ".gl.flags { color: #51656e; }",
  ".list .sl { padding: 9px 0; border-bottom: 1px solid #e1dbd1; }",
  ".list .sl:last-child { border-bottom: 0; }",
  ".empty { margin: 12px 0; color: #51656e; text-align: center; font-size: 13px; }",
].join("\n");

export const LIST_TABS = ["checks", "ai", "learning"] as const;
export type ListTab = (typeof LIST_TABS)[number];

export const LIST_TAB_LABELS: Record<ListTab, string> = {
  checks: "Checks",
  ai: "AI",
  learning: "Learning",
};

export type ListRow = {
  id: string;
  tab: string;
};

export type ListModel = {
  rows: ListRow[];
  tab: string;
  counts?: Record<string, number>;
  emptyText?: string;
};

export type ListHandlers = {
  onTab?: (tab: string) => void;
  renderRow?: (row: ListRow, host: Element, selected?: boolean) => void;
  /** Desktop opt-in: rows become selectable controls. The selected row
   * renders through `renderExpanded` (diff with its own Accept and Dismiss)
   * while the rest keep their compact excerpt. Without these handlers every
   * row renders through `renderRow` exactly as before. */
  onSelect?: (id: string) => void;
  renderExpanded?: (row: ListRow, host: Element) => void;
  selectedId?: string | null;
};

/** Per-tab counts for the rows the full list shows. */
export function listTabCounts(rows: readonly ListRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.tab] = (counts[row.tab] ?? 0) + 1;
  return counts;
}

function el(tag: string, className?: string, text?: string): Element {
  const node = globalThis.document.createElement(tag);
  if (className) node.setAttribute("class", className);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Keeps the expanded row across model updates: the same id stays selected
 * when still visible; otherwise the nearest kept visible index is selected,
 * so one row stays actionable after a dismiss, a tab switch or an update. */
export function listSelectedFor(
  rows: readonly ListRow[],
  previousId: string | null,
  previousIndex: number,
): string | null {
  if (!rows.length) return null;
  if (previousId !== null && rows.some((row) => row.id === previousId)) return previousId;
  const at = Math.max(0, Math.min(previousIndex, rows.length - 1));
  return rows[at].id;
}

/** Renders the tab bar and the rows of the active tab into `root`. Row
 * order matches the extension rail: tabs first, then the active rows. */
export function renderList(root: Element, model: ListModel, handlers: ListHandlers = {}): void {
  root.replaceChildren();
  const counts = model.counts ?? listTabCounts(model.rows);
  const tabs = el("div", "tabs");
  tabs.setAttribute("role", "tablist");
  for (const tab of LIST_TABS) {
    const selected = tab === model.tab;
    const button = el("button", "tab", `${LIST_TAB_LABELS[tab]}${counts[tab] ? ` ${counts[tab]}` : ""}`);
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(selected));
    button.addEventListener("click", () => handlers.onTab?.(tab));
    tabs.append(button);
  }
  root.append(tabs);
  const body = el("div", "body");
  const visible = model.rows.filter((row) => row.tab === model.tab);
  if (!visible.length) {
    body.append(el("p", "empty", model.emptyText || "No suggestions."));
  } else {
    const list = el("div", "list");
    list.setAttribute("role", "list");
    list.setAttribute("aria-label", `${LIST_TAB_LABELS[model.tab as ListTab] ?? model.tab} suggestions`);
    for (const [index, row] of visible.entries()) {
      const slot = el("div", undefined);
      slot.setAttribute("role", "listitem");
      slot.setAttribute("data-id", row.id);
      if (typeof handlers.onSelect === "function") {
        // Grammarly-style expansion: every row is a keyboard control; the
        // selected one opens its diff with Accept and Dismiss below it.
        const selectable = el("button", "sl-select");
        selectable.setAttribute("type", "button");
        selectable.setAttribute("aria-expanded", String(handlers.selectedId === row.id));
        selectable.setAttribute("aria-label", `Review suggestion ${index + 1} of ${visible.length}`);
        selectable.setAttribute("data-focus", `select:${row.id}`);
        selectable.addEventListener("click", () => handlers.onSelect?.(row.id));
        handlers.renderRow?.(row, selectable, handlers.selectedId === row.id);
        slot.append(selectable);
        if (handlers.selectedId === row.id && typeof handlers.renderExpanded === "function") {
          const expanded = el("div", "sl-expanded");
          handlers.renderExpanded(row, expanded);
          slot.append(expanded);
        }
      } else {
        handlers.renderRow?.(row, slot, false);
      }
      const line = slot.firstElementChild;
      if (typeof handlers.onSelect === "function") list.append(slot);
      else if (line) list.append(line);
      else list.append(slot);
    }
    body.append(list);
  }
  root.append(body);
}
