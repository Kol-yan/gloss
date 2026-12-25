import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

type Listener = (event?: { preventDefault?: () => void }) => unknown;

// The content UI only needs a tiny document for the toast: elements with
// children, text, a style object and a shadow root.
class UiElement {
  tagName: string;
  textContent = "";
  className = "";
  value = "";
  disabled = false;
  children: UiElement[] = [];
  listeners = new Map<string, Listener>();
  attributes = new Map<string, string>();
  style = { removeProperty() {}, setProperty() {} };
  shadowRoot: UiElement | null = null;
  parent: UiElement | null = null;
  connected = false;

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get childElementCount(): number {
    return this.children.length;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, listener);
  }

  append(...nodes: UiElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      node.connected = true;
      this.children.push(node);
    }
  }

  appendChild(node: UiElement): void {
    this.append(node);
  }

  replaceWith(node: UiElement): void {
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

  contains(node: UiElement | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  matches(): boolean {
    return false;
  }

  focus(): void {}

  attachShadow(): UiElement {
    this.shadowRoot = new UiElement("shadow-root");
    return this.shadowRoot;
  }
}

function loadUi() {
  const documentElement = new UiElement("html");
  const document = {
    documentElement,
    createElement: (tag: string) => new UiElement(tag),
  };
  const realm: Record<string, unknown> = {
    document,
    window: { innerHeight: 800, innerWidth: 1200 },
    setTimeout: () => 0,
    clearTimeout: () => undefined,
  };
  runInNewContext(readFileSync("extension/content/ui.js", "utf8"), realm);
  const ui = realm.glossUi as {
    showToast(data: Record<string, unknown>, handlers: Record<string, unknown>): void;
  };
  const nodes = (): UiElement[] => {
    const all: UiElement[] = [];
    const walk = (node: UiElement) => {
      all.push(node);
      if (node.shadowRoot) walk(node.shadowRoot);
      for (const child of node.children) walk(child);
    };
    walk(documentElement);
    return all;
  };
  return { ui, nodes };
}

const byClass = (nodes: UiElement[], className: string) =>
  nodes.find((node) => node.className.split(/\s+/u).includes(className));
const byTag = (nodes: UiElement[], tag: string) =>
  nodes.find((node) => node.tagName === tag.toUpperCase());

async function saveMeaning(ui: ReturnType<typeof loadUi>["ui"], nodes: () => UiElement[], meaning: string) {
  const add = nodes().find((node) => node.tagName === "BUTTON" && node.textContent === "Add a meaning");
  expect(add).toBeDefined();
  add?.listeners.get("click")?.();

  const form = byTag(nodes(), "form");
  expect(form).toBeDefined();
  const input = byTag(form?.children ?? [], "input");
  expect(input).toBeDefined();
  if (input) input.value = `  ${meaning}  `;

  await form?.listeners.get("submit")?.({ preventDefault() {} });
  return byClass(nodes(), "msg");
}

function showMeaningToast(saveMeaningHandler: (word: string, meaning: string) => Promise<boolean>) {
  const harness = loadUi();
  harness.ui.showToast(
    { tone: "success", text: "Added “serendipity” to My words.", word: "serendipity", canAddMeaning: true },
    { open() {}, saveMeaning: saveMeaningHandler },
  );
  return harness;
}

describe("Add a meaning save feedback", () => {
  it("shows the success line only after the save succeeded", async () => {
    const saved: Array<[string, string]> = [];
    const harness = showMeaningToast(async (word, meaning) => {
      saved.push([word, meaning]);
      return true;
    });

    const message = await saveMeaning(harness.ui, harness.nodes, "A lucky discovery");

    expect(saved).toEqual([["serendipity", "A lucky discovery"]]);
    expect(message?.textContent).toBe("Meaning saved.");
    expect(byClass(harness.nodes(), "toast")?.className).toBe("panel toast success");
    expect(byClass(harness.nodes(), "toast")?.attributes.get("role")).toBe("status");
  });

  it("does not claim the meaning was saved when saving failed", async () => {
    const harness = showMeaningToast(async () => false);

    const message = await saveMeaning(harness.ui, harness.nodes, "A lucky discovery");

    expect(message?.textContent).not.toBe("Meaning saved.");
    expect(message?.textContent).toBe("Could not save the meaning. Please try again.");
    expect(byClass(harness.nodes(), "toast")?.className).toBe("panel toast error");
    expect(byClass(harness.nodes(), "toast")?.attributes.get("role")).toBe("alert");
  });

  it("waits for the save result before showing the success line", async () => {
    let finish: (saved: boolean) => void = () => undefined;
    const harness = showMeaningToast(() => new Promise<boolean>((resolve) => { finish = resolve; }));

    const add = harness.nodes().find((node) => node.tagName === "BUTTON" && node.textContent === "Add a meaning");
    expect(add).toBeDefined();
    add?.listeners.get("click")?.();

    const form = byTag(harness.nodes(), "form");
    const input = byTag(form?.children ?? [], "input");
    expect(input).toBeDefined();
    if (input) input.value = "A lucky discovery";

    const pending = form?.listeners.get("submit")?.({ preventDefault() {} });
    expect(byClass(harness.nodes(), "msg")?.textContent).not.toBe("Meaning saved.");

    finish(true);
    await pending;
    expect(byClass(harness.nodes(), "msg")?.textContent).toBe("Meaning saved.");
  });
});
