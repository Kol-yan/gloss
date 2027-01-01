// Text typed before gloss has started on the page: what counts as the person's,
// and that it goes out once, after a normal pause.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { DEFAULT_ORIGIN } from "../extension/capture.mjs";
import { pageChecks, readSettings } from "../extension/lib/settings.mjs";
import { harness, type Message } from "./helpers/writing-controller-harness";

type Wrote = ((sentence: string) => boolean) | null;

describe("notes about typing before gloss starts", () => {
  it("knows the person's sentences from the page's", async () => {
    const { early, textarea, type, flush } = authorizedPage();
    await flush();
    const field = textarea("A letter from the site.");
    type(field, "A letter from the site. I has a question.");
    const wrote = early.take(field)!;
    expect(wrote("I has a question.")).toBe(true);
    expect(wrote("A letter from the site.")).toBe(false);
    expect(early.take(field)).toBeNull();
  });

  it("knows nothing about a field nobody typed in", async () => {
    const { early, textarea, flush } = authorizedPage();
    await flush();
    expect(early.take(textarea("A draft the site brought."))).toBeNull();
  });

  it("does not take text for the person's that a page wrote after a key", async () => {
    const { early, textarea, type, flush } = authorizedPage();
    await flush();
    const field = textarea();
    type(field, "Hi.");
    field.value = "Hi. A quoted letter.";
    type(field, "Hi. A quoted letter. I agrees.");
    const wrote = early.take(field)!;
    expect(wrote("A quoted letter.")).toBe(false);
    expect(wrote("I agrees.")).toBe(true);
  });

  it("does not count what a script typed or wrote last", async () => {
    const { early, textarea, type, flush } = authorizedPage();
    await flush();
    const scripted = textarea();
    type(scripted, "Written by a script.", { trusted: false });
    expect(early.take(scripted)).toBeNull();
    const field = textarea();
    type(field, "Hi.");
    field.value = "The site changed it all.";
    expect(early.take(field)!("The site changed it all.")).toBe(false);
  });

  it("reads editors that draw a key themselves and send no input event", async () => {
    const { early, textarea, type, flush } = authorizedPage();
    await flush();
    const field = textarea();
    for (const [value, data] of [["I", "I"], ["I ", " "], ["I h", "h"], ["I ha", "a"], ["I has", "s"], ["I has.", "."]]) {
      type(field, value, { inputEvent: false, data });
    }
    expect(early.take(field)!("I has.")).toBe(true);
  });

  it("never reads a password field, and forgets everything when checks are off", async () => {
    const { early, textarea, type, flush } = authorizedPage();
    await flush();
    const secret = countedField({ tagName: "INPUT", type: "password" });
    type(secret, "hunter2.");
    expect(early.take(secret)).toBeNull();
    const field = textarea();
    type(field, "I has a dog.");
    early.forget();
    expect(early.take(field)).toBeNull();
    type(field, "I has a dog and a cat.");
    expect(early.take(field)).toBeNull();
  });
});

