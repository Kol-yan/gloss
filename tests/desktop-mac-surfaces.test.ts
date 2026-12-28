import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { itemKind, kindCounters } from "@/shared/suggestions/kinds";
import { renderMacBadge } from "../desktop/src/badge-view";
import { renderMacCard } from "../desktop/src/card-view";
import { STATUS_MS, createCompactWindow } from "../desktop/src/compact-window";
import {
  UNDO_FAILED_NOTE,
  decisionStatus,
  macKind,
  mayAccept,
  selectedIndex,
  toWindowItems,
  type MacCompactModel,
  type MacEntry,
} from "../desktop/src/window-model";
import { El, installDocument } from "./helpers/fake-dom";

// The Mac card, window and badge on the exact JSON shape Rust sends
// (src-tauri/src/auto_check/runtime.rs), drawn by the shared renderers into a
// fake DOM. The Tauri side is a recording `send`; no window opens.

beforeEach(installDocument);
afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

type Sent = Array<[string, Record<string, unknown> | undefined]>;

function entry(id: string, token: number, over: Partial<MacEntry> = {}): MacEntry {
  return {
    id,
    token,
    original: "She go",
    replacement: "She goes",
    reason: "",
    source: "local",
    category: "error",
    meaningChange: false,
    checking: false,
    includesModelRewrite: false,
    sentenceGroup: { start: token * 10, end: token * 10 + 6, fixes: [token] },
    sentenceParts: [
      { kind: "removed", text: "go" },
      { kind: "inserted", text: "goes" },
    ],
    sentenceCorrected: "She goes.",
    tab: "checks",
    ...over,
  } as MacEntry;
}

// Two corrections (one on-device, one model fix of a mistake) and one model
// rewrite, in text order.
function model(over: Partial<MacCompactModel> = {}): MacCompactModel {
  const items = [
    entry("sentence-0", 0),
    entry("sentence-10", 1, { source: "ai", tab: "ai" }),
    entry("sentence-20", 2, { source: "ai", category: "style", tab: "ai", includesModelRewrite: true }),
  ];
  return { token: 7, items, rows: items, index: 0, total: items.length, counts: { checks: 1, ai: 2, learning: 0 }, ...over };
}

