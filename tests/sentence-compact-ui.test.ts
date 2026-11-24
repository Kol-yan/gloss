import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// Fake DOM just capable enough for the real content scripts ui.js and
// panel.js: elements with children, text, classes, listeners and rects.

class El {
  tagName: string;
  textContent = "";
  children: El[] = [];
  parent: El | null = null;
  connected = false;
  attributes = new Map<string, string>();
  listeners = new Map<string, (event?: unknown) => unknown>();
  style: Record<string, unknown> & { setProperty?: () => void; removeProperty?: () => void } = {};
  className = "";
  disabled = false;
  hidden = false;
  scrollHeight = 60;
  rect = { left: 0, top: 0, right: 200, bottom: 60, width: 200, height: 60 };
  shadowRoot: El | null = null;
  value = "";

  constructor(tag: string) {
    this.tagName = String(tag).toUpperCase();
    this.style.setProperty = () => undefined;
    this.style.removeProperty = () => undefined;
  }

  get isConnected(): boolean { return this.connected; }
  get childElementCount(): number { return this.children.length; }
  get classList(): { add: (...names: string[]) => void; remove: (...names: string[]) => void; contains: (name: string) => boolean } {
    const names = (): string[] => [...this.className.split(/\s+/u), ...((this.attributes.get("class") ?? "").split(/\s+/u))].filter(Boolean);
    const write = (list: string[]): void => {
      this.className = list.join(" ");
      this.attributes.set("class", list.join(" "));
    };
    return {
      add(...toAdd: string[]) { write([...new Set([...names(), ...toAdd])]); },
      remove(...toRemove: string[]) { write(names().filter((name) => !toRemove.includes(name))); },
      contains(name: string) { return names().includes(name); },
    };
  }

  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  addEventListener(type: string, listener: (event?: unknown) => unknown): void { this.listeners.set(type, listener); }
  removeEventListener(type: string): void { this.listeners.delete(type); }

  append(...nodes: Array<El | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        const text = new El("#text");
        text.textContent = node;
        text.parent = this;
        text.connected = true;
        this.children.push(text);
        continue;
      }
      node.parent = this;
      node.connected = true;
      this.children.push(node);
    }
  }

  appendChild(node: El): void { this.append(node); }
  replaceChildren(...nodes: El[]): void {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...nodes);
  }

  replaceWith(node: El): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    parent.children[index] = node;
    node.parent = parent;
    node.connected = true;
  }

  remove(): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index >= 0) parent.children.splice(index, 1);
    this.parent = null;
  }

  contains(node: El | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  matches(): boolean { return false; }
  closest(): null { return null; }
  getRootNode(): El { return this; }
  focus(): void {}
  click(): void { this.listeners.get("click")?.({ preventDefault() {}, stopPropagation() {}, detail: 1, target: this }); }
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    return { ...this.rect };
  }

  querySelector(): null { return null; }
  querySelectorAll(): El[] { return []; }
  attachShadow(): El {
    this.shadowRoot = new El("shadow-root");
    this.shadowRoot.connected = true;
    return this.shadowRoot;
  }
}