describe("checking what was typed before gloss started", () => {
  const checks = (messages: Message[]) => messages.filter((message) => message.type === "check" && !message.cacheOnly);
  const early = (h: ReturnType<typeof harness>, own: string[]) => {
    h.context.glossEarlyTyping = { take: () => (sentence: string) => own.includes(sentence) };
  };

  it("sends the person's sentence once, after a normal pause, and nothing of the page", async () => {
    const h = harness();
    early(h, ["I has a question."]);
    h.field("A letter from the site. I has a question.");
    await h.flush();
    expect(checks(h.messages)).toHaveLength(0);
    await h.advance(60_000);
    const sent = checks(h.messages);
    expect(sent).toHaveLength(1);
    expect(sent[0].memoryOnly).not.toBe(true);
    expect(JSON.stringify(sent)).toContain("I has a question.");
    expect(JSON.stringify(sent)).not.toContain("A letter from the site.");
  });

  it("sends one check when the person goes on typing while gloss starts", async () => {
    const h = harness();
    early(h, ["I has a question."]);
    const input = h.field("I has a question.");
    await h.flush();
    await h.advance(200);
    h.change(input, "I has a question. She go home.");
    await h.advance(60_000);
    const sent = checks(h.messages);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).toContain("I has a question.");
    expect(JSON.stringify(sent)).toContain("She go home.");
  });

  it("waits until gloss can be reached", async () => {
    let reachable = false;
    const h = harness({ handler: (message) => message.type === "status" && !reachable ? { ok: false, error: "unavailable" } : undefined });
    early(h, ["I has a question."]);
    const input = h.field("I has a question.");
    await h.advance(5_000);
    expect(checks(h.messages)).toHaveLength(0);
    reachable = true;
    h.fire("focusout", input);
    h.document.activeElement = null;
    await h.advance(10);
    h.focus(input);
    await h.advance(60_000);
    expect(checks(h.messages)).toHaveLength(1);
  });

  it("sends nothing while signed out", async () => {
    const h = harness({ identity: null });
    early(h, ["I has a question."]);
    h.field("I has a question.");
    await h.advance(60_000);
    expect(checks(h.messages)).toHaveLength(0);
  });

  it("sends text typed before the account's text epoch is known", async () => {
    const h = harness({ handler: (message) => message.type === "status"
      ? { ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" }, textEpoch: 3 } : undefined });
    early(h, ["I has a question."]);
    h.field("I has a question.");
    await h.advance(60_000);
    expect(checks(h.messages)).toHaveLength(1);
  });

  it("sends nothing for text nobody typed", async () => {
    const h = harness();
    h.context.glossEarlyTyping = { take: () => null };
    h.field("I has a question.");
    await h.advance(60_000);
    expect(checks(h.messages)).toHaveLength(0);
  });
});

// Page settings, storage invalidation, and field eligibility, observed
// through getter counters: nothing may be read from a field until the
// stored settings allow checks, and excluded fields must never be read at all.
type Stored = Record<string, unknown>;
type CountedField = {
  tagName: string;
  type?: string;
  value: string;
  textContent: string;
  isContentEditable: boolean;
  parentElement: null;
  readOnly: boolean;
  disabled: boolean;
  getAttribute(name: string): string | null;
  closest(selector: string): CountedField | null;
  reads(): number;
};

function countedField(
  init: { tagName?: string; type?: string; value?: string; isContentEditable?: boolean; attributes?: Record<string, string>; readOnly?: boolean; disabled?: boolean; } = {},
  events?: string[],
): CountedField {
  let stored = init.value ?? "";
  let reads = 0;
  const attributes: Record<string, string> = { ...(init.type ? { type: init.type } : {}), ...(init.attributes ?? {}) };
  const field = {
    tagName: init.tagName ?? "TEXTAREA",
    type: init.type,
    isContentEditable: init.isContentEditable ?? false,
    parentElement: null,
    readOnly: init.readOnly ?? false,
    disabled: init.disabled ?? false,
    getAttribute: (name: string) => attributes[name] ?? null,
    reads: () => reads,
  } as unknown as CountedField;
  field.closest = (selector: string) => {
    if (selector.includes("data-gloss") && attributes["data-gloss"] === "off") return field;
    if (selector.includes("[hidden]") && "hidden" in attributes) return field;
    return null;
  };
  const counted = {
    get: () => {
      reads += 1;
      events?.push("read");
      return stored;
    },
    set: (value: string) => {
      stored = value;
    },
    enumerable: true,
    configurable: true,
  };
  Object.defineProperty(field, "value", counted);
  Object.defineProperty(field, "textContent", counted);
  return field;
}

function authorizedPage(options: { stored?: Stored | (() => Promise<Stored>); address?: string; frame?: "own" | "foreign" } = {}) {
  const address = new URL(options.address ?? "https://example.com/");
  const events: string[] = [];
  const sent: Record<string, unknown>[] = [];
  const storageListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
  const api = {
    runtime: {
      id: "fake-extension-id",
      sendMessage: (message: Record<string, unknown>) => {
        sent.push(message);
        events.push(`send:${String(message.type)}`);
        return Promise.resolve({ ok: true });
      },
      onMessage: { addListener: () => undefined },
    },
    storage: {
      onChanged: { addListener: (listener: (changes: Record<string, unknown>, area: string) => void) => storageListeners.push(listener),
        removeListener: (listener: (changes: Record<string, unknown>, area: string) => void) => {
          const index = storageListeners.indexOf(listener);
          if (index >= 0) storageListeners.splice(index, 1);
        },
      },
      local: { get: async (defaults: Stored) => {
        events.push("settings");
        return { ...defaults, checksEnabled: true, ...(typeof options.stored === "function" ? await options.stored() : options.stored) };
      } },
    },
  };
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const context: Record<string, unknown> = {
    document: {
      body: null,
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
      removeEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener)),
    },
    location: { hostname: address.hostname, origin: address.origin },
    chrome: api,
    browser: api,
    GlossExtensionApi: { api },
  };
  context.self = context;
  context.window = context;
  context.top = context;
  if (options.frame === "own") context.top = { location: { origin: "https://example.com" } };
  if (options.frame === "foreign") {
    // The browser refuses to show the address of a page from another site.
    context.top = { get location() { throw new Error("SecurityError"); } };
  }
  // The policy loads first, as in the manifest, so eligibility is decided by
  // the same rules the field registry uses.
  runInNewContext(readFileSync("extension/content/field-policy.js", "utf8"), context);
  runInNewContext(readFileSync("extension/content/early-typing.js", "utf8"), context);
  const early = context.glossEarlyTyping as { stop(): void; forget(): void; take(element: CountedField): Wrote };
  const fire = (type: string, target: CountedField, detail: Record<string, unknown>) => {
    for (const listener of listeners.get(type) ?? []) listener({ target, composedPath: () => [target], isTrusted: true, ...detail });
  };
  const flush = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  };
  return {
    early,
    events,
    sent,
    flush,
    textarea: (value = "") => countedField({ value }, events),
    type(target: CountedField, value: string, { trusted = true, inputEvent = true, data = null as string | null } = {}) {
      fire("beforeinput", target, { inputType: "insertText", isTrusted: trusted, data });
      target.value = value;
      if (inputEvent) fire("input", target, { inputType: "insertText", isTrusted: trusted, data });
    },
    fireStorage(changes: Record<string, unknown>, area = "local") {
      for (const listener of [...storageListeners]) listener(changes, area);
    },
  };
}

