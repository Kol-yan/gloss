import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderSentenceLine } from "@/shared/suggestions/ui/card";
import { renderCompact } from "@/shared/suggestions/ui/compact";

// Minimal DOM shim, the same shape tests/shared-suggestions-ui.test.ts uses:
// elements with children, text, classes, a disabled flag and listeners.

class El {
  tagName: string;
  children: Array<El | string> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, () => void>();
  text = "";
  classParts: string[] = [];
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

  classNames(): string[] {
    return [...this.classParts, ...(this.attributes.get("class") ?? "").split(" ").filter(Boolean)];
  }

  get classList(): { add(name: string): void; contains(name: string): boolean } {
    return {
      add: (name: string) => {
        if (!this.classParts.includes(name)) this.classParts.push(name);
      },
      contains: (name: string) => this.classNames().includes(name),
    };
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

const doc = {
  createElement: (tag: string) => new El(tag),
  createElementNS: (_ns: string, tag: string) => new El(tag),
  createTextNode: (text: string) => text,
};
(globalThis as Record<string, unknown>).document = doc;

type MacCardHandlers = NonNullable<Parameters<typeof renderSentenceLine>[1]> & { outlinedDismiss?: boolean };
type MacCompactHandlers = NonNullable<Parameters<typeof renderCompact>[2]> & { outlinedDismiss?: boolean };

const sentence = {
  sentenceCorrected: "She went to work yesterday.",
  sentenceParts: [
    { kind: "same", text: "She " },
    { kind: "removed", text: "go" },
    { kind: "inserted", text: "went" },
    { kind: "same", text: " to work yesterday." },
  ],
};

describe("the card waits for the model before it applies", () => {
  it("keeps the whole-sentence control natively disabled while the sentence is checking", () => {
    const applied: string[] = [];
    const line = renderSentenceLine(
      { ...sentence, checking: true },
      { apply: () => applied.push("sentence") },
    ) as unknown as El;
    const fix = line.queryAll(".sl-sentfix")[0] as El;
    expect(fix).toBeDefined();
    // A native disabled control cannot be clicked or reached with the
    // keyboard, so no local fix can slip in before the model answers.
    expect(fix.disabled).toBe(true);
    expect(fix.getAttribute("aria-disabled")).toBe("true");
    fix.listeners.get("click")?.();
    expect(applied).toEqual([]);
    // The honest status still says the model is working.
    const status = line.queryAll(".sl-checking");
    expect(status.length).toBe(1);
    expect(status[0].textContent).toBe("Checking…");
    expect(status[0].getAttribute("role")).toBe("status");
  });

  it("applies the whole sentence once the model answer is ready", () => {
    const applied: string[] = [];
    const line = renderSentenceLine(
      { ...sentence, checking: false },
      { apply: () => applied.push("sentence") },
    ) as unknown as El;
    const fix = line.queryAll(".sl-sentfix")[0] as El;
    expect(fix.disabled).toBe(false);
    fix.listeners.get("click")?.();
    expect(applied).toEqual(["sentence"]);
    expect(line.queryAll(".sl-checking").length).toBe(0);
  });

  it("keeps Dismiss usable and outlined for the Mac card while checking", () => {
    const seen: string[] = [];
    const line = renderSentenceLine(
      { ...sentence, checking: true },
      {
        apply: () => undefined,
        dismiss: () => seen.push("dismiss"),
        seeMore: () => seen.push("more"),
        outlinedDismiss: true,
      } as MacCardHandlers,
    ) as unknown as El;
    const dismiss = line.queryAll('[data-focus="dismiss"]')[0] as El;
    expect(dismiss).toBeDefined();
    // The host asks for the outlined pill; the shared text link stays the
    // neutral default for every other host, so the extension look is kept.
    expect(dismiss.classNames()).toContain("sl-dismiss-outline");
    expect(dismiss.classNames()).toContain("sl-dismiss-text");
    expect(dismiss.disabled).toBe(false);
    dismiss.listeners.get("click")?.();
    expect(seen).toEqual(["dismiss"]);
  });

  it("keeps the shared text-link Dismiss when the host does not ask for the outline", () => {
    const line = renderSentenceLine(
      { ...sentence, checking: false },
      { apply: () => undefined, dismiss: () => undefined },
    ) as unknown as El;
    const dismiss = line.queryAll('[data-focus="dismiss"]')[0] as El;
    expect(dismiss.classNames()).toContain("sl-dismiss-text");
    expect(dismiss.classNames()).not.toContain("sl-dismiss-outline");
  });
});

describe("the compact window waits for the model before it accepts", () => {
  function draw(items: Array<{ id: string; checking?: boolean }>, handlers: MacCompactHandlers) {
    const root = new El("div") as unknown as Element;
    renderCompact(root, { items, index: 0 }, handlers);
    return root as unknown as El;
  }

  function findButton(box: El, text: string): El {
    const node = box.queryAll("button").find((button) => button.textContent === text);
    expect(node).toBeDefined();
    return node as El;
  }

  it("disables Accept for a checking sentence and fires no callback", () => {
    const applied: string[] = [];
    const box = draw([{ id: "sentence-0", checking: true }], { onApply: (id) => applied.push(id) });
    const accept = findButton(box, "Accept");
    expect(accept.disabled).toBe(true);
    expect(accept.getAttribute("aria-disabled")).toBe("true");
    accept.listeners.get("click")?.();
    expect(applied).toEqual([]);
  });

  it("keeps Dismiss usable and outlined for the Mac compact window while checking", () => {
    const dismissed: string[] = [];
    const box = draw(
      [{ id: "sentence-0", checking: true }],
      { onDismiss: (id) => dismissed.push(id), outlinedDismiss: true },
    );
    const dismiss = findButton(box, "Dismiss");
    expect(dismiss.classNames()).toContain("sl-dismiss-outline");
    expect(dismiss.classNames()).toContain("lnk");
    expect(dismiss.disabled).toBe(false);
    dismiss.listeners.get("click")?.();
    expect(dismissed).toEqual(["sentence-0"]);
  });

  it("keeps the shared text-link Dismiss when the host does not ask for the outline", () => {
    const box = draw([{ id: "sentence-0", checking: false }], {});
    const dismiss = findButton(box, "Dismiss");
    expect(dismiss.classNames()).toContain("lnk");
    expect(dismiss.classNames()).not.toContain("sl-dismiss-outline");
  });

  it("accepts from the compact window once the model answer is ready", () => {
    const applied: string[] = [];
    const box = draw([{ id: "sentence-0", checking: false }], { onApply: (id) => applied.push(id) });
    const accept = findButton(box, "Accept");
    expect(accept.disabled).toBe(false);
    accept.listeners.get("click")?.();
    expect(applied).toEqual(["sentence-0"]);
  });
});

describe("the Mac-only Dismiss outline and disabled preview live in the desktop stylesheet", () => {
  it("styles the opted-in Dismiss outline in suggestions.css", () => {
    const css = readFileSync("desktop/src/suggestions.css", "utf8");
    expect(css).toContain(".sl-dismiss-outline");
    expect(css).toMatch(/\.sl-dismiss-text\.sl-dismiss-outline/);
  });

  it("keeps the checking sentence readable but clearly not clickable", () => {
    const css = readFileSync("desktop/src/suggestions.css", "utf8");
    expect(css).toContain(".sl-sentfix:disabled");
    expect(css).toContain("cursor: default");
    expect(css).toContain("opacity:");
  });
});
