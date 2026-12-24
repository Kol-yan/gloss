// Decisions made before the extension knows whether it is connected to gloss.
// The person's choice wins over whatever the connection answers later.
import { describe, expect, it } from "vitest";
import { Deferred, harness, type Message } from "./helpers/writing-controller-harness";

const TEXT = "I typed somthing here and recieve it.";
const IDENTITY = { learnerId: "learner-a", origin: "https://gloss.test" };

type Finding = { original: string; replacement: string };
const SPELLING: Finding[] = [
  { original: "somthing", replacement: "something" },
  { original: "recieve", replacement: "receive" },
];

function findings(text: string, dismissed: readonly string[] = []) {
  return SPELLING.flatMap(({ original, replacement }) => {
    const start = text.indexOf(original);
    return start < 0 ? [] : [{
      id: `fix-${original}-${start}`, category: "error", start, end: start + original.length,
      original, replacement, reason: "Test correction.", meaningChange: false,
      ...(dismissed.includes(original) ? { dismissed: true } : {}),
    }];
  });
}

// A page whose connection answer the test sends itself.
function waiting(options: { check?: (message: Message) => unknown; stored?: string[] } = {}) {
  const status = new Deferred<unknown>();
  let answered: unknown;
  const h = harness({
    geometryRects: true,
    fieldKind: "textarea",
    handler: (message) => {
      if (message.type === "status") return answered ?? status.promise;
      if (message.type === "local-check") {
        return { ok: true, fieldId: message.fieldId, text: message.text, suggestions: findings(message.text, options.stored) };
      }
      if (message.type === "check") return options.check?.(message);
      return undefined;
    },
  });
  const shown = () => (h.panel.model?.compactItems ?? []).map((item: Message) => item.suggestion.original);
  return {
    h, shown,
    async open(text = TEXT) {
      const input = h.field(text);
      await h.advance(1000);
      h.panel.openRail();
      await h.advance(16);
      return input;
    },
    async answer(value: Message) {
      answered = value;
      status.resolve(value);
      await h.advance(1000);
    },
    setAnswer(value: Message) { answered = value; },
  };
}

const CONNECTED = { ok: true, identity: IDENTITY };
const id = (original: string) => `fix-${original}-${TEXT.indexOf(original)}`;

describe("Dismiss before the connection is known", () => {
  const answers: [string, Message][] = [
    ["connected", CONNECTED],
    ["connected after the texts were cleared once", { ...CONNECTED, textEpoch: 3, settingsRevision: "r1" }],
    ["signed out", { ok: false, error: "signed_out" }],
    ["the app is closed", { ok: false, error: "app_closed" }],
    ["unreachable", { ok: false, error: "unavailable" }],
  ];

  it.each(answers)("stays dismissed when the answer is: %s", async (_name, value) => {
    const page = waiting();
    await page.open();
    expect(page.shown()).toEqual(["somthing", "recieve"]);
    page.h.panel.handlers.onDismiss(id("somthing"));
    await page.h.advance(16);
    expect(page.shown()).toEqual(["recieve"]);

    await page.answer(value);
    expect(page.shown()).toEqual(["recieve"]);
    (page.h.context.glossWritingChecks as { refreshLocalChecks(): void }).refreshLocalChecks();
    await page.h.advance(1000);
    expect(page.shown()).toEqual(["recieve"]);
  });

  it("stays dismissed when the languages to check change", async () => {
    const page = waiting();
    const input = await page.open();
    await page.answer({ ...CONNECTED, settingsRevision: "r1" });
    page.h.panel.handlers.onDismiss(id("somthing"));
    page.setAnswer({ ...CONNECTED, settingsRevision: "r2" });
    page.h.focus(input);
    await page.h.advance(1000);
    expect(page.shown()).toEqual(["recieve"]);
  });

  it("stays dismissed when the account changes, and takes one Undo back", async () => {
    const page = waiting();
    const input = await page.open();
    page.h.panel.handlers.onDismiss(id("somthing"));
    await page.answer(CONNECTED);
    expect(page.h.panel.model?.lastAction).toEqual({ kind: "dismissed", count: 1 });
    page.h.panel.handlers.onUndo();
    await page.h.advance(16);
    expect(page.shown()).toEqual(["somthing", "recieve"]);

    page.h.panel.handlers.onDismiss(id("recieve"));
    page.setAnswer({ ok: true, identity: { ...IDENTITY, learnerId: "learner-b" } });
    page.h.focus(input);
    await page.h.advance(1000);
    expect(page.shown()).toEqual(["somthing"]);
  });

  it("wins over an AI answer with the same fix", async () => {
    const page = waiting({
      check: (message) => {
        const text = String(message.text ?? "");
        const start = text.indexOf("somthing");
        if (message.memoryOnly || start < 0) return undefined;
        return {
          ok: true, identity: IDENTITY, textHash: "hash", contextToken: "context",
          // The model names the same fix differently.
          suggestions: [{ id: "model-fix", category: "natural", start, end: start + 8, original: "somthing", replacement: "something", reason: "", meaningChange: false }],
        };
      },
    });
    const input = await page.open("");
    page.h.change(input, TEXT);
    await page.h.advance(1000);
    page.h.panel.handlers.onDismiss(id("somthing"));
    await page.answer(CONNECTED);
    await page.h.advance(6000);
    expect(page.h.messages.some((message) => message.type === "check" && !message.memoryOnly)).toBe(true);
    expect(page.shown()).toEqual(["recieve"]);
  });
});

