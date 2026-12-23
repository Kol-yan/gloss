import { beforeEach, describe, expect, it, vi } from "vitest";

const deferred = vi.hoisted(() => ({ tasks: [] as (() => Promise<void>)[] }));
vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => { deferred.tasks.push(async () => { await task(); }); },
}));

import type { NextResponse } from "next/server";
import { POST as enrollRoute } from "@/app/api/access/byok/route";
import { POST as prepareRoute } from "@/app/api/practice/sessions/route";
import { GET as readinessRoute } from "@/app/api/practice/sessions/[sessionId]/route";
import { GET as nextRoute } from "@/app/api/practice/sessions/[sessionId]/next/route";
import { POST as answerRoute } from "@/app/api/practice/sessions/[sessionId]/answers/route";
import { getSessionCookieName } from "@/server/auth/sessions";
import { normalizeWord } from "@/server/learning/priority/intake";
import { starterSet } from "@/server/learning/starter";
import { mockProviderFetch } from "@/server/models/mock-provider";
import { PRACTICE_OUTPUT_TIMEOUT_MS } from "@/server/practice/output-evaluation";
import { FIRST_TASK_WAIT_MS, NEXT_TASK_WAIT_MS } from "@/server/practice/sessions";
import { db, fetchMock, installApp, login, session, withKeyAccepted } from "./helpers/app";

installApp();

const KEY = "sk-or-v1-" + "visitor".repeat(8);
const inSession = (sessionId: string) => ({ params: Promise.resolve({ sessionId }) });
const request = (path: string, body?: unknown, key: string | null = null) => new Request(`http://localhost${path}`, {
  method: body === undefined ? "GET" : "POST",
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  headers: { "content-type": "application/json", origin: "http://localhost", "sec-fetch-site": "same-origin", "x-gloss-client": "web",
    ...(key ? { "X-Gloss-Provider-Key": key } : {}) },
});

interface Sent { url: string; key: string | null; schema: string; body: Record<string, unknown> }
let sent: Sent[] = [];
let busy = 0;
let mostBusy = 0;

// The simulated provider behind the real transport, with a delay per call.
function provider(delayMs: (schema: string) => number) {
  fetchMock.mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown> & { response_format: { json_schema: { name: string } } };
    const schema = body.response_format.json_schema.name;
    sent.push({ url: String(url), key: new Headers(init?.headers).get("authorization"), schema, body });
    busy += 1;
    mostBusy = Math.max(mostBusy, busy);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs(schema));
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
      });
      return await mockProviderFetch(String(url), init);
    } finally { busy -= 1; }
  });
}

function giveWords(learnerId: string, count: number) {
  const now = new Date().toISOString();
  const insert = db().prepare(`INSERT INTO word_progress
    (expression_id, learner_id, text, normalized, source, status, band, rung, answers, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'word_check', 'active', 'core', 3, 1, ?, ?)`);
  for (const entry of [...starterSet().byText.values()].slice(10, 10 + count)) {
    insert.run(crypto.randomUUID(), learnerId, entry.text, normalizeWord(entry.text), now, now);
  }
}

async function start(key: string | null, size = 4) {
  const response = await prepareRoute(request("/api/practice/sessions", { requestId: crypto.randomUUID(), size }, key));
  expect(response.status).toBe(200);
  return (await response.json() as { sessionId: string }).sessionId;
}
async function next(sessionId: string, key: string | null) {
  const from = Date.now();
  const body = await (await nextRoute(request("/next", undefined, key), inSession(sessionId))).json();
  return { ...body, waitedMs: Date.now() - from };
}
const runDeferred = () => Promise.all(deferred.tasks.splice(0).map((task) => task()));

async function enroll() {
  session.cookie = undefined;
  const response = await withKeyAccepted(() => enrollRoute(request("/api/access/byok", {}, KEY)));
  const cookie = (response as NextResponse).cookies.get(getSessionCookieName(new Request("http://localhost/")))!.value;
  session.cookie = cookie;
  return (await response.json() as { learner: { id: string } }).learner.id;
}

