import { describe, expect, it, vi } from "vitest";
import {
  CARD_CSS,
  kindLabel,
  kindOf,
  renderCardLine,
  renderProviderPauseNotice,
  renderSentenceLine,
  renderSuggestionLine,
  shorten,
} from "@/shared/suggestions/ui/card";
import { COMPACT_CSS, compactIndexFor, renderCompact } from "@/shared/suggestions/ui/compact";
import { LIST_CSS, LIST_TABS, listTabCounts, renderList } from "@/shared/suggestions/ui/list";
import {
  badgeAccessibleName,
  compactPosition,
  compactStep,
  openSuggestionCount,
  suggestionById,
  suggestionsForTab,
  tabCounts,
} from "@/shared/suggestions/view-model";
import { BADGE_CSS } from "@/shared/suggestions/ui/badge";
import { SUGGESTION_UI_CSS } from "@/shared/suggestions/ui/styles";
import { readFileSync } from "node:fs";

// Minimal DOM shim: elements with children, text, classes and listeners.

class El {
  tagName: string;
  children: Array<El | string> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, () => void>();
  text = "";
  classParts: string[] = [];

  constructor(tag: string) {
    this.tagName = String(tag).toUpperCase();
  }

  get childElementCount(): number {
    return this.children.filter((child) => child instanceof El).length;
  }

  get firstElementChild(): El | null {
    return (this.children.find((child) => child instanceof El) as El | undefined) ?? null;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }

  set textContent(value: string) {
    this.text = String(value);
    this.children = [];
  }

  get classList(): { add(name: string): void; contains(name: string): boolean } {
    return {
      add: (name: string) => {
        if (!this.classParts.includes(name)) this.classParts.push(name);
      },
      contains: (name: string) => this.classParts.includes(name) || (this.attributes.get("class") ?? "").split(" ").includes(name),
    };
  }

  classNames(): string[] {
    return [...this.classParts, ...(this.attributes.get("class") ?? "").split(" ").filter(Boolean)];
  }

