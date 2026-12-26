import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const MARKER = "gloss-extension-owned";
const CANDIDATE_SELECTOR = "input, textarea, [contenteditable]";

class FakeClassList {
  constructor(private readonly owner: FakeElement) {}
  private get names(): Set<string> {
    return new Set(this.owner.className.split(/\s+/).filter(Boolean));
  }
  add(name: string): void {
    if (this.names.has(name)) return;
    this.owner.className = [...new Set([...this.names, name])].join(" ");
    this.owner.classWrites += 1;
  }
  remove(name: string): void {
    if (!this.names.has(name)) return;
    this.owner.className = [...this.names].filter((entry) => entry !== name).join(" ");
    this.owner.classWrites += 1;
  }
  contains(name: string): boolean {
    return this.names.has(name);
  }
}

class FakeShadowRoot {
  readonly nodeType = 11;
  constructor(readonly host: FakeElement | null) {}
}

class FakeElement {
  readonly attributes: Record<string, string> = {};
  readonly classList = new FakeClassList(this);
  parentElement: FakeElement | null = null;
  isConnected = true;
  isContentEditable = false;
  hidden = false;
  readOnly = false;
  disabled = false;
  className = "";
  classWrites = 0;
  shadowRoot: FakeShadowRoot | null = null;

  constructor(readonly tagName: string) {}

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === "contenteditable") this.isContentEditable = value === "" || value.toLowerCase() === "true";
    if (name === "class") this.className = value;
  }

  children: FakeElement[] = [];

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    if (!this.children.includes(child)) this.children.push(child);
    return child;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const visit = (element: FakeElement): void => {
      for (const child of element.children) {
        if (child.matches(selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => this.matchesSimple(part.trim()));
  }

  private matchesSimple(selector: string): boolean {
    let rest = selector;
    // Strip :not(<simple>) parts, requiring the inner selector not to match.
    for (;;) {
      const open = rest.indexOf(":not(");
      if (open < 0) break;
      const close = rest.indexOf(")", open);
      if (close < 0) return false;
      if (this.matchesSimple(rest.slice(open + 5, close).trim())) return false;
      rest = rest.slice(0, open) + rest.slice(close + 1);
    }
    const tag = /^[a-zA-Z][\w-]*/.exec(rest)?.[0] ?? null;
    if (tag && this.tagName !== tag.toUpperCase()) return false;
    rest = rest.slice(tag?.length ?? 0);
    if (rest === "*") return true;
    while (rest.length > 0) {
      if (rest.startsWith(".")) {
        const name = /^\.([\w-]+)/.exec(rest)?.[1];
        if (!name || !this.classList.contains(name)) return false;
        rest = rest.slice(name.length + 1);
      } else if (rest.startsWith("[")) {
        const end = rest.indexOf("]");
        if (end < 0) return false;
        const inner = rest.slice(1, end).trim();
        const eq = inner.indexOf("=");
        if (eq < 0) {
          if (!Object.hasOwn(this.attributes, inner.trim().toLowerCase())) return false;
        } else {
          const name = inner.slice(0, eq).trim().toLowerCase();
          const value = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
          if ((this.attributes[name] ?? null) !== value) return false;
        }
        rest = rest.slice(end + 1);
      } else {
        return false;
      }
    }
    return true;
  }

  closest(selector: string): FakeElement | null {
    if (selector === '[data-gloss="off"]' && this.attributes["data-gloss"] === "off") return this;
    return this.parentElement?.closest(selector) ?? null;
  }

  getRootNode(): FakeShadowRoot | { host: null } {
    return this.shadowRoot ?? { host: null };
  }
}

class FakeInput extends FakeElement {
  constructor() { super("INPUT"); }
}

class FakeTextarea extends FakeElement {
  constructor() { super("TEXTAREA"); }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];
  options: Record<string, unknown> | null = null;
  observed = false;
  readonly targets = new Set<unknown>();

  constructor(private readonly callback: (records: unknown[]) => void) {
    FakeMutationObserver.instances.push(this);
  }

  observe(target: unknown, options: Record<string, unknown>): void {
    this.options = options;
    this.observed = true;
    this.targets.add(target);
  }

  disconnect(): void {
    this.observed = false;
    this.targets.clear();
  }

  trigger(records: unknown[]): void {
    this.callback(records);
  }
}

