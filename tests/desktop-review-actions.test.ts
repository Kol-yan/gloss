import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { renderCardLine, renderSentenceLine, type CardHandlers } from "@/shared/suggestions/ui/card";
import type { ListHandlers } from "@/shared/suggestions/ui/list";
import { renderCompact } from "@/shared/suggestions/ui/compact";
import { listSelectedFor, renderList } from "@/shared/suggestions/ui/list";

class El {
  tagName: string;
  children: Array<El | string> = [];
  attributes = new Map<string, string>();
  listeners = new Map<string, (...a: never[]) => void>();
  text = "";
  classParts: string[] = [];
  disabled = false;
  constructor(tag: string) { this.tagName = String(tag).toUpperCase(); }
  get childElementCount(): number { return this.children.filter((c) => c instanceof El).length; }
  get textContent(): string { return this.text + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join(""); }
  get classList(): { add(n: string): void } { return { add: (n: string) => { if (!this.classParts.includes(n)) this.classParts.push(n); } }; }
  set textContent(v: string) { this.text = String(v); this.children = []; }
  classNames(): string[] { return [...this.classParts, ...(this.attributes.get("class") ?? "").split(" ").filter(Boolean)]; }
  setAttribute(n: string, v: string): void { if (n === "class") this.classParts = String(v).split(" ").filter(Boolean); this.attributes.set(n, String(v)); }
  getAttribute(n: string): string | null { return this.attributes.get(n) ?? null; }
  addEventListener(t: string, l: () => void): void { this.listeners.set(t, l); }
  append(...n: Array<El | string>): void { this.children.push(...n); }
  replaceChildren(...n: Array<El | string>): void { this.children = [...n]; this.text = ""; }
  queryAll(sel: string): El[] {
    const found: El[] = [];
    const walk = (node: El): void => {
      for (const child of node.children) {
        if (typeof child === "string") continue;
        if (sel.startsWith(".") && child.classNames().includes(sel.slice(1))) found.push(child);
        else if (/^[a-z]+$/i.test(sel) && child.tagName === sel.toUpperCase()) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}
const doc = { createElement: (t: string) => new El(t), createElementNS: (_n: string, t: string) => new El(t), createTextNode: (t: string) => t };
(globalThis as Record<string, unknown>).document = doc;

const sentence = {
  sentenceCorrected: "She went to work yesterday.",
  sentenceOriginal: "She go to work yesterday.",
  sentenceParts: [
    { kind: "same", text: "She " },
    { kind: "removed", text: "go" },
    { kind: "inserted", text: "went" },
    { kind: "same", text: " to work yesterday." },
  ],
};

describe("the checking card reads the original sentence", () => {
  const desktop: CardHandlers = { apply: () => undefined, dismiss: () => undefined, explicitAccept: true, plainCheckingOriginal: true };

  it("renders plain original text with no del/ins and no replacement in labels", () => {
    const line = renderSentenceLine({ ...sentence, checking: true }, desktop) as unknown as El;
    expect(line.queryAll("del").length).toBe(0);
    expect(line.queryAll("ins").length).toBe(0);
    expect(line.textContent).toContain("She go to work yesterday.");
    expect(line.textContent).not.toContain("went");
    const html = line.queryAll("button").map((b) => `${b.getAttribute("aria-label") ?? ""} ${b.getAttribute("title") ?? ""}`).join(" | ");
    expect(html).not.toContain("went");
  });

  it("keeps a disabled Accept while checking and a non-button sentence body", () => {
    const applied: string[] = [];
    const line = renderSentenceLine(
      { ...sentence, checking: true },
      { ...desktop, apply: () => applied.push("x") },
    ) as unknown as El;
    const accept = line.queryAll("button").find((b) => (b.getAttribute("aria-label") ?? "").toLowerCase().includes("checking"));
    expect(accept).toBeDefined();
    expect(accept?.disabled).toBe(true);
    accept?.listeners.get("click")?.();
    expect(applied).toEqual([]);
    expect(line.queryAll(".sl-senttext").length).toBe(1);
    expect(line.queryAll(".sl-sentfix").length).toBe(0);
  });

  it("keeps the shared default checking row unchanged for other hosts", () => {
    const line = renderSentenceLine({ ...sentence, checking: true }, { apply: () => undefined }) as unknown as El;
    expect(line.queryAll(".sl-sentfix").length).toBe(1);
    expect(line.queryAll("del").length).toBe(1);
    expect(line.queryAll("ins").length).toBe(1);
  });
});

describe("explicit actions on every desktop surface", () => {
  it("ready card has an explicit Accept control plus quiet Dismiss and See more", () => {
    const seen: string[] = [];
    const line = renderSentenceLine(
      { ...sentence, checking: false },
      { apply: () => seen.push("apply"), dismiss: () => seen.push("dismiss"), seeMore: () => seen.push("more"), explicitAccept: true, plainCheckingOriginal: true },
    ) as unknown as El;
    const accept = line.queryAll("button").find((b) => (b.getAttribute("aria-label") ?? "").toLowerCase().startsWith("accept"));
    expect(accept).toBeDefined();
    expect(accept?.disabled).toBe(false);
    accept?.listeners.get("click")?.();
    expect(seen).toContain("apply");
    expect(line.queryAll(".sl-senttext").length).toBe(1);
    expect(line.queryAll(".sl-sentfix").length).toBe(0);
  });

  it("compact footer dispatches apply and dismiss for the shown row", () => {
    const applied: string[] = [];
    const dismissed: string[] = [];
    const root = new El("div") as unknown as Element;
    renderCompact(root, { items: [{ id: "s-0" }], index: 0 }, { onApply: (id) => applied.push(id), onDismiss: (id) => dismissed.push(id) });
    const box = root as unknown as El;
    const btns = box.queryAll("button");
    btns.find((b) => b.textContent === "Accept")?.listeners.get("click")?.();
    btns.find((b) => b.textContent === "Dismiss")?.listeners.get("click")?.();
    expect(applied).toEqual(["s-0"]);
    expect(dismissed).toEqual(["s-0"]);
  });

  it("full list selects a row, expands it and dismisses it", () => {
    const events: string[] = [];
    const root = new El("div") as unknown as Element;
    const rows = [{ id: "a", tab: "checks" }, { id: "b", tab: "checks" }];
    const render = (selected: string | null) => {
      renderList(root, { rows, tab: "checks" }, {
        selectedId: selected,
        onSelect: (id: string) => { events.push(`select:${id}`); render(id); },
        renderRow: (row: { id: string }, host: Element, selected?: boolean) => { (host as unknown as El).append(selected ? `header-${row.id}` : `excerpt-${row.id}`); },
        renderExpanded: (row: { id: string }, host: Element) => {
          const h = host as unknown as El;
          const acc = new El("button"); acc.textContent = "Accept"; acc.addEventListener("click", () => events.push(`accept:${row.id}`));
          const dis = new El("button"); dis.textContent = "Dismiss"; dis.addEventListener("click", () => events.push(`dismiss:${row.id}`));
          h.append(acc, dis);
        },
      } satisfies ListHandlers);
    };
    render(null);
    const box = root as unknown as El;
    const before = box.queryAll("button").map((b) => b.textContent);
    expect(before).not.toContain("Accept");
    (root as unknown as El).queryAll("button").find((b) => b.textContent.includes("excerpt-a"))?.listeners.get("click")?.();
    expect(events).toContain("select:a");
    const after = (root as unknown as El).queryAll("button").map((b) => b.textContent);
    expect(after).toContain("Accept");
    expect(after).toContain("Dismiss");
    expect(after).toContain("header-a");
    expect(after).not.toContain("excerpt-a");
    (root as unknown as El).queryAll("button").find((b) => b.textContent === "Dismiss")?.listeners.get("click")?.();
    expect(events).toContain("dismiss:a");
  });
});

describe("neutral disabled Accept styling lives in desktop CSS", () => {
  it("defines a hover-invariant gray disabled Accept with opacity 1", () => {
    const css = readFileSync("desktop/src/suggestions.css", "utf8");
    expect(css).toMatch(/\.caccept:disabled/);
    expect(css).toMatch(/\.caccept:disabled:hover/);
    expect(css).toMatch(/\.sl-accept:disabled/);
    expect(css).toContain("opacity: 1");
  });

  it("caps window height with scroll so actions stay reachable", () => {
    const css = readFileSync("desktop/src/suggestions.css", "utf8");
    expect(css).toMatch(/\.card-window\s*\{[^}]*max-height:\s*320px/);
    expect(css).toMatch(/\.compact\s*\{[^}]*max-height:\s*560px/);
  });
});

describe("collapsed excerpts and the selected row", () => {
  it("falls back to the nearest kept visible row after a dismiss", () => {
    const rows = [{ id: "a", tab: "checks" }, { id: "b", tab: "checks" }, { id: "c", tab: "checks" }];
    expect(listSelectedFor(rows, "b", 1)).toBe("b");
    const kept = rows.filter((row) => row.id !== "b");
    expect(listSelectedFor(kept, "b", 1)).toBe("c");
    expect(listSelectedFor([], "b", 1)).toBe(null);
  });

  it("keeps fragment fallbacks without a sentence group actionable", () => {
    const seen: string[] = [];
    const line = renderCardLine(
      { original: "go", replacement: "went" },
      { apply: () => seen.push("apply"), dismiss: () => seen.push("dismiss"), seeMore: () => seen.push("more"), explicitAccept: true },
    ) as unknown as El;
    const accept = line.queryAll("button").find((b) => b.textContent === "Accept");
    expect(accept).toBeDefined();
    accept?.listeners.get("click")?.();
    expect(seen).toContain("apply");
    expect(line.queryAll("button").some((b) => b.textContent === "Dismiss")).toBe(true);
  });
});

describe("compact rows without their own actions", () => {
  it("keeps category, rewrite note and meaning warning with no buttons", () => {
    const line = renderCardLine(
      { ...sentence, sentenceGroup: {}, checking: false, meaningChange: true, includesModelRewrite: true },
      { explicitAccept: true, plainCheckingOriginal: true },
    ) as unknown as El;
    expect(line.queryAll("button").length).toBe(0);
    expect(line.queryAll(".sl-cat").length).toBe(1);
    expect(line.queryAll(".sl-rewrite").length).toBe(1);
    expect(line.queryAll(".sl-warn").length).toBe(1);
    expect(line.queryAll("del").length).toBe(1);
    expect(line.queryAll("ins").length).toBe(1);
  });

  it("reads the original with a quiet status while checking and no buttons", () => {
    const line = renderCardLine(
      { ...sentence, sentenceGroup: {}, checking: true },
      { explicitAccept: true, plainCheckingOriginal: true },
    ) as unknown as El;
    expect(line.queryAll("button").length).toBe(0);
    expect(line.queryAll("del").length).toBe(0);
    expect(line.queryAll("ins").length).toBe(0);
    expect(line.textContent).toContain("She go to work yesterday.");
    expect(line.queryAll(".sl-checking").length).toBe(1);
  });
});


describe("fragment fallbacks wait for confirmation", () => {
  it("hides the unconfirmed fragment and keeps one usable Dismiss", () => {
    const seen: string[] = [];
    const line = renderCardLine(
      { original: "go", replacement: "goes", checking: true },
      { explicitAccept: true, plainCheckingOriginal: true, apply: () => seen.push("apply"), dismiss: () => seen.push("dismiss") },
    ) as unknown as El;
    expect(line.queryAll("del")).toHaveLength(0);
    expect(line.queryAll("ins")).toHaveLength(0);
    expect(line.textContent).not.toContain("goes");
    const buttons = line.queryAll("button");
    const accept = buttons.find((button) => button.textContent === "Accept");
    expect(accept?.disabled).toBe(true);
    accept?.listeners.get("click")?.();
    const dismiss = buttons.filter((button) => button.textContent === "Dismiss");
    expect(dismiss).toHaveLength(1);
    dismiss[0].listeners.get("click")?.();
    expect(seen).toEqual(["dismiss"]);
  });

  it("preserves an empty deletion span in the shared default without handlers", () => {
    const line = renderCardLine({ original: "extra", replacement: "" }) as unknown as El;
    expect(line.textContent).toBe("extra");
  });
});
