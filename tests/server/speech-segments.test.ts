import { describe, expect, it } from "vitest";
import { SpeechSegments } from "@/server/models/vercel-realtime-asr";

describe("live transcript segments", () => {
  it("keeps finished words when the provider reuses an id for the next utterance", () => {
    const segments = new SpeechSegments();
    segments.partial("0", "hello wor");
    segments.partial("0", "hello world");
    segments.final("0", "Hello world.");
    // A pause: the next utterance starts under the same id with no words yet.
    segments.partial("0", "");
    expect(segments.text()).toBe("Hello world.");
    segments.partial("0", "how are");
    expect(segments.text()).toBe("Hello world. how are");
    segments.final("0", "How are you?");
    expect(segments.text()).toBe("Hello world. How are you?");
  });

  it("resolves open partials when a final arrives without their id", () => {
    const segments = new SpeechSegments();
    segments.partial("segment-1", "the first sentence");
    segments.final(undefined, "The first sentence.");
    expect(segments.text()).toBe("The first sentence.");
    segments.partial("segment-2", "the second");
    expect(segments.text()).toBe("The first sentence. the second");
  });

  it("appends deltas and lets their final replace the appended text once", () => {
    const segments = new SpeechSegments();
    segments.final(undefined, "The first sentence.");
    segments.delta("segment-2", "The second ");
    segments.delta("segment-2", "sentence!");
    expect(segments.text()).toBe("The first sentence. The second sentence!");
    segments.final("segment-2", "The second sentence!");
    expect(segments.text()).toBe("The first sentence. The second sentence!");
    segments.delta("segment-2", "A third one.");
    expect(segments.text()).toBe("The first sentence. The second sentence! A third one.");
  });

  it("treats a partial after committed deltas as their tail and keeps the words when it is cleared in a pause", () => {
    const segments = new SpeechSegments();
    segments.partial("item-1", "this is the second");
    expect(segments.text()).toBe("this is the second");
    segments.delta("item-1", "This is the second test.");
    segments.partial("item-1", "");
    expect(segments.text()).toBe("This is the second test.");
    segments.partial("item-2", "and the words");
    expect(segments.text()).toBe("This is the second test. and the words");
  });

  it("keeps a hypothesis cleared in a pause before any commit", () => {
    const segments = new SpeechSegments();
    segments.partial("item-1", "this is the second test");
    segments.partial("item-1", "");
    expect(segments.text()).toBe("this is the second test");
    segments.partial("item-2", "and the words after a pause");
    expect(segments.text()).toBe("this is the second test and the words after a pause");
    segments.final("item-1", "This is the second test.");
    expect(segments.text()).toBe("This is the second test.");
  });

  it("shows a whole revisable hypothesis once when it repeats the committed words", () => {
    const segments = new SpeechSegments();
    segments.delta("seg", "Hello world,");
    segments.partial("seg", "hello world, this is");
    expect(segments.text()).toBe("hello world, this is");
  });

  // Synthetic protocol fixtures shaped like provider event traffic (delta /
  // partial / final with pauses as empty partials); no live audio was used.
  it.each([
    {
      name: "stale tail transient: test. test.",
      events: [
        { kind: "delta", id: "a", payload: "This is the second " },
        { kind: "partial", id: "a", payload: "test." },
        { kind: "delta", id: "a", payload: "test." },
        { kind: "partial", id: "a", payload: "" },
        { kind: "partial", id: "b", payload: "And more" },
      ],
      frames: [
        "This is the second ",
        "This is the second test.",
        "This is the second test.",
        "This is the second test.",
        "This is the second test. And more",
      ],
      finalEvent: { kind: "final", id: "b", payload: "And more." },
      finalText: "This is the second test. And more.",
    },
    {
      name: "pause mid-sentence keeps revisable tail",
      events: [
        { kind: "delta", id: "a", payload: "This is the " },
        { kind: "partial", id: "a", payload: "second" },
        { kind: "partial", id: "a", payload: "" },
        { kind: "partial", id: "a", payload: "second test" },
        { kind: "delta", id: "a", payload: "second " },
        { kind: "delta", id: "a", payload: "test." },
        { kind: "partial", id: "b", payload: "And on" },
      ],
      frames: [
        "This is the ",
        "This is the second",
        "This is the second",
        "This is the second test",
        "This is the second test",
        "This is the second test.",
        "This is the second test. And on",
      ],
      finalEvent: { kind: "final", id: "b", payload: "And on." },
      finalText: "This is the second test. And on.",
    },
    {
      name: "pause after full stop keeps committed text",
      events: [
        { kind: "delta", id: "a", payload: "This is the second " },
        { kind: "partial", id: "a", payload: "test" },
        { kind: "delta", id: "a", payload: "test." },
        { kind: "partial", id: "a", payload: "" },
        { kind: "partial", id: "b", payload: "Next one" },
      ],
      frames: [
        "This is the second ",
        "This is the second test",
        "This is the second test.",
        "This is the second test.",
        "This is the second test. Next one",
      ],
      finalEvent: { kind: "final", id: "b", payload: "Next one." },
      finalText: "This is the second test. Next one.",
    },
    {
      name: "genuine same-word new utterance under same id is preserved",
      events: [
        { kind: "delta", id: "a", payload: "This is the second test." },
        { kind: "partial", id: "a", payload: "" },
        { kind: "partial", id: "a", payload: "test again" },
        { kind: "delta", id: "a", payload: " test again." },
      ],
      frames: [
        "This is the second test.",
        "This is the second test.",
        "This is the second test. test again",
        "This is the second test. test again.",
      ],
      finalEvent: { kind: "final", id: "a", payload: "This is the second test. Test again." },
      finalText: "This is the second test. Test again.",
    },
    {
      name: "word boundaries and case: GOING is kept, then resolved",
      events: [
        { kind: "delta", id: "a", payload: "I said go. " },
        { kind: "partial", id: "a", payload: "GOING" },
        { kind: "partial", id: "a", payload: "going home" },
        { kind: "delta", id: "a", payload: "going home." },
      ],
      frames: [
        "I said go. ",
        "I said go. GOING",
        "I said go. going home",
        "I said go. going home.",
      ],
      finalEvent: { kind: "final", id: "a", payload: "I said go. Going home." },
      finalText: "I said go. Going home.",
    },
    {
      name: "pending extension after a full stop is not deduplicated",
      events: [
        { kind: "delta", id: "a", payload: "This is the second test. " },
        { kind: "partial", id: "a", payload: "test again" },
        { kind: "partial", id: "a", payload: "" },
      ],
      frames: [
        "This is the second test. ",
        "This is the second test. test again",
        "This is the second test. test again",
      ],
      finalEvent: { kind: "final", id: "a", payload: "This is the second test. Test again." },
      finalText: "This is the second test. Test again.",
    },
    {
      name: "empty and punctuation-only deltas never consume a genuine repeat",
      events: [
        { kind: "delta", id: "a", payload: "This is the second test" },
        { kind: "partial", id: "a", payload: "" },
        { kind: "partial", id: "a", payload: "test" },
        { kind: "delta", id: "a", payload: "" },
        { kind: "delta", id: "a", payload: "." },
      ],
      frames: [
        "This is the second test",
        "This is the second test",
        "This is the second test test",
        "This is the second test test",
        "This is the second test. test",
      ],
      finalEvent: { kind: "final", id: "a", payload: "This is the second test. Test." },
      finalText: "This is the second test. Test.",
    },
    {
      name: "token-by-token commit consumes the covered head and keeps again",
      events: [
        { kind: "delta", id: "a", payload: "This is " },
        { kind: "partial", id: "a", payload: "test again" },
        { kind: "delta", id: "a", payload: "test " },
      ],
      frames: [
        "This is ",
        "This is test again",
        "This is test again",
      ],
      finalEvent: { kind: "final", id: "a", payload: "This is test again." },
      finalText: "This is test again.",
    },
    {
      name: "committed extension covering a one-word tail clears it",
      events: [
        { kind: "delta", id: "a", payload: "This is the second " },
        { kind: "partial", id: "a", payload: "test" },
        { kind: "delta", id: "a", payload: "test again." },
      ],
      frames: [
        "This is the second ",
        "This is the second test",
        "This is the second test again.",
      ],
      finalEvent: { kind: "final", id: "a", payload: "This is the second test again." },
      finalText: "This is the second test again.",
    },
    {
      name: "contraction stays one word unit across commit",
      events: [
        { kind: "delta", id: "a", payload: "I " },
        { kind: "partial", id: "a", payload: "don't go" },
        { kind: "delta", id: "a", payload: "don't " },
      ],
      frames: [
        "I ",
        "I don't go",
        "I don't go",
      ],
      finalEvent: { kind: "final", id: "a", payload: "I don't go." },
      finalText: "I don't go.",
    },
    {
      name: "residual punctuation and case survive the covered head",
      events: [
        { kind: "delta", id: "a", payload: "This is " },
        { kind: "partial", id: "a", payload: "test (Again)" },
        { kind: "delta", id: "a", payload: "test " },
      ],
      frames: [
        "This is ",
        "This is test (Again)",
        "This is test (Again)",
      ],
      finalEvent: { kind: "final", id: "a", payload: "This is test (Again)." },
      finalText: "This is test (Again).",
    },
    {
      name: "whole hypothesis repeating its first word shows once",
      events: [
        { kind: "delta", id: "a", payload: "Go " },
        { kind: "partial", id: "a", payload: "go go now" },
        { kind: "delta", id: "a", payload: "go " },
        { kind: "delta", id: "a", payload: "now." },
      ],
      frames: ["Go ", "go go now", "go go now", "Go go now."],
      finalEvent: { kind: "final", id: "a", payload: "Go go now." },
      finalText: "Go go now.",
    },
    {
      name: "delta splitting a word never shows the word twice",
      events: [
        { kind: "delta", id: "a", payload: "This is the second " },
        { kind: "partial", id: "a", payload: "testing" },
        { kind: "delta", id: "a", payload: "test" },
        { kind: "delta", id: "a", payload: "ing." },
        { kind: "partial", id: "b", payload: "And" },
      ],
      frames: [
        "This is the second ",
        "This is the second testing",
        "This is the second testing",
        "This is the second testing.",
        "This is the second testing. And",
      ],
      finalEvent: { kind: "final", id: "b", payload: "And more." },
      finalText: "This is the second testing. And more.",
    },
    {
      name: "split word inside a longer tail keeps the rest",
      events: [
        { kind: "delta", id: "a", payload: "We are " },
        { kind: "partial", id: "a", payload: "testing again" },
        { kind: "delta", id: "a", payload: "test" },
        { kind: "delta", id: "a", payload: "ing " },
      ],
      frames: ["We are ", "We are testing again", "We are testing again", "We are testing again"],
      finalEvent: { kind: "final", id: "a", payload: "We are testing again." },
      finalText: "We are testing again.",
    },
  ])("recorded sequence: $name", ({ events, frames, finalEvent, finalText }) => {
    const segments = new SpeechSegments();
    expect(segments.text()).toBe("");
    events.forEach((event, index) => {
      if (event.kind === "delta") segments.delta(event.id, event.payload);
      else if (event.kind === "partial") segments.partial(event.id, event.payload);
      else segments.final(event.id, event.payload);
      expect(segments.text()).toBe(frames[index]);
    });
    if (finalEvent.kind === "delta") segments.delta(finalEvent.id, finalEvent.payload);
    else if (finalEvent.kind === "partial") segments.partial(finalEvent.id, finalEvent.payload);
    else segments.final(finalEvent.id, finalEvent.payload);
    expect(segments.text()).toBe(finalText);
  });
});