function createOwnershipHarness(options: { checksEnabled?: boolean; deferredRead?: boolean } = {}) {
  FakeMutationObserver.instances = [];
  const body = new FakeElement("BODY");
  const candidates: FakeElement[] = [];
  const documentListeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
  const documentStats = { querySelectorAllCalls: 0 };
  const document = {
    body,
    documentElement: new FakeElement("HTML"),
    getSelection: () => null,
    querySelectorAll(selector: string): FakeElement[] {
      documentStats.querySelectorAllCalls += 1;
      if (selector !== CANDIDATE_SELECTOR) return [];
      return candidates.filter((element) => element.tagName === "INPUT"
        || element.tagName === "TEXTAREA"
        || Object.hasOwn(element.attributes, "contenteditable"));
    },
    addEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      documentListeners.set(type, [...(documentListeners.get(type) ?? []), listener]);
    },
    removeEventListener(type: string, listener: (event: Record<string, unknown>) => void) {
      documentListeners.set(type, (documentListeners.get(type) ?? []).filter((entry) => entry !== listener));
    },
    fire(type: string, event: Record<string, unknown>) {
      for (const listener of documentListeners.get(type) ?? []) listener(event);
    },
  };

  const stored: { checksEnabled: boolean } = { checksEnabled: options.checksEnabled !== false };
  const changeListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
  let resolveRead: ((value: boolean) => void) | null = null;
  let markReadStarted: (() => void) | null = null;
  const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
  const storage = {
    local: {
      async get(defaults: Record<string, unknown>) {
        if (!options.deferredRead) return { ...defaults, ...stored };
        markReadStarted?.();
        return new Promise((resolve) => {
          resolveRead = (value: boolean) => resolve({ ...defaults, checksEnabled: value });
        });
      },
    },
    onChanged: {
      addListener(listener: (changes: Record<string, unknown>, area: string) => void) {
        changeListeners.push(listener);
      },
      removeListener(listener: (changes: Record<string, unknown>, area: string) => void) {
        const index = changeListeners.indexOf(listener);
        if (index >= 0) changeListeners.splice(index, 1);
      },
    },
  };
  const extension = { runtime: { id: "test-extension" }, storage };

  const context: Record<string, unknown> = {
    Element: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextarea,
    document,
    GlossExtensionApi: { api: extension },
    glossUi: { isOwnNode: () => false },
    MutationObserver: FakeMutationObserver,
  };
  for (const file of [
    "extension/content/field-policy.js",
    "extension/content/field-registry.js",
    "extension/content/adapters/plain.js",
    "extension/content/adapters/contenteditable.js",
    "extension/content/browser-ownership.js",
  ]) {
    runInNewContext(readFileSync(file, "utf8"), context);
  }
  const ownership = context.glossBrowserOwnership as {
    start(): Promise<void>;
    stop(): void;
    sync(): void;
    MARKER_CLASS: string;
  };

  return {
    ownership,
    document,
    documentStats,
    candidates,
    readStarted,
    resolveRead(value: boolean) {
      resolveRead?.(value);
    },
    changed(value: boolean) {
      stored.checksEnabled = value;
      for (const listener of changeListeners) {
        listener({ checksEnabled: { newValue: value } }, "local");
      }
    },
    siteChanged() {
      for (const listener of changeListeners) {
        listener({ checksOffSites: { newValue: ["docs.example"] } }, "local");
      }
    },
    orphan() {
      extension.runtime.id = "";
    },
    disconnectAll() {
      for (const observer of FakeMutationObserver.instances) observer.disconnect();
    },
    get observer() {
      return FakeMutationObserver.instances.at(-1) ?? null;
    },
  };
}

function addTextarea(candidates: FakeElement[], value = "I went home."): FakeTextarea {
  const input = new FakeTextarea();
  (input as unknown as { value: string }).value = value;
  candidates.push(input);
  return input;
}

