import { describe, expect, it } from "vitest";
import {
  isVoiceBusy,
  mergeSpoken,
  VOICE_ANSWER_MAX_CHARS,
  VOICE_FIELD_ERRORS,
  voiceFieldStep,
  type VoiceFieldEvent,
  type VoiceFieldState,
} from "@/features/speech/voice-answer-state";
import type { VoiceErrorReason } from "@/features/speech/types";

function run(events: VoiceFieldEvent[], from: VoiceFieldState = { kind: "idle" }) {
  let state = from;
  const inserted: string[] = [];
  for (const event of events) {
    const step = voiceFieldStep(state, event);
    state = step.state;
    if (step.insert) inserted.push(step.insert);
  }
  return { state, inserted };
}

describe("voice answer in the field", () => {
  it("goes from the first press to text in the field with no confirm step", () => {
    const { state, inserted } = run([
      { type: "press" },
      { type: "started" },
      { type: "tick", elapsedMs: 7000 },
      { type: "stop" },
      { type: "transcribed", result: { ok: true, text: "  I was reluctant to go there alone " } },
    ]);
    expect(state).toEqual({ kind: "idle" });
    expect(inserted).toEqual(["I was reluctant to go there alone"]);
  });

  it("a second press while recording stops and sends", () => {
    const recording = run([{ type: "press" }, { type: "started" }]).state;
    expect(voiceFieldStep(recording, { type: "press" }).state).toEqual({ kind: "processing" });
    expect(isVoiceBusy(recording)).toBe(true);
    expect(isVoiceBusy({ kind: "idle" })).toBe(false);
  });

  it("keeps the field unchanged and says why when nothing was heard", () => {
    const { state, inserted } = run([
      { type: "press" }, { type: "started" }, { type: "stop" },
      { type: "transcribed", result: { ok: true, text: "   " } },
    ]);
    expect(state).toEqual({ kind: "error", reason: "nothing_recorded" });
    expect(inserted).toEqual([]);
  });

  it("maps every failure to a reason with a one-line message and never inserts text", () => {
    for (const reason of ["limit_reached", "service_off", "provider_key_missing", "model_not_selected", "provider_key_rejected"] as const) {
      const { state, inserted } = run([
        { type: "press" }, { type: "started" }, { type: "stop" },
        { type: "transcribed", result: { ok: false, reason } },
      ]);
      expect(state).toEqual({ kind: "error", reason });
      expect(inserted).toEqual([]);
    }
    expect(run([{ type: "press" }, { type: "started" }, { type: "stop" }, { type: "transcribed", result: { ok: false, reason: "failed" } }]).state)
      .toEqual({ kind: "error", reason: "transcribe_failed" });
    for (const message of Object.values(VOICE_FIELD_ERRORS)) expect(message.length).toBeLessThan(80);
    expect(Object.keys(VOICE_FIELD_ERRORS).sort()).toEqual(([
      "mic_blocked", "no_microphone", "unsupported", "nothing_recorded", "transcribe_failed", "limit_reached",
      "service_off", "provider_key_missing", "model_not_selected", "provider_key_rejected",
    ] satisfies VoiceErrorReason[]).sort());
  });

  it("reports a blocked microphone and lets the learner press again", () => {
    const blocked = run([{ type: "press" }, { type: "failed-to-start", reason: "mic_blocked" }]).state;
    expect(blocked).toEqual({ kind: "error", reason: "mic_blocked" });
    expect(voiceFieldStep(blocked, { type: "press" }).state).toEqual({ kind: "starting" });
  });

  it("ignores a late answer after cancel", () => {
    const { state, inserted } = run([
      { type: "press" }, { type: "started" }, { type: "stop" }, { type: "cancel" },
      { type: "transcribed", result: { ok: true, text: "too late" } },
    ]);
    expect(state).toEqual({ kind: "idle" });
    expect(inserted).toEqual([]);
  });

  it("adds spoken words after the typed ones, within the answer limit", () => {
    expect(mergeSpoken("", " hello ")).toBe("hello");
    expect(mergeSpoken("I was ", "reluctant")).toBe("I was reluctant");
    expect(mergeSpoken("a".repeat(VOICE_ANSWER_MAX_CHARS - 2), "bcdefg")).toHaveLength(VOICE_ANSWER_MAX_CHARS);
  });
});
