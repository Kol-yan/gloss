import type { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, MeResponse, ProofreadResponse } from "@/shared/contracts";

const deferred = vi.hoisted(() => ({ tasks: [] as (() => Promise<void>)[] }));

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => { deferred.tasks.push(async () => { await task(); }); },
}));

import { POST as enrollRoute } from "@/app/api/access/byok/route";
import { GET as memoryStateRoute } from "@/app/api/check-memory/state/route";
import { POST as detectRoute } from "@/app/api/detect/route";
import { POST as captureRoute } from "@/app/api/expressions/capture/route";
import { POST as learningRoute } from "@/app/api/learning/route";
import { GET as meRoute } from "@/app/api/me/route";
import { POST as completeRoute } from "@/app/api/onboarding/complete/route";
import { GET as wordCheckRoute, POST as answerWordsRoute } from "@/app/api/onboarding/word-check/route";
import { GET as activeRoute, POST as prepareRoute } from "@/app/api/practice/sessions/route";
import { GET as readinessRoute } from "@/app/api/practice/sessions/[sessionId]/route";
import { GET as nextRoute } from "@/app/api/practice/sessions/[sessionId]/next/route";
import { POST as answerRoute } from "@/app/api/practice/sessions/[sessionId]/answers/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { POST as dictateRoute } from "@/app/api/speech/dictate/route";
import { POST as transcribeRoute } from "@/app/api/speech/transcribe/route";
import { getSessionCookieName } from "@/server/auth/sessions";
import { PROVIDER_KEY_HEADER } from "@/server/models/access";
import { saveProviderKey } from "@/server/models/key-store";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { hashText } from "@/shared/writing/text";
import { chatReply, db, fetchMock, installApp, login, makeWav, OWNER_OPENROUTER_KEY, proofreadReply, requestId, seedExpression, seedTask, session, withKeyAccepted } from "./helpers/app";

installApp();

const KEY = "sk-or-v1-" + "visitor".repeat(8);
const OTHER_KEY = "sk-or-v1-" + "another".repeat(8);

function request(path: string, body?: unknown, key: string | null = KEY): Request {
  return new Request(`http://localhost${path}`, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { "content-type": "application/json", origin: "http://localhost", "sec-fetch-site": "same-origin",
      "x-gloss-client": "web", ...(key === null ? {} : { [PROVIDER_KEY_HEADER]: key }) },
  });
}

