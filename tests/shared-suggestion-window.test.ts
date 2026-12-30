import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  firstIndexOfKind,
  itemKind,
  kindCounterLabel,
  kindCounters,
  showKindCounters,
  suggestionKind,
} from "@/shared/suggestions/kinds";
import {
  renderKindCounters,
  renderSuggestionWindow,
  renderStatusLine,
  type WindowItem,
} from "@/shared/suggestions/ui/suggestion-window";
import {
  ACCEPT_HINT,
  CHECKING_SENTENCE,
  renderSuggestionCard,
  rewriteParts,
} from "@/shared/suggestions/ui/suggestion-card";
import { badgeFaceClass, renderBadgeFace } from "@/shared/suggestions/ui/badge-face";

// A tiny fake DOM: enough nodes, attributes, listeners and text for the
// shared renderers, which only call createElement / createElementNS /
// createTextNode on the global document.

type Listener = (event: FakeEvent) => void;

type FakeEvent = {
  defaultPrevented: boolean;
  preventDefault(): void;
};

class El {
  tagName: string;
  children: Array<El | string> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  text = "";
  disabled = false;

  constructor(tag: string) {
    this.tagName = String(tag).toUpperCase();
  }

  get childElementCount(): number {
    return this.children.filter((child) => child instanceof El).length;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
  }

  set textContent(value: string) {
    this.text = String(value);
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
    const bucket = this.listeners.get(type) ?? [];
    bucket.push(listener);
    this.listeners.set(type, bucket);
  }

  append(...nodes: Array<El | string>): void {
    this.children.push(...nodes);
  }

  removeChild(node: El): void {
    this.children = this.children.filter((child) => child !== node);
  }

  insertBefore(node: El, next: El): void {
    this.children.splice(this.children.indexOf(next), 0, node);
  }

  replaceChildren(...nodes: Array<El | string>): void {
    this.children = [...nodes];
    this.text = "";
  }

  fire(type: string): FakeEvent {
    const event: FakeEvent = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    return event;
  }

  classNames(): string[] {
    return (this.getAttribute("class") ?? "").split(/\s+/u).filter(Boolean);
  }

