import { expect, it } from "vitest";
import { harness, type Message } from "./helpers/writing-controller-harness";

const WRONG = "We goed home and buyed food.";
const RIGHT = "We went home and bought food.";

async function offered() {
  const h = harness({
    geometryRects: true,
    handler: (message) => {
      if (message.type !== "check") return undefined;
      const start = String(message.text).indexOf(WRONG);
      return {
        ok: true, identity: { learnerId: "learner-a", origin: "https://gloss.test" }, textHash: "hash", contextToken: "token",
        suggestions: start < 0 ? [] : [{
          id: "fix-sentence", category: "error", start, end: start + WRONG.length,
          original: WRONG, replacement: RIGHT, reason: "Grammar.", meaningChange: false,
        }],
      };
    },
  });
  const input = h.field("");
  await h.flush();
  h.change(input, WRONG);
  await h.advance(4_000);
  h.panel.openRail();
  h.panel.tab("ai");
  await h.flush();
  await h.advance(16);
  const group = (h.panel.model?.compactItems as Message[]).find((item) => item.group);
  expect(group?.suggestion.replacement).toBe(RIGHT);
  const decisions = () => h.messages.filter((message) => message.type === "decide").map(({ id, decision }) => [id, decision]);
  return { h, input, id: group?.id, decisions };
}

it("tells gloss that the person accepted the AI wording of a sentence", async () => {
  const { h, input, id, decisions } = await offered();
  h.panel.handlers.onApply(id);
  await h.flush();
  expect(input.value).toBe(RIGHT);
  expect(decisions()).toEqual([["fix-sentence", "accepted"]]);
});

it("tells gloss nothing when the field did not take the wording", async () => {
  const { h, input, id, decisions } = await offered();
  h.fieldApi.apply = async () => ({ ok: false, reason: "rejected" });
  h.panel.handlers.onApply(id);
  await h.flush();
  expect(input.value).toBe(WRONG);
  expect(decisions()).toEqual([]);
});
