import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as documentState from "@/shared/writing/editor-reducer";
import * as localLint from "@/shared/writing/local-lint";
import * as sentenceDetection from "@/shared/writing/sentence-detect";
import * as text from "@/shared/writing/text";
import * as rail from "@/shared/suggestions/rail-state";
import * as sentenceGroups from "@/shared/suggestions/sentence-groups";
import * as suggestionViewModel from "@/shared/suggestions/view-model";
import * as suggestionBadge from "@/shared/suggestions/ui/badge";
import * as suggestionCard from "@/shared/suggestions/ui/card";
import * as suggestionCompact from "@/shared/suggestions/ui/compact";
import * as suggestionList from "@/shared/suggestions/ui/list";
import * as suggestionKinds from "@/shared/suggestions/kinds";
import * as suggestionStyles from "@/shared/suggestions/ui/styles";
import * as suggestionIcons from "@/shared/suggestions/ui/icons";
import * as suggestionCardView from "@/shared/suggestions/ui/suggestion-card";
import * as suggestionWindow from "@/shared/suggestions/ui/suggestion-window";
import * as suggestionBadgeFace from "@/shared/suggestions/ui/badge-face";
import * as expressions from "@/shared/suggestions/expression-matches";
import * as voices from "@/shared/writing/voice-selection";

// The same shared bundle the extension loads before the content scripts:
// globalThis.GlossWriting, built from the shared TypeScript modules.
const GlossWriting = Object.freeze({
  ...documentState,
  ...localLint,
  ...sentenceDetection,
  ...text,
  ...rail,
  ...sentenceGroups,
  ...suggestionViewModel,
  ...suggestionBadge,
  ...suggestionCard,
  ...suggestionCompact,
  ...suggestionList,
  ...suggestionKinds,
  ...suggestionStyles,
  ...suggestionIcons,
  ...suggestionCardView,
  ...suggestionWindow,
  ...suggestionBadgeFace,
  ...expressions,
  ...voices,
});

// Fake DOM used both as the test process global (the shared renderers call
// globalThis.document) and inside the vm realm (the content scripts call
// their realm document). One class, so nodes move freely between the two.

type Listener = (event?: unknown) => unknown;

class El {
  tagName: string;
  children: Array<El | string> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  style: Record<string, unknown> = {};
  text = "";
  disabled = false;
  hidden = false;
  scrollHeight = 60;
  rect = { left: 0, top: 0, right: 200, bottom: 60, width: 200, height: 60 };
  shadowRoot: El | null = null;
  value = "";
  parent: El | null = null;

  constructor(tag: string) {
    this.tagName = String(tag).toUpperCase();
    this.style.setProperty = () => undefined;
    this.style.removeProperty = () => undefined;
  }

  get isConnected(): boolean {
    return topNode(this).connectedRoot === true;
  }

  connectedRoot = false;