describe("early typing waits for the page settings", () => {
  it("tracks a plain textarea once checks are allowed for the page", async () => {
    const page = authorizedPage();
    await page.flush();
    const field = countedField({}, page.events);
    page.type(field, "I has a question.");
    expect(field.reads()).toBeGreaterThan(0);
    expect(page.early.take(field)!("I has a question.")).toBe(true);
    expect(page.early.take(field)).toBeNull();
  });

  it("reads the settings itself before the first field read", async () => {
    const page = authorizedPage();
    await page.flush();
    // The background may be asleep: waking it could lose a short sentence.
    expect(page.sent).toHaveLength(0);
    const field = countedField({}, page.events);
    page.type(field, "I has a question.");
    expect(field.reads()).toBeGreaterThan(0);
    expect(page.events.indexOf("settings")).toBeLessThan(page.events.indexOf("read"));
  });

  it("reads nothing while the settings are still pending", async () => {
    let release!: (stored: Stored) => void;
    const gate = new Promise<Stored>((resolve) => {
      release = resolve;
    });
    const page = authorizedPage({ stored: () => gate });
    const field = countedField({}, page.events);
    page.type(field, "I has a question.");
    expect(field.reads()).toBe(0);
    release({});
    await page.flush();
    page.type(field, "I has a question. She go home.");
    expect(field.reads()).toBeGreaterThan(0);
    expect(page.early.take(field)!("She go home.")).toBe(true);
  });

  it("reads nothing when the settings cannot be read", async () => {
    const page = authorizedPage({ stored: () => Promise.reject(new Error("storage")) });
    await page.flush();
    const field = countedField({}, page.events);
    page.type(field, "I has a question.");
    expect(field.reads()).toBe(0);
  });

  const later = Date.now() + 3_600_000;
  const cases: Array<[string, Stored]> = [
    ["https://example.com/", {}],
    ["https://example.com/", { checksEnabled: false }],
    ["https://example.com/", { checksOffSites: ["example.com"] }],
    ["https://www.example.com/", { checksOffSites: ["example.com"] }],
    ["https://example.com/", { checksOffSites: ["www.example.com"] }],
    ["https://mail.example.com/", { checksOffSites: ["example.com"] }],
    ["https://example.com/", { checksPausedSites: { "example.com": later } }],
    ["https://example.com/", { checksPausedSites: { "example.com": 1 } }],
    ["https://www.example.com/", { checksPausedSites: { "example.com": later } }],
    ["https://words.example/", { appOrigin: "https://words.example" }],
    [DEFAULT_ORIGIN, {}],
  ];
  for (const [address, stored] of cases) {
    it(`agrees with the full checks on ${address} with ${JSON.stringify(stored).replace(String(later), "later")}`, async () => {
      const { hostname: host, origin } = new URL(address);
      const { on } = pageChecks(readSettings({ checksEnabled: true, ...stored }), { host, origin });
      const page = authorizedPage({ stored, address });
      await page.flush();
      const field = countedField({}, page.events);
      page.type(field, "I has a question.");
      expect(field.reads() > 0).toBe(on);
      expect(page.early.take(field) !== null).toBe(on);
    });
  }
});

