import { describe, expect, it, vi } from "vitest";
import { createApi } from "../extension/lib/api.mjs";
import { Deferred, harness, type Message } from "./helpers/writing-controller-harness";

const identity = { learnerId: "learner-a", origin: "https://gloss.test" };
const answerFor = (message: Message) => {
  const text = String(message.text);
  return {
    ok: true, identity, textHash: "hash", contextToken: "token",
    suggestions: [...text.matchAll(/\bgo\b/gu)].map(({ index }) => ({
      id: `fix-${index}`, category: "error", start: index, end: index + 2, original: "go", replacement: "went", meaningChange: false,
    })),
  };
};

function page(epoch = 0) {
  const waiting: { message: Message; reply: Deferred<Message> }[] = [];
  const drawn = new Map<unknown, Message[]>();
  const h = harness({ geometryRects: true, handler: (message) => {
    if (message.type === "status") return { ok: true, ...identity, identity, textEpoch: epoch };
    if (message.type !== "check" || message.memoryOnly) return undefined;
    const reply = new Deferred<Message>();
    waiting.push({ message, reply });
    return reply.promise;
  } });
  h.context.glossUi.setLines = (state: Message, lines: Message[]) => { drawn.set(state.element, lines); };
  return {
    h, waiting,
    sent: () => waiting.map(({ message }) => message.sentences),
    lines: (input: unknown) => (drawn.get(input) ?? []).filter((line) => line.kind === "correction").length,
    async answer(index = 0) {
      waiting[index].reply.resolve(answerFor(waiting[index].message));
      await h.flush();
      await h.advance(50);
    },
  };
}

describe("a late answer", () => {
  it("waits for a slow model on this computer longer than that model may take", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const api = createApi({
      fetch: async () => new Response(JSON.stringify({ textHash: "a".repeat(64), suggestions: [] })),
      resolveOrigin: async () => ({ origin: "http://localhost:3000" }), randomId: () => "r",
    });
    await api.check("A sentence to check.");
    // The engine itself gives a local model 75 seconds and a fallback 20 more.
    expect(Math.max(...timeout.mock.calls.map(([ms]) => ms))).toBeGreaterThanOrEqual(100_000);
    timeout.mockRestore();
  });

  for (const epoch of [0, 3]) {
    it(`is shown in a field the person has left (texts cleared ${epoch} times)`, async () => {
      const { h, waiting, lines, answer } = page(epoch);
      const first = h.field("");
      await h.flush();
      h.change(first, "She go home yesterday.");
      await h.advance(3_000);
      expect(waiting).toHaveLength(1);
      h.field("");
      await h.advance(60_000);
      await answer();
      expect(lines(first)).toBe(1);
      h.focus(first);
      await h.flush();
      await h.advance(3_000);
      expect(lines(first)).toBe(1);
      expect(waiting).toHaveLength(1);
    });

    it(`is not shown for a text that changed meanwhile (texts cleared ${epoch} times)`, async () => {
      const { h, lines, answer } = page(epoch);
      const first = h.field("");
      await h.flush();
      h.change(first, "She go home yesterday.");
      await h.advance(3_000);
      h.change(first, "He will go home.");
      await h.advance(20);
      await answer();
      expect(lines(first)).toBe(0);
    });
  }
});

describe("the last phrase", () => {
  const leaves = {
    "for another field": (h: ReturnType<typeof harness>) => { h.field(""); },
    "for the page itself": (h: ReturnType<typeof harness>) => {
      const input = h.document.activeElement!;
      h.document.activeElement = null;
      h.fire("focusout", input);
    },
  };
  for (const epoch of [0, 3]) {
    for (const [where, leave] of Object.entries(leaves)) {
      it(`is checked when the person leaves ${where} at once (texts cleared ${epoch} times)`, async () => {
        const { h, sent, lines, answer } = page(epoch);
        const input = h.field("");
        await h.flush();
        h.change(input, "She go home yesterday");
        await h.advance(50);
        leave(h);
        await h.advance(5_000);
        expect(sent()).toEqual([["She go home yesterday"]]);
        await answer();
        expect(lines(input)).toBe(1);
        await h.advance(60_000);
        expect(sent()).toHaveLength(1);
      });
    }
  }

  it("waits for its turn behind two checks on their way", async () => {
    const { h, sent, answer, lines } = page();
    const input = h.field("");
    await h.flush();
    for (const text of ["I go home. S", "I go home. She go home. W", "I go home. She go home. We go home"]) {
      h.change(input, text);
      await h.advance(20);
    }
    h.field("");
    await h.advance(5_000);
    expect(sent()).toEqual([["I go home."], ["She go home."]]);
    await answer(0);
    await h.advance(100);
    expect(sent().at(-1)).toEqual(["We go home"]);
    await answer(1);
    await answer(2);
    expect(lines(input)).toBe(3);
  });

  it("of the page is still never sent by leaving", async () => {
    const { h, sent } = page();
    h.field("The page wrote this secret text.");
    await h.advance(100);
    h.field("");
    await h.advance(10_000);
    expect(sent()).toEqual([]);
  });
});
