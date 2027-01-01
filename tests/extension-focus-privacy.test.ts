import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { harness, type Message } from "./helpers/writing-controller-harness";

const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
// Only these may leave the page on focus: they carry no text from the field.
// The device check and the cache question are answered inside the extension
// itself; tests/extension-router.test.ts proves that for the cache.
const WITHOUT_FIELD_TEXT = new Set(["status", "words", "today-words", "problem-dot", "check-memory.watch"]);
const onDevice = (message: Message) => message.type === "local-check"
  || (message.type === "check" && message.memoryOnly === true && message.cacheOnly === true);

function leaked(messages: Message[]): Message[] {
  return messages.filter((message) => !onDevice(message) && !WITHOUT_FIELD_TEXT.has(message.type));
}

const unknownAll = (message: Message) => ({
  ok: true, identity, textHash: "memory-hash", contextToken: `memory-${message.fieldId}`,
  suggestions: [], unknown: message.sentences.map((_: unknown, index: number) => index),
});

const QUOTED_REPLY = "\n\nOn Monday Anna wrote:\n> The contract number is 4417. Please keep it between us. She want to sign on Friday.";
const PREFILLED_FORM = "My name is Anna Smith. I live at 12 Green Street. My order never arrived.";

describe("focus alone sends nothing", () => {
  for (const [name, text, fieldKind] of [
    ["the quoted letter in an email reply", QUOTED_REPLY, "editable"],
    ["a form the site filled in", PREFILLED_FORM, "textarea"],
  ] as const) {
    it(`keeps ${name} on the page through focus, focus changes, the window and a hidden tab`, async () => {
      const h = harness({ fieldKind });
      const input = h.field(text);
      await h.advance(10_000);
      h.panel.openRail();
      await h.advance(100);
      h.panel.close();
      h.field("");
      await h.advance(100);
      h.focus(input);
      await h.advance(100);
      h.document.hidden = true;
      h.fireDocument("visibilitychange");
      await h.advance(100);
      h.document.hidden = false;
      h.fireDocument("visibilitychange");
      await h.advance(10_000);
      expect(leaked(h.messages)).toEqual([]);
      const elsewhere = JSON.stringify(h.messages.filter((message) => !onDevice(message)));
      for (const part of ["contract", "4417", "Anna", "Green Street", "order"]) expect(elsewhere).not.toContain(part);
    });
  }

  it("looks up only the sentence the person changed when they come back to the field", async () => {
    const h = harness({ handler: (message) => message.type === "check" && message.memoryOnly ? unknownAll(message) : undefined });
    const input = h.field(PREFILLED_FORM);
    await h.flush();
    h.change(input, PREFILLED_FORM.replace("never arrived", "never came"));
    // Leaves before the typing pause ends, so no check has answered it yet.
    h.document.activeElement = null;
    h.fire("focusout", input);
    await h.advance(10_000);
    expect(h.messages.filter((message) => message.type === "check" && !onDevice(message))).toEqual([]);
    h.focus(input);
    await h.advance(100);
    const lookups = h.messages.filter((message) => message.type === "check" && !onDevice(message));
    expect(lookups).toHaveLength(1);
    expect(lookups[0]).toMatchObject({ memoryOnly: true, sentences: ["My order never came."] });
  });

  it("still looks up the changed sentence when the person left while the browser's own memory was asked", async () => {
    const h = harness({ handler: (message) => message.type === "check" && message.memoryOnly ? unknownAll(message) : undefined });
    const input = h.field(PREFILLED_FORM);
    await h.flush();
    h.change(input, PREFILLED_FORM.replace("never arrived", "never came"));
    const leave = () => { h.document.activeElement = null; h.fire("focusout", input); };
    leave();
    await h.advance(100);
    const asked = h.messages.length;
    h.focus(input);
    for (let step = 0; step < 50 && !h.messages.slice(asked).some((message) => message.cacheOnly); step += 1) await Promise.resolve();
    // The field is gone from view before the answer is handled.
    h.field("");
    await h.advance(100);
    h.focus(input);
    await h.advance(100);
    expect(h.messages.filter((message) => message.type === "check" && !onDevice(message)).map((message) => message.sentences))
      .toEqual([["My order never came."]]);
  });

  it("does not look up text a page script replaced", async () => {
    const h = harness();
    const input = h.field("I wrote this sentence myself.");
    await h.flush();
    input.value = "The page wrote this secret text.";
    h.fire("input", input, { isTrusted: false });
    h.field("");
    await h.advance(100);
    h.focus(input);
    await h.advance(10_000);
    expect(leaked(h.messages)).toEqual([]);
  });

  it("shows a fix the extension already holds for text it finds filled in", async () => {
    const h = harness({ geometryRects: true, cached: (message) => ({
      ...unknownAll(message), unknown: [], suggestions: [{
        id: "held", category: "error", start: 4, end: 6, original: "go", replacement: "went", meaningChange: false,
      }],
    }) });
    h.field("She go home yesterday.");
    await h.advance(5000);
    expect(leaked(h.messages)).toEqual([]);
    expect(h.panel.model?.compactItems.map((item: Message) => item.suggestion.replacement)).toContain("went");
  });

  it("still shows fixes the page already holds when focus comes back", async () => {
    const h = harness({ geometryRects: true, handler: (message) => {
      if (message.type !== "check") return undefined;
      const start = String(message.text).indexOf("go");
      return { ok: true, identity, textHash: "hash", contextToken: "token", suggestions: [{
        id: "fix", category: "error", start, end: start + 2, original: "go", replacement: "went", meaningChange: false,
      }] };
    } });
    const input = h.field("");
    await h.flush();
    h.change(input, "She go home yesterday.");
    await h.advance(3000);
    const sent = h.messages.filter((message) => message.type === "check").length;
    h.field("");
    await h.advance(100);
    h.focus(input);
    await h.advance(5000);
    expect(h.panel.model?.compactItems.map((item: Message) => item.suggestion.replacement)).toContain("went");
    expect(h.messages.filter((message) => message.type === "check")).toHaveLength(sent);
  });
});