describe("extension ownership marker", () => {
  it("marks eligible editable fields while the browser switch is on", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    const editable = new FakeElement("DIV");
    editable.setAttribute("contenteditable", "true");
    harness.candidates.push(editable);

    await harness.ownership.start();

    expect(harness.ownership.MARKER_CLASS).toBe(MARKER);
    expect(textarea.classList.contains(MARKER)).toBe(true);
    expect(editable.classList.contains(MARKER)).toBe(true);
  });

  it("keeps the marker on a site the person turned off or paused", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    await harness.ownership.start();

    // Site off/pause changes are handled by pageChecks; the ownership marker
    // only follows the browser-wide switch.
    harness.siteChanged();
    harness.document.fire("focusin", { composedPath: () => [textarea], target: textarea });
    expect(textarea.classList.contains(MARKER)).toBe(true);
    expect(harness.ownership.MARKER_CLASS).toBe(MARKER);
  });

  it("clears every marker when the browser switch is turned off", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);

    harness.changed(false);

    expect(textarea.classList.contains(MARKER)).toBe(false);
    expect(harness.observer?.observed).toBe(false);
  });

  it("marks a field added later and clears it when it becomes read-only or disabled", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    await harness.ownership.start();
    expect(harness.observer?.observed).toBe(true);

    const added = addTextarea(harness.candidates);
    harness.observer?.trigger([{ type: "childList", target: harness.document.body, addedNodes: [added], removedNodes: [] }]);
    expect(added.classList.contains(MARKER)).toBe(true);

    added.readOnly = true;
    added.setAttribute("readonly", "");
    harness.observer?.trigger([{ type: "attributes", target: added, attributeName: "readonly" }]);
    expect(added.classList.contains(MARKER)).toBe(false);

    added.readOnly = false;
    added.disabled = true;
    added.setAttribute("disabled", "");
    harness.observer?.trigger([{ type: "attributes", target: added, attributeName: "disabled" }]);
    expect(added.classList.contains(MARKER)).toBe(false);
  });

  // The marker means "the extension owns this field", not "this field may
  // be read for checking". Reading admission stays with the field policy;
  // ownership covers every textual editable field, including ones the
  // policy excludes from reading (secret names, specific autocomplete,
  // opt-outs). Non-textual controls are never owned.
  it("marks textual fields excluded from reading, but not password, hidden, radio or select", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const password = new FakeInput();
    password.setAttribute("type", "password");
    const hidden = new FakeInput();
    hidden.setAttribute("type", "hidden");
    const radio = new FakeInput();
    radio.setAttribute("type", "radio");
    const select = new FakeElement("SELECT");
    const secret = new FakeInput();
    secret.setAttribute("name", "api_token");
    const optedOut = addTextarea(harness.candidates);
    optedOut.setAttribute("data-gloss", "off");
    const card = new FakeInput();
    card.setAttribute("autocomplete", "cc-number");
    const plain = new FakeInput();
    harness.candidates.push(password, hidden, radio, select, secret, card, plain);

    await harness.ownership.start();

    for (const field of [secret, optedOut, card, plain]) {
      expect(field.classList.contains(MARKER), field.tagName).toBe(true);
    }
    for (const field of [password, hidden, radio, select]) {
      expect(field.classList.contains(MARKER), field.tagName).toBe(false);
    }
  });

  it("keeps the ownership marker when a field opts out of reading", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);

    textarea.setAttribute("data-gloss", "off");
    harness.observer?.trigger([{ type: "attributes", target: textarea, attributeName: "data-gloss" }]);

    expect(textarea.classList.contains(MARKER)).toBe(true);
  });

  it("clears markers when the extension context is gone", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);

    harness.orphan();
    harness.ownership.sync();

    expect(textarea.classList.contains(MARKER)).toBe(false);
    expect(harness.observer?.observed).toBe(false);
  });

  it("restores a marker when page code replaces the class list while on", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);
    expect(harness.observer?.options?.attributeFilter ?? []).toContain("class");

    textarea.className = "page-authored";
    expect(textarea.classList.contains(MARKER)).toBe(false);
    harness.observer?.trigger([{ type: "attributes", target: textarea, attributeName: "class" }]);
    expect(textarea.classList.contains(MARKER)).toBe(true);

    const writes = textarea.classWrites;
    harness.observer?.trigger([{ type: "attributes", target: textarea, attributeName: "class" }]);
    expect(textarea.classWrites).toBe(writes);
  });

  it("keeps the ownership marker inside a separate editor", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const wrapper = new FakeElement("DIV");
    const textarea = addTextarea(harness.candidates);
    textarea.parentElement = wrapper;
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);

    wrapper.className = "monaco-editor";
    harness.observer?.trigger([{ type: "attributes", target: wrapper, attributeName: "class" }]);

    expect(textarea.classList.contains(MARKER)).toBe(true);
  });

  it("does not query the whole document for frequent unrelated class mutations, but restores a lost marker", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);

    const unrelated = new FakeElement("DIV");
    harness.documentStats.querySelectorAllCalls = 0;
    for (let index = 0; index < 25; index += 1) {
      unrelated.className = `page-churn-${index}`;
      harness.observer?.trigger([{ type: "attributes", target: unrelated, attributeName: "class" }]);
    }

    expect(harness.documentStats.querySelectorAllCalls).toBe(0);
    expect(unrelated.classList.contains(MARKER)).toBe(false);

    // The positive case stays: a class change on a marked field whose
    // marker the page erased still restores the marker.
    textarea.className = "page-authored";
    harness.observer?.trigger([{ type: "attributes", target: textarea, attributeName: "class" }]);
    expect(textarea.classList.contains(MARKER)).toBe(true);
  });

  it("marks a field inside an added subtree", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    await harness.ownership.start();

    const subtree = new FakeElement("DIV");
    const nested = new FakeElement("DIV");
    const field = addTextarea([]);
    subtree.appendChild(nested);
    nested.appendChild(field);
    harness.observer?.trigger([{ type: "childList", target: harness.document.body, addedNodes: [subtree], removedNodes: [] }]);

    expect(field.classList.contains(MARKER)).toBe(true);
    expect(subtree.querySelectorAll(CANDIDATE_SELECTOR)).toContain(field);
    expect(field.matches(CANDIDATE_SELECTOR)).toBe(true);
  });

  it("clears a detached field marker", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);

    textarea.isConnected = false;
    harness.observer?.trigger([{ type: "childList", target: harness.document.body, addedNodes: [], removedNodes: [textarea] }]);
    expect(textarea.classList.contains(MARKER)).toBe(false);
  });

  it("does not read field text or start checking while the browser switch is off", async () => {
    const harness = createOwnershipHarness({ checksEnabled: false });
    const textarea = addTextarea(harness.candidates);
    Object.defineProperty(textarea, "value", {
      get() { throw new Error("The ownership marker must not read field text"); },
    });

    await harness.ownership.start();

    expect(FakeMutationObserver.instances).toHaveLength(0);
    expect(textarea.classList.contains(MARKER)).toBe(false);
  });

  it("marks a field found through Shadow DOM focusin and observes its root", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    await harness.ownership.start();
    const shadowField = new FakeTextarea();
    const root = new FakeShadowRoot(null);
    shadowField.shadowRoot = root;
    (shadowField as unknown as { value: string }).value = "Shadow text";

    harness.document.fire("focusin", { composedPath: () => [shadowField], target: shadowField });

    expect(shadowField.classList.contains(MARKER)).toBe(true);
    expect(harness.observer?.targets.has(root)).toBe(true);

    shadowField.className = "page-authored";
    harness.observer?.trigger([{ type: "attributes", target: shadowField, attributeName: "class" }]);
    expect(shadowField.classList.contains(MARKER)).toBe(true);
  });

  it("keeps a later storage change when the initial read resolves late", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true, deferredRead: true });
    const textarea = addTextarea(harness.candidates);
    const starting = harness.ownership.start();
    await harness.readStarted;

    harness.changed(false);
    harness.resolveRead(true);
    await starting;

    expect(textarea.classList.contains(MARKER)).toBe(false);
  });

  it("does not add a marker when the extension context disappears before sync", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    await harness.ownership.start();
    harness.orphan();
    const late = addTextarea(harness.candidates);

    harness.ownership.sync();

    expect(late.classList.contains(MARKER)).toBe(false);
    expect(harness.observer?.observed).toBe(false);
  });
});
