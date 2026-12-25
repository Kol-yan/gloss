// Text typed before gloss has started on the page: what counts as the person's,
// and that it goes out once, after a normal pause.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { harness, type Message } from "./helpers/writing-controller-harness";

type Field = { tagName: string; type?: string; value: string; textContent?: string; isContentEditable: boolean; parentElement: null };
type Wrote = ((sentence: string) => boolean) | null;

function page() {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const context: Record<string, unknown> = {
    document: {
      body: null,
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
      removeEventListener: (type: string, listener: (event: unknown) => void) =>
        listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener)),
    },
  };
  runInNewContext(readFileSync("extension/content/early-typing.js", "utf8"), context);
  const early = context.glossEarlyTyping as { stop(): void; forget(): void; take(element: Field): Wrote };
  const fire = (type: string, target: Field, detail: Record<string, unknown>) => {
    for (const listener of listeners.get(type) ?? []) listener({ target, composedPath: () => [target], isTrusted: true, ...detail });
  };
  return {
    early,
    textarea: (value = ""): Field => ({ tagName: "TEXTAREA", value, isContentEditable: false, parentElement: null }),
    type(target: Field, value: string, { inputType = "insertText", trusted = true, inputEvent = true, data = null as string | null } = {}) {
      fire("beforeinput", target, { inputType, isTrusted: trusted, data });
      target.value = value;
      if (inputEvent) fire("input", target, { inputType, isTrusted: trusted, data });
    },
  };
}

describe("notes about typing before gloss starts", () => {
  it("knows the person's sentences from the page's", () => {
    const { early, textarea, type } = page();
    const field = textarea("A letter from the site.");
    type(field, "A letter from the site. I has a question.");
    const wrote = early.take(field)!;
    expect(wrote("I has a question.")).toBe(true);
    expect(wrote("A letter from the site.")).toBe(false);
    expect(early.take(field)).toBeNull();
  });

  it("knows nothing about a field nobody typed in", () => {
    const { early, textarea } = page();
    expect(early.take(textarea("A draft the site brought."))).toBeNull();
  });

  it("does not take text for the person's that a page wrote after a key", () => {
    const { early, textarea, type } = page();
    const field = textarea();
    type(field, "Hi.");
    field.value = "Hi. A quoted letter.";
    type(field, "Hi. A quoted letter. I agrees.");
    const wrote = early.take(field)!;
    expect(wrote("A quoted letter.")).toBe(false);
    expect(wrote("I agrees.")).toBe(true);
  });

  it("does not count what a script typed or wrote last", () => {
    const { early, textarea, type } = page();
    const scripted = textarea();
    type(scripted, "Written by a script.", { trusted: false });
    expect(early.take(scripted)).toBeNull();
    const field = textarea();
    type(field, "Hi.");
    field.value = "The site changed it all.";
    expect(early.take(field)!("The site changed it all.")).toBe(false);
  });

  it("reads editors that draw a key themselves and send no input event", () => {
    const { early, textarea, type } = page();
    const field = textarea();
    for (const [value, data] of [["I", "I"], ["I ", " "], ["I h", "h"], ["I ha", "a"], ["I has", "s"], ["I has.", "."]]) {
      type(field, value, { inputEvent: false, data });
    }
    expect(early.take(field)!("I has.")).toBe(true);
  });

  it("never reads a password field, and forgets everything when checks are off", () => {
    const { early, textarea, type } = page();
    const secret: Field = { ...textarea(), tagName: "INPUT", type: "password" };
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
