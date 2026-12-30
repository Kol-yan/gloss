// Keeps the reader's place in a list of suggestions. A redraw makes new rows,
// and the list is measured at another height after it: both would throw the
// page to the top. The place is remembered as rows and their distance from the
// top edge, so the row under the eyes stays there when one above it goes away.

/** One row on screen. `key` is what the row says: a fix higher in the text
 * moves everything below it, and with the position the id changes too. */
export type Row = { id: string; key: string; top: number; bottom: number };

export type Place = {
  /** Every row in order, with its distance from the top edge of the list. */
  rows: Row[];
  scrollTop: number;
  height: number;
  /** The open row, when the list has one. */
  openId: string | null;
};

/** Which new row each old row became. A row keeps its id, or else what it
 * says; equal rows are matched from the end, because a fix leaves from above. */
export function sameRows(
  before: readonly Pick<Row, "id" | "key">[],
  after: readonly Pick<Row, "id" | "key">[],
): Map<string, string> {
  const ids = new Set(after.map(({ id }) => id));
  const became = new Map(before.filter(({ id }) => ids.has(id)).map(({ id }) => [id, id]));
  const taken = new Set(became.keys());
  for (const row of [...before].reverse()) {
    if (became.has(row.id) || !row.key) continue;
    const match = [...after].reverse().find(({ id, key }) => key === row.key && !taken.has(id));
    if (!match) continue;
    taken.add(match.id);
    became.set(row.id, match.id);
  }
  return became;
}

function visible(place: Place): Row[] {
  return place.rows.filter((row) => row.bottom > 1 && row.top < place.height - 1);
}

/** Which row stays, and how far from the top edge. Null leaves the list as it
 * is: at the very top new suggestions come into view, as in any list. */
export function rowToHold(
  place: Place, became: ReadonlyMap<string, string>, openId: string | null,
): { id: string; top: number } | null {
  const seen = visible(place);
  const wasOpen = seen.find((row) => row.id === place.openId);
  const opened = openId !== null && place.openId !== null && became.get(place.openId) !== openId;
  if (opened && became.has(place.openId!)) {
    // A click on a row opens it where it is.
    const clicked = seen.find((row) => became.get(row.id) === openId);
    if (clicked) return { id: openId, top: Math.max(0, clicked.top) };
  }
  if (place.scrollTop <= 0) return null;
  // The open suggestion was decided at the top of the page: the next one opens
  // in its place.
  if (opened && wasOpen && wasOpen === seen[0]) return { id: openId, top: Math.max(0, wasOpen.top) };
  const kept = seen.find((row) => became.has(row.id));
  return kept ? { id: became.get(kept.id)!, top: kept.top } : null;
}

/** The row that is where a row was, also when that one went away. */
export function rowInPlaceOf(place: Place, became: ReadonlyMap<string, string>, id: string): string | null {
  const at = place.rows.findIndex((row) => row.id === id);
  if (at < 0) return null;
  const next = place.rows.slice(at).find((row) => became.has(row.id))
    ?? place.rows.slice(0, at).reverse().find((row) => became.has(row.id));
  return next ? became.get(next.id)! : null;
}

/** Scrolls a list so that a row is `top` below its upper edge again. */
export function holdRow(list: HTMLElement, node: Element, top: number): void {
  shift(list, node.getBoundingClientRect().top - list.getBoundingClientRect().top - top);
}

function shift(list: HTMLElement, by: number): void {
  // Less than a pixel is rounding, and would creep with every redraw.
  if (Math.abs(by) >= 1) list.scrollTop += by;
}

// ---- The list of the suggestion window ----

const KEYS = new WeakMap<Element, string>();

/** Remembers what a row says, without writing it into the page. */
export function nameRow(node: Element, key: string): void {
  KEYS.set(node, key);
}

/** The scrolling list of the expanded window, or null in the other view. */
export function listOf(root: Element): HTMLElement | null {
  const list = [...root.children].find((child) => child.getAttribute?.("class") === "gs-list");
  return (list as HTMLElement | undefined) ?? null;
}

function rowsOf(list: Element): Array<{ id: string; key: string; node: Element; open: boolean }> {
  return [...list.children].flatMap((node) => {
    const own = node.getAttribute("data-id");
    const id = own ?? node.children[0]?.getAttribute("data-id") ?? null;
    return id === null ? [] : [{ id, key: KEYS.get(node) ?? "", node, open: own !== null }];
  });
}

