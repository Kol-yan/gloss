import { describe, expect, it, vi } from "vitest";
import { CHECK_DETACH_EVENT } from "../desktop/src/automatic-check";
import type { Suggestion } from "../src/shared/contracts";
import { macCheck } from "./helpers/mac-check-harness";
import { Deferred, harness } from "./helpers/writing-controller-harness";

const first = "She go to school.";
const latest = "She go to school on Monday.";
const finding: Suggestion = {
  id: "local-go", source: "local", category: "error", start: 4, end: 6,
  original: "go", replacement: "goes", reason: "Use goes with she.", meaning: null, meaningChange: false,
};
const local = (text: string) => text.startsWith("She go ") ? [finding] : [];

describe("waiting for a built-in writing model", () => {
  it("keeps desktop rules visible and sends only the latest sentence after loading", async () => {
    const warm = Promise.withResolvers<boolean>();
    const modelLoading = vi.fn(() => warm.promise);
    const h = macCheck({ modelLoading, local, answerMs: 10 });
    try {
      await h.field("", { origin: "focus" });
      expect(modelLoading).not.toHaveBeenCalled();
      await h.field(first);
      await h.advance(500);
      expect(modelLoading).toHaveBeenCalledOnce();
      expect(h.paid()).toHaveLength(0);
      expect(h.last()).toMatchObject({ text: first, suggestions: [expect.objectContaining({ original: "go" })] });
      await h.field(latest);
      await h.advance(600);
      expect(h.paid()).toHaveLength(0);
      expect(h.last()).toMatchObject({ text: latest, suggestions: [expect.objectContaining({ original: "go" })] });

      warm.resolve(false);
      await h.emit("test-flush", null);
      await h.advance(1_000);
      expect(h.paid().map(({ sentences }) => sentences)).toEqual([[latest]]);
    } finally {
      h.stop();
    }
  });

  it("drops a desktop check if its field detaches during loading", async () => {
    const warm = Promise.withResolvers<boolean>();
    const h = macCheck({ modelLoading: () => warm.promise });
    try {
      await h.field(first);
      await h.advance(500);
      await h.emit(CHECK_DETACH_EVENT, 5);
      warm.resolve(false);
      await h.emit("test-flush", null);
      await h.advance(2_000);
      expect(h.paid()).toHaveLength(0);
    } finally {
      h.stop();
    }
  });

  it("keeps extension underlines and sends one current batch after two readiness requests", async () => {
    const waiting = new Deferred<unknown>();
    const ready = new Deferred<unknown>();
    const identity = { origin: "http://127.0.0.1:43190", learnerId: "learner-a" };
    let warms = 0;
    const h = harness({
      identity, geometryRects: true, fieldKind: "textarea", localSuggestions: local,
      handler: (message) => {
        if (message.type === "status") return { ok: true, ...identity, localDesktop: true };
        if (message.type === "warm-writing-model") return (++warms === 1 ? waiting : ready).promise;
        if (message.type === "check" && !message.memoryOnly) {
          return { ok: true, identity, textHash: "current-text", suggestions: [] };
        }
      },
    });
    const paid = () => h.messages.filter((message) => message.type === "check" && !message.memoryOnly);
    const field = h.field("");
    await h.flush();
    expect(warms).toBe(0);
    h.change(field, first);
    await h.advance(750);
    expect(warms).toBe(1);
    expect(paid()).toHaveLength(0);
    expect(h.lines.at(-1)?.length).toBeGreaterThan(0);
    waiting.resolve({ ok: true, loading: true });
    h.change(field, latest);
    await h.advance(750);
    expect(warms).toBe(2);
    expect(paid()).toHaveLength(0);
    expect(h.lines.at(-1)?.length).toBeGreaterThan(0);
    ready.resolve({ ok: true, loading: false });
    await h.flush();
    await h.advance(1_500);
    expect(paid().map(({ sentences }) => [...sentences])).toEqual([[latest]]);
    expect(h.messages.filter((message) => message.type === "warm-writing-model")).toEqual([
      { type: "warm-writing-model", expectedIdentity: identity, knownEpoch: 0 },
      { type: "warm-writing-model", expectedIdentity: identity, knownEpoch: 0 },
    ]);
  });
});
