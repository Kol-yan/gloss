import { describe, expect, it } from "vitest";
import { harness, type Message } from "./helpers/writing-controller-harness";

// After an edit only the sentences the person changed may leave the browser.
const QUOTE = "On Monday Anna wrote:\n> The contract number is 4417. Please keep it between us.\n> She want to sign on Friday.";
const REPLY = `\n\n${QUOTE}`;
const FORM = "My name is Anna Smith. I live at 12 Green Street. My order never arrived.";
const QUOTE_WORDS = ["contract", "4417", "between us", "Friday", "Monday", "Anna"];

const onDevice = (message: Message) => message.type === "local-check" || message.cacheOnly === true;
const leftTheBrowser = (h: ReturnType<typeof harness>) => h.messages.filter((message) => !onDevice(message));
const checked = (h: ReturnType<typeof harness>) =>
  h.messages.filter((message) => message.type === "check" && !message.memoryOnly).map((message) => message.sentences as string[]);

function expectNoQuote(h: ReturnType<typeof harness>) {
  const sent = JSON.stringify(leftTheBrowser(h));
  for (const part of QUOTE_WORDS) expect(sent).not.toContain(part);
}

for (const epoch of [0, 4]) {
  const options = (extra: Parameters<typeof harness>[0] = {}): Parameters<typeof harness>[0] => ({
    fieldKind: "editable",
    ...extra,
    handler: (message) => {
      const own = extra.handler?.(message);
      if (own !== undefined) return own;
      return message.type === "status" && epoch
        ? { ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" }, textEpoch: epoch } : undefined;
    },
  });
  // Typing places the caret after the new text, as a browser does.
  const type = (h: ReturnType<typeof harness>, input: ReturnType<ReturnType<typeof harness>["field"]>, at: number, added: string, inputType = "insertText") => {
    input.selectionStart = at;
    h.fire("beforeinput", input, { isTrusted: true, inputType });
    input.value = input.value.slice(0, at) + added + input.value.slice(at);
    input.selectionStart = at + added.length;
    h.fire("input", input, { isTrusted: true, inputType });
  };

  describe(`only changed sentences are sent, text epoch ${epoch}`, () => {
    it("keeps the quoted letter on the page while the reply above it is checked", async () => {
      const h = harness(options());
      const input = h.field(REPLY);
      await h.flush();
      type(h, input, 0, "She go home yesterday.");
      await h.advance(6000);
      type(h, input, 22, " Then we was late.");
      await h.advance(6000);
      expect(checked(h)).toEqual([["She go home yesterday."], ["Then we was late."]]);
      expectNoQuote(h);
    });

    it("sends one sentence of a form the site filled in, not its neighbours", async () => {
      const h = harness(options());
      const input = h.field(FORM);
      await h.flush();
      type(h, input, FORM.indexOf("Street") + "Street".length, " North");
      await h.advance(6000);
      expect(checked(h)).toEqual([["I live at 12 Green Street North."]]);
    });

    it("tells a sentence typed letter by letter from the text right behind it", async () => {
      const h = harness(options());
      const input = h.field(FORM);
      await h.flush();
      for (const [at, letter] of [..."She go home yesterday. "].entries()) type(h, input, at, letter);
      await h.advance(6000);
      expect(checked(h)).toEqual([["She go home yesterday."]]);
      type(h, input, input.value.length, " ");
      for (const letter of "It are late.") type(h, input, input.value.length, letter);
      await h.advance(6000);
      expect(checked(h).slice(1)).toEqual([["It are late."]]);
    });

    it("sends every sentence typed before the pause", async () => {
      const h = harness(options());
      const input = h.field(REPLY);
      await h.flush();
      for (const [at, letter] of [..."She go home yesterday. Then we was late. "].entries()) type(h, input, at, letter);
      await h.advance(6000);
      expect(checked(h)).toEqual([["She go home yesterday.", "Then we was late."]]);
      expectNoQuote(h);
    });

    it("treats pasted text as changed", async () => {
      const h = harness(options());
      const input = h.field(REPLY);
      await h.flush();
      type(h, input, 0, "I has read it twice. We agrees with this.", "insertFromPaste");
      await h.advance(6000);
      expect(checked(h)).toEqual([["I has read it twice.", "We agrees with this."]]);
      expectNoQuote(h);
    });

    it("does not count a quote the page added while the field had focus", async () => {
      const h = harness(options());
      const input = h.field("");
      await h.flush();
      // Mail pages open the shortened quote with a script and no input event.
      input.value = REPLY;
      type(h, input, 0, "She go home yesterday.");
      await h.advance(6000);
      expect(checked(h)).toEqual([["She go home yesterday."]]);
      expectNoQuote(h);
    });

    it("sends nothing when Enter only breaks the quote in two", async () => {
      const h = harness(options());
      const input = h.field(REPLY);
      await h.flush();
      type(h, input, REPLY.indexOf(" number is 4417"), "\n", "insertParagraph");
      await h.advance(6000);
      expect(checked(h)).toEqual([]);
      expectNoQuote(h);
    });

    it("leaves the neighbours out when a sentence between them is deleted", async () => {
      const h = harness(options());
      const input = h.field(FORM);
      await h.flush();
      const from = FORM.indexOf(" I live");
      const to = FORM.indexOf(" My order");
      input.selectionStart = to;
      h.fire("beforeinput", input, { isTrusted: true, inputType: "deleteContentBackward" });
      input.value = FORM.slice(0, from) + FORM.slice(to);
      input.selectionStart = from;
      h.fire("input", input, { isTrusted: true, inputType: "deleteContentBackward" });
      await h.advance(6000);
      expect(checked(h)).toEqual([]);
    });

    it("sends only changed sentences as evidence of own words", async () => {
      const h = harness(options());
      const input = h.field(REPLY);
      await h.flush();
      type(h, input, 0, "She go home yesterday.");
      h.panel.openRail();
      h.panel.tab("learning");
      await h.advance(6000);
      const evidence = h.messages.filter((message) => message.type === "writing-evidence");
      expect(evidence.map((message) => message.text)).toEqual(["She go home yesterday."]);
      expectNoQuote(h);
    });

    it("checks the whole field on request, once", async () => {
      const h = harness(options());
      const input = h.field(FORM);
      await h.flush();
      type(h, input, FORM.indexOf("Street") + "Street".length, " North");
      await h.advance(6000);
      expect(h.panel.model).toMatchObject({ notChecked: "Only your changes were checked.", canCheckAll: true });
      h.panel.handlers.onCheckAll();
      await h.advance(6000);
      expect(checked(h).slice(1)).toEqual([["My name is Anna Smith.", "My order never arrived."]]);
      expect(h.panel.model).toMatchObject({ notChecked: "", canCheckAll: false });
      // Nothing that has an answer goes out again: not on focus, not with the next edit.
      h.field("");
      await h.advance(100);
      h.focus(input);
      await h.advance(6000);
      type(h, input, 0, "Hello to all of you. ");
      await h.advance(6000);
      expect(checked(h).slice(2)).toEqual([["Hello to all of you."]]);
    });

    it("offers the whole check before anything was changed", async () => {
      const h = harness(options());
      h.field(FORM);
      await h.advance(6000);
      expect(checked(h)).toEqual([]);
      expect(h.panel.model).toMatchObject({ notChecked: "gloss checks only what you change.", canCheckAll: true });
      h.panel.handlers.onCheckAll();
      await h.advance(6000);
      expect(checked(h)).toEqual([["My name is Anna Smith.", "I live at 12 Green Street.", "My order never arrived."]]);
    });

    it("repeats only the changed sentence when its check failed", async () => {
      let failing = true;
      const h = harness(options({ handler: (message) =>
        message.type === "check" && failing ? { ok: false, error: "unavailable" } : undefined }));
      const input = h.field(REPLY);
      await h.flush();
      type(h, input, 0, "She go home yesterday.");
      await h.advance(6000);
      failing = false;
      h.panel.handlers.onStatusAction();
      await h.advance(6000);
      expect(checked(h)).toEqual([["She go home yesterday."], ["She go home yesterday."]]);
      expectNoQuote(h);
    });
  });
}

it("still sends a sentence the person typed before a pause cancelled its check", async () => {
  const h = harness();
  const input = h.field("");
  await h.flush();
  h.change(input, "She go home yesterday.");
  h.change(input, "");
  h.change(input, "She go home yesterday.", "historyUndo");
  h.change(input, "She go home yesterday. Then we was late.");
  await h.advance(6000);
  expect(checked(h).flat().sort()).toEqual(["She go home yesterday.", "Then we was late."]);
});