describe("Dismiss after a reload of the page", () => {
  const sent = (page: ReturnType<typeof waiting>, operation: string) => page.h.messages
    .filter((message) => message.type === "dismissed-findings" && message.operation === operation)
    .flatMap((message) => message.items as Message[]);

  it("is handed to the extension at once, without waiting for the connection", async () => {
    const page = waiting();
    await page.open();
    page.h.panel.handlers.onDismiss(id("somthing"));
    expect(sent(page, "remember")).toEqual([
      { category: "error", original: "somthing", replacement: "something", lead: "I typed " },
    ]);
  });

  it("keeps a finding the extension remembers out of sight, and Restore brings it back for good", async () => {
    const page = waiting({ stored: ["somthing"] });
    await page.open();
    expect(page.shown()).toEqual(["recieve"]);
    await page.answer(CONNECTED);
    expect(page.shown()).toEqual(["recieve"]);
    const dismissed = page.h.panel.model?.dismissedAll as Message[];
    expect(dismissed.map((item) => item.original)).toEqual(["somthing"]);

    page.h.panel.handlers.onRestore(dismissed[0].id);
    expect(sent(page, "forget")).toEqual([
      { category: "error", original: "somthing", replacement: "something", lead: "I typed " },
    ]);
    // An answer that was already on its way may still carry the old mark.
    (page.h.context.glossWritingChecks as { refreshLocalChecks(): void }).refreshLocalChecks();
    await page.h.advance(1000);
    expect(page.shown()).toEqual(["somthing", "recieve"]);
  });

  it("is remembered again when the words before it change", async () => {
    const page = waiting();
    const input = await page.open();
    page.h.panel.handlers.onDismiss(id("somthing"));
    page.h.change(input, `Today ${TEXT.replace("typed", "wrote")}`);
    await page.h.advance(1000);
    expect(page.shown()).toEqual(["recieve"]);
    expect(sent(page, "remember").at(-1)).toMatchObject({ original: "somthing", lead: "Today I wrote " });
  });
});

describe("other decisions before the connection is known", () => {
  it("keeps a Fix, and its Undo, when the connection answers", async () => {
    const page = waiting();
    const input = await page.open();
    page.h.panel.handlers.onApply(id("somthing"));
    await page.h.advance(16);
    await page.answer(CONNECTED);
    expect(input.value).toBe(TEXT.replace("somthing", "something"));
    expect(page.shown()).toEqual(["recieve"]);
    expect(page.h.panel.model?.lastAction).toEqual({ kind: "fixed", count: 1 });
  });

  it.each([["Fix", 1], ["Fix all", 2]])("finishes %s when the connection answers in the middle of it", async (name, count) => {
    const page = waiting();
    const input = await page.open();
    const gate = new Deferred<void>();
    const apply = page.h.fieldApi.apply;
    page.h.fieldApi.apply = async (...args: unknown[]) => { await gate.promise; return apply(...args); };
    if (name === "Fix") page.h.panel.handlers.onApply(id("somthing"));
    else page.h.panel.handlers.onFixAll([id("somthing"), id("recieve")]);
    await page.h.flush();
    await page.answer({ ...CONNECTED, textEpoch: 2 });
    gate.resolve();
    await page.h.advance(1000);
    expect(input.value).toBe(name === "Fix" ? "I typed something here and recieve it." : "I typed something here and receive it.");
    expect(page.h.panel.model?.lastAction).toEqual({ kind: "fixed", count });
  });

  it("leaves an open card where it is when the connection answers", async () => {
    const page = waiting();
    const cards: string[] = [];
    page.h.context.glossUi.showCard = () => { cards.push("open"); };
    page.h.context.glossUi.hideCard = () => { cards.push("closed"); };
    const input = await page.open();
    cards.length = 0;
    input.selectionStart = input.selectionEnd = TEXT.indexOf("somthing") + 2;
    page.h.fire("keydown", input, { key: "Enter", altKey: true, stopPropagation() {} });
    expect(cards.at(-1)).toBe("open");
    await page.answer(CONNECTED);
    expect(cards.at(-1)).toBe("open");
  });
});

describe("Dismiss of an AI fix while the app goes away", () => {
  it("is sent again when the app is back, and the fix stays hidden", async () => {
    let online = true;
    const page = waiting({
      check: (message) => {
        const text = String(message.text ?? "");
        const start = text.indexOf("here");
        if (message.memoryOnly || start < 0) return undefined;
        return {
          ok: true, identity: IDENTITY, textHash: "hash", contextToken: "context",
          suggestions: [{ id: "model-fix", decisionKey: "key-1", category: "error", start, end: start + 4, original: "here", replacement: "there", reason: "", meaningChange: false }],
        };
      },
    });
    const input = await page.open("");
    await page.answer(CONNECTED);
    const original = page.h.send;
    page.h.controller.setEnabled(true, (message: Message) => {
      const reply = original(message);
      return message.type === "check-memory.dismiss" && !online ? { ok: false, error: "unreachable" } : reply;
    });
    page.h.change(input, TEXT);
    await page.h.advance(6000);
    const ai = (page.h.panel.model?.compactItems as Message[]).find((item) => item.suggestion.original === "here");
    expect(ai).toBeDefined();

    online = false;
    page.h.panel.handlers.onDismiss(ai?.id);
    await page.h.flush();
    page.setAnswer({ ok: false, error: "app_closed" });
    page.h.focus(input);
    await page.h.advance(200);
    online = true;
    page.setAnswer({ ...CONNECTED, textEpoch: 0 });
    page.h.focus(input);
    await page.h.advance(8000);
    expect(page.shown()).not.toContain("here");
    expect(page.h.messages.filter((message) => message.type === "check-memory.dismiss").map((message) => message.decisionKey))
      .toEqual(["key-1", "key-1"]);
  });
});