  get childElementCount(): number {
    return this.children.filter((child) => child instanceof El).length;
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(value: string) {
    this.attributes.set("class", String(value));
  }

  get classList(): { add: (...names: string[]) => void; remove: (...names: string[]) => void; contains: (name: string) => boolean; toggle: (name: string, force?: boolean) => boolean } {
    const names = (): string[] => (this.attributes.get("class") ?? "").split(/\s+/u).filter(Boolean);
    const write = (list: string[]): void => {
      this.attributes.set("class", list.join(" "));
    };
    return {
      add: (...toAdd: string[]) => write([...new Set([...names(), ...toAdd])]),
      remove: (...toRemove: string[]) => write(names().filter((name) => !toRemove.includes(name))),
      contains: (name: string) => names().includes(name),
      toggle: (name: string, force?: boolean) => {
        const has = names().includes(name);
        const next = force === undefined ? !has : force;
        if (next) write([...new Set([...names(), name])]);
        else write(names().filter((item) => item !== name));
        return next;
      },
    };
  }

  get textContent(): string {
    return this.text + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }

  set textContent(value: string) {
    this.text = String(value ?? "");
    this.children = [];
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? (this.attributes.get(name) as string) : null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item !== listener));
  }

  append(...nodes: Array<El | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        this.children.push(node);
        continue;
      }
      node.parent = this;
      this.children.push(node);
    }
  }

  appendChild(node: El): void {
    this.append(node);
  }

  replaceChildren(...nodes: Array<El | string>): void {
    for (const child of this.children) {
      if (child instanceof El) child.parent = null;
    }
    this.children = [];
    this.text = "";
    this.append(...nodes);
  }

  replaceWith(node: El): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    parent.children[index] = node;
    node.parent = parent;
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
    return this.children.some((child) => child instanceof El && child.contains(node));
  }

  matches(selector: string): boolean {
    if (selector === ":hover") return false;
    return matchSelector(this, selector);
  }

  closest(selector: string): El | null {
    return closestUp(this, selector);
  }

  getRootNode(): El {
    return topNode(this);
  }

  focus(): void {
    const doc = (globalThis as Record<string, unknown>).document as { activeElement?: unknown } | undefined;
    if (doc) doc.activeElement = this;
  }

  click(): void {
    if (this.disabled) return;
    this.fire("click");
  }

  fire(type: string, event: Record<string, unknown> = {}): void {
    const full = {
      preventDefault() {},
      stopPropagation() {},
      detail: 1,
      target: this,
      composedPath: () => [],
      ...event,
    };
    for (const listener of this.listeners.get(type) ?? []) listener(full);
  }

  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
    return { ...this.rect };
  }

  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): El[] {
    const found: El[] = [];
    const walk = (node: El): void => {
      for (const child of node.children) {
        if (!(child instanceof El)) continue;
        if (matchSelector(child, selector)) found.push(child);
        walk(child);
      }
      if (node.shadowRoot) {
        if (matchSelector(node.shadowRoot, selector)) found.push(node.shadowRoot);
        walk(node.shadowRoot);
      }
    };
    walk(this);
    return found;
  }

  attachShadow(): El {
    this.shadowRoot = new El("shadow-root");
    this.shadowRoot.parent = this;
    return this.shadowRoot;
  }
}

function closestUp(node: El | null, selector: string): El | null {
  let current = node;
  while (current) {
    if (matchSelector(current, selector)) return current;
    current = current.parent;
  }
  return null;
}

function topNode(node: El): El {
  let current = node;
  while (current.parent) current = current.parent;
  return current;
}

function matchCompound(node: El, selector: string): boolean {
  let rest = selector.trim();
  if (!rest || rest === "*") return true;
  if (rest.startsWith(":hover")) return false;
  const tag = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/u)?.[0];
  if (tag) {
    if (node.tagName !== tag.toUpperCase()) return false;
    rest = rest.slice(tag.length);
  }
  while (rest) {
    if (rest.startsWith(":not(") && rest.endsWith(")")) {
      const inner = rest.slice(5, -1);
      if (inner === ":disabled") {
        if (node.disabled) return false;
      } else if (inner.startsWith(".")) {
        if (node.classList.contains(inner.slice(1))) return false;
      } else if (inner.startsWith("[")) {
        const attr = inner.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/u);
        if (attr && node.attributes.has(attr[1]) && (attr[2] === undefined || node.attributes.get(attr[1]) === attr[2])) return false;
      }
      break;
    }
    if (rest.startsWith(".")) {
      const name = rest.match(/^\.([\w-]+)/u)?.[1];
      if (!name || !node.classList.contains(name)) return false;
      rest = rest.slice(name.length + 1);
      continue;
    }
    if (rest.startsWith("[")) {
      const attr = rest.match(/^\[([\w-]+)(?:="([^"]*)")?\]/u);
      if (!attr) return false;
      if (!node.attributes.has(attr[1])) return false;
      if (attr[2] !== undefined && node.attributes.get(attr[1]) !== attr[2]) return false;
      rest = rest.slice(attr[0].length);
      continue;
    }
    if (rest === ":disabled") {
      if (!node.disabled) return false;
      break;
    }
    return false;
  }
  return true;
}

function matchSelector(node: El, selector: string): boolean {
  return selector
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .some((part) => matchCompound(node, part));
}

