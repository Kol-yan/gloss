import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderCardLine } from "@/shared/suggestions/ui/card";
import { renderSuggestionCard } from "@/shared/suggestions/ui/suggestion-card";
import { renderSuggestionWindow, type WindowItem } from "@/shared/suggestions/ui/suggestion-window";
import { diffSentenceWords } from "@/shared/suggestions/sentence-groups";

type TestNode = TestElement | string;

class TestElement {
  readonly tagName: string;
  readonly children: TestNode[] = [];
  readonly attributes = new Map<string, string>();
  text = "";
  disabled = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get childElementCount(): number {
    return this.children.filter((child) => child instanceof TestElement).length;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => typeof child === "string" ? child : child.textContent).join("");
  }

  set textContent(value: string) {
    this.text = String(value);
    this.children.length = 0;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(): void {}

  append(...nodes: TestNode[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: TestNode[]): void {
    this.text = "";
    this.children.splice(0, this.children.length, ...nodes);
  }
}

type DiffCase = {
  name: string;
  original: string;
  corrected: string;
  removed: string[];
  inserted: string[];
};

const cases: DiffCase[] = [
  {
    name: "adds final punctuation without replacing the preceding word",
    original: "Very interesting",
    corrected: "Very interesting.",
    removed: [],
    inserted: ["."],
  },
  {
    name: "changes punctuation without inserting a gap before it",
    original: "Very interesting.",
    corrected: "Very interesting!",
    removed: ["."],
    inserted: ["!"],
  },
  {
    name: "shows replaced words as whole words",
    original: "I found the answer",
    corrected: "I found an answer",
    removed: ["the"],
    inserted: ["an"],
  },
  {
    name: "keeps unchanged sentence punctuation outside a rewrite",
    original: "The sky is interesting.",
    corrected: "A story was fascinating.",
    removed: ["The sky is interesting"],
    inserted: ["A story was fascinating"],
  },
  {
    name: "preserves punctuation after a changed final word",
    original: "The final word is wrong.",
    corrected: "The final word is right.",
    removed: ["wrong"],
    inserted: ["right"],
  },
];

function renderedChanges(root: TestElement, className: string): { removed: string[]; inserted: string[] } {
  const find = (node: TestElement): TestElement | undefined => {
    if ((node.getAttribute("class") ?? "").split(/\s+/u).includes(className)) return node;
    for (const child of node.children) {
      if (child instanceof TestElement) {
        const match = find(child);
        if (match) return match;
      }
    }
    return undefined;
  };
  const target = find(root);
  if (!target) throw new Error(`Missing rendered element .${className}`);

  const changed = { removed: [] as string[], inserted: [] as string[] };
  const collect = (node: TestElement): void => {
    if (node.tagName === "DEL") changed.removed.push(node.textContent);
    else if (node.tagName === "INS") changed.inserted.push(node.textContent);
    else if ((node.getAttribute("class") ?? "").split(/\s+/u).includes("sl-to")) changed.inserted.push(node.textContent);
    else for (const child of node.children) if (child instanceof TestElement) collect(child);
  };
  collect(target);
  return changed;
}

const originalDocument = globalThis.document;

beforeEach(() => {
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: (tag: string) => new TestElement(tag),
      createElementNS: (_namespace: string, tag: string) => new TestElement(tag),
      createTextNode: (value: string) => value,
    },
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
});