async function upload(path: string, fields: Record<string, string> = {}): Promise<Request> {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  form.set("audio", new Blob([makeWav({ seconds: 1 }) as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "speech.wav");
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  return new Request(`http://localhost${path}`, { method: "POST", body, headers: {
    "content-type": encoded.headers.get("content-type")!, "content-length": String(body.length), [PROVIDER_KEY_HEADER]: KEY,
  } });
}

async function enroll(key = KEY): Promise<{ me: MeResponse; cookie: string }> {
  session.cookie = undefined;
  const response = await withKeyAccepted(() => enrollRoute(request("/api/access/byok", {}, key)));
  expect(response.status).toBe(200);
  const cookie = (response as NextResponse).cookies.get(getSessionCookieName(new Request("http://localhost/")))!.value;
  session.cookie = cookie;
  return { me: MeResponse.parse(await response.json()), cookie };
}

const usedKeys = () => fetchMock.mock.calls.map(([, init]) => new Headers(init.headers).get("authorization")?.replace("Bearer ", ""));
const inSession = (sessionId: string) => ({ params: Promise.resolve({ sessionId }) });

async function runDeferred(): Promise<void> {
  while (deferred.tasks.length > 0) await deferred.tasks.shift()!();
}

function everythingStored(): string {
  const tables = db().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map(({ name }) => JSON.stringify(db().prepare(`SELECT * FROM "${name}"`).all(),
    (_key, value: unknown) => value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value)).join("\n");
}

const check = (text = "A short sentence.", key: string | null = KEY) =>
  proofreadRoute(request("/api/proofread", { requestId: requestId(), text }, key));
const errorOf = async (response: Response) => ApiError.parse(await response.json()).error;

describe("a provider key that stays in the browser", () => {
  const written: unknown[] = [];
  beforeEach(() => {
    deferred.tasks.length = 0;
    written.length = 0;
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...line: unknown[]) => { written.push(line); });
    }
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("pays for writing checks, suggestions and speech, and is neither stored nor logged", async () => {
    const { me } = await enroll();
    expect(me).toMatchObject({ keySource: "browser", aiReady: true, aiTasks: { writing: { ready: true }, practice: { ready: true } } });

    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    expect(ProofreadResponse.parse(await (await check()).json()).suggestions).toEqual([]);

    const text = "I go to school every day.";
    const { expressionId } = seedExpression(me.learner.id);
    fetchMock.mockResolvedValueOnce(chatReply({}));
    await detectRoute(request("/api/detect", { requestId: requestId(), sentences: [{ hash: await hashText(text), text }] }));
    fetchMock.mockResolvedValueOnce(chatReply({}));
    await learningRoute(request("/api/learning", { requestId: requestId(), text }));

    fetchMock.mockResolvedValueOnce(Response.json({ text: "", duration: 1 }));
    expect((await dictateRoute(await upload("/api/speech/dictate"))).status).toBe(200);
    const { attemptId } = seedTask(me.learner.id, expressionId, { kind: "voice" });
    fetchMock.mockResolvedValueOnce(Response.json({ text: "A clear answer.", duration: 1 }));
    expect((await transcribeRoute(await upload("/api/speech/transcribe", { attemptId }))).status).toBe(200);

    expect(usedKeys()).toEqual([KEY, KEY, KEY, KEY, KEY]);
    expect(everythingStored()).not.toContain(KEY);
    expect(JSON.stringify(written)).not.toContain(KEY);
  });

  it("pays for the meaning of a saved word and for the whole practice round", async () => {
    const { me } = await enroll();
    fetchMock.mockImplementation(async () => chatReply({ meaning: "A happy chance discovery." }));
    expect((await captureRoute(request("/api/expressions/capture", { text: "serendipity" }))).status).toBe(200);
    await runDeferred();
    expect(db().prepare("SELECT meaning FROM expressions WHERE learner_id = ?").get(me.learner.id)).toEqual({ meaning: "A happy chance discovery." });
    const beforePractice = fetchMock.mock.calls.length;
    expect(beforePractice).toBeGreaterThan(0);

    const round = await (await wordCheckRoute()).json() as { entries: { id: string }[] };
    await answerWordsRoute(request("/api/onboarding/word-check", { answers: round.entries.map(({ id }) => ({ id, answer: "use" })) }));
    expect((await completeRoute(request("/api/onboarding/complete", {}))).status).toBe(200);
    expect(deferred.tasks).toHaveLength(1);
    // The server stopped before the work ran. The next poll brings the key again.
    deferred.tasks.length = 0;
    const active = await (await activeRoute(request("/api/practice/sessions"))).json();
    await runDeferred();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(beforePractice);
    const next = await (await nextRoute(request("/next"), inSession(active.session.sessionId))).json();
    expect(next.status).toBe("ready");

    expect(new Set(usedKeys())).toEqual(new Set([KEY]));
    expect(everythingStored()).not.toContain(KEY);
    expect(JSON.stringify(written)).not.toContain(KEY);
  });

  it("keeps an open round usable when the key is gone, and asks for it when a model is needed", async () => {
    await enroll();
    fetchMock.mockImplementation(async () => chatReply({}));
    const { sessionId } = await (await prepareRoute(request("/api/practice/sessions", { requestId: requestId(), size: 8 }))).json();

    // Nothing is ready yet: only the key can move this round on.
    for (const response of [
      await activeRoute(request("/api/practice/sessions", undefined, null)),
      await readinessRoute(request("/readiness", undefined, null), inSession(sessionId)),
      await nextRoute(request("/next", undefined, null), inSession(sessionId)),
    ]) expect((await errorOf(response)).code).toBe("provider_key_missing");

    await runDeferred();
    db().prepare("UPDATE practice_session_items SET status = 'pending' WHERE session_id = ? AND ordinal = 7").run(sessionId);
    fetchMock.mockClear();
    const active = await (await activeRoute(request("/api/practice/sessions", undefined, null))).json();
    expect(active.session).toMatchObject({ sessionId, canStart: true });
    expect((await readinessRoute(request("/readiness", undefined, null), inSession(sessionId))).status).toBe(200);
    expect(deferred.tasks).toHaveLength(0);

    const { exercise } = await (await nextRoute(request("/next", undefined, null), inSession(sessionId))).json();
    const answered = await answerRoute(request("/answers", { exerciseId: exercise.exerciseId, answer: "", usedHint: false, dontKnow: true }, null), inSession(sessionId));
    expect(answered.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not use up an open answer that needs the missing key", async () => {
    await enroll();
    const { sessionId } = await (await prepareRoute(request("/api/practice/sessions", { requestId: requestId(), size: 1 }))).json();
    fetchMock.mockImplementation(async () => chatReply({}));
    await runDeferred();
    const { exercise } = await (await nextRoute(request("/next"), inSession(sessionId))).json();
    const row = db().prepare("SELECT exercise_json FROM practice_session_items WHERE id = ?").get(exercise.exerciseId) as { exercise_json: string };
    db().prepare("UPDATE practice_session_items SET exercise_json = ?, task_type = 'use_in_sentence' WHERE id = ?").run(
      JSON.stringify({ ...JSON.parse(row.exercise_json), taskType: "use_in_sentence", answerMode: "output", options: null }), exercise.exerciseId);
    const answer = (key: string | null) => answerRoute(request("/answers",
      { exerciseId: exercise.exerciseId, answer: "My own sentence is here.", usedHint: false }, key), inSession(sessionId));

    expect((await errorOf(await answer(null))).code).toBe("provider_key_missing");
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response("no", { status: 401 }));
    const rejected = await answer(KEY);
    expect(rejected.status).toBe(200);
    expect(JSON.stringify(await rejected.json())).toContain("Your provider key isn't working.");
    expect(usedKeys()[0]).toBe(KEY);
  });

  it("says that a rejected key is not working", async () => {
    await enroll();
    fetchMock.mockResolvedValue(new Response(KEY, { status: 401 }));
    const error = await errorOf(await check());
    expect(error.code).toBe("provider_key_rejected");
    expect(JSON.stringify([error, written])).not.toContain(KEY);
  });

  it("uses each learner's own key when their requests overlap", async () => {
    const first = await enroll();
    const second = await enroll(OTHER_KEY);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fetchMock.mockImplementation(() => gate.then(() => proofreadReply([])));
    session.cookie = first.cookie;
    const one = check("The first text.");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    session.cookie = second.cookie;
    const two = check("The second text.", OTHER_KEY);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // A request without a key borrows neither of the two in flight.
    expect((await errorOf(await check("The third text.", null))).code).toBe("provider_key_missing");
    release();
    await Promise.all([one, two]);
    for (const [index, key, text] of [[0, KEY, "first"], [1, OTHER_KEY, "second"]] as const) {
      expect(usedKeys()[index]).toBe(key);
      expect(fetchMock.mock.calls[index][1].body).toContain(text);
    }
  });

  it("changes nothing for a guest or for a learner with keys saved on the server", async () => {
    login();
    fetchMock.mockImplementation(async () => proofreadReply([]));
    expect((await check()).status).toBe(200);
    expect(usedKeys()).toEqual([OWNER_OPENROUTER_KEY]);

    const { me } = await enroll();
    saveProviderKey(me.learner.id, "openrouter", OTHER_KEY);
    expect((await check()).status).toBe(200);
    expect(usedKeys()).toEqual([OWNER_OPENROUTER_KEY, OTHER_KEY]);

    // Saved but unreadable still means the key is managed on the server.
    db().prepare("UPDATE learner_provider_keys SET sealed = NULL WHERE learner_id = ?").run(me.learner.id);
    expect((await errorOf(await check())).code).toBe("provider_key_missing");
  });

  it("refuses the operator's own key with a reason, since it could never work", async () => {
    session.cookie = undefined;
    const refused = await errorOf(await enrollRoute(request("/api/access/byok", {}, OWNER_OPENROUTER_KEY)));
    expect(refused).toMatchObject({ code: "invalid_request", message: expect.stringContaining("already uses this key") });
    await enroll();
    expect((await errorOf(await check("A text.", OWNER_OPENROUTER_KEY))).code).toBe("provider_key_missing");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is ignored by the Mac app's engine", async () => {
    await enroll();
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
    vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_SECRET", "test-only-launch-secret");
    vi.stubEnv("GLOSSY_PUBLIC_URL", "http://127.0.0.1:4388");
    try {
      expect((await errorOf(await check())).code).toBe("provider_key_missing");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("works after the learner removed saved keys whose model choice is still stored", async () => {
    const { me } = await enroll();
    const preferences = defaultModelPreferences();
    for (const task of ["writing", "practice"] as const) {
      preferences.tasks[task].primary = { provider: "groq", model: "openai/gpt-oss-120b" };
    }
    preferences.tasks.dictation.primary = { provider: "soniox", model: "stt-async-v5" };
    saveModelPreferences(me.learner.id, preferences, { db: db() });
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    expect((await check()).status).toBe(200);
    fetchMock.mockResolvedValueOnce(Response.json({ text: "", duration: 1 }));
    expect((await dictateRoute(await upload("/api/speech/dictate"))).status).toBe(200);
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).host)).toEqual(["openrouter.ai", "openrouter.ai"]);
  });

  it("gives one settings revision with and without the key, so finished checks are kept", async () => {
    await enroll();
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const checked = ProofreadResponse.parse(await (await check()).json());
    expect(checked.settingsRevision).toBeTruthy();
    const me = MeResponse.parse(await (await meRoute(request("/api/me", undefined, null))).json());
    expect(me).toMatchObject({ settingsRevision: checked.settingsRevision, aiReady: false, aiTasks: { writing: { reason: "missing_key" } } });
    expect((await (await memoryStateRoute()).json()).settingsRevision).toBe(checked.settingsRevision);
  });
});
