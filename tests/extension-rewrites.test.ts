// What a person sees in a field of the browser when AI has a clearer version
// of a sentence, and when AI cannot answer at all.
import { describe, expect, it } from "vitest";
import { harness, type FakeInput, type Message } from "./helpers/writing-controller-harness";

const IDENTITY = { learnerId: "learner-a", origin: "https://gloss.test" };
const HEAVY = "Due to the fact that the parts were late, we did not start yet.";
const CLEAR = "The parts were late, so we did not start yet.";
const EXPRESSION = { id: "ai-expression", category: "expression", original: "start", replacement: "get going", meaning: "to begin" };
const REWRITE = { id: "ai-rewrite", category: "style", original: HEAVY, replacement: CLEAR, decisionKey: "k".repeat(64) };

function page(options: { model?: Message[]; check?: Message; misspelled?: string } = {}) {
  const h = harness({
    geometryRects: true, fieldKind: "textarea",
    localSuggestions: (text) => {
      const start = options.misspelled ? text.indexOf(options.misspelled) : -1;
      return start < 0 ? [] : [{
        id: "local-typo", category: "error", start, end: start + options.misspelled!.length,
        original: options.misspelled, replacement: "parts", reason: "Spelling.", meaningChange: false,
      }];
    },
    handler: (message) => {
      if (message.type !== "check" || message.memoryOnly) return undefined;
      if (options.check) return options.check;
      return {
        ok: true, identity: IDENTITY, textHash: "hash", contextToken: "context",
        suggestions: (options.model ?? []).flatMap((item) => {
          const start = message.text.indexOf(item.original);
          return start < 0 ? [] : [{ reason: "Too long.", meaningChange: false, ...item, start, end: start + item.original.length }];
        }),
      };
    },
  });
  const rows = () => (h.panel.model?.compactItems ?? []).map((item: Message) => item.suggestion.replacement);
  return {
    h, rows,
    async type(text: string): Promise<FakeInput> {
      const input = h.field("");
      await h.flush();
      h.change(input, text);
      await h.advance(4000);
      return input;
    },
  };
}
const paid = (h: ReturnType<typeof harness>) => h.messages.filter((message) => message.type === "check" && !message.memoryOnly);

describe("a clearer version of a sentence in a browser field", () => {
  it("appears by itself after a pause: a blue line, the AI tab and the counter, from one request", async () => {
    const { h, rows } = page({ model: [REWRITE] });
    await h.flush();
    const input = h.field("");
    await h.flush();
    h.change(input, HEAVY);
    await h.advance(4000);
    expect(h.panel.isOpen()).toBe(false);
    expect(rows()).toEqual([CLEAR]);
    expect(h.panel.model?.counts).toMatchObject({ checks: 0, ai: 1 });
    expect((h.lines.at(-1) as Message[])).toEqual([expect.objectContaining({ kind: "ai" })]);
    await h.advance(10_000);
    expect(paid(h)).toHaveLength(1);
  });

  it("is applied by Accept", async () => {
    const { h, type } = page({ model: [REWRITE] });
    const input = await type(HEAVY);
    h.panel.handlers.onApply(h.panel.model!.compactItems[0].suggestion.id);
    await h.advance(50);
    expect(input.value).toBe(CLEAR);
  });

  it("is all AI offers: no other word for a part of a correct sentence", async () => {
    const { h, rows, type } = page({ model: [EXPRESSION] });
    await type(HEAVY);
    expect(paid(h)).toHaveLength(1);
    expect(rows()).toEqual([]);
  });

  it("is shown only after its own text passed the check of this device, and fixed when that found a mistake", async () => {
    const flawed = CLEAR.replace("were", "was");
    const { h, rows, type } = page({ misspelled: "parts was", model: [{ ...REWRITE, replacement: flawed }] });
    const input = await type(HEAVY);
    // The fixture's fix: "parts was" to "parts", so the wrong word never shows.
    expect(rows()).toEqual([flawed.replace("parts was", "parts")]);
    h.panel.handlers.onApply(h.panel.model!.compactItems[0].suggestion.id);
    await h.advance(50);
    expect(input.value).toBe(flawed.replace("parts was", "parts"));
  });

  it("keeps the rewrite in the list when a correction is dismissed and restored", async () => {
    const wrong = HEAVY.replace("parts", "partz");
    const { h, rows, type } = page({ misspelled: "partz", model: [{ ...REWRITE, original: wrong }] });
    await type(wrong);
    expect(rows()).toEqual(["parts", CLEAR]);
    h.panel.handlers.onDismiss("local-typo");
    await h.advance(50);
    expect(rows()).toEqual([CLEAR]);
    h.panel.handlers.onUndo();
    await h.advance(50);
    expect(rows()).toEqual(["parts", CLEAR]);
    expect(paid(h)).toHaveLength(1);
  });

  it("does not come back after Dismiss, not even when the model gives it again", async () => {
    const { h, rows, type } = page({ model: [REWRITE] });
    const input = await type(HEAVY);
    h.panel.handlers.onDismiss(h.panel.model!.compactItems[0].suggestion.id);
    await h.advance(50);
    expect(rows()).toEqual([]);
    expect(h.messages.filter((message) => message.type === "check-memory.dismiss").map((message) => message.decisionKey)).toEqual([REWRITE.decisionKey]);
    h.change(input, `${HEAVY} See you soon.`);
    await h.advance(4000);
    expect(rows()).toEqual([]);
  });
});

describe("when AI cannot answer", () => {
  const RETRY_AT = 1_800_000_000_000 + 3_600_000;
  const failures: [string, Message, string][] = [
    ["the daily limit is used up", { ok: false, error: "rate_limited", task: "writing", retryAt: RETRY_AT, fallbackConfigured: false }, "AI asked to wait"],
    ["there is no key", { ok: false, error: "provider_key_missing" }, "AI is off"],
    ["no model is chosen", { ok: false, error: "model_not_selected" }, "No model chosen"],
    ["the check fails", { ok: false, error: "check_failed" }, "Check didn't finish"],
  ];

  it.each(failures)("the badge and the card say so on every tab: %s", async (_what, check, words) => {
    const { h, type } = page({ check, misspelled: "partz" });
    await type(HEAVY.replace("parts", "partz"));
    for (const tab of ["ai", "checks", "learning"]) {
      h.panel.tab(tab);
      await h.advance(50);
      expect(h.panel.model?.problem, tab).toBe(true);
      expect(`${h.panel.model?.problemLine?.text} ${h.panel.model?.problemLine?.reason}`, tab).toContain(words);
    }
  });
});