beforeEach(() => {
  deferred.tasks.length = 0;
  sent = [];
  busy = 0;
  mostBusy = 0;
  for (const level of ["info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});

describe("a round keeps going whatever the provider does", () => {
  it("prepares several words at once on the server's key", async () => {
    const { learner } = login();
    giveWords(learner.id, 4);
    provider(() => 60);
    await start(null);
    await runDeferred();
    expect(mostBusy).toBe(3);
    expect(new Set(sent.map(({ schema }) => schema))).toEqual(new Set(["practice_exercise_pool", "practice_exercise_quality"]));
    for (const { body } of sent) expect(body.reasoning).toEqual({ effort: "low" });
  });

  it("leaves a learner's own connection free for the answer being checked", async () => {
    giveWords(await enroll(), 4);
    provider(() => 20);
    const sessionId = await start(KEY);
    // Polls start more workers; together they still use one connection slot.
    await readinessRoute(request("/readiness", undefined, KEY), inSession(sessionId));
    await readinessRoute(request("/readiness", undefined, KEY), inSession(sessionId));
    await runDeferred();
    expect(mostBusy).toBe(1);
  });

  it("starts with a stand-in, and reaches the end with every task, when nothing is ever ready", async () => {
    const { learner } = login();
    giveWords(learner.id, 3);
    provider(() => 60_000);
    const sessionId = await start(null, 3);
    void runDeferred().catch(() => undefined);
    // The round began a moment ago: the start screen polls until its time is up.
    db().prepare("UPDATE practice_sessions SET created_at = ? WHERE id = ?")
      .run(new Date(Date.now() - FIRST_TASK_WAIT_MS).toISOString(), sessionId);
    expect(await (await readinessRoute(request("/readiness"), inSession(sessionId))).json()).toMatchObject({ canStart: true, ready: 1 });
    for (let task = 1; task <= 3; task += 1) {
      const { status, exercise, waitedMs } = await next(sessionId, null);
      expect(status).toBe("ready");
      expect(waitedMs).toBeLessThan(NEXT_TASK_WAIT_MS + 700);
      expect(exercise).toMatchObject({ isFallback: true, answerMode: "choice" });
      expect(exercise.options).toHaveLength(4);
      expect((await answerRoute(request("/answers", { exerciseId: exercise.exerciseId, answer: exercise.options[0], usedHint: false }),
        inSession(sessionId))).status).toBe(200);
    }
    expect((await next(sessionId, null)).status).toBe("complete");
  }, 15_000);

  it("does not let a late worker replace a task the learner already sees", async () => {
    const { learner } = login();
    giveWords(learner.id, 1);
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    provider(() => 0);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (...args) => { await gate; return answer(...args); });
    const sessionId = await start(null, 1);
    const work = runDeferred();
    db().prepare("UPDATE practice_sessions SET created_at = ? WHERE id = ?")
      .run(new Date(Date.now() - FIRST_TASK_WAIT_MS).toISOString(), sessionId);
    const shown = (await next(sessionId, null)).exercise;
    release();
    await work;
    await runDeferred();
    expect((await next(sessionId, null)).exercise).toEqual(shown);
  });

  it("keeps the planned order: a ready later task does not overtake one in preparation", async () => {
    const { learner } = login();
    giveWords(learner.id, 2);
    provider(() => 0);
    const sessionId = await start(null, 2);
    await runDeferred();
    db().prepare("UPDATE practice_session_items SET status = 'pending', exercise_json = NULL WHERE session_id = ? AND ordinal = 0").run(sessionId);
    const first = db().prepare("SELECT id FROM practice_session_items WHERE session_id = ? AND ordinal = 0").get(sessionId) as { id: string };
    expect((await next(sessionId, null)).exercise.exerciseId).toBe(first.id);
  });
});

describe("one OpenRouter key is enough for open answers", () => {
  async function openAnswer(key: string | null) {
    const sessionId = await start(key, 1);
    await runDeferred();
    const { exercise } = await next(sessionId, key);
    const row = db().prepare("SELECT exercise_json FROM practice_session_items WHERE id = ?").get(exercise.exerciseId) as { exercise_json: string };
    db().prepare("UPDATE practice_session_items SET exercise_json = ?, task_type = 'use_in_sentence' WHERE id = ?").run(
      JSON.stringify({ ...JSON.parse(row.exercise_json), taskType: "use_in_sentence", rung: 4, answerMode: "output", options: null }), exercise.exerciseId);
    const response = await answerRoute(request("/answers", {
      exerciseId: exercise.exerciseId, answer: "My own sentence is here.", usedHint: false,
    }, key), inSession(sessionId));
    return (await response.json() as { answer: { aiVerdict: string; feedback: string } }).answer;
  }

  it.each(["the server's environment", "the browser"])("checks an open answer with the key from %s", async (place) => {
    // No Meta key anywhere.
    vi.stubEnv("META_API_KEY", "");
    const inBrowser = place === "the browser";
    const learnerId = inBrowser ? await enroll() : login().learner.id;
    giveWords(learnerId, 1);
    provider(() => 0);
    const answer = await openAnswer(inBrowser ? KEY : null);
    expect(["pass", "almost", "fail"]).toContain(answer.aiVerdict);
    const check = sent.find(({ schema }) => schema === "practice_output_evaluation")!;
    expect(check.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(check.body).toMatchObject({ model: "openai/gpt-oss-120b", reasoning: { effort: "medium" } });
    if (inBrowser) expect(check.key).toBe(`Bearer ${KEY}`);
  });

  it("gives up in time for the learner to go on within fifteen seconds", () => {
    expect(PRACTICE_OUTPUT_TIMEOUT_MS).toBeLessThan(15_000);
  });
});
