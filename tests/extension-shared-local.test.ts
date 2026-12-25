import { describe, expect, it, vi } from "vitest";
import { createLazySingleton } from "@/shared/writing/lazy-singleton";
import { createHarperChecker } from "../extension/packaging/harper-checker";

describe("local checker runtime policy", () => {
  it("shares one initialization promise and resets only with a new host runtime", async () => {
    let starts = 0;
    const getEngine = createLazySingleton(async () => ({ instance: ++starts }));
    const first = getEngine();
    expect(getEngine()).toBe(first);
    await expect(first).resolves.toEqual({ instance: 1 });

    const restartedRuntime = createLazySingleton(async () => ({ instance: ++starts }));
    await expect(restartedRuntime()).resolves.toEqual({ instance: 2 });
    expect(starts).toBe(2);
  });

  it("serializes lints through one Harper instance under concurrent requests", async () => {
    let initializationCount = 0;
    let active = 0;
    let maximumActive = 0;
    const checker = createHarperChecker(
      async () => {
        initializationCount += 1;
        return {} as never;
      },
      async (_linter, _text) => {
        void _linter;
        void _text;
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return [];
      },
    );

    const replies = await Promise.all(Array.from({ length: 8 }, (_, index) => checker.handle({
      type: "local-check",
      fieldId: `field-${index}`,
      text: `This is sentence ${index}.`,
    })));
    expect(replies.every((reply) => reply.ok)).toBe(true);
    expect(initializationCount).toBe(1);
    expect(checker.getInitializationCount()).toBe(1);
    expect(maximumActive).toBe(1);
  });

  it("bounds the local queue and reports backpressure explicitly", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const checker = createHarperChecker(
      async () => ({} as never),
      async () => { await hold; return []; },
    );
    const queued = Array.from({ length: 20 }, (_, index) => checker.handle({
      type: "local-check",
      fieldId: `field-${index}`,
      text: `Sentence ${index}.`,
    }));

    await expect(checker.handle({ type: "local-check", fieldId: "overflow", text: "One more sentence." }))
      .resolves.toEqual({ ok: false, fieldId: "overflow", error: "busy" });
    release();
    expect((await Promise.all(queued)).every((reply) => reply.ok)).toBe(true);
  });

  it("reports an unavailable local checker without calling fetch or falling back", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const checker = createHarperChecker(async () => { throw new Error("initialization failed"); });
    const replies = await Promise.all([0, 1].map((index) => checker.handle({
      type: "local-check",
      fieldId: `field-${index}`,
      text: "This is still private.",
    })));

    expect(replies).toEqual([
      { ok: false, fieldId: "field-0", error: "unavailable" },
      { ok: false, fieldId: "field-1", error: "unavailable" },
    ]);
    expect(fetch).not.toHaveBeenCalled();
    // A failed start does not switch the checker off: every question tries again.
    expect(checker.getInitializationCount()).toBe(2);
    fetch.mockRestore();
  });

  it("works again after a start that failed", async () => {
    let starts = 0;
    const checker = createHarperChecker(
      async () => { if ((starts += 1) === 1) throw new Error("initialization failed"); return {} as never; },
      async () => [],
    );
    const ask = () => checker.handle({ type: "local-check", fieldId: "field", text: "A sentence." });
    expect(await ask()).toMatchObject({ ok: false, error: "unavailable" });
    expect(await ask()).toMatchObject({ ok: true });
    expect(await ask()).toMatchObject({ ok: true });
    expect(starts).toBe(2);
  });
});