/** Where the reader is now. Null while the list is not shown. */
export function rememberPlace(root: Element): Place | null {
  const list = listOf(root);
  // Test documents have no layout, and nothing to keep in place.
  if (!list || typeof list.getBoundingClientRect !== "function") return null;
  const edge = list.getBoundingClientRect();
  const all = rowsOf(list);
  return {
    rows: all.map(({ id, key, node }) => {
      const box = node.getBoundingClientRect();
      return { id, key, top: box.top - edge.top, bottom: box.bottom - edge.top };
    }),
    scrollTop: list.scrollTop,
    height: edge.height,
    openId: all.find((row) => row.open)?.id ?? null,
  };
}

/** The list row under the keyboard, or null. */
export function focusedRow(root: Element): string | null {
  const active = (root.getRootNode?.() as Document | ShadowRoot | undefined)?.activeElement;
  const list = active && listOf(root);
  return list && list.contains(active) && active.getAttribute("class") === "gs-row" ? active.getAttribute("data-id") : null;
}

/** Puts the reader and the keyboard back after a redraw. `openId` is the row
 * that is open now, `focused` the row the keyboard was on. */
export function returnToPlace(root: Element, place: Place | null, openId: string | null, focused: string | null): void {
  const list = listOf(root);
  if (!place || !list) return;
  const rows = rowsOf(list);
  const became = sameRows(place.rows, rows);
  if (list.scrollTop !== place.scrollTop) list.scrollTop = place.scrollTop;
  const hold = rowToHold(place, became, openId);
  const held = hold && rows.find(({ id }) => id === hold.id);
  if (held) holdRow(list, held.node, hold.top);
  // A row the person has just opened shows its buttons too.
  const wasSeen = visible(place).some((row) => row.id === place.openId || became.get(row.id) === openId);
  const opened = place.openId !== null && became.get(place.openId) !== openId && wasSeen
    ? rows.find(({ id }) => id === openId) : undefined;
  if (opened) {
    const row = opened.node.getBoundingClientRect();
    const view = list.getBoundingClientRect();
    shift(list, Math.min(Math.max(0, row.bottom - view.bottom), Math.max(0, row.top - view.top)));
  }
  const next = focused === null ? null : rowInPlaceOf(place, became, focused);
  const row = next === null ? undefined : rows.find(({ id }) => id === next);
  const control = row && [...row.node.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => !button.disabled && (!row.open || button.getAttribute("data-focus") === "accept"));
  control?.focus({ preventScroll: true });
}

/** How long a new list may still change its height: the Mac window is measured
 * and resized after the page is drawn. */
const SETTLE_MS = 1000;

/** Shows a list that has just opened from its open row on, buttons included,
 * and keeps it there until the list has its final height or the person takes
 * over. */
export function revealOpenRow(root: Element): void {
  const list = listOf(root);
  if (!list || typeof list.getBoundingClientRect !== "function") return;
  let left = list.scrollTop;
  const reveal = () => {
    // Moved by anything but a new height: the person is reading already.
    const natural = Math.min(left, Math.max(0, list.scrollHeight - list.clientHeight));
    if (Math.abs(list.scrollTop - natural) > 1) return stop();
    const open = rowsOf(list).find((row) => row.open);
    if (open) holdRow(list, open.node, 0);
    left = list.scrollTop;
  };
  const sizes = typeof ResizeObserver === "function" ? new ResizeObserver(reveal) : null;
  const taken = ["wheel", "touchstart", "pointerdown", "keydown"];
  function stop(): void {
    clearTimeout(timer);
    sizes?.disconnect();
    for (const type of taken) list!.removeEventListener(type, stop);
  }
  const timer = setTimeout(stop, SETTLE_MS);
  for (const type of taken) list.addEventListener(type, stop, { passive: true });
  reveal();
  sizes?.observe(list);
}

/** Measuring opens the list to its full height, which scrolls it to the top. */
export function keepScroll<T>(root: Element, measure: () => T): T {
  const list = listOf(root);
  const kept = [root, ...(list ? [list] : [])].map((node) => [node, node.scrollTop] as const);
  const result = measure();
  for (const [node, top] of kept) if (node.scrollTop !== top) node.scrollTop = top;
  return result;
}
