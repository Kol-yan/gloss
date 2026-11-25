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
  renderRow?: (row: ListRow, host: Element) => void;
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
    for (const row of visible) {
      const slot = el("div", undefined);
      slot.setAttribute("role", "listitem");
      slot.setAttribute("data-id", row.id);
      handlers.renderRow?.(row, slot);
      const line = slot.firstElementChild;
      if (line) list.append(line);
      else list.append(slot);
    }
    body.append(list);
  }
  root.append(body);
}
