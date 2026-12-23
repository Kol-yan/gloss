import { NextRequest, type NextResponse } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError, MeResponse, ProofreadResponse, TranscribeResponse } from "@/shared/contracts";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
// Practice preparation schedules background work with after(); the no-key
// cases below stop before it is scheduled, but the route still imports it.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: () => {},
}));

import { POST as enrollRoute } from "@/app/api/access/byok/route";
import { POST as prepareRoute } from "@/app/api/practice/sessions/route";
import { POST as signoutRoute } from "@/app/api/access/signout/route";
import { GET as meRoute } from "@/app/api/me/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { POST as dictateRoute } from "@/app/api/speech/dictate/route";
import { POST as speechRoute } from "@/app/api/speech/transcribe/route";
import { createGuestSession } from "@/server/auth/guest";
import { getConfig } from "@/server/config";
import { proxy } from "@/proxy";
import { createByokSession } from "@/server/auth/byok";
import { createEnrollmentLimiter } from "@/server/auth/enrollment-rate";
import { findLearnerBySessionToken, getSessionCookieName } from "@/server/auth/sessions";
import { getBudgetStatus, getQuotaUsage, reserve, setAiEnabled, settle } from "@/server/budget";
import { RateLimitedError } from "@/server/errors";
import { PROVIDER_KEY_HEADER, resolveProviderAccess } from "@/server/models/access";
import { saveProviderKey } from "@/server/models/key-store";
import { defaultModelPreferences, saveModelPreferences } from "@/server/models/settings";
import { db, fetchMock, installApp, login, makeWav, OWNER_OPENROUTER_KEY, proofreadReply, requestId, sentBody, seedExpression, seedTask, session, withKeyAccepted } from "./helpers/app";

installApp();

const visitorKey = "sk-or-v1-" + "visitor".repeat(8);
const groqSpeechKey = "groq-test-credential-123456789";
const metaSpeechKey = "meta-test-credential-123456789";
const saveVisitorKey = (learnerId: string) => saveProviderKey(learnerId, "openrouter", visitorKey);

function request(path: string, body: unknown = {}, key: string | null = visitorKey) {
  return new Request(`http://localhost${path}`, {
    method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: "http://localhost", "sec-fetch-site": "same-origin",
      ...(key === null ? {} : { [PROVIDER_KEY_HEADER]: key }) },
  });
}

const meRequest = () => new Request("http://localhost:3000/api/me");

async function enroll() {
  const response = await withKeyAccepted(() => enrollRoute(request("/api/access/byok")));
  expect(response.status).toBe(200);
  const body = MeResponse.parse(await response.json());
  session.cookie = (response as NextResponse).cookies.get(getSessionCookieName(new Request("http://localhost/api/access/byok")))?.value;
  expect(session.cookie).toBeTruthy();
  return body;
}