  setAttribute(name: string, value: string): void {
    if (name === "class") this.classParts = String(value).split(" ").filter(Boolean);
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener);
  }

  append(...nodes: Array<El | string>): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: Array<El | string>): void {
    this.children = [...nodes];
    this.text = "";
  }

  queryAll(selector: string): El[] {
    const found: El[] = [];
    const walk = (node: El): void => {
      for (const child of node.children) {
        if (typeof child === "string") continue;
        const classes = child.classNames();
        if (selector.startsWith(".") && classes.includes(selector.slice(1))) found.push(child);
        else if (selector.includes("[") && child.attributes.has("data-focus")) {
          const want = selector.match(/data-focus="([^"]+)"/)?.[1];
          if (child.attributes.get("data-focus") === want) found.push(child);
        } else if (/^[a-z]+$/i.test(selector) && child.tagName === selector.toUpperCase()) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}

function installShim(): void {
  const doc = {
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (text: string) => text,
  };
  (globalThis as Record<string, unknown>).document = doc;
}

installShim();

describe("shared suggestions ui", () => {
  it("shows one safe pause notice with a fallback link, then clears it without a deadline", () => {
    let opened = "";
    const rendered = renderProviderPauseNotice(Date.now() + 60 * 60 * 1000, (page) => { opened = page; }, undefined, false);
    expect(rendered).not.toBeNull();
    const notice = rendered as unknown as El;
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.queryAll("button")[0]?.getAttribute("aria-label")).toBe("Set a fallback in Settings, Writing tab, Fallback field");
    expect(notice.textContent).toContain("AI checks paused until");
    expect(notice.textContent).toContain("no fallback is set");
    const link = notice.queryAll("button")[0];
    expect(link.textContent).toBe("Set a fallback");
    link.listeners.get("click")?.();
    expect(opened).toBe("models-writing-fallback");
    expect(renderProviderPauseNotice(undefined, () => undefined, undefined, false)).toBeNull();
    expect(renderProviderPauseNotice(Date.now() - 1, () => undefined, undefined, false)).toBeNull();
  });

  it.each([
    ["dictation", "models-dictation-fallback", "Set a fallback in Settings, Dictation tab, Fallback field"],
    ["writing", "models-writing-fallback", "Set a fallback in Settings, Writing tab, Fallback field"],
    ["practice", "models-practice-fallback", "Set a fallback in Settings, Practice tab, Fallback field"],
    ["unknown", "models-writing-fallback", "Set a fallback in Settings, Writing tab, Fallback field"],
  ])("targets the %s Fallback field", (task, expectedPage, expectedLabel) => {
    let opened = "";
    const notice = renderProviderPauseNotice(Date.now() + 60 * 60 * 1000, (page) => { opened = page; }, task, false) as unknown as El;
    const link = notice.queryAll("button")[0];
    expect(link?.getAttribute("aria-label")).toBe(expectedLabel);
    link?.listeners.get("click")?.();
    expect(opened).toBe(expectedPage);
  });

  it("includes the local date when the provider pause crosses midnight", () => {
    const now = new Date(2026, 11, 5, 12, 0, 0);
    const deadline = new Date(2026, 11, 6, 12, 30, 0);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const notice = renderProviderPauseNotice(deadline.getTime(), () => undefined, undefined, false) as unknown as El;
      const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(deadline);
      expect(notice.textContent).toContain(`until ${date} at`);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when no fallback is configured and does not offer setup for an already configured fallback", () => {
    const future = Date.now() + 60 * 60 * 1000;
    let opened = "";
    const notice = renderProviderPauseNotice(future, (page) => { opened = page; }, "writing", false) as unknown as El;
    expect(notice).not.toBeNull();
    expect(notice.textContent).toContain("AI checks paused");
    expect(notice.textContent).toMatch(/no fallback/i);
    const link = notice.queryAll("button")[0];
    expect(link?.textContent).toBe("Set a fallback");
    link?.listeners.get("click")?.();
    expect(opened).toBe("models-writing-fallback");
    const withFallback = renderProviderPauseNotice(future, () => undefined, undefined, true) as unknown as El;
    expect(withFallback).not.toBeNull();
    expect(withFallback.textContent).not.toMatch(/no fallback/i);
    expect(withFallback.queryAll("button").map((node) => node.textContent)).not.toContain("Set a fallback");
    expect(renderProviderPauseNotice(undefined, () => undefined, undefined, false)).toBeNull();
    expect(renderProviderPauseNotice(Date.now() - 1, () => undefined, undefined, false)).toBeNull();
    expect(renderProviderPauseNotice(undefined, () => undefined, undefined, true)).toBeNull();
  });

  it("renders the card line in card order: struck original, correction control, Dismiss, See more", () => {
    const applied: Array<string | undefined> = [];
    const seen: string[] = [];
    const line = renderCardLine(
      {
        original: "hte",
        replacement: "the",
        source: "local",
        candidates: ["hte"],
        sentenceGroup: { id: "s1" },
        sentenceParts: [
          { kind: "same", text: "Fix " },
          { kind: "removed", text: "hte" },
          { kind: "inserted", text: "the" },
        ],
        sentenceCorrected: "Fix the typo.",
      },
      {
        apply: () => applied.push("sentence"),
        dismiss: () => seen.push("dismiss"),
        seeMore: () => seen.push("more"),
      },
    ) as unknown as El;
    expect(line.classNames()).toContain("sl");
    // Category line first, sentence fix button second, Dismiss/See more row last.
    const kinds = line.children.filter((child) => child instanceof El).map((child) => (child as El).classNames()[0]);
    expect(kinds[0]).toBe("sl-cat");
    expect(kinds[1]).toBe("sl-fix");
    expect(kinds[2]).toBe("sl-row");
    (line.queryAll('[data-focus="dismiss"]')[0] as El).listeners.get("click")?.();
    (line.queryAll('[data-focus="seemore"]')[0] as El).listeners.get("click")?.();
    expect(seen).toEqual(["dismiss", "more"]);
    expect(applied).toEqual([]);
    (line.queryAll("button")[0] as El).listeners.get("click")?.();
    expect(applied).toEqual(["sentence"]);
  });

  it("renders a single-finding correction with alternatives and warning", () => {
    const line = renderSuggestionLine(
      {
        original: "slow",
        replacement: "fast",
        source: "local",
        candidates: ["slow", "quick", "rapid"],
        reason: "Choose a clearer word.",
        meaningChange: true,
      },
      { apply: () => undefined, dismiss: () => undefined },
    ) as unknown as El;
    expect(line.getAttribute("data-kind")).toBe("spelling");
    expect(line.queryAll("del").length).toBe(1);
    expect(line.queryAll(".sl-fix").length).toBe(1);
    expect(line.queryAll(".sl-more").length).toBe(1);
    expect(line.queryAll(".sl-warn").length).toBe(1);
    expect(kindOf({ original: "slow", replacement: "fast", source: "local", candidates: ["slow", "x"] })).toBe("spelling");
    expect(kindOf({ origin: "learning", source: "ai" })).toBe("learning");
    expect(kindLabel("spelling")).toBe("Spelling");
    expect(shorten("abcdefghij", 6)).toContain("…");
  });

  it("renders the sentence line with Dismiss before See more", () => {
    const line = renderSentenceLine(
      { sentenceCorrected: "Fix it.", sentenceParts: [{ kind: "same", text: "Fix it." }] },
      { dismiss: () => undefined, seeMore: () => undefined },
    ) as unknown as El;
    const row = line.queryAll(".sl-row")[0] as El;
    const buttons = row.queryAll("button").map((button) => button.textContent);
    expect(buttons).toEqual(["Dismiss", "See more"]);
  });

  it("keeps a space between a struck word and its replacement", () => {
    const line = renderSentenceLine({
      sentenceCorrected: "She went to work yesterday and bought an apple.",
      sentenceParts: [
        { kind: "same", text: "She " },
        { kind: "removed", text: "go" },
        { kind: "inserted", text: "went" },
        { kind: "same", text: " to work yesterday and " },
        { kind: "removed", text: "buyed a" },
        { kind: "inserted", text: "bought an" },
        { kind: "same", text: " apple." },
      ],
    }) as unknown as El;
    const fix = line.queryAll(".sl-sentfix")[0] as El;
    expect(fix.textContent).toBe("She go went to work yesterday and buyed a bought an apple.");
  });

  it("steps through compact rows with wrap-around and renders arrows", () => {
    expect(compactStep(0, 3, -1)).toBe(2);
    expect(compactStep(2, 3, 1)).toBe(0);
    expect(compactStep(9, 3, 1)).toBe(0);
    expect(compactStep(0, 0, 1)).toBe(0);
    expect(compactPosition(0, 3)).toEqual({ index: 1, total: 3 });
    const root = new El("div") as unknown as Element;
    const previewed: string[] = [];
    renderCompact(
      root,
      { items: [{ id: "a" }, { id: "b" }], index: 1 },
      {
        renderLine: (item, host) => (host as unknown as El).append(`row:${item.id}`),
        onPreview: (id) => previewed.push(id),
      },
    );
    const dumped = (root as unknown as El).textContent;
    expect(dumped).toContain("Review suggestions");
    expect(dumped).toContain("row:b");
    expect(dumped).toContain("Accept");
    expect(dumped).toContain("Dismiss");
    expect(previewed).toEqual(["b"]);
  });

  it("shows Couldn't change the text here and Copy fix only for the failed sentence", () => {
    const root = new El("div") as unknown as Element;
    renderCompact(
      root,
      { items: [{ id: "sentence-0" }, { id: "sentence-1" }], index: 0, failedId: "sentence-0" },
      { renderLine: (item, host) => (host as unknown as El).append(`row:${item.id}`) },
    );
    const box = root as unknown as El;
    expect(box.queryAll(".cnotice").length).toBe(1);
    expect(box.queryAll(".cnotice")[0].textContent).toBe("Couldn't change the text here");
    expect(box.queryAll(".cnotice")[0].getAttribute("role")).toBe("status");
    expect(box.queryAll(".ccopy").length).toBe(1);
    expect(box.queryAll(".ccopy")[0].textContent).toBe("Copy fix");
    const next = box.queryAll("button").find((node) => node.textContent === "›") as El;
    next.listeners.get("click")?.();
    expect(box.queryAll(".cnotice").length).toBe(0);
    expect(box.queryAll(".ccopy").length).toBe(0);
  });

  it("Copy fix calls the handler once and reads Copied", () => {
    const root = new El("div") as unknown as Element;
    const copied: string[] = [];
    renderCompact(
      root,
      { items: [{ id: "sentence-0" }], index: 0, failedId: "sentence-0" },
      { onCopyFix: (id) => copied.push(id) },
    );
    const box = root as unknown as El;
    const copy = box.queryAll(".ccopy")[0] as El;
    expect(copy.getAttribute("aria-label")).toBe("Copy the corrected sentence");
    copy.listeners.get("click")?.();
    expect(copied).toEqual(["sentence-0"]);
    expect(copy.textContent).toBe("Copied");
    expect((copy as unknown as { disabled: boolean }).disabled).toBe(true);
  });

  it("counts tabs and renders the Checks/AI/Learning tab bar", () => {
    const rows = [
      { id: "a", tab: "checks" },
      { id: "b", tab: "checks" },
      { id: "c", tab: "ai" },
      { id: "d", tab: "learning" },
    ];
    expect(listTabCounts(rows)).toEqual({ checks: 2, ai: 1, learning: 1 });
    expect(tabCounts(rows, (row) => row.tab)).toEqual({ checks: 2, ai: 1, learning: 1 });
    expect(suggestionsForTab(rows, "checks", (row) => row.tab).map((row) => row.id)).toEqual(["a", "b"]);
    expect(suggestionById(rows, "c")).toEqual({ id: "c", tab: "ai" });
    expect(LIST_TABS).toEqual(["checks", "ai", "learning"]);
    const root = new El("div") as unknown as Element;
    renderList(root, { rows, tab: "checks" }, { renderRow: (row, host) => (host as unknown as El).append(`row:${row.id}`) });
    const dumped = (root as unknown as El).textContent;
    expect(dumped).toContain("Checks 2");
    expect(dumped).toContain("row:a");
    expect(dumped).toContain("row:b");
    expect(dumped).not.toContain("row:c");
  });

  it("keeps badge-count parity with the extension widget wording", () => {
    expect(openSuggestionCount({ compactItems: [{}, {}], counts: { checks: 9 } })).toBe(2);
    expect(openSuggestionCount({ counts: { checks: 1, ai: 2, learning: 0 } })).toBe(3);
    expect(badgeAccessibleName(3)).toBe("Open gloss writing suggestions, 3 open");
    expect(badgeAccessibleName(0)).toBe("Open gloss writing suggestions");
  });

  it("exports CSP-safe CSS strings for card, compact and list", () => {
    expect(typeof CARD_CSS).toBe("string");
    expect(typeof COMPACT_CSS).toBe("string");
    expect(typeof LIST_CSS).toBe("string");
    expect(typeof BADGE_CSS).toBe("string");
    for (const css of [CARD_CSS, COMPACT_CSS, LIST_CSS, BADGE_CSS] as string[]) {
      expect(css.indexOf("{") >= 0).toBe(true);
      expect(css.indexOf("<style") >= 0).toBe(false);
    }
    expect(CARD_CSS).toContain(".sl-fix");
    expect(COMPACT_CSS).toContain(".cnav");
    expect(LIST_CSS).toContain(".tabs");
    for (const marker of [".sl-fix", ".sl-why", ".sl-cat", ".sl-sentfix", ".sl-dismiss-text", ".sl-seemore"]) {
      expect(CARD_CSS).toContain(marker);
    }
    // The extension keeps no copy of the card, window or badge styles: its
    // shadow roots load the one shared suggestion stylesheet.
    for (const file of ["extension/content/ui.js", "extension/content/panel.js"]) {
      const source = readFileSync(file, "utf8");
      expect(source).toContain("SUGGESTION_UI_CSS");
      for (const copied of [".sl-fix", ".sl-cat", ".caccept", ".cnav", ".ccount", "#fffdf9; border: 2px solid"]) {
        expect(source).not.toContain(copied);
      }
    }
    // The desktop links the same styles as a file (CSP forbids style tags).
    for (const page of ["panel", "card", "badge"]) {
      expect(readFileSync(`desktop/${page}.html`, "utf8")).toContain("suggestion-ui.css");
    }
  });

  it("keeps the desktop stylesheet equal to the shared suggestion stylesheet", () => {
    // The desktop cannot inject the shared CSS string (CSP), so it links a
    // generated file; regenerate it with desktop/scripts/sync-suggestion-css.mjs.
    expect(readFileSync("desktop/src/suggestion-ui.css", "utf8")).toBe(`${SUGGESTION_UI_CSS}\n`);
  });

  it("keeps the local sentence row with a quiet Checking state while the model answers", () => {
    const line = renderSentenceLine(
      {
        sentenceCorrected: "She went to work yesterday.",
        sentenceParts: [
          { kind: "same", text: "She " },
          { kind: "removed", text: "go" },
          { kind: "inserted", text: "went" },
          { kind: "same", text: " to work yesterday." },
        ],
        checking: true,
      },
      { apply: () => undefined, dismiss: () => undefined },
    ) as unknown as El;
    // The stable local row stays: the fix button is still the single primary.
    expect(line.queryAll(".sl-sentfix").length).toBe(1);
    const status = line.queryAll(".sl-checking");
    expect(status.length).toBe(1);
    expect(status[0].textContent).toBe("Checking…");
    expect(status[0].getAttribute("role")).toBe("status");
    // 12px quiet text meets AA on paper: the secondary slate, not pale gray.
    expect(CARD_CSS).toContain(".sl-checking");
    expect(CARD_CSS).toContain("#51656e");
  });

  it("names the model rewrite on its own line and warns once for a mixed row", () => {
    const line = renderSentenceLine(
      {
        sentenceCorrected: "There are numerous reasons.",
        sentenceParts: [{ kind: "same", text: "There are numerous reasons." }],
        includesModelRewrite: true,
        meaningChange: true,
      },
      { apply: () => undefined, dismiss: () => undefined },
    ) as unknown as El;
    const rewrite = line.queryAll(".sl-rewrite");
    expect(rewrite.length).toBe(1);
    expect(rewrite[0].textContent).toBe("Includes a model rewrite");
    const warn = line.queryAll(".sl-warn");
    expect(warn.length).toBe(1);
    expect(warn[0].textContent).toContain("may change what you mean");
  });

  it("shows no rewrite line for a plain model grammar fix", () => {
    const line = renderSentenceLine(
      {
        sentenceCorrected: "She went to work yesterday.",
        sentenceParts: [{ kind: "same", text: "She went to work yesterday." }],
        includesModelRewrite: false,
      },
      { apply: () => undefined, dismiss: () => undefined },
    ) as unknown as El;
    expect(line.textContent).not.toContain("Includes a model rewrite");
    expect(line.queryAll(".sl-rewrite").length).toBe(0);
  });

  it("renders no rewrite label and no warning for a plain local sentence", () => {
    const line = renderSentenceLine(
      { sentenceCorrected: "She went to work.", sentenceParts: [{ kind: "same", text: "She went to work." }] },
      { apply: () => undefined },
    ) as unknown as El;
    expect(line.textContent).not.toContain("Includes a model rewrite");
    expect(line.queryAll(".sl-warn").length).toBe(0);
    expect(line.queryAll(".sl-checking").length).toBe(0);
  });

  it("keeps one primary Accept and hides Show more with no rows", () => {
    const root = new El("div") as unknown as Element;
    renderCompact(root, { items: [], index: 0 }, {});
    const box = root as unknown as El;
    expect(box.queryAll(".empty")[0].textContent).toBe("No suggestions.");
    expect(box.textContent).not.toContain("Show more");
    const filled = new El("div") as unknown as Element;
    renderCompact(filled, { items: [{ id: "sentence-0" }], index: 0 }, {});
    const filledBox = filled as unknown as El;
    expect(filledBox.textContent).toContain("Show more");
    // One primary Accept: Dismiss reads as a text link, not a second button.
    const accept = filledBox.queryAll("button").filter((node) => node.textContent === "Accept");
    const dismiss = filledBox.queryAll("button").filter((node) => node.textContent === "Dismiss");
    expect(accept.length).toBe(1);
    expect(dismiss.length).toBe(1);
    expect(accept[0].classNames()).toContain("caccept");
    expect(dismiss[0].classNames()).not.toContain("caccept");
  });

  it("keeps the selected sentence identity across model updates", () => {
    const ids = [{ id: "sentence-0" }, { id: "sentence-44" }, { id: "sentence-64" }];
    expect(compactIndexFor(ids, "sentence-44", 0)).toBe(1);
    expect(compactIndexFor([{ id: "sentence-0" }, { id: "sentence-64" }], "sentence-44", 1)).toBe(1);
    expect(compactIndexFor(ids, null, 9)).toBe(2);
    expect(compactIndexFor([], "sentence-0", 0)).toBe(0);
  });

  it("uses one badge, header and tab total for the compact sentence fixture", () => {
    const model = {
      token: 7,
      items: [{ id: "sentence-0" }, { id: "sentence-44" }, { id: "sentence-64" }],
      // The Rust compact model sends one row per actionable sentence. The
      // mixed local/model sentence is the AI row, counted exactly once.
      rows: [
        { id: "sentence-0", tab: "checks" },
        { id: "sentence-44", tab: "ai" },
        { id: "sentence-64", tab: "checks" },
      ],
      index: 0,
      total: 3,
      counts: { checks: 2, ai: 1, learning: 0 },
    };
    expect(model.items).toHaveLength(model.total);
    expect(model.counts.checks + model.counts.ai + model.counts.learning).toBe(model.total);
    const root = new El("div") as unknown as Element;
    renderList(
      root,
      { rows: model.rows, tab: "checks", counts: model.counts },
      { renderRow: (row, host) => (host as unknown as El).append(`row:${row.id}`) },
    );
    const box = root as unknown as El;
    expect(box.textContent).toContain("Checks 2");
    expect(box.textContent).toContain("AI 1");
    expect(box.textContent).toContain("row:sentence-0");
    expect(box.textContent).not.toContain("row:sentence-44");
    renderList(
      root,
      { rows: model.rows, tab: "ai", counts: model.counts },
      { renderRow: (row, host) => (host as unknown as El).append(`row:${row.id}`) },
    );
    expect(box.textContent).toContain("row:sentence-44");
    expect(box.textContent).not.toContain("row:sentence-0");

    // Accepting the first sentence and dismissing the mixed sentence leaves
    // the final local sentence as the only remaining action.
    const remaining = {
      rows: [{ id: "sentence-64", tab: "checks" }],
      counts: { checks: 1, ai: 0, learning: 0 },
    };
    renderList(
      root,
      { rows: remaining.rows, tab: "checks", counts: remaining.counts },
      { renderRow: (row, host) => (host as unknown as El).append(`row:${row.id}`) },
    );
    expect(remaining.rows).toHaveLength(1);
    expect(remaining.counts.checks + remaining.counts.ai + remaining.counts.learning).toBe(1);
    expect(box.textContent).toContain("Checks 1");
    expect(box.textContent).toContain("row:sentence-64");
    expect(box.textContent).not.toContain("row:sentence-0");
  });
});
