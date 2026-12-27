import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const after = vi.hoisted(() => vi.fn());
vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after,
}));

import { GET as activeRoute, POST as prepareRoute } from "@/app/api/practice/sessions/route";
import { GET as readinessRoute } from "@/app/api/practice/sessions/[sessionId]/route";
import { GET as nextRoute } from "@/app/api/practice/sessions/[sessionId]/next/route";
import { POST as answerRoute } from "@/app/api/practice/sessions/[sessionId]/answers/route";
import { POST as finishRoute } from "@/app/api/practice/sessions/[sessionId]/finish/route";
import { PracticeSessionAnswerResponse, PracticeSessionFinishResponse, PracticeSessionNextResponse, PracticeSessionReadiness } from "@/shared/contracts";
import { normalizeWord } from "@/server/learning/priority/intake";
import { starterSet } from "@/server/learning/starter";
import { preparePracticeSession } from "@/server/practice/sessions";
import { db, fetchMock, installApp, login } from "./helpers/app";

installApp();

const inSession = (sessionId: string) => ({ params: Promise.resolve({ sessionId }) });
const request = (body?: unknown) => new Request("http://localhost/api/test", body === undefined ? undefined : {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

function giveStarterWords(learnerId: string) {
  const now = new Date().toISOString();
  const insert = db().prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, answers, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'word_check', 'active', 'core', 3, 1, ?, ?)`);
  for (const entry of [...starterSet().byText.values()].slice(10, 16)) {
    insert.run(crypto.randomUUID(), learnerId, entry.text, normalizeWord(entry.text), now, now);
  }
}

async function completeRound(sessionId: string, total: number) {
  for (let index = 0; index < total; index += 1) {
    const next = PracticeSessionNextResponse.parse(await (await nextRoute(request(), inSession(sessionId))).json());
    expect(next.status).toBe("ready");
    expect(next.exercise).toMatchObject({ isFallback: true, answerMode: "choice" });
    const id = next.exercise!.exerciseId;
    const item = db().prepare("SELECT exercise_json FROM practice_session_items WHERE id = ? AND session_id = ?")
      .get(id, sessionId)!;
    const { answer } = JSON.parse(String(item.exercise_json)) as { answer: string };
    expect(next.exercise!.options).toContain(answer);
    const response = await answerRoute(request({ exerciseId: id, answer, usedHint: false }), inSession(sessionId));
    expect(response.status).toBe(200);
    expect(PracticeSessionAnswerResponse.parse(await response.json()).answer.correct).toBe(true);
  }

  const next = await nextRoute(request(), inSession(sessionId));
  expect(await next.json()).toMatchObject({ status: "complete" });
  const response = await finishRoute(request({}), inSession(sessionId));
  expect(response.status).toBe(200);
  expect(PracticeSessionFinishResponse.parse(await response.json())).toMatchObject({ total, answered: total, correct: total });
}

beforeEach(() => {
  after.mockClear();
  vi.stubEnv("META_API_KEY", "");
  vi.stubEnv("OPENROUTER_API_KEY", "");
  vi.stubEnv("GLOSS_LOCAL_MODEL_ADDRESSES", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("Practice rounds without a configured model", () => {
  it.each(["hosted", "byok"])("finishes two ready-made rounds on %s access without scheduling model work", async (funding) => {
    const { learner } = login();
    db().prepare("UPDATE learners SET funding_source = ? WHERE id = ?").run(funding, learner.id);
    giveStarterWords(learner.id);

    for (let round = 0; round < 2; round += 1) {
      const response = await prepareRoute(request({ requestId: crypto.randomUUID(), size: 3 }));
      expect(response.status).toBe(200);
      const readiness = PracticeSessionReadiness.parse(await response.json());
      expect(readiness).toMatchObject({ ready: 1, total: 3, canStart: true });
      await completeRound(readiness.sessionId, readiness.total);
    }
    expect(after).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resumes a pending round without asking for a key", async () => {
    const { learner } = login();
    db().prepare("UPDATE learners SET funding_source = 'byok' WHERE id = ?").run(learner.id);
    giveStarterWords(learner.id);
    const pending = preparePracticeSession(learner, { requestId: crypto.randomUUID(), size: 1 });
    const active = await activeRoute(request());
    expect(await active.json()).toMatchObject({ session: { sessionId: pending.sessionId, canStart: false } });
    const ready = await readinessRoute(request(), inSession(pending.sessionId));
    expect(await ready.json()).toMatchObject({ canStart: true, ready: 1 });
    await completeRound(pending.sessionId, pending.total);

    expect(after).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