function makeDocument() {
  const documentElement = new El("html");
  documentElement.connectedRoot = true;
  const docListeners = new Map<string, Listener[]>();
  const document = {
    documentElement,
    hidden: false,
    activeElement: null as unknown,
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (text: string) => String(text),
    addEventListener: (type: string, listener: Listener) => {
      docListeners.set(type, [...(docListeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type: string, listener: Listener) => {
      docListeners.set(type, (docListeners.get(type) ?? []).filter((item) => item !== listener));
    },
  };
  return { document, docListeners, documentElement };
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).document = makeDocument().document;
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

function loadScripts() {
  const { document, docListeners, documentElement } = makeDocument();
  (globalThis as Record<string, unknown>).document = document;
  const windowListeners = new Map<string, Listener[]>();
  const window = {
    innerWidth: 1200,
    innerHeight: 900,
    addEventListener: (type: string, listener: Listener) => {
      windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type: string, listener: Listener) => {
      windowListeners.set(type, (windowListeners.get(type) ?? []).filter((item) => item !== listener));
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
    document,
    window,
    ResizeObserver: FakeResizeObserver,
    Element: El,
    GlossWriting,
  };
  runInNewContext(readFileSync("extension/content/ui.js", "utf8"), realm);
  const panelRealm: Record<string, unknown> = { ...realm, glossUi: realm.glossUi, GlossWriting };
  runInNewContext(readFileSync("extension/content/panel.js", "utf8"), panelRealm);
  const ui = realm.glossUi as Record<string, (...args: never[]) => unknown>;
  const panel = panelRealm.glossPanel as Record<string, (...args: never[]) => unknown>;
  const nodes = (): El[] => {
    const all: El[] = [];
    const walk = (node: El) => {
      all.push(node);
      if (node.shadowRoot) walk(node.shadowRoot);
      for (const child of node.children) {
        if (child instanceof El) walk(child);
      }
    };
    walk(documentElement);
    return all;
  };
  const buttons = () => nodes().filter((node) => node.tagName === "BUTTON");
  const buttonByText = (text: string) => buttons().find((node) => node.textContent === text);
  const byClass = (name: string) => nodes().filter((node) => node.classList.contains(name));
  const textOf = (node: El): string => node.textContent;
  const hasClass = (node: El, name: string) => node.classList.contains(name);
  const fireDoc = (type: string, event: Record<string, unknown> = {}) => {
    for (const listener of docListeners.get(type) ?? []) {
      listener({
        preventDefault() {},
        stopPropagation() {},
        composedPath: () => [],
        target: {},
        ...event,
      });
    }
  };
  return { ui, panel, nodes, buttons, buttonByText, byClass, textOf, hasClass, document, docListeners, fireDoc, El };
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

function compactItem(id: string, suggestion: Record<string, unknown>) {
  return { id, suggestion: { id, ...suggestion } };
}

function correctionItem(id: string, original: string, replacement: string) {
  return compactItem(id, { kind: "correction", source: "local", category: "grammar", original, replacement });
}

function openPanel(compactItems: Array<{ id: string; suggestion: Record<string, unknown> }>, model: Record<string, unknown> = {}) {
  const h = loadScripts();
  const calls: Array<{ type: string; id?: string }> = [];
  const previews: Array<string | null> = [];
  const field = new h.El("div");
  field.connectedRoot = true;
  field.rect = { left: 40, top: 40, right: 400, bottom: 120, width: 360, height: 80 };
  (h.panel.setEnabled as (value: boolean) => void)(true);
  (h.panel.setField as (field: unknown) => void)(field);
  (h.panel.render as (model: unknown, handlers: unknown) => void)(
    {
      tab: "ai",
      counts: {},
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
      flagCount: 0,
      dismissedAll: [],
      checksNotice: "",
      lastAction: null,
      ...model,
    },
    {
      onApply: (id: string) => { calls.push({ type: "apply", id }); },
      onDismiss: (id: string) => { calls.push({ type: "dismiss", id }); },
      onUndo: () => { calls.push({ type: "undo" }); },
      onCompactPreview: (id: string | null) => { previews.push(id); },
      onSetup: () => { calls.push({ type: "setup" }); },
      onClose: () => { calls.push({ type: "close" }); },
    },
  );
  return { h, calls, previews, field };
}

describe("sentence hover card", () => {
  it("draws one highlight per rect while the card is open", () => {
    const h = loadScripts();
    (h.ui.showSentenceHighlight as (rect: unknown) => void)({ left: 10, top: 20, right: 200, bottom: 40, width: 190, height: 20 });
    expect(h.byClass("gs-active")).toHaveLength(1);
    (h.ui.showSentenceHighlight as (rects: unknown) => void)([
      { left: 10, top: 20, right: 200, bottom: 40, width: 190, height: 20 },
      { left: 10, top: 40, right: 150, bottom: 60, width: 140, height: 20 },
    ]);
    expect(h.byClass("gs-active")).toHaveLength(2);
  });

  it("tints the words in the colour of their own line", () => {
    const h = loadScripts();
    const show = h.ui.showSentenceHighlight as (rect: unknown, kind?: string) => void;
    const rect = { left: 10, top: 20, right: 200, bottom: 40, width: 190, height: 20 };
    for (const [kind, name] of [["correction", "gs-active"], ["ai", "gs-active is-ai"], ["learning", "gs-active is-learning"]]) {
      show(rect, kind);
      expect(h.byClass("gs-active").map((node) => node.className)).toEqual([name]);
    }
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
      return h.byClass("gs-card")[0];
    };
    expect(showAt(() => ({ left: 1000, top: 700, right: 1028, bottom: 728 }))?.style.left).toBe("100px");
    expect(showAt(() => ({ left: 50, top: 200, right: 150, bottom: 260 }))?.style.left).toBe("158px");
    // A badge near the card's right edge: the card slides left on the same
    // line and stays under the sentence, as in the approved frame.
    const beside = showAt(() => ({ left: 280, top: 230, right: 308, bottom: 258 }));
    expect(beside?.style.left).toBe("72px");
    expect(beside?.style.top).toBe("222px");
  });

  it("opens the card under the word; the green sentence accepts on click", () => {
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
    const card = h.byClass("gs-card")[0];
    expect(card).toBeDefined();
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-label")).toBe("Writing suggestion");
    expect(Number(String(card.style.top ?? "0").replace("px", ""))).toBeGreaterThanOrEqual(anchor.bottom);
    expect(card.style.left).toBe(`${anchor.left}px`);
    expect(h.byClass("gs-cat-text").some((node) => node.textContent.includes("Correct the sentence"))).toBe(true);
    const dels = h.nodes().filter((node) => node.tagName === "DEL").map((node) => node.textContent);
    const inss = h.nodes().filter((node) => node.tagName === "INS").map((node) => node.textContent);
    expect(dels).toContain("go");
    expect(inss).toContain("went");
    const fix = h.buttons().find((node) => (node.getAttribute("aria-label") ?? "").startsWith("Accept:"));
    expect(fix).toBeDefined();
    expect(fix?.tagName).toBe("BUTTON");
    expect(fix?.classList.contains("gs-fix")).toBe(true);
    expect(h.textOf(fix as El)).toContain("go went");
    expect(h.textOf(fix as El)).toContain("buyed a bought an");
    fix?.click();
    expect(calls).toEqual(["apply"]);
  });

  it("offers Dismiss and See more as card links", () => {
    const h = loadScripts();
    const calls: string[] = [];
    (h.ui.showCard as unknown as (anchor: unknown, suggestion: unknown, handlers: unknown) => void)(
      { left: 100, top: 200, right: 140, bottom: 216 },
      sentenceSuggestion(),
      {
        apply: () => { calls.push("apply"); },
        dismiss: () => { calls.push("dismiss"); },
        seeMore: () => { calls.push("seemore"); },
        close: () => { calls.push("close"); },
      },
    );
    expect(h.buttonByText("Dismiss")).toBeDefined();
    expect(h.buttonByText("See more")).toBeDefined();
    h.buttonByText("Dismiss")?.click();
    h.buttonByText("See more")?.click();
    expect(calls).toEqual(["dismiss", "seemore"]);
  });

  it("Escape and an outside pointerdown only close the card and never dismiss", () => {
    const h = loadScripts();
    const calls: string[] = [];
    const wire = () => {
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
    };
    wire();
    expect(h.buttonByText("Dismiss")).toBeDefined();
    // Focus is on the page, so there is nothing to give back.
    h.fireDoc("keydown", { key: "Escape" });
    expect(calls).toEqual(["close:false"]);
    expect(h.byClass("gs-card")).toHaveLength(0);
    wire();
    h.fireDoc("pointerdown", {});
    expect(calls).toEqual(["close:false", "close:false"]);
    expect(calls).not.toContain("dismiss");
  });
});

describe("badge and suggestion window", () => {
  function three() {
    return [
      correctionItem("ai-0", "w0", "v0"),
      correctionItem("ai-1", "w1", "v1"),
      correctionItem("ai-2", "w2", "v2"),
    ];
  }

  it("shows the count in a red ring, the glyph when empty, the checking ring while checking", () => {
    const { h } = openPanel(three());
    const widget = (h.panel.widgetElement as () => El)();
    expect(widget.classList.contains("gs-badge")).toBe(true);
    expect(widget.classList.contains("is-count")).toBe(true);
    expect(widget.getAttribute("data-state")).toBe("count");
    expect(widget.querySelectorAll(".gs-badge-num").map((node) => node.textContent)).toEqual(["3"]);
    expect(h.nodes().some((node) => h.hasClass(node, "dot"))).toBe(false);
    const checking = openPanel(three(), { scanning: true });
    const busy = (checking.h.panel.widgetElement as () => El)();
    expect(busy.classList.contains("is-checking")).toBe(true);
    expect(busy.querySelectorAll(".gs-badge-arc")).toHaveLength(1);
    expect(busy.querySelectorAll(".gs-badge-num").map((node) => node.textContent)).toEqual(["3"]);
    const empty = openPanel([]);
    const calm = (empty.h.panel.widgetElement as () => El)();
    expect(calm.classList.contains("is-calm")).toBe(true);
    expect(calm.querySelectorAll(".gs-badge-mark")).toHaveLength(1);
    expect(calm.querySelectorAll(".gs-badge-num")).toHaveLength(0);
  });

  it("opens a window with title, matching count, one suggestion, Accept, Dismiss and two arrows", () => {
    const { h, calls } = openPanel(three());
    (h.panel.widgetElement as () => El)().click();
    expect(h.byClass("gs-title").map((node) => node.textContent)).toContain("Review suggestions");
    const count = h.byClass("gs-count")[0];
    expect(count?.textContent).toBe("3");
    expect(count?.getAttribute("aria-label")).toBe("3 corrections");
    expect(h.byClass("gs-item")).toHaveLength(1);
    expect(h.byClass("gs-item")[0].getAttribute("data-id")).toBe("ai-0");
    const accept = h.buttonByText("Accept");
    expect(accept).toBeDefined();
    expect(accept?.classList.contains("gs-accept")).toBe(true);
    expect(h.buttons().filter((node) => node.textContent === "Dismiss")).toHaveLength(1);
    expect(h.buttons().find((node) => node.getAttribute("aria-label") === "Previous suggestion")).toBeDefined();
    expect(h.buttons().find((node) => node.getAttribute("aria-label") === "Next suggestion")).toBeDefined();
    accept?.click();
    expect(calls).toContainEqual({ type: "apply", id: "ai-0" });
    h.buttonByText("Dismiss")?.click();
    expect(calls).toContainEqual({ type: "dismiss", id: "ai-0" });
    const gear = h.buttons().find((node) => node.getAttribute("aria-label") === "Open extension settings");
    expect(gear).toBeDefined();
    gear?.click();
    expect(calls).toContainEqual({ type: "setup" });
  });

  it("keeps the badge visible while the window is open", () => {
    const { h } = openPanel(three());
    const widget = (h.panel.widgetElement as () => El)();
    widget.click();
    expect(h.buttonByText("Accept")).toBeDefined();
    expect(widget.hidden).toBe(false);
    expect(widget.querySelectorAll(".gs-badge-num").map((node) => node.textContent)).toEqual(["3"]);
  });

  it("opens the window under the badge with its right edge on the field's right edge", () => {
    const { h } = openPanel(three());
    const widget = (h.panel.widgetElement as () => El)();
    // Field 40..400 x 40..120: the badge is centred on its bottom-right corner.
    expect(widget.style.left).toBe("386px");
    expect(widget.style.top).toBe("106px");
    widget.rect = { left: 386, top: 106, right: 414, bottom: 134, width: 28, height: 28 };
    widget.click();
    const rail = h.byClass("rail")[0];
    expect(rail).toBeDefined();
    // The window (200 x 60 here) starts 12 px under the badge, right-aligned.
    expect(rail.style.top).toBe("146px");
    expect(rail.style.left).toBe("200px");
  });

  it("opens the window over the field when there is no room under it, clear of the badge", () => {
    const { h, field } = openPanel([]);
    field.rect = { left: 40, top: 700, right: 400, bottom: 880, width: 360, height: 180 };
    (h.panel.setField as (value: unknown) => void)(field);
    const widget = (h.panel.widgetElement as () => El)();
    // No room under the field: the badge sits over its top-right corner.
    expect(widget.style.top).toBe("668px");
    widget.rect = { left: 386, top: 668, right: 414, bottom: 696, width: 28, height: 28 };
    widget.click();
    const rail = h.byClass("rail")[0];
    expect(rail.style.left).toBe("200px");
    expect(rail.style.top).toBe(`${668 - 12 - 60}px`);
  });

  it("Escape closes the window without dismissing anything", () => {
    const { h, calls } = openPanel(three().slice(0, 2));
    (h.panel.widgetElement as () => El)().click();
    expect(h.buttonByText("Accept")).toBeDefined();
    const accept = h.buttonByText("Accept") as El;
    h.fireDoc("keydown", { key: "Escape", composedPath: () => [accept] });
    expect(calls).toContainEqual({ type: "close" });
    expect(calls.some((call) => call.type === "dismiss")).toBe(false);
    expect(h.buttonByText("Accept")).toBeUndefined();
  });

  it("Escape with focus in the field still closes the window", () => {
    const { h, calls } = openPanel(three().slice(0, 2));
    (h.panel.widgetElement as () => El)().click();
    expect(h.buttonByText("Accept")).toBeDefined();
    h.fireDoc("keydown", { key: "Escape" });
    expect(calls).toContainEqual({ type: "close" });
    expect(calls.some((call) => call.type === "dismiss")).toBe(false);
    expect(h.buttonByText("Accept")).toBeUndefined();
  });

  it("an outside click closes the window without dismissing", () => {
    const { h, calls } = openPanel(three().slice(0, 2));
    (h.panel.widgetElement as () => El)().click();
    expect(h.buttonByText("Accept")).toBeDefined();
    h.fireDoc("pointerdown", { button: 0, isPrimary: true });
    expect(calls).toContainEqual({ type: "close" });
    expect(calls.some((call) => call.type === "dismiss")).toBe(false);
    expect(h.buttonByText("Accept")).toBeUndefined();
  });
});

describe("sentence groups in the suggestion window", () => {
  function groupItem(id: string, original: string, corrected: string) {
    return compactItem(id, {
      kind: "correction",
      sentenceGroup: true,
      source: "ai",
      category: "correction",
      original,
      replacement: corrected,
      sentenceCorrected: corrected,
      sentenceParts: [
        { kind: "same", text: `${original} ` },
        { kind: "removed", text: "(was wrong)" },
        { kind: "inserted", text: corrected },
      ],
    });
  }

  function grouped(count = 3) {
    const items = Array.from({ length: count }, (_, index) =>
      groupItem(`sentence:${index * 50}:${index * 50 + 44}`, `Sentence ${index} was wrong.`, `Sentence ${index} is right.`));
    return openPanel(items);
  }

  it("counts one item per sentence in the badge, not per hunk", () => {
    const { h } = grouped(3);
    const widget = (h.panel.widgetElement as () => El)();
    expect(widget.querySelectorAll(".gs-badge-num").map((node) => node.textContent)).toEqual(["3"]);
  });

  it("renders the sentence fix with group Accept and Dismiss", () => {
    const { h, calls, previews } = grouped(3);
    (h.panel.widgetElement as () => El)().click();
    expect(h.byClass("gs-title").map((node) => node.textContent)).toContain("Review suggestions");
    expect(h.byClass("gs-count")[0]?.textContent).toBe("3");
    expect(h.byClass("gs-cat-text").map((node) => node.textContent)).toContain("Correct the sentence");
    const dels = h.nodes().filter((node) => node.tagName === "DEL").map((node) => node.textContent);
    const inss = h.nodes().filter((node) => node.tagName === "INS").map((node) => node.textContent);
    expect(dels.some((text) => text.includes("(was wrong)"))).toBe(true);
    expect(inss.some((text) => text.includes("is right"))).toBe(true);
    expect(previews.at(-1)).toBe("sentence:0:44");
    h.buttonByText("Accept")?.click();
    expect(calls).toContainEqual({ type: "apply", id: "sentence:0:44" });
    h.buttonByText("Dismiss")?.click();
    expect(calls).toContainEqual({ type: "dismiss", id: "sentence:0:44" });
    expect(h.buttons().find((node) => node.getAttribute("aria-label") === "Previous suggestion")).toBeDefined();
    expect(h.buttons().find((node) => node.getAttribute("aria-label") === "Next suggestion")).toBeDefined();
  });

  it("expands the same window into the list and back", () => {
    const { h } = grouped(3);
    (h.panel.widgetElement as () => El)().click();
    const more = h.buttonByText("Show more");
    expect(more).toBeDefined();
    more?.click();
    expect(h.byClass("gs-window").some((node) => node.classList.contains("is-list"))).toBe(true);
    expect(h.buttonByText("Show less")).toBeDefined();
    expect(h.byClass("gs-list")).toHaveLength(1);
    h.buttonByText("Show less")?.click();
    expect(h.byClass("gs-window").some((node) => node.classList.contains("is-one"))).toBe(true);
    expect(h.byClass("gs-list")).toHaveLength(0);
  });

  it("shows two items after one Accept and opens the window on that item", () => {
    const opened = grouped(3);
    (opened.h.panel.widgetElement as () => El)().click();
    opened.h.buttonByText("Accept")?.click();
    const { h, previews } = grouped(2);
    (h.panel.widgetElement as () => El)().click();
    expect(h.byClass("gs-count")[0]?.textContent).toBe("2");
    (h.panel.showCompact as (id: string) => void)("sentence:50:94");
    expect(h.byClass("gs-count")[0]?.textContent).toBe("2");
    expect(previews.at(-1)).toBe("sentence:50:94");
    expect(h.byClass("gs-item")[0]?.getAttribute("data-id")).toBe("sentence:50:94");
  });

  it("Escape closes the sentence view without dismissing", () => {
    const { h, calls } = grouped(2);
    (h.panel.widgetElement as () => El)().click();
    expect(h.buttonByText("Accept")).toBeDefined();
    const accept = h.buttonByText("Accept") as El;
    h.fireDoc("keydown", { key: "Escape", composedPath: () => [accept] });
    expect(calls).toContainEqual({ type: "close" });
    expect(calls.some((call) => call.type === "dismiss")).toBe(false);
    expect(h.buttonByText("Accept")).toBeUndefined();
  });
});

describe("kind counters and Undo in the extension window", () => {
  function mixed() {
    return [
      correctionItem("c0", "hte", "the"),
      correctionItem("c1", "teh", "the"),
      correctionItem("c2", "recieve", "receive"),
      compactItem("a3", { kind: "ai", source: "ai", category: "style", original: "big", replacement: "large" }),
      compactItem("l4", { kind: "learning", origin: "learning", original: "serendipity", replacement: "serendipity" }),
    ];
  }

  function openMixed() {
    const session = openPanel(mixed());
    (session.h.panel.widgetElement as () => El)().click();
    return session;
  }

  it("lists correction, AI and learning counters with labels and moves on click", () => {
    const { h } = openMixed();
    const row = h.byClass("gs-kinds");
    expect(row).toHaveLength(1);
    expect(row[0].getAttribute("role")).toBe("group");
    const kinds = h.byClass("gs-kind");
    expect(kinds.map((node) => node.getAttribute("data-kind"))).toEqual(["correction", "ai", "learning"]);
    expect(kinds.map((node) => node.getAttribute("title"))).toEqual(["3 corrections", "1 AI suggestion", "1 word to learn"]);
    expect(kinds.map((node) => node.textContent.match(/\d+/u)?.[0])).toEqual(["3", "1", "1"]);
    const current = kinds.filter((node) => node.classList.contains("is-current"));
    expect(current).toHaveLength(1);
    expect(current[0].getAttribute("data-kind")).toBe("correction");
    kinds.find((node) => node.getAttribute("data-kind") === "ai")?.click();
    const moved = h.byClass("gs-kind").filter((node) => node.classList.contains("is-current"));
    expect(moved).toHaveLength(1);
    expect(moved[0].getAttribute("data-kind")).toBe("ai");
    expect(h.byClass("gs-item")[0]?.getAttribute("data-id")).toBe("a3");
  });

  it("shows the same number of mistakes in the header and on the badge, and counts every row by kind", () => {
    const { h } = openMixed();
    const pill = h.byClass("gs-count")[0]?.textContent;
    const widget = (h.panel.widgetElement as () => El)();
    const badge = widget.querySelectorAll(".gs-badge-num")[0]?.textContent;
    const numbers = h.byClass("gs-kind").map((node) => Number(node.textContent.match(/\d+/u)?.[0] ?? "0"));
    expect(pill).toBe("3");
    expect(badge).toBe("3");
    expect(numbers.reduce((sum, value) => sum + value, 0)).toBe(5);
  });

  it("draws no counter row for corrections only", () => {
    const { h } = openPanel([correctionItem("c0", "hte", "the"), correctionItem("c1", "teh", "the")]);
    (h.panel.widgetElement as () => El)().click();
    expect(h.byClass("gs-kinds")).toHaveLength(0);
  });

  it("never draws a counter with zero", () => {
    const { h } = openMixed();
    const numbers = h.byClass("gs-kind").map((node) => Number(node.textContent.match(/\d+/u)?.[0] ?? "0"));
    expect(numbers.every((value) => value > 0)).toBe(true);
    expect(h.byClass("gs-kind").some((node) => node.getAttribute("data-kind") === "learning" && node.textContent.includes("0"))).toBe(false);
  });

  it("shows a Fixed line with Undo that calls the Undo handler", () => {
    const { h, calls } = openPanel([correctionItem("c0", "hte", "the")], { lastAction: { kind: "fixed", count: 1 } });
    (h.panel.widgetElement as () => El)().click();
    const line = h.byClass("gs-status")[0];
    expect(line).toBeDefined();
    expect(line.getAttribute("role")).toBe("status");
    expect(line.textContent).toContain("Fixed");
    const undo = h.buttonByText("Undo");
    expect(undo).toBeDefined();
    undo?.click();
    expect(calls).toContainEqual({ type: "undo" });
  });

  it("shows a Dismissed line", () => {
    const { h } = openPanel([correctionItem("c0", "hte", "the")], { lastAction: { kind: "dismissed" } });
    (h.panel.widgetElement as () => El)().click();
    expect(h.byClass("gs-status")[0]?.textContent).toContain("Dismissed");
    expect(h.buttonByText("Undo")).toBeDefined();
  });

  it("disables Accept for an item that is still checking", () => {
    const { h, calls } = openPanel([compactItem("c0", { kind: "correction", source: "local", category: "grammar", original: "hte", replacement: "the", checking: true })]);
    (h.panel.widgetElement as () => El)().click();
    const accept = h.buttonByText("Accept");
    expect(accept).toBeDefined();
    expect(accept?.disabled).toBe(true);
    accept?.click();
    expect(calls.some((call) => call.type === "apply")).toBe(false);
  });
});