  queryAll(selector: string): El[] {
    const found: El[] = [];
    const attr = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/u);
    const matches = (node: El): boolean => {
      if (selector.startsWith(".")) return node.classNames().includes(selector.slice(1));
      if (attr) {
        if (!node.attributes.has(attr[1])) return false;
        return attr[2] === undefined || node.attributes.get(attr[1]) === attr[2];
      }
      return node.tagName === selector.toUpperCase();
    };
    const walk = (node: El): void => {
      for (const child of node.children) {
        if (child instanceof El) {
          if (matches(child)) found.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return found;
  }
}

function installDocument(): void {
  const doc = {
    createElement: (tag: string) => new El(tag),
    createElementNS: (_ns: string, tag: string) => new El(tag),
    createTextNode: (value: string) => value,
  };
  (globalThis as Record<string, unknown>).document = doc;
}

beforeEach(installDocument);
afterEach(() => {
  delete (globalThis as Record<string, unknown>).document;
});

function root(): El {
  return new El("section");
}

function drawWindow(
  box: El,
  model: Parameters<typeof renderSuggestionWindow>[1],
  handlers: Parameters<typeof renderSuggestionWindow>[2] = {},
): void {
  renderSuggestionWindow(box as unknown as Element, model, handlers);
}

function drawCard(
  box: El,
  view: Parameters<typeof renderSuggestionCard>[1],
  actions: Parameters<typeof renderSuggestionCard>[2] = {},
): void {
  renderSuggestionCard(box as unknown as Element, view, actions);
}

function textOf(nodes: El[], value: string): El | undefined {
  return nodes.find((node) => node.textContent === value);
}

function counterNumbers(box: El): number[] {
  return box.queryAll(".gs-kind").map((button) => {
    const label = button.queryAll("span").find((span) => span.tagName === "SPAN");
    return Number(label?.textContent ?? "0");
  });
}

function streamItems(): WindowItem[] {
  return [
    { id: "c0", kind: "correction", original: "hte", replacement: "the", source: "local" },
    { id: "c1", kind: "correction", original: "teh", replacement: "the", source: "local" },
    { id: "a2", kind: "ai", original: "big", replacement: "large", source: "ai", category: "style" },
    { id: "c3", kind: "correction", original: "recieve", replacement: "receive", source: "local" },
    { id: "l4", kind: "learning", original: "serendipity", replacement: "serendipity", origin: "learning" },
  ];
}

describe("shared suggestion kinds", () => {
  it("treats a saved word as learning", () => {
    expect(suggestionKind({ origin: "learning" })).toBe("learning");
    expect(itemKind({ suggestion: { origin: "learning" } })).toBe("learning");
  });

  it("treats a model suggestion in style or expression as ai", () => {
    expect(suggestionKind({ source: "ai", category: "style" })).toBe("ai");
    expect(suggestionKind({ source: "ai", category: "expression" })).toBe("ai");
  });

  it("treats a model mistake fix as a correction", () => {
    expect(suggestionKind({ source: "ai", category: "error" })).toBe("correction");
    expect(suggestionKind({ source: "ai", category: "correction" })).toBe("correction");
  });

  it("treats a device-local finding as a correction", () => {
    expect(suggestionKind({ source: "local", category: "grammar" })).toBe("correction");
    expect(suggestionKind({ source: "local", category: "spelling" })).toBe("correction");
  });

  it("counts kinds in the fixed order and never shows a zero kind", () => {
    const counters = kindCounters([
      { kind: "learning" },
      { kind: "correction" },
      { kind: "ai" },
      { kind: "correction" },
    ]);
    expect(counters).toEqual([
      { kind: "correction", count: 2 },
      { kind: "ai", count: 1 },
      { kind: "learning", count: 1 },
    ]);
    expect(kindCounters([{ kind: "ai" }])).toEqual([{ kind: "ai", count: 1 }]);
    expect(kindCounters([])).toEqual([]);
  });

  it("shows counters only when two or more kinds are present", () => {
    expect(showKindCounters([{ kind: "correction", count: 3 }])).toBe(false);
    expect(showKindCounters([])).toBe(false);
    expect(
      showKindCounters([
        { kind: "correction", count: 1 },
        { kind: "ai", count: 1 },
      ]),
    ).toBe(true);
  });

  it("finds the first row of a kind in stream order or -1", () => {
    const items = [{ kind: "ai" }, { kind: "correction" }, { kind: "ai" }] as const;
    expect(firstIndexOfKind(items, "ai")).toBe(0);
    expect(firstIndexOfKind(items, "correction")).toBe(1);
    expect(firstIndexOfKind(items, "learning")).toBe(-1);
    expect(firstIndexOfKind([], "ai")).toBe(-1);
  });

  it("labels counters with singular and plural wording", () => {
    expect(kindCounterLabel("correction", 3)).toBe("3 corrections");
    expect(kindCounterLabel("correction", 1)).toBe("1 correction");
    expect(kindCounterLabel("ai", 1)).toBe("1 AI suggestion");
    expect(kindCounterLabel("ai", 2)).toBe("2 AI suggestions");
    expect(kindCounterLabel("learning", 1)).toBe("1 word to learn");
    expect(kindCounterLabel("learning", 2)).toBe("2 words to learn");
  });
});

describe("suggestion window kind counters", () => {
  it("renders counters in the fixed order with numbers and labels", () => {
    const box = root();
    drawWindow(box, { items: streamItems(), index: 0 });
    const row = box.queryAll(".gs-kinds");
    expect(row).toHaveLength(1);
    expect(row[0].getAttribute("role")).toBe("group");
    const kinds = row[0].queryAll(".gs-kind");
    expect(kinds.map((button) => button.getAttribute("data-kind"))).toEqual(["correction", "ai", "learning"]);
    expect(counterNumbers(box)).toEqual([3, 1, 1]);
    expect(kinds.map((button) => button.getAttribute("title"))).toEqual([
      "3 corrections",
      "1 AI suggestion",
      "1 word to learn",
    ]);
    expect(kinds.map((button) => button.getAttribute("aria-label"))).toEqual([
      "3 corrections",
      "1 AI suggestion",
      "1 word to learn",
    ]);
  });

  it("marks the current item's kind for index 0 and index 2", () => {
    const first = root();
    drawWindow(first, { items: streamItems(), index: 0 });
    const currentAtZero = first.queryAll(".gs-kind").filter((button) => button.classNames().includes("is-current"));
    expect(currentAtZero).toHaveLength(1);
    expect(currentAtZero[0].getAttribute("data-kind")).toBe("correction");
    expect(currentAtZero[0].getAttribute("aria-current")).toBe("true");

    const second = root();
    drawWindow(second, { items: streamItems(), index: 2 });
    const currentAtTwo = second.queryAll(".gs-kind").filter((button) => button.classNames().includes("is-current"));
    expect(currentAtTwo).toHaveLength(1);
    expect(currentAtTwo[0].getAttribute("data-kind")).toBe("ai");
    expect(currentAtTwo[0].getAttribute("aria-current")).toBe("true");
  });

  it("jumps to the first row of a kind on counter click", () => {
    const seen: number[] = [];
    const box = root();
    drawWindow(box, { items: streamItems(), index: 0 }, { onIndex: (index) => seen.push(index) });
    const kinds = box.queryAll(".gs-kind");
    const ai = kinds.find((button) => button.getAttribute("data-kind") === "ai") as El;
    ai.fire("click");
    const learning = kinds.find((button) => button.getAttribute("data-kind") === "learning") as El;
    learning.fire("click");
    expect(seen).toEqual([2, 4]);
  });

  it("re-renders itself onto the jumped item without an onIndex handler", () => {
    const box = root();
    drawWindow(box, { items: streamItems(), index: 0 });
    const ai = box.queryAll(".gs-kind").find((button) => button.getAttribute("data-kind") === "ai") as El;
    ai.fire("click");
    const slot = box.queryAll(".gs-item")[0];
    expect(slot.getAttribute("data-id")).toBe("a2");
    const current = box.queryAll(".gs-kind").find((button) => button.classNames().includes("is-current"));
    expect(current?.getAttribute("data-kind")).toBe("ai");
  });

  it("shows no counter row when only one kind is present", () => {
    const box = root();
    drawWindow(box, {
      items: [
        { id: "c0", kind: "correction", original: "hte", replacement: "the" },
        { id: "c1", kind: "correction", original: "teh", replacement: "the" },
      ],
      index: 0,
    });
    expect(box.queryAll(".gs-kinds")).toHaveLength(0);
  });

  it("never renders a zero counter, and the header counts only the mistakes", () => {
    const items = streamItems();
    const box = root();
    drawWindow(box, { items, index: 0 });
    const numbers = counterNumbers(box);
    expect(numbers.every((value) => value > 0)).toBe(true);
    const count = box.queryAll(".gs-count")[0];
    expect(count.textContent).toBe(String(items.filter((item) => item.kind === "correction").length));
    expect(numbers.reduce((sum, value) => sum + value, 0)).toBe(items.length);
  });

  it("shows no position line like 1 of 5 anywhere in the window text", () => {
    const box = root();
    drawWindow(box, { items: streamItems(), index: 0 });
    expect(box.textContent).not.toMatch(/\d+ of \d+/u);
    expect(box.textContent).not.toContain("1 of 5");
  });

  it("returns null for the counter row when a single kind is present", () => {
    const row = renderKindCounters([{ id: "c0", kind: "correction" as const }], 0, () => undefined);
    expect(row).toBeNull();
  });
});

describe("suggestion window one at a time", () => {
  it("draws only the selected item", () => {
    const box = root();
    drawWindow(box, { items: streamItems(), index: 1 });
    const slots = box.queryAll(".gs-item");
    expect(slots).toHaveLength(1);
    expect(slots[0].getAttribute("data-id")).toBe("c1");
  });

  it("wraps the Previous and Next arrows around", () => {
    const seen: number[] = [];
    const box = root();
    const items = streamItems().slice(0, 3);
    drawWindow(box, { items, index: 0 }, { onIndex: (index) => seen.push(index) });
    box.queryAll('[aria-label="Previous suggestion"]')[0].fire("click");

    drawWindow(box, { items, index: 2 }, { onIndex: (index) => seen.push(index) });
    box.queryAll('[aria-label="Next suggestion"]')[0].fire("click");
    expect(seen).toEqual([2, 0]);
  });

  it("keeps Accept and Dismiss small and first, with the arrows apart at the end", () => {
    const box = root();
    drawWindow(box, { items: streamItems().slice(0, 3), index: 1 });
    const actions = box.queryAll(".gs-actions")[0];
    const labels = actions.children
      .filter((child): child is El => child instanceof El)
      .map((child) => child.classNames()[0]);
    expect(labels).toEqual(["gs-accept", "gs-dismiss", "gs-arrows"]);
    expect(actions.queryAll(".gs-arrows")[0].queryAll("button")).toHaveLength(2);
  });

  it("shows no arrows with a single item", () => {
    const box = root();
    drawWindow(box, { items: [{ id: "c0", kind: "correction", original: "hte", replacement: "the" }], index: 0 });
    expect(box.queryAll('[aria-label="Previous suggestion"]')).toHaveLength(0);
    expect(box.queryAll('[aria-label="Next suggestion"]')).toHaveLength(0);
  });

  it("calls the Accept and Dismiss handlers with the item id", () => {
    const accepted: string[] = [];
    const dismissed: string[] = [];
    const box = root();
    drawWindow(
      box,
      { items: streamItems().slice(0, 3), index: 1 },
      { onAccept: (id) => accepted.push(id), onDismiss: (id) => dismissed.push(id) },
    );
    box.queryAll(".gs-accept")[0].fire("click");
    box.queryAll(".gs-dismiss")[0].fire("click");
    expect(accepted).toEqual(["c1"]);
    expect(dismissed).toEqual(["c1"]);
  });

  it("disables Accept while the item is checking and does not accept on click", () => {
    const accepted: string[] = [];
    const box = root();
    drawWindow(
      box,
      {
        items: [{ id: "c0", kind: "correction", original: "hte", replacement: "the", checking: true }],
        index: 0,
      },
      { onAccept: (id) => accepted.push(id) },
    );
    const accept = box.queryAll(".gs-accept")[0];
    expect(accept.disabled).toBe(true);
    expect(accept.getAttribute("aria-disabled")).toBe("true");
    accept.fire("click");
    expect(accepted).toEqual([]);
  });
});

describe("suggestion window word to learn", () => {
  it("offers My words instead of Accept for a word the person already wrote", () => {
    const opened: string[] = [];
    const dismissed: string[] = [];
    const box = root();
    drawWindow(
      box,
      { items: [{ id: "w0", origin: "learning", original: "exhausted", replacement: "exhausted" }], index: 0 },
      { onAccept: () => opened.push("accept"), onOpenWords: (id) => opened.push(id), onDismiss: (id) => dismissed.push(id) },
    );
    const open = box.queryAll(".gs-accept")[0];
    expect(open.textContent).toBe("My words");
    expect(open.getAttribute("aria-label")).toBe("Open in My words");
    expect(box.queryAll(".gs-dismiss")[0].textContent).toBe("Not now");
    expect(box.queryAll("button").some((button) => button.textContent === "Accept")).toBe(false);
    open.fire("click");
    box.queryAll(".gs-dismiss")[0].fire("click");
    expect(opened).toEqual(["w0"]);
    expect(dismissed).toEqual(["w0"]);
  });

  it("offers Accept and Not now for a word in place of the person's own words", () => {
    const sent: string[] = [];
    const box = root();
    drawWindow(
      box,
      { items: [{ id: "w0", origin: "learning", original: "very tired", replacement: "exhausted" }], index: 0 },
      { onAccept: (id) => sent.push(`accept ${id}`), onOpenWords: () => sent.push("words"), onDismiss: (id) => sent.push(`dismiss ${id}`) },
    );
    expect(box.queryAll(".gs-accept").map((button) => button.textContent)).toEqual(["Accept"]);
    expect(box.queryAll(".gs-dismiss")[0].textContent).toBe("Not now");
    box.queryAll(".gs-accept")[0].fire("click");
    box.queryAll(".gs-dismiss")[0].fire("click");
    expect(sent).toEqual(["accept w0", "dismiss w0"]);
  });
});

describe("suggestion window Show more", () => {
  it("shows a Show more button with two or more items and reports the toggle", () => {
    const views: string[] = [];
    const box = root();
    drawWindow(box, { items: streamItems().slice(0, 2), index: 0 }, {
      onToggleView: (view) => views.push(view),
    });
    const more = box.queryAll(".gs-more");
    expect(more).toHaveLength(1);
    expect(more[0].textContent).toBe("Show more");
    more[0].fire("click");
    expect(views).toEqual(["list"]);
  });

  it("expands itself into the list and back to one at a time", () => {
    const box = root();
    const items = streamItems().slice(0, 3);
    drawWindow(box, { items, index: 0 });
    box.queryAll(".gs-more")[0].fire("click");

    expect(box.classNames()).toContain("is-list");
    expect(box.queryAll(".gs-more")[0].textContent).toBe("Show less");
    expect(box.queryAll(".gs-list")).toHaveLength(1);

    const open = box.queryAll(".gs-item");
    expect(open).toHaveLength(1);
    expect(open[0].getAttribute("data-id")).toBe("c0");
    expect(open[0].queryAll(".gs-cat")).toHaveLength(1);
    expect(open[0].queryAll(".gs-accept")).toHaveLength(1);
    expect(open[0].queryAll(".gs-dismiss")).toHaveLength(1);
    expect(box.queryAll(".gs-row")).toHaveLength(items.length - 1);

    box.queryAll(".gs-row")[0].fire("click");
    expect(box.queryAll(".gs-item")[0].getAttribute("data-id")).toBe("c1");

    box.queryAll(".gs-more")[0].fire("click");
    expect(box.classNames()).toContain("is-one");
    expect(box.queryAll(".gs-list")).toHaveLength(0);
    expect(box.queryAll(".gs-item")).toHaveLength(1);
  });

  it("selects a row through the index handler", () => {
    const seen: number[] = [];
    const box = root();
    drawWindow(
      box,
      { items: streamItems().slice(0, 3), index: 0, view: "list" },
      { onIndex: (index) => seen.push(index) },
    );
    box.queryAll(".gs-row")[1].fire("click");
    expect(seen).toEqual([2]);
  });
});

describe("suggestion window undo status", () => {
  it("draws a fixed status with an Undo button that calls onUndo", () => {
    let undone = 0;
    const box = root();
    drawWindow(box, { items: streamItems().slice(0, 1), index: 0, status: { kind: "fixed" } }, {
      onUndo: () => {
        undone += 1;
      },
    });
    const line = box.queryAll(".gs-status");
    expect(line).toHaveLength(1);
    expect(line[0].getAttribute("role")).toBe("status");
    expect(line[0].textContent).toContain("Fixed");
    const undo = textOf(box.queryAll("button"), "Undo") as El;
    expect(undo.getAttribute("aria-label")).toBe("Undo the fix");
    undo.fire("click");
    expect(undone).toBe(1);
  });

  it("draws a dismissed status with Undo dismiss", () => {
    const box = root();
    drawWindow(box, { items: streamItems().slice(0, 1), index: 0, status: { kind: "dismissed" } }, {
      onUndo: () => undefined,
    });
    expect(box.queryAll(".gs-status")[0].textContent).toContain("Dismissed");
    const undo = textOf(box.queryAll("button"), "Undo") as El;
    expect(undo.getAttribute("aria-label")).toBe("Undo dismiss");
  });

  it("reads Fixed 3 for a counted fix", () => {
    const box = root();
    drawWindow(box, { items: streamItems().slice(0, 1), index: 0, status: { kind: "fixed", count: 3 } });
    expect(box.queryAll(".gs-status")[0].textContent).toContain("Fixed 3");
  });

  it("shows no Undo button without an onUndo handler", () => {
    const box = root();
    drawWindow(box, { items: streamItems().slice(0, 1), index: 0, status: { kind: "fixed" } });
    expect(textOf(box.queryAll("button"), "Undo")).toBeUndefined();
  });

  it("renders the status line directly", () => {
    const line = renderStatusLine({ kind: "fixed" });
    expect(line.childElementCount).toBeGreaterThan(0);
    expect(line.textContent).toContain("Fixed");
  });
});

describe("suggestion window empty state", () => {
  it("says all good with no items", () => {
    const box = root();
    drawWindow(box, { items: [], index: 0 });
    expect(box.textContent).toContain("All good");
    expect(box.textContent).toContain("No suggestions in this text.");
  });

  it("says why the text was not checked and never that all is good", () => {
    const box = root();
    drawWindow(box, { items: [], index: 0, notChecked: "gloss could not reach its server." });
    expect(box.textContent).toContain("gloss could not reach its server.");
    expect(box.textContent).not.toContain("All good");
    expect(box.textContent).not.toContain("No suggestions in this text.");
  });

  it("says in one quiet line that a sentence stayed out of AI", () => {
    const line = "Not sent to AI: looks like it has a key or card number.";
    const times = (box: { textContent: string | null }) => (box.textContent ?? "").split(line).length - 1;
    const box = root();
    drawWindow(box, { items: [], index: 0, heldBack: true });
    expect(times(box)).toBe(1);
    expect(box.textContent).not.toContain("All good");
    const item = { id: "a", original: "go", replacement: "goes", reason: "Verb form.", kind: "correction" as const };
    for (const view of ["one", "list"] as const) {
      drawWindow(box, { items: [item], index: 0, view, heldBack: true });
      expect(times(box)).toBe(1);
      expect(box.textContent).toContain("Accept");
    }
    // One message at a time: a problem already explains the window.
    drawWindow(box, { items: [], index: 0, heldBack: true, notChecked: "gloss could not reach its server." });
    expect(times(box)).toBe(0);
  });

  it("offers Check with AI for a large text that waits, and never says that all is good", () => {
    const box = root();
    let asked = 0;
    const buttons = () => box.queryAll("button").filter((button) => button.textContent === "Check with AI");
    const handlers = { onCheckAi: () => { asked += 1; } };
    drawWindow(box, { items: [], index: 0, aiWaits: true }, handlers);
    expect(buttons()).toHaveLength(1);
    expect(box.textContent).not.toContain("All good");
    buttons()[0].fire("click");
    expect(asked).toBe(1);
    const item = { id: "a", original: "go", replacement: "goes", reason: "Verb form.", kind: "correction" as const };
    for (const view of ["one", "list"] as const) {
      drawWindow(box, { items: [item], index: 0, view, aiWaits: true }, handlers);
      expect(buttons()).toHaveLength(1);
    }
    // A problem has its own action.
    drawWindow(box, { items: [], index: 0, aiWaits: true, notChecked: "gloss could not reach its server." }, handlers);
    expect(buttons()).toHaveLength(0);
    drawWindow(box, { items: [], index: 0, aiWaits: true, checking: true }, handlers);
    expect(buttons()).toHaveLength(0);
  });

  it("says that AI still works on the text beside the fix of this device", () => {
    for (const view of ["one", "list"] as const) {
      const box = root();
      drawWindow(box, { items: streamItems().slice(0, 2), index: 0, view, checking: true });
      expect(box.queryAll(".gs-checking-more").map((line) => line.textContent)).toEqual(["Checking\u2026"]);
      expect((box.queryAll(".gs-accept")[0] as unknown as HTMLButtonElement).disabled).toBe(false);
      drawWindow(box, { items: streamItems().slice(0, 2), index: 0, view });
      expect(box.queryAll(".gs-checking-more")).toHaveLength(0);
    }
  });

  it("says checking instead of all good while text is checked", () => {
    const box = root();
    drawWindow(box, { items: [], index: 0, checking: true });
    expect(box.textContent).toContain("Checking your text…");
    expect(box.textContent).not.toContain("All good");
  });
});

describe("shared suggestion card", () => {
  it("draws a correction as a green accept button with a hint", () => {
    let accepted = 0;
    const box = root();
    drawCard(
      box,
      { original: "hte", replacement: "the", source: "local" },
      {
        accept: () => {
          accepted += 1;
        },
      },
    );
    const block = box.queryAll(".gs-fix");
    expect(block).toHaveLength(1);
    expect(block[0].tagName).toBe("BUTTON");
    expect(block[0].getAttribute("aria-label")?.startsWith("Accept:")).toBe(true);
    const hint = box.queryAll(".gs-hint");
    expect(hint).toHaveLength(1);
    expect(hint[0].textContent).toBe(ACCEPT_HINT);
    expect(ACCEPT_HINT).toBe("Click to accept");

    const press = block[0].fire("mousedown");
    expect(press.defaultPrevented).toBe(true);
    block[0].fire("click");
    expect(accepted).toBe(1);
  });

  it("calls Dismiss and See more from the card links", () => {
    const seen: string[] = [];
    const box = root();
    drawCard(
      box,
      { original: "hte", replacement: "the", source: "local" },
      {
        accept: () => undefined,
        dismiss: () => seen.push("dismiss"),
        seeMore: () => seen.push("more"),
      },
    );
    const links = box.queryAll(".gs-link");
    expect(links.map((link) => link.textContent)).toEqual(["Dismiss", "See more"]);
    links[0].fire("click");
    links[1].fire("click");
    expect(seen).toEqual(["dismiss", "more"]);
  });

  it("draws a sentence group with struck and inserted words", () => {
    const box = root();
    drawCard(box, {
      source: "ai",
      category: "correction",
      original: "She go home.",
      sentenceGroup: true,
      sentenceCorrected: "She went home.",
      sentenceParts: [
        { kind: "same", text: "She " },
        { kind: "removed", text: "go" },
        { kind: "inserted", text: "went" },
        { kind: "same", text: " home." },
      ],
    });
    const block = box.queryAll(".gs-fix")[0];
    expect(block.queryAll("del")).toHaveLength(1);
    expect(block.queryAll("ins")).toHaveLength(1);
    expect(box.queryAll(".gs-cat-text")[0].textContent).toBe("Correct the sentence");
  });

  it("shows the true change when a sentence item carries no parts", () => {
    const box = root();
    drawCard(box, {
      source: "local",
      category: "error",
      original: "go",
      replacement: "went",
      sentenceGroup: { start: 0, end: 25 },
    });
    const block = box.queryAll(".gs-fix")[0];
    expect(block.queryAll("del").map((node) => node.textContent)).toEqual(["go"]);
    expect(block.queryAll("ins").map((node) => node.textContent)).toEqual(["went"]);
  });

  it("derives the sentence change from the two texts when parts are missing", () => {
    const box = root();
    drawCard(box, {
      source: "ai",
      category: "correction",
      original: "She go home.",
      sentenceGroup: true,
      sentenceOriginal: "She go home.",
      sentenceCorrected: "She went home.",
    });
    const block = box.queryAll(".gs-fix")[0];
    expect(block.queryAll("del").map((node) => node.textContent)).toEqual(["go"]);
    expect(block.queryAll("ins").map((node) => node.textContent)).toEqual(["went"]);
    expect(block.textContent).toContain("She ");
  });

  it("keeps a fix with a replacement visible but disabled while checking", () => {
    let accepted = 0;
    const box = root();
    drawCard(
      box,
      { original: "hte", replacement: "the", source: "local", checking: true },
      {
        accept: () => {
          accepted += 1;
        },
      },
    );
    const block = box.queryAll(".gs-fix")[0];
    expect(block.disabled).toBe(true);
    expect(block.getAttribute("aria-disabled")).toBe("true");
    expect(box.queryAll(".gs-hint")).toHaveLength(0);
    block.fire("click");
    expect(accepted).toBe(0);
  });

  it("shows the checking sentence skeleton with no button or links", () => {
    const box = root();
    drawCard(box, { checking: true });
    expect(box.textContent).toContain(CHECKING_SENTENCE);
    expect(CHECKING_SENTENCE).toBe("Checking this sentence…");
    const skeletons = box.queryAll(".gs-skel");
    expect(skeletons).toHaveLength(2);
    expect(skeletons.every((bar) => bar.tagName === "DIV")).toBe(true);
    expect(box.queryAll("button")).toHaveLength(0);
    expect(box.queryAll(".gs-link")).toHaveLength(0);
  });

  it("draws a word to learn as plain text with learning links", () => {
    const box = root();
    drawCard(
      box,
      { origin: "learning", original: "serendipity", replacement: "serendipity" },
      { accept: () => undefined, dismiss: () => undefined, openWords: () => undefined },
    );
    const block = box.queryAll(".gs-fix")[0];
    expect(block.tagName).toBe("DIV");
    const links = box.queryAll(".gs-link");
    expect(links.map((link) => link.textContent)).toEqual(["Not now", "Open in My words"]);
    expect(box.queryAll(".gs-cat-text")[0].textContent).toBe("Learning · A word you are learning");
  });

  it("shows an AI rewrite as struck and bold phrases with the original spacing", () => {
    const original = "moved to a later time because of the fact that the manager was not able to come";
    const replacement = "postponed because the manager couldn't come";
    const parts = rewriteParts(original, replacement);
    // Reading the plain and bold parts gives the new text; plain and struck parts give the old one.
    const read = (skip: string) => parts.filter((part) => part.kind !== skip).map((part) => part.text).join("");
    expect(read("removed")).toBe(replacement);
    expect(read("inserted")).toBe(original);
    expect(parts.every((part) => part.kind === "same" || part.text === part.text.trim())).toBe(true);
    const box = root();
    drawCard(box, { source: "ai", category: "style", original, replacement }, { accept: () => undefined });
    expect(box.queryAll(".gs-cat-text")[0].textContent).toBe("AI · Improve the wording");
    const block = box.queryAll(".gs-fix")[0];
    expect(block.queryAll("del").map((node) => node.textContent))
      .toEqual(["moved to a later time because of the fact that", "was not able to"]);
    expect(block.queryAll("ins").map((node) => node.textContent)).toEqual(["postponed because", "couldn't"]);
    expect(block.textContent).not.toContain("…");
  });

  it("reads an AI rewrite as whole phrases: repeated words stay with their neighbours", () => {
    // The approved frame: "the manager" stays plain; "because" joins the
    // changed phrase instead of standing alone between two strikes.
    expect(rewriteParts(
      "moved to a later time because of the fact that the manager was not able to come",
      "postponed because the manager couldn't come",
    )).toEqual([
      { kind: "removed", text: "moved to a later time because of the fact that" },
      { kind: "inserted", text: "postponed because" },
      { kind: "same", text: " the manager " },
      { kind: "removed", text: "was not able to" },
      { kind: "inserted", text: "couldn't" },
      { kind: "same", text: " come" },
    ]);
    // Two unchanged words in a row stay plain.
    expect(rewriteParts("we should of left", "we should have left")).toEqual([
      { kind: "same", text: "we should " },
      { kind: "removed", text: "of" },
      { kind: "inserted", text: "have" },
      { kind: "same", text: " left" },
    ]);
  });

  it("preserves extra spaces and punctuation on both sides of an AI rewrite", () => {
    const original = "  The sky is  interesting. ";
    const replacement = "A story was fascinating!  ";
    const parts = rewriteParts(original, replacement);
    expect(parts.filter((part) => part.kind !== "inserted").map((part) => part.text).join("")).toBe(original);
    expect(parts.filter((part) => part.kind !== "removed").map((part) => part.text).join("")).toBe(replacement);
  });

  it("shows an AI suggestion inside its sentence, cutting a long side at a word", () => {
    const box = root();
    drawCard(box, {
      source: "ai", category: "style",
      original: "moved to a later time because of the fact that the manager was not able to come",
      replacement: "postponed because the manager couldn't come",
      contextBefore: "The meeting was ", contextAfter: ".",
    }, { accept: () => undefined });
    const block = box.queryAll(".gs-fix")[0];
    expect(block.textContent.startsWith("The meeting was ")).toBe(true);
    expect(block.textContent.endsWith(" come.")).toBe(true);
    // With its sentence around it the block is as wide as a sentence fix.
    expect(block.getAttribute("class")).toBe("gs-fix");

    const long = root();
    const before = `${"word ".repeat(30)}and then `;
    drawCard(long, {
      source: "ai", category: "style", original: "big", replacement: "large",
      contextBefore: before, contextAfter: " dog ran home.",
    }, { accept: () => undefined });
    const text = long.queryAll(".gs-fix")[0].textContent;
    expect(text.startsWith("…word ")).toBe(true);
    expect(text.length).toBeLessThan(before.length);
    expect(text.endsWith("big large dog ran home.")).toBe(true);

    // Corrections never take context: their own block stays as it was.
    const local = root();
    drawCard(local, { source: "local", original: "teh", replacement: "the", contextBefore: "I saw ", contextAfter: " cat." },
      { accept: () => undefined });
    expect(local.queryAll(".gs-fix")[0].textContent).toBe("teh the");
  });

  it("never shortens the words the green block writes", () => {
    const replacement = "a much longer replacement phrase that runs past forty characters";
    const box = root();
    drawCard(box, { source: "local", original: "x", replacement }, { accept: () => undefined });
    expect(box.queryAll("ins")[0].textContent).toBe(replacement);
  });
});

describe("shared badge face", () => {
  it("shows a count ring for open suggestions", () => {
    const widget = new El("button");
    widget.setAttribute("class", "widget");
    renderBadgeFace(widget as unknown as Element, { mistakes: 3, checking: false });
    expect(widget.classNames()).toEqual(expect.arrayContaining(["widget", "gs-badge", "is-count"]));
    const numbers = widget.queryAll(".gs-badge-num");
    expect(numbers).toHaveLength(1);
    expect(numbers[0].textContent).toBe("3");
  });

  it("shows a calm ring with the brand glyph at zero", () => {
    const widget = new El("button");
    renderBadgeFace(widget as unknown as Element, { mistakes: 0, checking: false });
    expect(widget.classNames()).toContain("is-calm");
    const marks = widget.queryAll(".gs-badge-mark");
    expect(marks).toHaveLength(1);
    expect(marks[0].tagName).toBe("SVG");
  });

  it("stays teal with a small dot when only suggestions wait; the red number is for mistakes", () => {
    const widget = new El("button");
    renderBadgeFace(widget as unknown as Element, { mistakes: 0, hints: 2, checking: false });
    expect(widget.classNames()).toContain("is-calm");
    expect(widget.queryAll(".gs-badge-hint")).toHaveLength(1);
    expect(widget.queryAll(".gs-badge-num")).toHaveLength(0);
    renderBadgeFace(widget as unknown as Element, { mistakes: 4, hints: 1, checking: false });
    expect(widget.queryAll(".gs-badge-num").map((node) => node.textContent)).toEqual(["4"]);
    expect(widget.queryAll(".gs-badge-hint")).toHaveLength(0);
  });

  it("shows an arc and the glyph while checking at zero", () => {
    const widget = new El("button");
    renderBadgeFace(widget as unknown as Element, { mistakes: 0, checking: true });
    expect(widget.classNames()).toContain("is-checking");
    expect(widget.queryAll(".gs-badge-arc")).toHaveLength(1);
    expect(widget.queryAll(".gs-badge-mark")).toHaveLength(1);
  });

  it("shows an arc and the number while checking with open suggestions", () => {
    const widget = new El("button");
    renderBadgeFace(widget as unknown as Element, { mistakes: 2, checking: true });
    expect(widget.classNames()).toContain("is-checking");
    expect(widget.queryAll(".gs-badge-arc")).toHaveLength(1);
    expect(widget.queryAll(".gs-badge-num")[0].textContent).toBe("2");
  });

  it("maps face states and keeps host classes", () => {
    expect(badgeFaceClass({ mistakes: 3, checking: false })).toBe("is-count");
    expect(badgeFaceClass({ mistakes: 0, checking: false })).toBe("is-calm");
    expect(badgeFaceClass({ mistakes: 0, checking: true })).toBe("is-checking");
    const widget = new El("button");
    widget.setAttribute("class", "widget extra");
    renderBadgeFace(widget as unknown as Element, { mistakes: 5, checking: false });
    expect(widget.classNames()).toEqual(expect.arrayContaining(["widget", "extra"]));
  });
});