describe("the window does not call unchecked text good", () => {
  async function windowAfter(options: Parameters<typeof harness>[0], text = "She go to school today.") {
    const h = harness(options);
    const input = h.field("");
    await h.flush();
    h.change(input, text);
    await h.advance(5000);
    h.panel.openRail();
    await h.advance(100);
    return h.panel.model as Message;
  }
  const failing = (error: string, extra: Message = {}) => (message: Message) =>
    message.type === "check" ? { ok: false, error, ...extra } : undefined;

  it("gives the reason for every check that did not finish", async () => {
    const retryAt = 1_800_000_600_000;
    for (const [name, handler] of [
      ["no connection", (message: Message) => message.type === "status" ? { ok: false, error: "unavailable" } : undefined],
      ["a new version is needed", (message: Message) => message.type === "status" ? { ok: false, error: "update_extension" } : undefined],
      ["an error", failing("unavailable")],
      ["a pause", failing("rate_limited", { task: "writing", retryAt, fallbackConfigured: true })],
      ["a refused key", failing("provider_key_rejected")],
    ] as const) {
      const model = await windowAfter({ handler });
      expect(model.compactItems, name).toEqual([]);
      expect(model.notChecked, name).toEqual(expect.stringMatching(/\w+ .+\.$/));
      expect(model.waiting, name).toBe(false);
      expect(model.statusLine, name).toBeTruthy();
    }
    expect((await windowAfter({ identity: null })).notChecked).toBe("Open gloss in this browser to use AI checks.");
  });

  it("calls checked text good, and says when it is too short for AI", async () => {
    for (const [model, note] of [[await windowAfter({}), ""],
      [await windowAfter({}, "Thanks, Anna"), "Too short for AI. Checked on this device only."]] as const) {
      expect(model.notChecked).toBe(note);
      expect(model.aiWaits).toBe(false);
      expect(model.waiting).toBe(false);
    }
  });

  it("says what was left alone: AI is off, another language, nothing to read", async () => {
    for (const [model, note] of [
      [await windowAfter({ handler: failing("paused") }), "AI checking isn't available today. Checks on this device still work."],
      [await windowAfter({}, "Hola amigo, muchas gracias por todo."), "Spanish isn't selected for checking."],
      [await windowAfter({}, "Kubernetes ingress"), "No English sentences to check yet."],
    ] as const) {
      expect(model.notChecked).toBe(note);
      expect(model.waiting).toBe(false);
      expect(model.compactItems).toEqual([]);
    }
  });

  it("says that it checks until the answer of AI is here, and shows the device fix meanwhile", async () => {
    let answer: (message: Message) => void = () => undefined;
    const h = harness({
      localSuggestions: () => [{
        id: "local", source: "local", category: "error", start: 4, end: 6, original: "go", replacement: "goes",
        reason: "Agreement.", meaningChange: false, meaning: null,
      }],
      handler: (message) => message.type === "check" && !message.memoryOnly
        ? new Promise((resolve) => { answer = resolve; }) : undefined,
    });
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to school today.");
    h.panel.openRail();
    // The device answers after its own short pause; AI was not even asked.
    await h.advance(350);
    const window = () => h.panel.model as Message;
    expect(window().compactItems.map((item: Message) => item.suggestion.replacement)).toEqual(["goes"]);
    expect(window().waiting || window().scanning).toBe(true);
    await h.advance(5000);
    expect(window().compactItems.map((item: Message) => item.suggestion.replacement)).toEqual(["goes"]);
    expect(window().waiting || window().scanning).toBe(true);
    answer({ ok: true, identity, textHash: "hash", contextToken: "token", suggestions: [] });
    await h.flush();
    await h.advance(100);
    expect(window().waiting || window().scanning).toBe(false);
  });

  it("still checks text typed before the first account answer, even when that answer failed", async () => {
    let answers = 0;
    const h = harness({ handler: (message) =>
      message.type === "status" && (answers += 1) === 1 ? { ok: false, error: "stale" } : undefined });
    const input = h.field("");
    h.change(input, "She go to school today.");
    await h.flush();
    h.focus(input);
    await h.advance(5000);
    expect(h.messages.filter((message) => message.type === "check" && !message.memoryOnly)
      .map((message) => message.sentences)).toEqual([["She go to school today."]]);
    expect(h.panel.model?.notChecked).toBe("");
  });

  it("keeps a typed sentence through a failed account answer, but never for another account", async () => {
    for (const [next, sent] of [
      [identity, ["She go to school today."]],
      [{ ...identity, learnerId: "learner-b" }, []],
      [null, []],
    ] as const) {
      let failing = false;
      const h = harness({ handler: (message) =>
        message.type === "status" && failing ? { ok: false, error: "stale" } : undefined });
      const input = h.field("");
      await h.flush();
      h.change(input, "She go to school today.");
      failing = true;
      h.focus(input);
      await h.flush();
      failing = false;
      h.setIdentity(next);
      h.focus(input);
      await h.advance(5000);
      expect(h.messages.filter((message) => message.type === "check" && !message.memoryOnly)
        .flatMap((message) => message.sentences)).toEqual(sent);
    }
  });

  it("says it is checking until the answer arrives", async () => {
    const h = harness();
    const input = h.field("");
    await h.flush();
    h.change(input, "She go to school today.");
    await h.advance(300);
    expect(h.panel.model?.waiting).toBe(true);
    await h.advance(5000);
    expect(h.panel.model?.waiting).toBe(false);
  });
});

it("the content scripts load the field policy before the registry that asks it", () => {
  const scripts = JSON.parse(readFileSync("extension/manifest.json", "utf8")).content_scripts[0].js as string[];
  expect(scripts.indexOf("content/field-policy.js")).toBeLessThan(scripts.indexOf("content/field-registry.js"));
});