async function upload(attemptId: string, key: string = visitorKey) {
  const form = new FormData();
  form.set("attemptId", attemptId);
  form.set("audio", new Blob([makeWav() as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "answer.wav");
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  return speechRoute(new Request("http://localhost/api/speech/transcribe", { method: "POST", body,
    headers: { "content-type": encoded.headers.get("content-type")!, "content-length": String(body.length),
      [PROVIDER_KEY_HEADER]: key } }));
}

async function uploadDictation(audio: Uint8Array) {
  const form = new FormData();
  form.set("audio", new Blob([audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "dictation.wav");
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  return dictateRoute(new Request("http://localhost/api/speech/dictate", { method: "POST", body,
    headers: { "content-type": encoded.headers.get("content-type")!, "content-length": String(body.length) } }));
}

describe("public BYOK access", () => {
  it("creates an isolated browser session without sending or persisting the key", async () => {
    const body = await enroll();
    expect(body.accessMode).toBe("byok");
    expect(body.quotas.proofread?.unlimited).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    const rows = db().prepare("SELECT * FROM learners WHERE id = ?").all(body.learner.id);
    expect(rows[0]).toMatchObject({ funding_source: "byok", quota_profile: "pilot" });
    const saved = JSON.stringify([rows, db().prepare("SELECT * FROM sessions WHERE learner_id = ?").all(body.learner.id)]);
    expect(saved).not.toContain(visitorKey);
    expect(saved).not.toContain(session.cookie);
    expect(JSON.stringify(body)).not.toContain(visitorKey);
    const second = await withKeyAccepted(() => enrollRoute(request("/api/access/byok")));
    expect(MeResponse.parse(await second.json()).learner.id).toBe(body.learner.id);
  });

  describe("the key is checked with OpenRouter before it is used", () => {
    const enrollWith = async (answer: Response | Error) => {
      if (answer instanceof Error) fetchMock.mockRejectedValueOnce(answer);
      else fetchMock.mockResolvedValueOnce(answer);
      const response = await enrollRoute(request("/api/access/byok"));
      return { response, body: await response.json() };
    };
    const learners = () => Number(db().prepare("SELECT COUNT(*) AS n FROM learners").get()?.n);

    it("refuses a wrong key, creates nothing and says nothing about it in the log", async () => {
      const log = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "log")];
      const before = learners();
      const { response, body } = await enrollWith(Response.json({ error: { message: `raw ${visitorKey}` } }, { status: 401 }));
      expect(response.status).toBe(400);
      expect(body).toEqual({ error: { code: "invalid_request", message: "OpenRouter doesn't accept this key. Check it and paste it again." } });
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(learners()).toBe(before);
      expect(JSON.stringify(log.map((spy) => spy.mock.calls))).not.toContain(visitorKey);
      const [url, init] = fetchMock.mock.calls[0];
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(url).toBe("https://openrouter.ai/api/v1/key");
      expect(init.method).toBe("GET");
      expect(init.body).toBeUndefined();
    });

    it.each([
      ["valid", () => Response.json({ data: { limit_remaining: 4 } })],
      ["no_credit", () => Response.json({ data: { limit_remaining: 0 } })],
      ["unverified", () => new TypeError("fetch failed")],
      ["unverified", () => new Response("busy", { status: 503 })],
      ["unverified", () => new Response("slow down", { status: 429 })],
    ] as const)("accepts a key as %s", async (keyCheck, answer) => {
      session.cookie = login().sessionToken;
      const { response, body } = await enrollWith(answer());
      expect(response.status).toBe(200);
      expect(body).toMatchObject({ keyCheck, accessMode: "byok", keySource: "browser" });
      expect(JSON.stringify(body)).not.toContain(visitorKey);
      expect(JSON.stringify(db().prepare("SELECT * FROM learners").all())).not.toContain(visitorKey);
    });
  });

  it("rejects cross-site enrollment and unexpected or oversized bodies", async () => {
    const before = Number(db().prepare("SELECT COUNT(*) AS n FROM learners").get()?.n);
    const cross = request("/api/access/byok");
    cross.headers.set("origin", "https://other.example");
    cross.headers.set("sec-fetch-site", "cross-site");
    expect(proxy(new NextRequest(cross))?.status).toBe(403);
    expect((await enrollRoute(request("/api/access/byok", { key: visitorKey }))).status).toBe(400);
    expect((await enrollRoute(request("/api/access/byok", { ignored: "x" }))).status).toBe(400);
    expect((await enrollRoute(request("/api/access/byok", { ignored: "x".repeat(1000) }))).status).toBe(413);
    expect(Number(db().prepare("SELECT COUNT(*) AS n FROM learners").get()?.n)).toBe(before);
  });

  it("requires a valid key and switches a hosted learner to BYOK in place", async () => {
    const absent = await enrollRoute(request("/api/access/byok", {}, null));
    expect(ApiError.parse(await absent.json()).error).toMatchObject({ code: "invalid_request", message: expect.stringContaining("sk-or-v1-") });
    const hosted = login();
    seedExpression(hosted.learner.id);
    session.cookie = hosted.sessionToken;
    const missingKey = await enrollRoute(request("/api/access/byok", {}, null));
    expect(ApiError.parse(await missingKey.json()).error.code).toBe("invalid_request");
    expect(db().prepare("SELECT funding_source FROM learners WHERE id = ?").get(hosted.learner.id))
      .toEqual({ funding_source: "hosted" });

    const response = await withKeyAccepted(() => enrollRoute(request("/api/access/byok")));
    expect(MeResponse.parse(await response.json())).toMatchObject({
      accessMode: "byok", learner: { id: hosted.learner.id },
    });
    expect(session.cookie).toBe(hosted.sessionToken);
    expect(db().prepare("SELECT funding_source, quota_profile FROM learners WHERE id = ?").get(hosted.learner.id))
      .toEqual({ funding_source: "byok", quota_profile: "judge" });
    expect(db().prepare("SELECT COUNT(*) AS n FROM expressions WHERE learner_id = ?").get(hosted.learner.id))
      .toEqual({ n: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps BYOK available when the operator budget is spent, while honoring the kill switch", async () => {
    await enroll();
    process.env.DAILY_BUDGET_USD = "0";
    const ownerKey = process.env.OPENROUTER_API_KEY;
    try {
      delete process.env.OPENROUTER_API_KEY;
      expect(MeResponse.parse(await (await meRoute(meRequest())).json()).aiEnabled).toBe(true);
      process.env.OPENROUTER_API_KEY = "invalid";
      expect(MeResponse.parse(await (await meRoute(meRequest())).json()).aiEnabled).toBe(true);
    } finally {
      if (ownerKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = ownerKey;
    }
    expect(MeResponse.parse(await (await meRoute(meRequest())).json()).aiEnabled).toBe(true);
    setAiEnabled(false);
    expect(MeResponse.parse(await (await meRoute(meRequest())).json()).aiEnabled).toBe(false);
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const response = await proofreadRoute(request("/api/proofread", { requestId: requestId(), text: "A short sentence." }));
    expect(ApiError.parse(await response.json()).error.code).toBe("ai_disabled");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never substitutes the operator key for missing or invalid visitor credentials", async () => {
    const body = await enroll();
    const operatorSpendBefore = getBudgetStatus().spentMicros;
    for (const key of [null, "invalid"]) {
      const response = await proofreadRoute(request("/api/proofread", { requestId: requestId(), text: "A short sentence." }, key));
      expect(ApiError.parse(await response.json()).error.code).toBe("provider_key_missing");
    }
    expect(() => resolveProviderAccess(body.learner.id, { provider: "meta" })).toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    // A BYOK learner cannot spend the operator's keys or budget.
    expect(getBudgetStatus().spentMicros).toBe(operatorSpendBefore);
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE learner_id = ?").get(body.learner.id)?.n).toBe(0);
  });

  it("cannot prepare practice with the operator's keys when the visitor key is missing or invalid", async () => {
    const body = await enroll();
    seedExpression(body.learner.id);
    const operatorSpendBefore = getBudgetStatus().spentMicros;
    for (const key of [null, "invalid"]) {
      const response = await prepareRoute(request("/api/practice/sessions", { requestId: requestId(), size: 4 }, key));
      expect(ApiError.parse(await response.json()).error.code).toBe("provider_key_missing");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getBudgetStatus().spentMicros).toBe(operatorSpendBefore);
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE learner_id = ?").get(body.learner.id)?.n).toBe(0);
  });

  it("cannot use a visitor key to reach another learner's expression through practice preparation", async () => {
    const hosted = login();
    const { expressionId } = seedExpression(hosted.learner.id);
    const visitor = createByokSession();
    saveVisitorKey(visitor.learner.id);
    session.cookie = visitor.sessionToken;
    const response = await prepareRoute(request("/api/practice/sessions", { requestId: requestId(), size: 1, expressionId }));
    expect(response.status).toBe(200);
    const readiness = await response.json();
    expect(readiness.sessionId).toBeTruthy();
    const items = db().prepare("SELECT COUNT(*) AS n FROM practice_session_items WHERE learner_id = ? AND expression_id = ?")
      .get(visitor.learner.id, expressionId) as { n: number };
    expect(items.n).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("routes hosted proofreading to the operator's OpenRouter account even when a visitor header is present", async () => {
    login();
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const response = await proofreadRoute(request("/api/proofread", { requestId: requestId(), text: "A short sentence." }));
    expect(response.status).toBe(200);
    expect(fetchMock.mock.calls[0][0]).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get("authorization")).toBe(`Bearer ${OWNER_OPENROUTER_KEY}`);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(visitorKey);
  });

  it("uses the visitor key for proofreading and JSON speech", async () => {
    const body = await enroll();
    saveVisitorKey(body.learner.id);
    const initialOwnerSpend = getBudgetStatus().spentMicros;
    process.env.DAILY_BUDGET_USD = "0";
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const checked = await proofreadRoute(request("/api/proofread", { requestId: requestId(), text: "A short sentence." }, OWNER_OPENROUTER_KEY));
    expect(ProofreadResponse.parse(await checked.json()).suggestions).toEqual([]);

    const { expressionId } = seedExpression(body.learner.id);
    const voice = seedTask(body.learner.id, expressionId, { kind: "voice" });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ text: "That is unlikely to happen.", duration: 2 })));
    expect(TranscribeResponse.parse(await (await upload(voice.attemptId, OWNER_OPENROUTER_KEY)).json()).text).toBe("That is unlikely to happen.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toMatch(/^https:\/\/openrouter\.ai\/api\/v1\//);
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${visitorKey}`);
    }
    // OpenRouter carries no routing choices: only require_parameters, so the
    // person's own presets decide. The same block rides every tier.
    const options = { max_tokens: 4096 };
    const noRouting = { require_parameters: true };
    expect(sentBody(0)).toMatchObject({ model: "openai/gpt-oss-120b", reasoning: { enabled: true },
      ...options, provider: noRouting });
    expect(sentBody(0)).not.toHaveProperty("usage");
    const speechInit = fetchMock.mock.calls[1][1];
    expect(new Headers(speechInit.headers).get("content-type")).toBe("application/json");
    const speechBody = JSON.parse(speechInit.body);
    expect(speechBody).toMatchObject({
      model: "meta/muse-voice-transcribe-1.0",
      input_audio: { format: "wav", data: Buffer.from(makeWav()).toString("base64") },
      language: "en",
      provider: { data_collection: "deny" },
    });
    expect(getBudgetStatus().spentMicros).toBe(initialOwnerSpend);
    const reservations = db().prepare("SELECT * FROM usage_reservations WHERE learner_id = ?").all(body.learner.id);
    expect(reservations).toHaveLength(2);
    expect(reservations.every(row => row.funding_source === "byok" && row.status === "settled")).toBe(true);
    expect(JSON.stringify(reservations)).not.toContain(visitorKey);
  });

  it("dictates with the saved OpenRouter choice when Groq sorts first", async () => {
    const body = await enroll();
    saveProviderKey(body.learner.id, "groq", groqSpeechKey);
    saveVisitorKey(body.learner.id);
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation.primary = { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" };
    saveModelPreferences(body.learner.id, preferences, { db: db() });
    fetchMock.mockResolvedValueOnce(Response.json({ text: "", duration: 1 }));

    const response = await uploadDictation(makeWav({ seconds: 1 }));

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${visitorKey}`);
  });

  it("transcribes a voice practice answer with the saved Meta key when Groq sorts first", async () => {
    const body = await enroll();
    saveProviderKey(body.learner.id, "groq", groqSpeechKey);
    saveProviderKey(body.learner.id, "meta", metaSpeechKey);
    const preferences = defaultModelPreferences();
    preferences.tasks.dictation.primary = { provider: "meta", model: "muse-voice-transcribe-1.0" };
    saveModelPreferences(body.learner.id, preferences, { db: db() });
    const { expressionId } = seedExpression(body.learner.id);
    const voice = seedTask(body.learner.id, expressionId, { kind: "voice" });
    fetchMock.mockResolvedValueOnce(Response.json({ transcript: "A clear answer.", audioDurationMs: 1000 }));

    const response = await upload(voice.attemptId, OWNER_OPENROUTER_KEY);

    expect(TranscribeResponse.parse(await response.json()).text).toBe("A clear answer.");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.meta.ai/v1/asr/transcribe");
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(`Bearer ${metaSpeechKey}`);
  });

  it("does not retain credentials in provider failures, logs or API responses", async () => {
    const body = await enroll();
    saveVisitorKey(body.learner.id);
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      fetchMock.mockResolvedValueOnce(new Response(visitorKey, { status: 401 }));
      const response = await proofreadRoute(request("/api/proofread", { requestId: requestId(), text: "A short sentence." }, OWNER_OPENROUTER_KEY));
      expect(response.status).toBe(503);
      expect(JSON.stringify(await response.json())).not.toContain(visitorKey);
      expect(JSON.stringify(logs.mock.calls)).not.toContain(visitorKey);
      const rows = db().prepare("SELECT * FROM check_runs WHERE learner_id = ?").all(body.learner.id);
      expect(JSON.stringify(rows)).not.toContain(visitorKey);
    } finally {
      logs.mockRestore();
    }
  });

  it("rejects a third concurrent visitor call before sending it to the provider", async () => {
    const body = await enroll();
    saveVisitorKey(body.learner.id);
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    fetchMock.mockImplementation(() => waiting.then(() => proofreadReply([])));
    const first = proofreadRoute(request("/api/proofread", { requestId: requestId(), text: "First sentence." }));
    const second = proofreadRoute(request("/api/proofread", { requestId: requestId(), text: "Second sentence." }));
    try {
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      const third = await proofreadRoute(request("/api/proofread", { requestId: requestId(), text: "Third sentence." }));
      expect(third.status).toBe(429);
      expect(ApiError.parse(await third.json()).error.code).toBe("rate_limited");
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await Promise.all([first, second]);
    }
  });

  it("signs out only the current session and preserves learner history", async () => {
    const body = await enroll();
    const cookie = session.cookie;
    seedExpression(body.learner.id);
    const cross = request("/api/access/signout", {}, null);
    cross.headers.set("sec-fetch-site", "cross-site");
    expect(proxy(new NextRequest(cross))?.status).toBe(403);
    expect(findLearnerBySessionToken(cookie)).not.toBeNull();
    const response = await signoutRoute(request("/api/access/signout", {}, null));
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(findLearnerBySessionToken(cookie)).toBeNull();
    expect(db().prepare("SELECT COUNT(*) AS n FROM expressions WHERE learner_id = ?").get(body.learner.id)?.n).toBe(1);
  });
});

describe("visitor accounting and rate limits", () => {
  it("does not apply a per-minute model reservation limit to BYOK", () => {
    const now = new Date("2026-11-03T01:00:00Z");
    const { learner } = createByokSession({ now });
    for (let i = 0; i < 8; i++) {
      const row = reserve({ learnerId: learner.id, kind: "proofread", requestId: requestId(), units: 1, maxCostMicros: 10 }, { now });
      settle(row.id, 5, { now });
    }
    expect(() => reserve({ learnerId: learner.id, kind: "proofread", requestId: requestId(), units: 1, maxCostMicros: 10 }, { now })).not.toThrow();
    expect(() => reserve({ learnerId: learner.id, kind: "asrSeconds", requestId: requestId(), units: 181, maxCostMicros: 10 }, { now })).not.toThrow();
    expect(() => db().prepare("UPDATE learners SET funding_source = 'hosted' WHERE id = ?").run(learner.id)).toThrow();
    expect(() => reserve({ learnerId: learner.id, kind: "proofread", requestId: requestId(), units: 1, maxCostMicros: 10 },
      { now: new Date(now.getTime() + 60_001) })).not.toThrow();
  });

  it("allows every BYOK usage kind beyond the legacy daily allowances", async () => {
    const now = new Date("2026-11-03T01:00:00Z");
    const { learner, sessionToken } = createByokSession({ now });
    for (const kind of ["proofread", "detect", "evaluate", "asrSeconds"] as const) {
      const reservation = reserve({ learnerId: learner.id, kind, requestId: requestId(), units: 10000, maxCostMicros: 10 }, { now });
      settle(reservation.id, 5, { now });
    }
    session.cookie = sessionToken;
    const me = MeResponse.parse(await (await meRoute(meRequest())).json());
    expect(me.accessMode).toBe("byok");
    for (const quota of Object.values(me.quotas)) expect(quota.unlimited).toBe(true);
  });

  it("upgrades an exhausted guest in place without a pilot downgrade or inherited usage cap", async () => {
    const now = new Date();
    const guest = createGuestSession("upgrade-network", { now, config: getConfig() });
    const oldReservation = reserve({ learnerId: guest.learner.id, kind: "proofread", requestId: requestId(), units: 30, maxCostMicros: 10 }, { now });
    settle(oldReservation.id, 5, { now });
    session.cookie = guest.sessionToken;
    const upgraded = MeResponse.parse(await (await enrollRoute(request("/api/access/byok"))).json());
    expect(upgraded.learner.id).toBe(guest.learner.id);
    expect(db().prepare("SELECT quota_profile FROM learners WHERE id = ?").get(guest.learner.id)).toEqual({ quota_profile: "guest" });
    expect(upgraded.quotas.proofread?.unlimited).toBe(true);
    // Even a pre-upgrade Learner object must report current persisted funding.
    expect(getQuotaUsage(guest.learner).proofread.unlimited).toBe(true);
    expect(() => reserve({ learnerId: guest.learner.id, kind: "proofread", requestId: requestId(), units: 31, maxCostMicros: 10 }, { now })).not.toThrow();
  });

  it("does not trust spoofed forwarding headers", () => {
    const limit = createEnrollmentLimiter();
    // A handful of retries in one hour is fine; a flood is not.
    for (let i = 0; i < 12; i++) {
      const r = request("/api/access/byok");
      r.headers.set("cf-connecting-ip", `192.0.2.${i + 1}`);
      limit(r, false, 1000);
    }
    expect(() => limit(request("/api/access/byok"), false, 1000)).toThrow(RateLimitedError);
    expect(() => limit(request("/api/access/byok"), false, 3_601_001)).not.toThrow();
    const trusted = createEnrollmentLimiter();
    const r = request("/api/access/byok");
    r.headers.set("cf-connecting-ip", "192.0.2.1");
    for (let i = 0; i < 5; i++) trusted(r, true, 1000);
    expect(() => trusted(r, true, 1000)).toThrow(RateLimitedError);
  });

  it("bounds retained enrollment identities under client-IP churn", () => {
    const limit = createEnrollmentLimiter();
    const r = request("/api/access/byok");
    for (let i = 0; i < 4096; i++) {
      r.headers.set("cf-connecting-ip", `2001:db8::${i.toString(16)}`);
      limit(r, true, 1000);
    }
    r.headers.set("cf-connecting-ip", "2001:db8::ffff");
    expect(() => limit(r, true, 1000)).toThrow(RateLimitedError);
  });
});
