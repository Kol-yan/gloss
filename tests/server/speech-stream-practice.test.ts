import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { installAfterResponseForTests, type AfterResponseTask } from "@/server/after-response";
import { createByokSession } from "@/server/auth/byok";
import { getSessionCookieName } from "@/server/auth/sessions";
import { saveDictationHistory } from "@/server/dictation/history";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import {
  installSpeechStreamTestRuntime,
  resetSpeechStreamRegistry,
} from "@/server/dictation/stream";
import type { SpeechStreamStartRequest } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
vi.mock("@/server/dictation/history", async (importOriginal) => {
  const history = await importOriginal<typeof import("@/server/dictation/history")>();
  return { ...history, saveDictationHistory: vi.fn(history.saveDictationHistory) };
});

import { POST as startRoute } from "@/app/api/speech/stream/route";
import { POST as audioRoute } from "@/app/api/speech/stream/[sessionId]/audio/route";
import { GET as eventsRoute } from "@/app/api/speech/stream/[sessionId]/events/route";
import { POST as stopRoute } from "@/app/api/speech/stream/[sessionId]/stop/route";
import { db, installApp, seedExpression, seedSpokenTask, session } from "./helpers/app";

installApp();

const RAW = "we need to move the meeting";
const CLEANED = "We need to move the meeting.";

type FinalCleaner = NonNullable<Parameters<typeof installSpeechStreamTestRuntime>[0]["cleanFinal"]>;
let cleanFinal: Mock<FinalCleaner>;
let mono: number;
let providerOpens: number;

