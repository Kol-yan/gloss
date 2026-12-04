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

  matches(selector: string): boolean {
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    if (selector === '[data-gloss="off"]') return this.attributes["data-gloss"] === "off";
    return this.tagName === selector.toUpperCase();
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
  const document = {
    body,
    documentElement: new FakeElement("HTML"),
    getSelection: () => null,
    querySelectorAll(selector: string): FakeElement[] {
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
    harness.observer?.trigger([{ type: "attributes", target: added }]);
    expect(added.classList.contains(MARKER)).toBe(false);

    added.readOnly = false;
    added.disabled = true;
    added.setAttribute("disabled", "");
    harness.observer?.trigger([{ type: "attributes", target: added }]);
    expect(added.classList.contains(MARKER)).toBe(false);
  });

  it("leaves password, secret and opted-out fields unmarked", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const password = new FakeInput();
    password.setAttribute("type", "password");
    const secret = new FakeInput();
    secret.setAttribute("name", "api_token");
    const optedOut = addTextarea(harness.candidates);
    optedOut.setAttribute("data-gloss", "off");
    const card = new FakeInput();
    card.setAttribute("autocomplete", "cc-number");
    harness.candidates.push(password, secret, card);

    await harness.ownership.start();

    for (const field of [password, secret, optedOut, card]) {
      expect(field.classList.contains(MARKER), field.tagName).toBe(false);
    }
  });

  it("clears the marker when a field opts out after being marked", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const textarea = addTextarea(harness.candidates);
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);

    textarea.setAttribute("data-gloss", "off");
    harness.observer?.trigger([{ type: "attributes", target: textarea }]);

    expect(textarea.classList.contains(MARKER)).toBe(false);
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

  it("clears a marker when an ancestor becomes an unsupported editor", async () => {
    const harness = createOwnershipHarness({ checksEnabled: true });
    const wrapper = new FakeElement("DIV");
    const textarea = addTextarea(harness.candidates);
    textarea.parentElement = wrapper;
    await harness.ownership.start();
    expect(textarea.classList.contains(MARKER)).toBe(true);

    wrapper.className = "monaco-editor";
    harness.observer?.trigger([{ type: "attributes", target: wrapper, attributeName: "class" }]);

    expect(textarea.classList.contains(MARKER)).toBe(false);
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
