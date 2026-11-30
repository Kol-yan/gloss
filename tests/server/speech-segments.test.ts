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
});