beforeEach(() => {
  mono = 0;
  providerOpens = 0;
  vi.mocked(saveDictationHistory).mockClear();
  cleanFinal = vi.fn(async () => CLEANED);
  installSpeechStreamTestRuntime({
    openProvider: async (_selection, input) => {
      providerOpens += 1;
      return {
        extendCoverage: () => undefined,
        sendAudio: async () => undefined,
        endStream: async () => {
          input.onEvent({ type: "transcript", transcript: RAW, final: true });
          input.onEvent({ type: "closed", code: 1000 });
        },
        close: () => undefined,
      };
    },
    monotonicNow: () => mono,
    cleanFinal: (learnerId, transcript, deps) => cleanFinal(learnerId, transcript, deps),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  installAfterResponseForTests();
  resetSpeechStreamRegistry();
});

const cookieHeader = () => {
  const name = getSessionCookieName(undefined, "localhost:3000");
  return { cookie: `${name}=${encodeURIComponent(session.cookie ?? "")}` };
};

function byokLearner() {
  const byok = createByokSession({ db: db() });
  session.cookie = byok.sessionToken;
  return byok.learner;
}

async function saveSoniox(learnerId: string) {
  const { saveProviderKey } = await import("@/server/models/key-store");
  saveProviderKey(learnerId, "soniox", "soniox-live-test-credential", {}, { db: db() });
  const preferences = defaultModelPreferences();
  preferences.tasks.dictation.primary = { provider: "soniox", model: "stt-rt-v6" };
  saveModelPreferences(learnerId, preferences, { db: db() });
}

async function start(body: unknown) {
  const encoded = JSON.stringify(body);
  return startRoute(new Request("http://localhost:3000/api/speech/stream", {
    method: "POST",
    headers: { ...cookieHeader(), "content-type": "application/json", "content-length": String(Buffer.byteLength(encoded)) },
    body: encoded,
  }));
}

const startBody = (practiceAttemptId?: string): SpeechStreamStartRequest => ({
  recordingId: crypto.randomUUID(),
  audioEncoding: "PCM_16KHZ",
  maxDurationSeconds: 300,
  ...(practiceAttemptId ? { practiceAttemptId } : {}),
});

async function sendAudio(sessionId: string, sequence: number, bytes: Uint8Array) {
  const body = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(body).set(bytes);
  return audioRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/audio`, {
    method: "POST",
    headers: { ...cookieHeader(), "content-type": "application/octet-stream", "content-length": String(bytes.byteLength), "x-audio-sequence": String(sequence) },
    body,
  }), { params: Promise.resolve({ sessionId }) });
}

async function stop(sessionId: string, lastAudioSequence: number) {
  const body = JSON.stringify({ lastAudioSequence });
  return stopRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/stop`, {
    method: "POST",
    headers: { ...cookieHeader(), "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
    body,
  }), { params: Promise.resolve({ sessionId }) });
}

async function poll(sessionId: string, after = 0) {
  return eventsRoute(new Request(`http://localhost:3000/api/speech/stream/${sessionId}/events?after=${after}&waitMs=0`, {
    headers: cookieHeader(),
  }), { params: Promise.resolve({ sessionId }) });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the speech stream");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function runToFinal(sessionId: string) {
  mono = 1_000;
  expect((await sendAudio(sessionId, 0, new Uint8Array(1024))).status).toBe(202);
  expect((await stop(sessionId, 0)).status).toBe(202);
  // Return the event from the first poll that delivers it: a replay poll
  // re-runs the counted-words decoration and would overwrite it with [].
  let last: { type?: string } | undefined;
  await waitFor(async () => {
    const { events } = await (await poll(sessionId)).json();
    last = events.at(-1);
    return ["Final", "Error"].includes(last?.type ?? "");
  });
  if (!last) throw new Error("Stream delivered no final event");
  return last;
}

describe("live practice voice", () => {
  it("ordinary live dictation still cleans and credits independent use", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const learner = byokLearner();
    await saveSoniox(learner.id);
    seedExpression(learner.id, { text: "move the meeting" });

    const response = await start(startBody());
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();
    const final = await runToFinal(sessionId);

    expect(cleanFinal).toHaveBeenCalledTimes(1);
    expect(saveDictationHistory).toHaveBeenCalledTimes(1);
    expect(final).toMatchObject({
      type: "Final", text: CLEANED, rawText: RAW, cleaned: true,
      countedWords: [{ word: "move the meeting", useCount: 1 }],
    });
    for (const task of tasks.splice(0)) await task();
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 1 });
  });

  it("delivers raw ASR without cleanup, history or independent-use evidence", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const learner = byokLearner();
    await saveSoniox(learner.id);
    const { expressionId } = seedExpression(learner.id, { text: "move the meeting" });
    const attemptId = seedSpokenTask(learner.id, expressionId);

    const response = await start(startBody(attemptId));
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();

    const final = await runToFinal(sessionId);
    // Raw ASR reaches practice evaluation through the existing fields.
    expect(final).toMatchObject({ type: "Final", text: RAW, rawText: RAW, cleaned: false, countedWords: [] });
    // No cleanup call at all.
    expect(cleanFinal).not.toHaveBeenCalled();
    expect(saveDictationHistory).not.toHaveBeenCalled();
    // No dictation-history row.
    expect(db().prepare("SELECT COUNT(*) AS n FROM dictation_history WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
    // Evidence entry 1 (synchronous counted words) already stayed empty above;
    // entry 2 (deferred journal) must also write nothing.
    for (const task of tasks.splice(0)) await task();
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
  });

  it("still delivers the raw words when the attempt was answered while streaming", async () => {
    const tasks: AfterResponseTask[] = [];
    installAfterResponseForTests((task) => tasks.push(task));
    const learner = byokLearner();
    await saveSoniox(learner.id);
    const { expressionId } = seedExpression(learner.id, { text: "move the meeting" });
    const attemptId = seedSpokenTask(learner.id, expressionId);

    const response = await start(startBody(attemptId));
    expect(response.status).toBe(201);
    const { sessionId } = await response.json();

    // The learner answers the task another way while the stream is open.
    db().prepare("UPDATE practice_session_items SET status = 'answered' WHERE id = ?").run(attemptId);

    const last = await runToFinal(sessionId);
    expect(last).toMatchObject({ type: "Final", text: RAW, countedWords: [] });
    expect(cleanFinal).not.toHaveBeenCalled();
    for (const task of tasks.splice(0)) await task();
    expect(db().prepare("SELECT COUNT(*) AS n FROM evidence_events WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
    expect(db().prepare("SELECT COUNT(*) AS n FROM dictation_history WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
  });

  it("refuses a practiceAttemptId that is not the learner's issued final own-sentence task, before opening a provider", async () => {
    const mine = createByokSession({ db: db() });
    session.cookie = mine.sessionToken;
    await saveSoniox(mine.learner.id);
    const other = createByokSession({ db: db() });
    const { expressionId } = seedExpression(other.learner.id, { text: "move the meeting" });
    const foreignAttemptId = seedSpokenTask(other.learner.id, expressionId);
    session.cookie = mine.sessionToken;

    const response = await start(startBody(foreignAttemptId));
    expect(response.status).not.toBe(201);
    expect(providerOpens).toBe(0);
  });
});