describe("early typing stops when the page settings change", () => {
  const newValues: Record<string, unknown> = {
    checksEnabled: false,
    checksOffSites: ["example.com"],
    checksPausedSites: { "example.com": 1 },
    appOrigin: "https://other.example",
  };
  for (const key of Object.keys(newValues)) {
    it(`forgets its notes and stops reading after ${key} changes`, async () => {
      const page = authorizedPage();
      await page.flush();
      const field = countedField({}, page.events);
      page.type(field, "I has a dog.");
      expect(field.reads()).toBeGreaterThan(0);
      const before = field.reads();
      page.fireStorage({ [key]: { newValue: newValues[key] } });
      await page.flush();
      page.type(field, "I has a dog and a cat.");
      expect(field.reads()).toBe(before);
      expect(page.early.take(field)).toBeNull();
    });
  }

  it("keeps its notes when the change is outside local storage", async () => {
    const page = authorizedPage();
    await page.flush();
    const field = countedField({}, page.events);
    page.type(field, "I has a dog.");
    const before = field.reads();
    page.fireStorage({ checksEnabled: { newValue: false } }, "sync");
    await page.flush();
    page.type(field, "I has a dog and a cat.");
    expect(field.reads()).toBeGreaterThan(before);
    expect(page.early.take(field)!("a cat.")).toBe(true);
  });
});

describe("early typing never reads excluded fields", () => {
  const excluded: Array<{ name: string; init: Parameters<typeof countedField>[0] }> = [
    { name: "a payment field", init: { tagName: "INPUT", type: "text", attributes: { autocomplete: "cc-number", name: "cardnumber" } } },
    { name: "a secret-named field", init: { attributes: { name: "seedPhrase" } } },
    { name: "a password field", init: { tagName: "INPUT", type: "password" } },
    { name: "a hidden input", init: { tagName: "INPUT", type: "hidden" } },
    { name: "a hidden textarea", init: { attributes: { hidden: "" } } },
    { name: "an opted-out field", init: { attributes: { "data-gloss": "off" } } },
    { name: "a read-only field", init: { readOnly: true } },
    { name: "a disabled field", init: { disabled: true } },
  ];
  for (const { name, init } of excluded) {
    it(`never reads ${name}`, async () => {
      const page = authorizedPage();
      await page.flush();
      const field = countedField(init, page.events);
      page.type(field, "I has a question.");
      expect(field.reads()).toBe(0);
      expect(page.early.take(field)).toBeNull();
    });
  }

  it("reads in a frame of the site itself, like a mail editor", async () => {
    const page = authorizedPage({ frame: "own" });
    await page.flush();
    const field = countedField({}, page.events);
    page.type(field, "I has a question.");
    expect(page.early.take(field)!("I has a question.")).toBe(true);
  });

  it("never reads or asks in a frame of another site", async () => {
    const page = authorizedPage({ frame: "foreign" });
    await page.flush();
    expect(page.events).toEqual([]);
    const field = countedField({}, page.events);
    page.type(field, "I has a question.");
    expect(field.reads()).toBe(0);
    expect(page.early.take(field)).toBeNull();
  });
});
