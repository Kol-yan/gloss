"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { MicIcon, StopIcon } from "@/components/ui/icons";
import { useAccess } from "@/features/api/use-access";
import { startRecording, type RecordingSession } from "@/features/speech/recorder";
import { MAX_RECORDING_MS, MIN_RECORDING_MS, type Transcribe } from "@/features/speech/types";
import {
  isVoiceBusy,
  mergeSpoken,
  VOICE_ANSWER_MAX_CHARS,
  VOICE_SETUP_REASONS,
  voiceFieldError,
  voiceFieldStep,
  type VoiceFieldEvent,
  type VoiceFieldState,
} from "@/features/speech/voice-answer-state";
import { startLiveStream, type LiveSession, type LiveStarter } from "@/features/speech/live-stream";
import { recordingToWav } from "@/features/speech/wav";
import "./voice-answer-field.css";

const BARS = [6, 12, 9, 15, 7];

export function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// The answer field with a microphone in its corner. Speaking fills the field
// with text the learner can fix before checking, like any typed answer.
export function VoiceAnswerField({
  id,
  value,
  onChange,
  attemptId,
  transcribe,
  disabled = false,
  rows = 3,
  placeholder,
  initialState = { kind: "idle" },
  liveStart = startLiveStream,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  // The id speech-to-text bills and files the recording under.
  attemptId: string;
  transcribe: Transcribe;
  disabled?: boolean;
  rows?: number;
  placeholder?: string;
  // Lets a gallery or a screenshot show a state without a microphone.
  initialState?: VoiceFieldState;
  // Live dictation; when it is not offered the field records, then transcribes.
  liveStart?: LiveStarter;
}) {
  const keySource = useAccess().session?.keySource;
  const [state, setState] = useState<VoiceFieldState>(initialState);
  const stateRef = useRef<VoiceFieldState>(initialState);
  const valueRef = useRef(value);
  useLayoutEffect(() => {
    valueRef.current = value;
  }, [value]);
  const sessionRef = useRef<RecordingSession | null>(null);
  const liveRef = useRef<LiveSession | null>(null);
  const baseRef = useRef("");
  const startedAtRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const micAbortRef = useRef<AbortController | null>(null);
  const runRef = useRef(0);
  const errorId = useId();

  const send = useCallback((event: VoiceFieldEvent) => {
    const step = voiceFieldStep(stateRef.current, event);
    stateRef.current = step.state;
    setState(step.state);
    if (step.insert) onChange(mergeSpoken(valueRef.current, step.insert));
  }, [onChange]);

  const release = useCallback(() => {
    runRef.current += 1;
    sessionRef.current?.cancel();
    sessionRef.current = null;
    liveRef.current?.cancel();
    liveRef.current = null;
    abortRef.current?.abort();
    micAbortRef.current?.abort();
  }, []);

  // Leaving the task, or moving to another one, releases the microphone.
  useLayoutEffect(() => release, [release]);
  const lastAttempt = useRef(attemptId);
  useEffect(() => {
    // A new attempt id means a new task: stop anything running for the old one.
    if (lastAttempt.current === attemptId) return;
    lastAttempt.current = attemptId;
    release();
    send({ type: "cancel" });
  }, [attemptId, release, send]);

  const stop = useCallback(async () => {
    const live = liveRef.current;
    if (live) {
      liveRef.current = null;
      const run = ++runRef.current;
      send({ type: "stop" });
      const result = await live.stop();
      if (run !== runRef.current) return;
      // The final text replaces the partial text that was shown while speaking.
      valueRef.current = baseRef.current;
      onChange(baseRef.current);
      send({ type: "transcribed", result });
      return;
    }
    const session = sessionRef.current;
    if (!session) return;
    sessionRef.current = null;
    const run = ++runRef.current;
    send({ type: "stop" });
    const recording = await session.stop();
    if (run !== runRef.current) return;
    if (recording.durationMs < MIN_RECORDING_MS || recording.blob.size < 1000) {
      send({ type: "transcribed", result: { ok: true, text: "" } });
      return;
    }
    let wav: Blob;
    try {
      wav = await recordingToWav(recording.blob);
    } catch {
      if (run === runRef.current) send({ type: "transcribed", result: { ok: false, reason: "failed" } });
      return;
    }
    if (run !== runRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    let result: Awaited<ReturnType<Transcribe>>;
    try {
      result = await transcribe(wav, attemptId, controller.signal);
    } catch {
      result = { ok: false, reason: "failed" };
    }
    if (run !== runRef.current) return;
    send({ type: "transcribed", result });
  }, [attemptId, onChange, send, transcribe]);

  const start = useCallback(async () => {
    const run = ++runRef.current;
    send({ type: "press" });
    micAbortRef.current?.abort();
    const controller = new AbortController();
    micAbortRef.current = controller;
    baseRef.current = valueRef.current;
    const liveResult = await liveStart({
      recordingId: `${attemptId}-${Date.now()}`.replace(/[^A-Za-z0-9._:-]/g, "-"),
      practiceAttemptId: attemptId,
      signal: controller.signal,
      onPartial: (text) => {
        if (run !== runRef.current || !text.trim()) return;
        const merged = mergeSpoken(baseRef.current, text);
        valueRef.current = merged;
        onChange(merged);
      },
    });
    if (run !== runRef.current) {
      if (liveResult.ok) liveResult.session.cancel();
      return;
    }
    if (liveResult.ok) {
      liveRef.current = liveResult.session;
      startedAtRef.current = performance.now();
      send({ type: "started" });
      return;
    }
    if (liveResult.reason !== "fallback") {
      send({ type: "failed-to-start", reason: liveResult.reason });
      return;
    }
    const result = await startRecording(controller.signal);
    if (run !== runRef.current) {
      if (result.ok) result.session.cancel();
      return;
    }
    if (!result.ok) {
      send({ type: "failed-to-start", reason: result.reason });
      return;
    }
    sessionRef.current = result.session;
    startedAtRef.current = performance.now();
    send({ type: "started" });
  }, [attemptId, liveStart, onChange, send]);

  const recording = state.kind === "recording";
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      const elapsedMs = performance.now() - startedAtRef.current;
      if (elapsedMs >= MAX_RECORDING_MS) {
        clearInterval(timer);
        void stop();
        return;
      }
      send({ type: "tick", elapsedMs });
    }, 250);
    return () => clearInterval(timer);
  }, [recording, send, stop]);

  const busy = isVoiceBusy(state);
  const onMic = () => {
    if (state.kind === "recording") void stop();
    else if (state.kind === "idle" || state.kind === "error") void start();
  };
  const micLabel = state.kind === "recording" ? "Stop recording" : "Record your answer";
  const error = state.kind === "error" ? state.reason : null;
  const status = state.kind === "recording" ? "Recording" : state.kind === "starting" ? "Waiting for your microphone" : state.kind === "processing" ? "Turning speech into text" : "";

  return (
    <div className="voice-answer-field">
      <div className="voice-answer-box" data-state={state.kind}>
        <textarea
          id={id}
          rows={rows}
          autoComplete="off"
          value={value}
          maxLength={VOICE_ANSWER_MAX_CHARS}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled || state.kind === "processing"}
          placeholder={placeholder}
          aria-describedby={error ? errorId : undefined}
        />
        <button
          type="button"
          className={state.kind === "recording" ? "voice-answer-mic voice-answer-mic-on" : "voice-answer-mic"}
          aria-label={micLabel}
          aria-pressed={state.kind === "recording"}
          disabled={disabled || state.kind === "starting" || state.kind === "processing"}
          onClick={onMic}
        >
          {state.kind === "recording" ? <StopIcon size={14} /> : <MicIcon size={16} />}
        </button>
        {busy ? (
          <p className="voice-answer-meta" role="status">
            {state.kind === "recording" ? (
              <>
                <span className="voice-answer-wave" aria-hidden="true">
                  {BARS.map((height, index) => <i key={index} style={{ height, animationDelay: `${index * 90}ms` }} />)}
                </span>
                <span role="timer" aria-label="Recording time">{formatElapsed(state.elapsedMs)}</span>
              </>
            ) : status}
          </p>
        ) : null}
      </div>
      {error ? (
        <p id={errorId} className="voice-answer-error" role="alert">
          {voiceFieldError(error, keySource)}
          {VOICE_SETUP_REASONS.has(error) && (error !== "model_not_selected" || keySource === "server") ? <> <Link href="/settings">Open Settings</Link></> : null}
        </p>
      ) : null}
    </div>
  );
}