function loadScripts() {
  const documentElement = new El("html");
  documentElement.connected = true;
  const docListeners = new Map<string, Array<(event?: unknown) => unknown>>();
  const winListeners = new Map<string, Array<(event?: unknown) => unknown>>();
  const document = {
    documentElement,
    hidden: false,
    activeElement: null,
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (text: string) => {
      const node = new El("#text");
      node.textContent = text;
      return node;
    },
    addEventListener: (type: string, listener: (event?: unknown) => unknown) => {
      docListeners.set(type, [...(docListeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type: string, listener: (event?: unknown) => unknown) => {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((item) => item !== listener));
    },
  };
  const window = {
    innerWidth: 1200,
    innerHeight: 900,
    addEventListener: (type: string, listener: (event?: unknown) => unknown) => {
      winListeners.set(type, [...(winListeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type: string, listener: (event?: unknown) => unknown) => {
      winListeners.set(type, (winListeners.get(type) ?? []).filter((item) => item !== listener));
    },
    setTimeout: (callback: () => unknown) => setTimeout(callback, 0) as unknown as number,
    clearTimeout: (id: number) => clearTimeout(id),
    requestAnimationFrame: (callback: () => unknown) => setTimeout(callback, 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    speechSynthesis: undefined,
    visualViewport: undefined,
  };
  class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  const realm: Record<string, unknown> = {
    document, window, ResizeObserver: FakeResizeObserver, Element: El,
  };
  runInNewContext(readFileSync("extension/content/ui.js", "utf8"), realm);
  const panelRealm: Record<string, unknown> = { ...realm, glossUi: (realm as Record<string, unknown>).glossUi };
  runInNewContext(readFileSync("extension/content/panel.js", "utf8"), panelRealm);
  const ui = (realm as Record<string, unknown>).glossUi as Record<string, (...args: never[]) => unknown>;
  const panel = (panelRealm as Record<string, unknown>).glossPanel as Record<string, (...args: never[]) => unknown>;
  const nodes = (): El[] => {
    const all: El[] = [];
    const walk = (node: El) => {
      all.push(node);
      if (node.shadowRoot) walk(node.shadowRoot);
      for (const child of node.children) walk(child);
    };
    walk(documentElement);
    return all;
  };
  const buttons = () => nodes().filter((node) => node.tagName === "BUTTON");
  const buttonByText = (text: string) => buttons().find((node) => node.textContent === text);
  const textOf = (node: El): string =>
    node.textContent + node.children.map((child) => textOf(child)).join("");
  const hasClass = (node: El, name: string) =>
    node.className.split(/\s+/u).includes(name) || (node.attributes.get("class") ?? "").split(/\s+/u).includes(name);
  return { ui, panel, nodes, buttons, buttonByText, textOf, hasClass, document, docListeners, El };
}

function sentenceSuggestion() {
  return {
    id: "sentence:0:44",
    sentenceGroup: true,
    memberIds: ["h1", "h2", "h3"],
    source: "ai",
    category: "correction",
    original: "She go to work yesterday and buyed a apple.",
    replacement: "She went to work yesterday and bought an apple.",
    sentenceCorrected: "She went to work yesterday and bought an apple.",
    sentenceParts: [
      { text: "She ", kind: "same" },
      { text: "go", kind: "removed" },
      { text: " ", kind: "same" },
      { text: "went", kind: "inserted" },
      { text: " to work yesterday and ", kind: "same" },
      { text: "buyed a", kind: "removed" },
      { text: " ", kind: "same" },
      { text: "bought an", kind: "inserted" },
      { text: " apple.", kind: "same" },
    ],
  };
}

describe("sentence hover card", () => {
  it("highlights the sentence light red while the card is open", () => {
    const h = loadScripts();
    (h.ui.showSentenceHighlight as (rect: unknown) => void)({ left: 10, top: 20, right: 200, bottom: 40, width: 190, height: 20 });
    const marks = h.nodes().filter((node) => h.hasClass(node, "card") && node.style.pointerEvents === "none");
    expect(marks.length).toBeGreaterThan(0);
    expect(String(marks[0].style.background)).toContain("184 32 24");
  });

  it("keeps the card under the word unless it would cover the badge", () => {
    const showAt = (avoid: unknown) => {
      const h = loadScripts();
      (h.ui.showCard as unknown as (anchor: unknown, suggestion: unknown, handlers: unknown, options?: unknown) => void)(
        { left: 100, top: 200, right: 140, bottom: 216 },
        sentenceSuggestion(),
        { apply: () => undefined },
        { avoid },
      );
      return h.nodes().find((node) => h.hasClass(node, "card"));
    };
    // Badge far away: the card stays under the hovered word.
    expect(showAt(() => ({ left: 1000, top: 700, right: 1028, bottom: 728 }))?.style.left).toBe("100px");
    // Badge under the card: the card moves right of it.
    expect(showAt(() => ({ left: 50, top: 200, right: 150, bottom: 260 }))?.style.left).toBe("158px");
  });

  it("opens under the word with highlight, Dismiss and See more; fix click applies", () => {
    const h = loadScripts();
    const anchor = { left: 100, top: 200, right: 140, bottom: 216 };
    const calls: string[] = [];
    const handlers = {
      apply: () => { calls.push("apply"); },
      dismiss: () => { calls.push("dismiss"); },
      seeMore: () => { calls.push("seemore"); },
      close: () => { calls.push("close"); },
    };
    (h.ui.showCard as unknown as (anchor: unknown, suggestion: unknown, handlers: unknown) => void)(
      anchor, sentenceSuggestion(), handlers,
    );
    const card = h.nodes().find((node) => h.hasClass(node, "card"));
    expect(card).toBeDefined();
    // The card anchors to the hovered word: right under the underline rect,
    // its left edge near the word, never at the badge.
    expect(Number(card?.style.top?.toString().replace("px", ""))).toBeGreaterThanOrEqual(anchor.bottom);
    expect(card?.style.left).toBe(`${anchor.left}px`);
    const texts = h.nodes().map((node) => h.textOf(node));
    expect(texts.some((text) => text.includes("Correctness · Correct the sentence"))).toBe(true);
    expect(h.buttonByText("Dismiss")).toBeDefined();
    expect(h.buttonByText("See more")).toBeDefined();
    const dels = h.nodes().filter((node) => node.tagName === "DEL").map((node) => node.textContent);
    const inss = h.nodes().filter((node) => node.tagName === "INS").map((node) => node.textContent);
    expect(dels).toContain("go");
    expect(inss).toContain("went");
    // Adjacent changes join into phrases with normal spacing, never glued.
    const fix = h.buttons().find((node) => (node.attributes.get("aria-label") ?? "").startsWith("Apply fix for sentence"));
    expect(fix).toBeDefined();
    expect(h.textOf(fix as El)).toContain("go went");
    expect(h.textOf(fix as El)).toContain("buyed a bought an");
    h.buttonByText("See more")?.click();
    expect(calls).toEqual(["seemore"]);
    expect(fix).toBeDefined();
    fix?.click();
    expect(calls).toEqual(["seemore", "apply"]);
    (h.ui.hideCard as () => void)();
    expect(h.nodes().find((node) => h.hasClass(node, "card"))).toBeUndefined();
  });

  it("Escape and outside click only close the card without dismissing", () => {
    const h = loadScripts();
    const calls: string[] = [];
    (h.ui.showCard as unknown as (anchor: unknown, suggestion: unknown, handlers: unknown) => void)(
      { left: 100, top: 200, right: 140, bottom: 216 },
      sentenceSuggestion(),
      {
        apply: () => { calls.push("apply"); },
        dismiss: () => { calls.push("dismiss"); },
        close: (options?: { restoreFocus?: boolean }) => {
          calls.push(`close:${options?.restoreFocus !== false}`);
          (h.ui.hideCard as (opts?: unknown) => void)(options);
        },
      },
    );
    expect(h.buttonByText("Dismiss")).toBeDefined();
    for (const listener of h.docListeners.get("keydown") ?? []) {
      listener({ key: "Escape", preventDefault() {}, stopPropagation() {}, composedPath: () => [] });
    }
    expect(calls).toEqual(["close:true"]);
    expect(h.nodes().find((node) => h.hasClass(node, "card"))).toBeUndefined();
    (h.ui.showCard as unknown as (anchor: unknown, suggestion: unknown, handlers: unknown) => void)(
      { left: 100, top: 200, right: 140, bottom: 216 },
      sentenceSuggestion(),
      {
        apply: () => { calls.push("apply"); },
        dismiss: () => { calls.push("dismiss"); },
        close: () => {
          calls.push("close");
          (h.ui.hideCard as () => void)();
        },
      },
    );
    for (const listener of h.docListeners.get("pointerdown") ?? []) {
      listener({ target: {}, composedPath: () => [] });
    }
    expect(calls).toEqual(["close:true", "close"]);
    expect(calls).not.toContain("dismiss");
  });
});

describe("badge and compact window", () => {
  function openPanel(scanning = false, count = 3) {
    const h = loadScripts();
    const suggestions = Array.from({ length: count }, (_, index) => ({
      id: `ai-${index}`,
      source: "ai",
      category: "error",
      start: index * 10,
      end: index * 10 + 2,
      original: `w${index}`,
      replacement: `v${index}`,
      reason: "Grammar.",
      meaningChange: false,
    }));
    const calls: Array<{ type: string; id?: string }> = [];
    const field = new h.El("div");
    field.connected = true;
    field.rect = { left: 40, top: 40, right: 400, bottom: 120, width: 360, height: 80 };
    (h.panel.setEnabled as (value: boolean) => void)(true);
    (h.panel.setField as (field: unknown) => void)(field);
    (h.panel.render as (model: unknown, handlers: unknown) => void)(
      {
        tab: "ai",
        counts: { checks: 0, ai: count, learning: 0 },
        suggestions,
        dismissedSuggestions: [],
        showDismissed: false,
        scanning,
        flags: [],
        todayWords: [],
        todayStatus: "unavailable",
        status: "",
        statusAction: "",
        setup: null,
        empty: "",
      },
      {
        onApply: (id: string) => { calls.push({ type: "apply", id }); },
        onDismiss: (id: string) => { calls.push({ type: "dismiss", id }); },
        onSetup: () => { calls.push({ type: "setup" }); },
        onClose: () => { calls.push({ type: "close" }); },
      },
    );
    return { h, suggestions, calls, field };
  }

  it("shows a round badge with the count inside a red ring, logo when empty, gray while pending", () => {
    const { h } = openPanel(false, 3);
    const widget = (h.panel.widgetElement as () => El)();
    // With suggestions: the number sits inside the badge, no letter, no
    // corner bubble; the ring reads red.
    const count = widget.children.find((child) => h.hasClass(child, "count"));
    expect(count?.textContent).toBe("3");
    expect(h.hasClass(widget, "has-count")).toBe(true);
    expect(widget.children.some((child) => h.hasClass(child, "brand-mark"))).toBe(false);
    expect(h.nodes().some((node) => h.hasClass(node, "dot"))).toBe(false);
    expect(h.nodes().some((node) => h.hasClass(node, "count-badge"))).toBe(false);
    // While the answer is pending the ring is gray.
    const scanning = openPanel(true, 3);
    expect(h.hasClass((scanning.h.panel.widgetElement as () => El)(), "scanning")).toBe(true);
    expect(h.hasClass((scanning.h.panel.widgetElement as () => El)(), "has-count")).toBe(true);
    // With none: a small round logo, no number.
    const emptyWidget = (openPanel(false, 0).h.panel.widgetElement as () => El)();
    expect(emptyWidget.children.some((child) => h.hasClass(child, "count"))).toBe(false);
    expect(emptyWidget.children.some((child) => h.hasClass(child, "brand-mark"))).toBe(true);
  });

  it("opens a compact window with title, counter, one suggestion, Accept, one Dismiss, nav", () => {
    const { h, calls } = openPanel(false, 3);
    (h.panel.widgetElement as () => El)().click();
    // Bold title with a gray round counter, Show more at the right of it.
    const title = h.nodes().find((node) => h.hasClass(node, "ctitle"));
    expect(title?.textContent).toBe("Review suggestions");
    const counter = h.nodes().find((node) => h.hasClass(node, "ccount"));
    expect(counter?.textContent).toBe("3");
    const accept = h.buttonByText("Accept");
    const dismisses = h.buttons().filter((node) => node.textContent === "Dismiss");
    const prev = h.buttons().find((node) => node.textContent === "‹");
    const next = h.buttons().find((node) => node.textContent === "›");
    expect(accept).toBeDefined();
    expect(dismisses).toHaveLength(1);
    expect(prev).toBeDefined();
    expect(next).toBeDefined();
    expect(h.nodes().some((node) => h.hasClass(node, "chead"))).toBe(true);
    accept?.click();
    expect(calls).toContainEqual({ type: "apply", id: "ai-0" });
    const gear = h.buttons().find((node) => node.attributes.get("aria-label") === "Open extension settings");
    expect(gear).toBeDefined();
    gear?.click();
    expect(calls).toContainEqual({ type: "setup" });
    const more = h.buttonByText("Show more");
    expect(more).toBeDefined();
    more?.click();
    const tabs = h.buttons().filter((node) => ["Checks", "AI", "Learning"].some((label) => h.textOf(node).startsWith(label)));
    expect(tabs.map((node) => h.textOf(node).replace(/[0-9]+$/u, "")).sort()).toEqual(["AI", "Checks", "Learning"]);
  });

  it("Escape closes the compact window without dismissing anything", () => {
    const { h, calls } = openPanel(false, 2);
    (h.panel.widgetElement as () => El)().click();
    expect(h.buttonByText("Accept")).toBeDefined();
    const host = h.nodes().find((node) => node.tagName === "GLOSS-WRITING-PANEL");
    const accept = h.buttonByText("Accept");
    if (accept && host?.shadowRoot) {
      const shadow = host.shadowRoot;
      (accept as unknown as { getRootNode: () => El }).getRootNode = () => shadow;
    }
    for (const listener of h.docListeners.get("keydown") ?? []) {
      listener({ key: "Escape", stopPropagation() {}, composedPath: () => (accept ? [accept] : []), target: {} });
    }
    expect(calls).toContainEqual({ type: "close" });
    expect(calls.some((call) => call.type === "dismiss")).toBe(false);
    expect(h.buttonByText("Accept")).toBeUndefined();
  });

  it("Escape with focus in the field still closes the compact window", () => {
    const { h, calls } = openPanel(false, 2);
    (h.panel.widgetElement as () => El)().click();
    expect(h.buttonByText("Accept")).toBeDefined();
    for (const listener of h.docListeners.get("keydown") ?? []) {
      listener({ key: "Escape", stopPropagation() {}, composedPath: () => [], target: {} });
    }
    expect(calls).toContainEqual({ type: "close" });
    expect(calls.some((call) => call.type === "dismiss")).toBe(false);
    expect(h.buttonByText("Accept")).toBeUndefined();
  });

  it("outside click closes the compact window without dismissing", () => {
    const { h, calls } = openPanel(false, 2);
    (h.panel.widgetElement as () => El)().click();
    expect(h.buttonByText("Accept")).toBeDefined();
    for (const listener of h.docListeners.get("pointerdown") ?? []) {
      listener({ button: 0, isPrimary: true, composedPath: () => [], target: {} });
    }
    expect(calls).toContainEqual({ type: "close" });
    expect(calls.some((call) => call.type === "dismiss")).toBe(false);
    expect(h.buttonByText("Accept")).toBeUndefined();
  });
});

describe("sentence groups in the compact window", () => {
  function groupItem(id: string, original: string, corrected: string, start: number) {
    return {
      id,
      tab: "ai",
      group: true,
      suggestion: {
        id,
        sentenceGroup: true,
        memberIds: [`${id}-h1`, `${id}-h2`],
        source: "ai",
        category: "correction",
        original,
        replacement: corrected,
        sentenceCorrected: corrected,
        sentenceStart: start,
        sentenceEnd: start + original.length,
        sentenceParts: [
          { text: `${original} `, kind: "same" },
          { text: "(was wrong)", kind: "removed" },
          { text: corrected, kind: "inserted" },
        ],
      },
    };
  }

  function openGrouped(count = 3) {
    const h = loadScripts();
    const compactItems = Array.from({ length: count }, (_, index) => groupItem(
      `sentence:${index * 50}:${index * 50 + 44}`,
      `Sentence ${index} was wrong.`,
      `Sentence ${index} is right.`,
      index * 50,
    ));
    const previews: Array<string | null> = [];
    const calls: Array<{ type: string; id?: string }> = [];
    const field = new h.El("div");
    field.connected = true;
    field.rect = { left: 40, top: 40, right: 400, bottom: 120, width: 360, height: 80 };
    (h.panel.setEnabled as (value: boolean) => void)(true);
    (h.panel.setField as (field: unknown) => void)(field);
    (h.panel.render as (model: unknown, handlers: unknown) => void)(
      {
        tab: "ai",
        counts: { checks: 5, ai: 6, learning: 0 },
        compactItems,
        suggestions: [],
        dismissedSuggestions: [],
        showDismissed: false,
        scanning: false,
        flags: [],
        todayWords: [],
        todayStatus: "unavailable",
        status: "",
        statusAction: "",
        setup: null,
        empty: "",
      },
      {
        onApply: (id: string) => { calls.push({ type: "apply", id }); },
        onDismiss: (id: string) => { calls.push({ type: "dismiss", id }); },
        onCompactPreview: (id: string | null) => { previews.push(id); },
        onSetup: () => { calls.push({ type: "setup" }); },
        onClose: () => { calls.push({ type: "close" }); },
      },
    );
    return { h, compactItems, previews, calls };
  }

  it("counts one item per sentence in the badge, not per hunk", () => {
    const { h } = openGrouped(3);
    const widget = (h.panel.widgetElement as () => El)();
    const count = widget.children.find((child) => h.hasClass(child, "count"));
    expect(count?.textContent).toBe("3");
  });

  it("renders the sentence fix with group Accept/Dismiss, nav, preview and Show more tabs", () => {
    const { h, calls, previews } = openGrouped(3);
    (h.panel.widgetElement as () => El)().click();
    expect(h.nodes().filter((node) => h.hasClass(node, "ctitle")).map((node) => node.textContent))
      .toContain("Review suggestions");
    expect(h.nodes().find((node) => h.hasClass(node, "ccount"))?.textContent).toBe("3");
    const shown = h.nodes().find((node) => h.hasClass(node, "sl"));
    expect(shown ? h.textOf(shown) : "").toContain("Correctness · Correct the sentence");
    const dels = h.nodes().filter((node) => node.tagName === "DEL").map((node) => node.textContent);
    const inss = h.nodes().filter((node) => node.tagName === "INS").map((node) => node.textContent);
    expect(dels.some((text) => text.includes("(was wrong)"))).toBe(true);
    expect(inss.some((text) => text.includes("is right"))).toBe(true);
    // The currently shown item is previewed for the sentence highlight.
    expect(previews.at(-1)).toBe("sentence:0:44");
    h.buttonByText("Accept")?.click();
    expect(calls).toContainEqual({ type: "apply", id: "sentence:0:44" });
    h.buttonByText("Dismiss")?.click();
    expect(calls).toContainEqual({ type: "dismiss", id: "sentence:0:44" });
    expect(h.buttons().some((node) => node.textContent === "‹")).toBe(true);
    expect(h.buttons().some((node) => node.textContent === "›")).toBe(true);
    h.buttonByText("Show more")?.click();
    const tabs = h.buttons().filter((node) => ["Checks", "AI", "Learning"].some((label) => h.textOf(node).startsWith(label)));
    expect(tabs.map((node) => h.textOf(node).replace(/[0-9]+$/u, "")).sort()).toEqual(["AI", "Checks", "Learning"]);
  });

  it("shows two items after one Accept and opens See more on the card's item", () => {
    const opened = openGrouped(3);
    (opened.h.panel.widgetElement as () => El)().click();
    opened.h.buttonByText("Accept")?.click();
    // The controller re-renders with the remaining items.
    const { h, previews } = openGrouped(2);
    (h.panel.widgetElement as () => El)().click();
    expect(h.nodes().find((node) => h.hasClass(node, "ccount"))?.textContent).toBe("2");
    // See more from a card opens the compact window on that suggestion.
    (h.panel.showCompact as (id: string) => void)("sentence:50:94");
    expect(h.nodes().find((node) => h.hasClass(node, "ccount"))?.textContent).toBe("2");
    expect(previews.at(-1)).toBe("sentence:50:94");
    const shown = h.nodes().find((node) => h.hasClass(node, "sl"));
    expect(shown ? h.textOf(shown) : "").toContain("Sentence 1 is right.");
  });

  it("Escape closes the sentence view without dismissing", () => {
    const { h, calls, previews } = openGrouped(2);
    (h.panel.widgetElement as () => El)().click();
    expect(h.buttonByText("Accept")).toBeDefined();
    const host = h.nodes().find((node) => node.tagName === "GLOSS-WRITING-PANEL");
    const accept = h.buttonByText("Accept");
    if (accept && host?.shadowRoot) {
      (accept as unknown as { getRootNode: () => El }).getRootNode = () => host.shadowRoot as El;
    }
    for (const listener of h.docListeners.get("keydown") ?? []) {
      listener({ key: "Escape", stopPropagation() {}, composedPath: () => (accept ? [accept] : []), target: {} });
    }
    expect(calls).toContainEqual({ type: "close" });
    expect(calls.some((call) => call.type === "dismiss")).toBe(false);
    expect(h.buttonByText("Accept")).toBeUndefined();
    expect(previews.length).toBeGreaterThan(0);
  });
});
