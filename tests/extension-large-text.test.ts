import { describe, expect, it } from "vitest";
import { prose } from "./helpers/large-text";
import { harness, type Message } from "./helpers/writing-controller-harness";

// A large paste stays in the browser until "Check with AI". The checker on the
// device sees it as usual.
type H = ReturnType<typeof harness>;
type Field = ReturnType<H["field"]>;

const outside = (h: H) => h.messages.filter((message: Message) => message.type === "check" && message.cacheOnly !== true);
const sent = (h: H) => outside(h).filter((message) => message.memoryOnly !== true).flatMap((message) => message.sentences as string[]);

function put(h: H, input: Field, at: number, added: string, inputType = "insertText") {
  input.selectionStart = at;
  h.fire("beforeinput", input, { isTrusted: true, inputType });
  input.value = input.value.slice(0, at) + added + input.value.slice(at);
  input.selectionStart = at + added.length;
  h.fire("input", input, { isTrusted: true, inputType });
}

function replace(h: H, input: Field, text: string, inputType: string) {
  h.fire("beforeinput", input, { isTrusted: true, inputType });
  input.value = text;
  h.fire("input", input, { isTrusted: true, inputType });
}

for (const inputType of ["insertFromPaste", "insertFromDrop"]) {
  it(`${inputType}: nothing leaves until the person asks, then it goes once`, async () => {
    const h = harness({ fieldKind: "editable" });
    const input = h.field("");
    await h.flush();
    put(h, input, 0, prose(2600), inputType);
    await h.advance(20_000);
    expect(outside(h)).toEqual([]);
    expect(h.messages.some((message) => message.type === "local-check")).toBe(true);
    expect(h.panel.model).toMatchObject({ aiWaits: true, canCheckAll: false, waiting: false, scanning: false, notChecked: "" });

    // Another field and back: still nothing.
    h.field("");
    await h.advance(6000);
    h.focus(input);
    await h.advance(20_000);
    expect(outside(h)).toEqual([]);

    h.panel.handlers.onCheckAi();
    await h.advance(60_000);
    const once = sent(h);
    expect(once.length).toBeGreaterThan(25);
    expect(new Set(once).size).toBe(once.length);
    expect(h.panel.model).toMatchObject({ aiWaits: false });

    // Cut and pasted again: no question and no request.
    const text = input.value;
    replace(h, input, "", "deleteByCut");
    put(h, input, 0, text, inputType);
    await h.advance(20_000);
    expect(sent(h)).toEqual(once);
    expect(h.panel.model).toMatchObject({ aiWaits: false });
  });
}

describe("around a paste that waits", () => {
  async function pasted() {
    const h = harness({ fieldKind: "editable" });
    const input = h.field("");
    await h.flush();
    put(h, input, 0, prose(2600), "insertFromPaste");
    await h.advance(6000);
    return { h, input };
  }

  it("what the person types next is checked by itself", async () => {
    const { h, input } = await pasted();
    for (const letter of " She go home yesterday.") put(h, input, input.value.length, letter);
    await h.advance(6000);
    expect(sent(h)).toEqual(["She go home yesterday."]);
    expect(h.panel.model).toMatchObject({ aiWaits: true });
  });

  it("undo and redo send nothing", async () => {
    const { h, input } = await pasted();
    const text = input.value;
    replace(h, input, "", "historyUndo");
    await h.advance(6000);
    replace(h, input, text, "historyRedo");
    await h.advance(20_000);
    expect(outside(h)).toEqual([]);
    expect(h.panel.model).toMatchObject({ aiWaits: true });
  });

  it("small pastes add up", async () => {
    const h = harness({ fieldKind: "editable" });
    const input = h.field("");
    await h.flush();
    for (let part = 0; part < 14; part += 1) {
      put(h, input, input.value.length, `${prose(280, `part${part}`)} `, "insertFromPaste");
      await h.advance(6000);
    }
    expect(sent(h).join(" ").length).toBeGreaterThan(1000);
    expect(sent(h).join(" ").length).toBeLessThanOrEqual(2000);
    expect(h.panel.model).toMatchObject({ aiWaits: true });
  });

  it("a small paste under a long quote of the page is still small", async () => {
    const h = harness({ fieldKind: "editable" });
    const input = h.field(`\n\n${prose(4000, "quoted")}`);
    await h.flush();
    put(h, input, 0, "We was late again. She go home.", "insertFromPaste");
    await h.advance(6000);
    expect(sent(h)).toEqual(["We was late again.", "She go home."]);
  });

  it("Check all text includes it", async () => {
    const { h } = await pasted();
    h.panel.handlers.onCheckAll();
    await h.advance(60_000);
    expect(sent(h).length).toBeGreaterThan(25);
  });
});