describe("sentence diff projection", () => {
  it.each(cases)("$name in the suggestion card and panel row", ({ original, corrected, removed, inserted }) => {
    const parts = diffSentenceWords(original, corrected);
    expect(parts.filter((part) => part.kind === "removed").map((part) => part.text)).toEqual(removed);
    expect(parts.filter((part) => part.kind === "inserted").map((part) => part.text)).toEqual(inserted);

    const suggestion = {
      source: "ai",
      category: "correction",
      original,
      replacement: corrected,
      sentenceGroup: true,
      sentenceOriginal: original,
      sentenceCorrected: corrected,
      sentenceParts: parts,
    };

    const card = new TestElement("section");
    renderSuggestionCard(card as unknown as Element, suggestion);
    expect(renderedChanges(card, "gs-fix")).toEqual({ removed, inserted });
    if (original === "Very interesting.") expect(card.textContent).toContain("Very interesting.!");

    const panelRow = renderCardLine(suggestion) as unknown as TestElement;
    expect(renderedChanges(panelRow, "sl-sentfix")).toEqual({ removed, inserted });
    if (original === "Very interesting.") expect(panelRow.textContent).toContain("Very interesting.!");
  });

  it("shows a punctuation-only AI fragment in the suggestion card and panel row", () => {
    const suggestion = {
      source: "ai",
      category: "correction",
      original: "interesting",
      replacement: "interesting.",
      contextBefore: "Very ",
    };

    const card = new TestElement("section");
    renderSuggestionCard(card as unknown as Element, suggestion);
    expect(renderedChanges(card, "gs-fix")).toEqual({ removed: [], inserted: ["."] });

    const panelRow = renderCardLine(suggestion) as unknown as TestElement;
    expect(renderedChanges(panelRow, "sl-main")).toEqual({ removed: [], inserted: ["."] });
  });

  it("shows whitespace-only corrections in the card and expanded suggestion window", () => {
    const original = "Hello  world.";
    const corrected = "Hello world.";
    const parts = diffSentenceWords(original, corrected);
    expect.soft(parts.filter((part) => part.kind === "removed").map((part) => part.text)).toEqual(["  "]);
    expect.soft(parts.filter((part) => part.kind === "inserted").map((part) => part.text)).toEqual([" "]);

    const suggestion = {
      id: "whitespace-change",
      source: "ai",
      category: "correction",
      sentenceGroup: true,
      original,
      replacement: corrected,
      sentenceOriginal: original,
      sentenceCorrected: corrected,
      sentenceParts: parts,
    };
    const card = new TestElement("section");
    renderSuggestionCard(card as unknown as Element, suggestion);
    expect.soft(renderedChanges(card, "gs-fix")).toEqual({ removed: ["spaces"], inserted: ["space"] });
    expect.soft(card.textContent).toContain("Hello spaces space world.");

    const window = new TestElement("section");
    renderSuggestionWindow(window as unknown as Element, {
      items: [{ ...suggestion, id: suggestion.id } as unknown as WindowItem],
      index: 0,
      view: "list",
    });
    expect.soft(renderedChanges(window, "gs-fix")).toEqual({ removed: ["spaces"], inserted: ["space"] });
    expect.soft(window.textContent).toContain("Hello spaces space world.");
  });

  it("separates a replaced word from punctuation changes in both sentence views", () => {
    const original = "Very interesting.";
    const corrected = "Very compelling!";
    const parts = diffSentenceWords(original, corrected);
    expect.soft(parts.filter((part) => part.kind === "removed").map((part) => part.text)).toEqual(["interesting."]);
    expect.soft(parts.filter((part) => part.kind === "inserted").map((part) => part.text)).toEqual(["compelling!"]);

    const suggestion = {
      id: "word-and-punctuation-change",
      source: "ai",
      category: "correction",
      sentenceGroup: true,
      original,
      replacement: corrected,
      sentenceOriginal: original,
      sentenceCorrected: corrected,
      sentenceParts: parts,
    };
    const card = new TestElement("section");
    renderSuggestionCard(card as unknown as Element, suggestion);
    expect.soft(renderedChanges(card, "gs-fix")).toEqual({ removed: ["interesting."], inserted: ["compelling!"] });
    expect.soft(card.textContent).toContain("Very interesting. compelling!");

    const window = new TestElement("section");
    renderSuggestionWindow(window as unknown as Element, {
      items: [{ ...suggestion, id: suggestion.id } as unknown as WindowItem],
      index: 0,
      view: "list",
    });
    expect.soft(renderedChanges(window, "gs-fix")).toEqual({ removed: ["interesting."], inserted: ["compelling!"] });
    expect.soft(window.textContent).toContain("Very interesting. compelling!");
  });
});
