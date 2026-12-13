import { afterEach, describe, expect, it, vi } from "vitest";
import { startLiveStream } from "@/features/speech/live-stream";

type Processor = { onaudioprocess: ((e: unknown) => void) | null; connect: () => void; disconnect: () => void };

function install(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  const processor: Processor = { onaudioprocess: null, connect() {}, disconnect() {} };
  const track = { stop: vi.fn() };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } });
  vi.stubGlobal("AudioContext", class {
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return processor; }
    close() { return Promise.resolve(); }
  });
  vi.stubGlobal("fetch", vi.fn(fetchImpl));
  return { processor, track };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const frame = () => ({ inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.1) } });

afterEach(() => vi.unstubAllGlobals());

describe("live dictation in the web field", () => {
  it("shows partial text while the microphone is still on, then the final text", async () => {
    let released = false;
    let polls = 0;
    const { processor } = install(async (url) => {
      if (url.endsWith("/api/speech/stream")) return json({ sessionId: "s1" }, 201);
      if (url.includes("/events")) {
        polls += 1;
        if (polls === 1) return json({ events: [{ id: 1, type: "Partial", text: "I was reluc" }] });
        while (!released) await new Promise((r) => setTimeout(r, 5));
        return json({ events: [{ id: 2, type: "Final", text: "I was reluctant to go" }] });
      }
      return json({ acceptedThrough: 0 });
    });
    const partials: string[] = [];
    const result = await startLiveStream({ recordingId: "r1", signal: new AbortController().signal, onPartial: (t) => partials.push(t) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    processor.onaudioprocess?.(frame());
    await vi.waitFor(() => expect(partials).toEqual(["I was reluc"]));
    // Text is already on screen; the learner has not pressed stop yet.
    released = true;
    await expect(result.session.stop()).resolves.toEqual({ ok: true, text: "I was reluctant to go" });
  });

  it("falls back to record-then-transcribe when live dictation is not offered", async () => {
    install(async () => json({ type: "Error", code: "batch_transcription_required" }, 409));
    const result = await startLiveStream({ recordingId: "r2", signal: new AbortController().signal, onPartial: () => {} });
    expect(result).toEqual({ ok: false, reason: "fallback" });
  });
});
