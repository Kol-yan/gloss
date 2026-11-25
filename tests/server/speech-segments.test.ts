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
});