function mount(m: MacCompactModel = model()) {
  const host = new El("div");
  const sent: Sent = [];
  const timers: Array<{ run: () => void; ms: number; live: boolean }> = [];
  let fits = 0;
  const window = createCompactWindow({
    host: host as unknown as Element,
    send: (command, args) => { sent.push([command, args]); },
    fit: () => { fits += 1; },
    onClose: () => { sent.push(["close", undefined]); },
    onSettings: () => { sent.push(["settings", undefined]); },
    setTimer: (run, ms) => {
      const timer = { run: () => { timer.live = false; run(); }, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => { (handle as { live: boolean }).live = false; },
  });
  window.show(m);
  return { host, sent, timers, window, fits: () => fits };
}

const byText = (box: El, selector: string, text: string) =>
  box.queryAll(selector).find((node) => node.textContent === text);
const counters = (box: El) => box.queryAll(".gs-kind");
const numbers = (box: El) => counters(box).map((button) => Number(button.queryAll("span")[0]?.textContent));

describe("kinds on the Mac data", () => {
  it("shows a sentence with a model rewrite as AI and every other sentence as a correction", () => {
    expect(macKind(entry("a", 0))).toBe("correction");
    expect(macKind(entry("b", 1, { source: "ai", tab: "ai" }))).toBe("correction");
    expect(macKind(entry("c", 2, { source: "ai", category: "style", includesModelRewrite: true }))).toBe("ai");
  });

  it("gives every row exactly one kind, and the header and the badge count only the mistakes", () => {
    const items = toWindowItems(model().items);
    expect(items.map(itemKind)).toEqual(["correction", "correction", "ai"]);
    const sum = kindCounters(items).reduce((total, counter) => total + counter.count, 0);
    expect(sum).toBe(items.length);
    const { host } = mount();
    expect(numbers(host)).toEqual([2, 1]);
    expect(host.queryAll(".gs-count")[0].textContent).toBe("2");
    const badge = new El("button");
    renderMacBadge(badge as unknown as HTMLElement, { fixes: 2, hints: 1 });
    expect(badge.queryAll(".gs-badge-num")[0].textContent).toBe("2");
  });

  it("hides the counter row with one kind and never draws a kind with zero", () => {
    const only = model({ items: [entry("a", 0), entry("b", 1)], total: 2 });
    const { host } = mount(only);
    expect(counters(host)).toHaveLength(0);
    const { host: three } = mount();
    expect(counters(three).map((button) => button.getAttribute("data-kind"))).toEqual(["correction", "ai"]);
  });

  it("highlights the current kind and jumps to the first suggestion of a kind", () => {
    const { host, sent } = mount();
    const current = counters(host).filter((button) => button.classNames().includes("is-current"));
    expect(current.map((button) => button.getAttribute("data-kind"))).toEqual(["correction"]);
    counters(host).find((button) => button.getAttribute("data-kind") === "ai")?.fire("click");
    expect(counters(host).filter((button) => button.classNames().includes("is-current")).map((button) => button.getAttribute("data-kind"))).toEqual(["ai"]);
    // The highlight in the other app follows the shown sentence (token 2).
    expect(sent.filter(([command]) => command === "compact_preview").pop()?.[1]).toEqual({ token: 2 });
  });

  it("labels the counters like the browser extension", () => {
    const { host } = mount();
    expect(counters(host).map((button) => button.getAttribute("aria-label"))).toEqual(["2 corrections", "1 AI suggestion"]);
  });
});

describe("Accept and Dismiss keep the Mac rules", () => {
  it("never writes an unconfirmed fix from the window while the model is checking", () => {
    const checking = model({ items: [entry("sentence-0", 0, { checking: true })], total: 1 });
    const { host, sent } = mount(checking);
    const accept = byText(host, "button", "Accept");
    expect(accept?.disabled).toBe(true);
    accept?.fire("click");
    const fix = host.queryAll(".gs-fix")[0];
    expect(fix.disabled).toBe(true);
    fix.fire("click");
    expect(sent.some(([command]) => command === "card_accept")).toBe(false);
    expect(host.queryAll(".gs-status")).toHaveLength(1);
  });

  it("shows Fixed with Undo only after Rust confirms the write", () => {
    const { host, sent, window } = mount();
    byText(host, "button", "Accept")?.fire("click");
    expect(sent).toContainEqual(["card_accept", { token: 0, replacement: null }]);
    expect(host.queryAll(".gs-status").filter((node) => node.textContent.startsWith("Fixed"))).toHaveLength(0);
    expect(byText(host, "button", "Undo")).toBeUndefined();
    window.result({ kind: "accept", ok: true });
    expect(host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Fixed"))).toBe(true);
    expect(byText(host, "button", "Undo")).toBeDefined();
  });

  it("promises nothing when the write was refused or never confirmed", () => {
    const { host, window } = mount();
    byText(host, "button", "Accept")?.fire("click");
    window.show(model({ failed: "sentence-0" }));
    window.result({ kind: "accept", ok: false });
    expect(host.queryAll(".is-last-click")[0].textContent).toContain("Text not changed");
    expect(host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Fixed"))).toBe(false);
    expect(byText(host, "button", "Undo")).toBeUndefined();
    // Unanswered: still no Fixed.
    const pending = mount();
    byText(pending.host, "button", "Accept")?.fire("click");
    expect(pending.host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Fixed"))).toBe(false);
  });

  it("takes an accepted fix back through the app's own write path (card_undo), not Command-Z", () => {
    const { host, sent, window } = mount();
    byText(host, "button", "Accept")?.fire("click");
    window.result({ kind: "accept", ok: true });
    byText(host, "button", "Undo")?.fire("click");
    expect(sent).toContainEqual(["card_undo", undefined]);
    window.result({ kind: "undo", ok: true });
    expect(host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Fixed"))).toBe(false);
    expect(host.queryAll(".gs-status").some((node) => node.textContent.includes("⌘"))).toBe(false);
  });

  it("takes a dismissal back the same way and says briefly when the undo is refused", () => {
    const { host, sent, window } = mount();
    byText(host, "button", "Dismiss")?.fire("click");
    window.result({ kind: "dismiss", ok: true });
    expect(host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Dismissed"))).toBe(true);
    byText(host, "button", "Undo")?.fire("click");
    expect(sent.filter(([command]) => command === "card_undo")).toHaveLength(1);
    window.result({ kind: "undo", ok: false });
    expect(host.queryAll(".gs-status").some((node) => node.textContent.includes(UNDO_FAILED_NOTE))).toBe(true);
    expect(byText(host, "button", "Undo")).toBeUndefined();
  });

  it("accepts from the green sentence in the window (one click)", () => {
    const { host, sent } = mount();
    host.queryAll(".gs-fix")[0].fire("click");
    expect(sent).toContainEqual(["card_accept", { token: 0, replacement: null }]);
  });

  it("dismisses by token and says Dismissed once Rust hid the sentence", () => {
    const { host, sent, window } = mount();
    byText(host, "button", "Dismiss")?.fire("click");
    expect(sent).toContainEqual(["card_dismiss", { token: 0 }]);
    expect(host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Dismissed"))).toBe(false);
    window.result({ kind: "dismiss", ok: true });
    expect(host.queryAll(".gs-status").some((node) => node.textContent.startsWith("Dismissed"))).toBe(true);
  });

  it("drops the line after ten seconds, when the arrows move and when the window hides", () => {
    const { host, timers, window } = mount();
    byText(host, "button", "Accept")?.fire("click");
    window.result({ kind: "accept", ok: true });
    expect(timers.at(-1)?.ms).toBe(STATUS_MS);
    timers.at(-1)?.run();
    expect(host.queryAll(".gs-status")).toHaveLength(0);
    byText(host, "button", "Dismiss")?.fire("click");
    window.result({ kind: "dismiss", ok: true });
    host.queryAll(".gs-arrow")[1].fire("click");
    expect(host.queryAll(".gs-status")).toHaveLength(0);
    byText(host, "button", "Dismiss")?.fire("click");
    window.result({ kind: "dismiss", ok: true });
    window.hide();
    expect(host.children).toHaveLength(0);
    expect(timers.filter((timer) => timer.live)).toHaveLength(0);
  });

  it("keeps the same sentence selected after a model update and falls back to the nearest row", () => {
    const { host, window } = mount(model({ index: 0 }));
    host.queryAll(".gs-arrow")[1].fire("click");
    const before = model().items;
    window.show(model({ items: [before[0], before[1], before[2]] }));
    expect(host.queryAll(".gs-item")[0].getAttribute("data-id")).toBe("sentence-10");
    window.show(model({ items: [before[0], before[2]], total: 2 }));
    expect(host.queryAll(".gs-item")[0].getAttribute("data-id")).toBe("sentence-20");
    expect(selectedIndex([{ id: "a" }], "gone", 5)).toBe(0);
    expect(selectedIndex([], null, 3)).toBe(0);
  });

  it("says so, with Copy fix, when the app refused the write", () => {
    const { host, sent } = mount(model({ failed: "sentence-0" }));
    expect(host.queryAll(".is-last-click")[0].textContent).toContain("Text not changed");
    byText(host, "button", "Copy fix")?.fire("click");
    expect(sent).toContainEqual(["card_copy_fix", { token: 0 }]);
  });

  it("shows one message at a time: the last click first, the lasting problem after it", () => {
    const paused = { providerPauseUntil: Date.now() + 60_000, providerPauseFallbackConfigured: false };
    const { host, window } = mount(model({ failed: "sentence-0", ...paused }));
    // Both lines sit at the bottom of the window; the stylesheet shows one.
    const lines = host.children.filter((child): child is El => child instanceof El && child.classNames().includes("st-line"));
    expect(lines.map((line) => line.classNames().includes("is-last-click"))).toEqual([true, false]);
    const css = readFileSync("desktop/src/suggestion-ui.css", "utf8");
    expect(css).toContain(".gs-window:has(> .st-line.is-last-click) > .st-line:not(.is-last-click) { display: none; }");
    expect(css).toContain(".gs-window:has(> .gs-status) > .st-line,");
    expect(css).toContain(".gs-window:has(> .st-line) > .gs-empty:not(:has(button, .gs-spin)) { display: none; }");
    window.show(model({ ...paused }));
    expect(host.queryAll(".st-line")).toHaveLength(1);
    expect(host.queryAll(".is-last-click")).toHaveLength(0);
    expect(host.textContent).toContain("AI paused");
  });

  it("keeps the status line free of any system shortcut promise", () => {
    expect(decisionStatus("fixed")).toEqual({ kind: "fixed" });
    expect(decisionStatus("dismissed")).toEqual({ kind: "dismissed" });
  });

  it("expands into the list with Show more and back with Show less", () => {
    const { host } = mount();
    byText(host, "button", "Show more")?.fire("click");
    expect(host.getAttribute("class")).toContain("is-list");
    expect(host.queryAll(".gs-rowholder").length + host.queryAll(".gs-item").length).toBe(3);
    byText(host, "button", "Show less")?.fire("click");
    expect(host.getAttribute("class")).toContain("is-one");
  });

  it("has a close and a settings button that only call the existing window actions", () => {
    const { host, sent } = mount();
    host.queryAll("button").find((button) => button.getAttribute("aria-label") === "Close suggestions")?.fire("click");
    host.queryAll("button").find((button) => button.getAttribute("aria-label") === "Open settings")?.fire("click");
    expect(sent.map(([command]) => command).filter((command) => command === "close" || command === "settings")).toEqual(["close", "settings"]);
  });

  it("says All good for an empty window and keeps the gate for any entry", () => {
    const { host } = mount(model({ items: [], total: 0 }));
    expect(host.queryAll(".gs-allgood")[0].textContent).toBe("All good");
    for (const [problem, says] of [
      [{ kind: "offline" }, "Offline"],
      [{ kind: "check_failed" }, "Check didn't finish"],
      [{ kind: "quota" }, "Checks used up"],
      [{ kind: "no_model" }, "No model chosen"],
      [{ kind: "key_rejected", provider: "Groq" }, "Groq key not working"],
      [{ kind: "update", target: "update_server" }, "Update your gloss server"],
      [{ kind: "update", target: "update_app" }, "Update gloss for Mac"],
    ] as const) {
      const failed = mount(model({ items: [], total: 0, problem }));
      expect(failed.host.queryAll(".gs-allgood"), problem.kind).toHaveLength(0);
      expect(failed.host.textContent).toContain(says);
      expect(failed.host.queryAll(".gs-empty-note")[0].textContent.length).toBeGreaterThan(10);
    }
    const left = mount(model({ items: [], total: 0, notChecked: "Spanish isn't selected for checking." }));
    expect(left.host.queryAll(".gs-allgood")).toHaveLength(0);
    expect(left.host.queryAll(".gs-empty-note")[0].textContent).toBe("Spanish isn't selected for checking.");
    const paused = mount(model({ items: [], total: 0, providerPauseUntil: Date.now() + 60_000 }));
    expect(paused.host.queryAll(".gs-allgood")).toHaveLength(0);
    expect(paused.host.textContent).toContain("AI paused");
    const choose = mount(model({ items: [], total: 0, problem: { kind: "no_model" } }));
    byText(choose.host, "button", "Choose")?.fire("click");
    expect(choose.sent).toContainEqual(["open_settings_page", { page: "models" }]);
    expect(mayAccept(entry("a", 0))).toBe(true);
    expect(mayAccept(entry("a", 0, { checking: true }))).toBe(false);
    expect(mayAccept(null)).toBe(false);
  });
});

describe("the Mac card", () => {
  function card(over: Partial<MacEntry> = {}) {
    const host = new El("div");
    const sent: Sent = [];
    renderMacCard(host as unknown as Element, { token: 4, suggestion: entry("sentence-0", 4, over) }, (command, args) => { sent.push([command, args]); });
    return { host, sent };
  }

  it("accepts with one click on the green sentence (hint: Click to accept)", () => {
    const { host, sent } = card();
    expect(host.queryAll(".gs-hint")[0].textContent).toBe("Click to accept");
    host.queryAll(".gs-fix")[0].fire("click");
    expect(sent).toEqual([["card_accept", { token: 4, replacement: null }]]);
  });

  it("offers no accept while the model is checking the sentence", () => {
    const { host, sent } = card({ checking: true });
    const fix = host.queryAll(".gs-fix")[0];
    expect(fix.disabled).toBe(true);
    fix.fire("click");
    expect(host.queryAll(".gs-hint")).toHaveLength(0);
    expect(sent).toEqual([]);
  });

  it("keeps Dismiss and See more as links that call the card commands", () => {
    const { host, sent } = card();
    byText(host, "button", "Dismiss")?.fire("click");
    byText(host, "button", "See more")?.fire("click");
    expect(sent).toEqual([["card_dismiss", { token: 4 }], ["card_see_more", { token: 4 }]]);
  });

  it("draws the round shared card, not the old row", () => {
    const { host } = card();
    expect(host.getAttribute("class")).toContain("gs-card");
    expect(host.queryAll(".sl")).toHaveLength(0);
  });
});

describe("the Mac badge", () => {
  const badge = () => new El("button");
  const draw = (shown: Parameters<typeof renderMacBadge>[1], tip?: El) => {
    const node = badge();
    renderMacBadge(node as unknown as HTMLElement, shown, tip as unknown as Element | undefined);
    return node;
  };

  it("shows a red ring with the count, a teal ring with the logo when nothing is open", () => {
    expect(draw({ fixes: 3 }).getAttribute("data-state")).toBe("count");
    const calm = draw({ fixes: 0 });
    expect(calm.getAttribute("data-state")).toBe("calm");
    expect(calm.queryAll(".gs-badge-mark")).toHaveLength(1);
    expect(draw({ fixes: 3 }).getAttribute("aria-label")).toBe("Open gloss writing suggestions, 3 corrections");
  });

  it("shows the checking ring with the count (and without one) while a model check runs", () => {
    const counted = draw({ fixes: 2, checking: true });
    expect(counted.getAttribute("data-state")).toBe("checking");
    expect(counted.dataset.checking).toBe("true");
    expect(counted.queryAll(".gs-badge-num")[0].textContent).toBe("2");
    expect(draw({ fixes: 0, checking: true }).getAttribute("data-state")).toBe("checking");
    expect(draw({ fixes: 2 }).dataset.checking).toBe("false");
    expect(draw({ unavailable: true }).getAttribute("data-state")).toBe("unavailable");
  });

  it("shows the grey badge with its own label where an app gives no text, and keeps the hover label", () => {
    const tip = new El("span");
    const grey = draw({ unavailable: true }, tip);
    expect(grey.getAttribute("data-state")).toBe("unavailable");
    expect(grey.title).toBe("No text available");
    expect(grey.children).toContain(tip);
    expect(grey.queryAll(".gs-badge-num")).toHaveLength(0);
  });
});

describe("one look, no letter g in a square", () => {
  const read = (file: string) => readFileSync(file, "utf8");

  it("uses the round logo in the panel header and the settings header", () => {
    expect(read("desktop/panel.html")).toContain('/brand/logo.svg');
    expect(read("desktop/panel.html")).not.toMatch(/class="mark/);
    expect(read("desktop/settings.html")).toContain('/brand/logo.svg');
    const logo = read("desktop/public/brand/logo.svg");
    expect(logo).toContain("<circle");
    expect(logo).not.toContain("<rect");
    expect(read("desktop/src/styles.css")).not.toMatch(/^\.mark\b/m);
    // The kind label of the result card stays as high as its text.
    expect(read("desktop/src/styles.css").match(/^\.badge \{[^}]*\}/gm)).toHaveLength(1);
    expect(read("desktop/src/styles.css")).not.toMatch(/^\.badge[^{]*\{[^}]*height:/m);
    expect(read("desktop/src/styles.css")).not.toMatch(/\.brand-tile \{[^}]*border-radius: 50%/);
  });

  it("links the one shared stylesheet in all three webviews and no second copy", () => {
    for (const page of ["panel", "card", "badge"]) {
      expect(read(`desktop/${page}.html`)).toContain("/src/suggestion-ui.css");
      expect(read(`desktop/${page}.html`)).not.toContain("suggestions.css");
      expect(read(`desktop/${page}.html`)).not.toContain("badge-shared.css");
    }
  });

  it("has no title bar on the suggestion window and keeps its size limits", () => {
    const config = JSON.parse(read("desktop/src-tauri/tauri.conf.json")) as {
      app: { windows: Array<Record<string, unknown>> };
    };
    const panel = config.app.windows.find((window) => window.label === "panel");
    expect(panel).toMatchObject({ decorations: false, transparent: true, width: 440, minWidth: 360, minHeight: 150 });
    expect(read("desktop/src/mac-surfaces.css")).toMatch(/body\.compact-mode \.head \{ display: none; \}/);
    expect(read("desktop/src/mac-surfaces.css")).toMatch(/\.gs-window \{[^}]*max-height: 560px/);
    expect(read("desktop/src/mac-surfaces.css")).toMatch(/\.gs-card \{[^}]*max-height: 320px/);
  });
});
