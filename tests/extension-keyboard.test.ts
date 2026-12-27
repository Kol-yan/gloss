import { describe, expect, it } from "vitest";
import { harness } from "./helpers/writing-controller-harness";

const TEXT = "I typed somthing here.";
const START = TEXT.indexOf("somthing");

function readyPage() {
  const h = harness({
    geometryRects: true,
    fieldKind: "textarea",
    handler: (message) => message.type === "local-check"
      ? {
        ok: true,
        fieldId: message.fieldId,
        text: message.text,
        suggestions: [{
          id: "fix-somthing", category: "error", start: START, end: START + 8,
          original: "somthing", replacement: "something", reason: "Test correction.", meaningChange: false,
        }],
      }
      : undefined,
  });
  return h;
}

describe("extension keyboard shortcuts", () => {
  it("opens a suggestion only for an unhandled, non-repeating plain Alt+Enter at its caret", async () => {
    const h = readyPage();
    const cards: string[] = [];
    h.context.glossUi.showCard = () => { cards.push("open"); };
    const input = h.field(TEXT);
    await h.advance(1000);
    input.selectionStart = input.selectionEnd = START + 2;

    let prevented = false;
    let stopped = false;
    h.fire("keydown", input, {
      key: "Enter", altKey: true, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
    });
    expect(cards).toEqual(["open"]);
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);

    const ignored = [
      { key: "Enter", altKey: true, repeat: true },
      { key: "Enter", altKey: true, defaultPrevented: true },
      { key: "Enter", altKey: true, isComposing: true },
      { key: "Enter", altKey: true, keyCode: 229 },
      { key: "Enter", altKey: true, ctrlKey: true },
      { key: "Enter", altKey: true, metaKey: true },
      { key: "Enter", altKey: true, shiftKey: true },
    ];
    for (const detail of ignored) {
      let cancelled = false;
      h.fire("keydown", input, {
        ...detail,
        preventDefault() { cancelled = true; },
      });
      expect(cancelled, JSON.stringify(detail)).toBe(false);
    }
    expect(cards).toEqual(["open"]);
  });

  it("leaves an Alt+Enter at an ineligible caret to the host", async () => {
    const h = readyPage();
    const cards: string[] = [];
    h.context.glossUi.showCard = () => { cards.push("open"); };
    const input = h.field(TEXT);
    await h.advance(1000);
    input.selectionStart = input.selectionEnd = TEXT.length;

    let prevented = false;
    let stopped = false;
    h.fire("keydown", input, {
      key: "Enter", altKey: true, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; },
    });

    expect(cards).toEqual([]);
    expect(prevented).toBe(false);
    expect(stopped).toBe(false);
  });

  it("does not claim normal Tab or modified and composing Escape keys", async () => {
    const h = readyPage();
    const input = h.field(TEXT);
    await h.advance(1000);
    const closeCalls: unknown[] = [];
    h.context.glossUi.showCard = () => undefined;
    h.context.glossUi.hideCard = (options: unknown) => { closeCalls.push(options); };
    input.selectionStart = input.selectionEnd = START + 2;
    h.fire("keydown", input, { key: "Enter", altKey: true, stopPropagation() {} });

    for (const detail of [
      { key: "Tab" },
      { key: "Escape", ctrlKey: true },
      { key: "Escape", metaKey: true },
      { key: "Escape", altKey: true },
      { key: "Escape", shiftKey: true },
      { key: "Escape", isComposing: true },
      { key: "Escape", keyCode: 229 },
      { key: "Escape", repeat: true },
      { key: "Escape", defaultPrevented: true },
    ]) {
      let prevented = false;
      let stopped = false;
      h.fire("keydown", input, {
        ...detail,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
      });
      expect(prevented, JSON.stringify(detail)).toBe(false);
      expect(stopped, JSON.stringify(detail)).toBe(false);
    }
    expect(closeCalls).toEqual([]);
  });

  it("closes its card on Escape before the page can stop the key, and takes nothing", async () => {
    const h = readyPage();
    const input = h.field(TEXT);
    await h.advance(1000);
    let closed = 0;
    h.context.glossUi.showCard = () => undefined;
    h.context.glossUi.hideCard = () => { closed += 1; };
    input.selectionStart = input.selectionEnd = START + 2;
    h.fire("keydown", input, { key: "Enter", altKey: true, stopPropagation() {} });
    closed = 0;
    let taken = false;
    h.fire("keydown", input, {
      key: "Escape", preventDefault() { taken = true; }, stopPropagation() { taken = true; },
    });
    expect(closed).toBeGreaterThan(0);
    expect(taken).toBe(false);
  });

  it("clears the field badge when focus moves to an ordinary host control", async () => {
    const h = readyPage();
    h.field(TEXT);
    await h.advance(1000);
    const hostControl = new h.context.Element("BUTTON");
    h.document.activeElement = hostControl;
    h.fire("focusin", hostControl);

    expect(h.panel.field).toBe(null);
  });
});
