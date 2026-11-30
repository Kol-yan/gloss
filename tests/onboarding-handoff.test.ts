import { describe, expect, it, vi } from "vitest";
import { createPracticeHandoff, type PracticeHandoffView } from "@/features/onboarding/practice-handoff";
import { whenMorphEnds } from "@/features/onboarding/word-line-motion";

type Completion = { ok: true; data: object } | { ok: false; code: string; message: string };

// Lets promise callbacks that the code under test queued run before the assertions.
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const SAVE_FAILURE = "We couldn't save that. Please try again.";
const saved = async (): Promise<Completion> => ({ ok: true, data: {} });

function harness(complete: () => Promise<Completion> = saved) {
  const views: PracticeHandoffView[] = [];
  const save = vi.fn(complete);
  const open = vi.fn();
  const handoff = createPracticeHandoff({ complete: save, open, report: view => views.push(view) });
  return { handoff, complete: save, open, views, last: () => views.at(-1) };
}

describe("practice handoff from the word map", () => {
  it("one click starts the closing morph, and its end opens practice without a second confirmation", async () => {
    const { handoff, complete, open, last } = harness();
    handoff.start({ autoOpen: true });
    expect(last()).toMatchObject({ phase: "morphing" });
    expect(complete).not.toHaveBeenCalled();
    handoff.morphEnded();
    await settle();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(last()).toMatchObject({ phase: "opened", message: null });
  });

  it("a repeated click or a repeated morph end never completes onboarding twice", async () => {
    const { handoff, complete, open } = harness();
    handoff.start({ autoOpen: true });
    handoff.start({ autoOpen: true });
    handoff.morphEnded();
    handoff.morphEnded();
    await settle();
    handoff.open();
    await settle();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("with no words on the line the morph end waits for an explicit Open practice", async () => {
    const { handoff, complete, open, last } = harness();
    handoff.start({ autoOpen: false });
    handoff.morphEnded();
    await settle();
    expect(complete).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ phase: "waiting" });
    handoff.open();
    await settle();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("a morph end before any click does nothing", async () => {
    const { handoff, complete, open, views } = harness();
    handoff.morphEnded();
    await settle();
    expect(complete).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(views).toEqual([]);
  });

  it("a failed completion stays retryable from the same place and then opens practice", async () => {
    let calls = 0;
    const { handoff, complete, open, last } = harness(async () => {
      calls += 1;
      return calls === 1 ? { ok: false, code: "internal", message: SAVE_FAILURE } : { ok: true, data: {} };
    });
    handoff.start({ autoOpen: true });
    handoff.morphEnded();
    await settle();
    expect(last()).toEqual({ phase: "failed", message: SAVE_FAILURE, sessionLost: false });
    expect(open).not.toHaveBeenCalled();
    handoff.open();
    await settle();
    expect(complete).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(1);
    expect(last()).toMatchObject({ phase: "opened" });
  });

  it("a thrown completion error becomes the safe save message", async () => {
    const { handoff, open, last } = harness(async () => { throw new Error("private stack trace"); });
    handoff.start({ autoOpen: true });
    handoff.morphEnded();
    await settle();
    expect(last()).toMatchObject({ phase: "failed", message: SAVE_FAILURE });
    expect(JSON.stringify(last())).not.toContain("private stack trace");
    expect(open).not.toHaveBeenCalled();
  });

  it("an expired guest session is reported as a lost session, not as a retry", async () => {
    const { handoff, open, last } = harness(async () => ({ ok: false, code: "unauthorized", message: "Your session expired." }));
    handoff.start({ autoOpen: true });
    handoff.morphEnded();
    await settle();
    expect(last()).toEqual({ phase: "failed", message: null, sessionLost: true });
    expect(open).not.toHaveBeenCalled();
  });

  it("leaving the screen during the save neither reports nor navigates", async () => {
    let finish!: (value: Completion) => void;
    const { handoff, open, views } = harness(() => new Promise<Completion>(resolve => { finish = resolve; }));
    handoff.start({ autoOpen: true });
    handoff.morphEnded();
    handoff.dispose();
    const reported = views.length;
    finish({ ok: true, data: {} });
    await settle();
    expect(open).not.toHaveBeenCalled();
    expect(views).toHaveLength(reported);
  });

  it("Back from a waiting closing returns to idle, and the map can start it again", async () => {
    const { handoff, complete, last } = harness();
    handoff.start({ autoOpen: false });
    handoff.morphEnded();
    handoff.reset();
    expect(last()).toMatchObject({ phase: "idle" });
    handoff.start({ autoOpen: true });
    expect(last()).toMatchObject({ phase: "morphing" });
    handoff.morphEnded();
    await settle();
    expect(complete).toHaveBeenCalledTimes(1);
  });
});

describe("closing morph end", () => {
  it("reduced motion or a resize ends the morph on the next microtask, never synchronously", async () => {
    const onEnd = vi.fn();
    whenMorphEnds({ instant: true }, () => true, onEnd);
    expect(onEnd).not.toHaveBeenCalled();
    await settle();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("the real morph waits for every animation, and a cancelled one does not block it", async () => {
    const onEnd = vi.fn();
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const first = new Promise<void>(resolve => { finishFirst = resolve; });
    const second = new Promise<void>(resolve => { finishSecond = resolve; });
    whenMorphEnds({ instant: false, animations: [{ finished: first }, { finished: second }, { finished: Promise.reject(new Error("cancelled")) }] }, () => true, onEnd);
    await settle();
    expect(onEnd).not.toHaveBeenCalled();
    finishFirst();
    await settle();
    expect(onEnd).not.toHaveBeenCalled();
    finishSecond();
    await settle();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("a morph that was stopped or replaced never calls back", async () => {
    const onEnd = vi.fn();
    let current = true;
    whenMorphEnds({ instant: true }, () => current, onEnd);
    current = false;
    await settle();
    expect(onEnd).not.toHaveBeenCalled();
  });
});
