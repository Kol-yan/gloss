import { describe, expect, it, vi } from "vitest";
import { POST as detectRoute } from "@/app/api/detect/route";
import { POST as learningRoute } from "@/app/api/learning/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { POST as forgetRoute } from "@/app/api/privacy/forget-texts/route";
import { GET as forgetStatusRoute } from "@/app/api/privacy/forget-texts/[id]/route";
import { hashText } from "@/lib/text";
import { SentenceCheckSession } from "@/shared/writing/check-pipeline";
import { TextIntentGate, intentOccurrenceKey, intentSentences } from "@/shared/writing/text-intent";
import { chatReply, db, fetchMock, installApp, login, postJson, proofreadReply, requestId } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
installApp();

const text = "She go home yesterday.";
const correction = { sentence_index: 0, corrected: "She went home yesterday.", changes: [] };
const result = { sentence_index: 0, needs_correction: 1, needs_clarity: 0, needs_word_choice: 0 };
const forget = () => postJson(forgetRoute, {});

describe("writing text epoch", () => {
  it("blocks an unseen 501-sentence field after a real conflict and checks only the selected occurrence", async () => {
    const { learner } = login();
    const identity = `http://localhost:${learner.id}`;
    const sentences = Array.from({ length: 501 }, (_, index) => `W${index.toString().padStart(3, "0")} I go.`);
    const hidden = sentences.join(" ");
    expect(hidden.length).toBeLessThan(6000);
    const snapshot = await intentSentences(hidden, hashText);
    expect(snapshot).toHaveLength(501);
    const keys = snapshot.map(({ hash, start, end }) => intentOccurrenceKey(hash, start, end));
    expect(new Set(snapshot.slice(0, 500).map(({ hash }) => hash)).has(snapshot[500].hash)).toBe(false);

    const gate = new TextIntentGate();
    gate.setScope(identity, 0);
    expect((await forget()).status).toBe(200);
    const conflict = await postJson(proofreadRoute, { requestId: requestId(), text, knownEpoch: gate.scopeEpoch() });
    expect(conflict.status).toBe(409);
    gate.observeConflict((await conflict.json()).error.textEpoch);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations").get()).toEqual({ n: 0 });

    const restarted = new TextIntentGate();
    restarted.setScope(identity, gate.scopeEpoch());
    const session = new SentenceCheckSession();
    const take = (intent: TextIntentGate) => session.take(hidden, (_text, _occurrence, sentence) => {
      const index = snapshot.findIndex(({ start }) => start === sentence.start);
      return intent.isAllowed(keys[index], hidden);
    });
    expect(take(gate)).toBeNull();
    expect(take(restarted)).toBeNull();
    restarted.grant(hidden, [keys[500]]);
    const batch = take(restarted);
    expect(batch).toMatchObject({ sentences: [sentences[500]], text: sentences[500] });
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const checked = await postJson(proofreadRoute, {
      requestId: requestId(), ...batch, knownEpoch: restarted.scopeEpoch(),
    });
    expect(checked.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const payload = String(fetchMock.mock.calls[0][1]?.body);
    expect(payload).toContain(sentences[500]);
    expect(payload).not.toContain(sentences[499]);
  });

  it("rejects stale and legacy requests on all cloud writing routes before reservation", async () => {
    const { learner } = login();
    const legacy = { requestId: requestId(), text };
    fetchMock.mockResolvedValueOnce(proofreadReply([correction]));
    expect((await postJson(proofreadRoute, legacy)).status).toBe(200);
    const erased = await forget();
    expect(erased.status).toBe(200);
    const { operationId } = await erased.json();
    const statusRequest = () => forgetStatusRoute(new Request("http://localhost/api/privacy/forget-texts"), {
      params: Promise.resolve({ id: String(operationId) }),
    });
    expect(await (await statusRequest()).json()).toEqual({ operationId, epoch: 1, status: "done" });

    const detections = [{ hash: await hashText(text), text }];
    const stale = await Promise.all([
      postJson(proofreadRoute, { ...legacy, knownEpoch: 1 }),
      postJson(proofreadRoute, { requestId: requestId(), text }),
      postJson(detectRoute, { requestId: requestId(), sentences: detections, knownEpoch: 0 }),
      postJson(learningRoute, { requestId: requestId(), text, knownEpoch: 0 }),
    ]);
    for (const response of stale) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "texts_forgotten", textEpoch: 1 } });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db().prepare("SELECT COUNT(*) AS n FROM usage_reservations WHERE learner_id = ?").get(learner.id))
      .toEqual({ n: 1 });
    login();
    expect((await statusRequest()).status).toBe(404);
  });

  it.each(["proofread", "detect"] as const)("settles a delayed %s result without restoring erased text", async (kind) => {
    const { learner } = login();
    const id = requestId();
    const paidReply = Promise.withResolvers<Response>();
    const dispatched = Promise.withResolvers<void>();
    fetchMock.mockImplementationOnce(() => {
      dispatched.resolve();
      return paidReply.promise;
    });
    const response = kind === "proofread"
      ? postJson(proofreadRoute, { requestId: id, text, knownEpoch: 0 })
      : postJson(detectRoute, { requestId: id, sentences: [{ hash: await hashText(text), text }], knownEpoch: 0 });
    await dispatched.promise;
    expect((await forget()).status).toBe(200);
    const usage = { prompt_tokens: 120, completion_tokens: 32, cost: 0.000123 };
    paidReply.resolve(kind === "proofread" ? proofreadReply([correction], [], usage) : chatReply({ sentences: [result] }, usage));
    const late = await response;
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ error: { code: "texts_forgotten", textEpoch: 1 } });
    expect(db().prepare("SELECT status, actual_cost_micros FROM usage_reservations WHERE request_id = ?").get(id))
      .toEqual({ status: "settled", actual_cost_micros: 123 });
    const row = kind === "proofread"
      ? db().prepare("SELECT status, text_hash FROM check_runs WHERE request_id = ?").get(id)
      : db().prepare("SELECT status, fingerprint, response_json FROM detect_runs WHERE request_id = ?").get(id);
    expect(row).toEqual(kind === "proofread" ? { status: "failed", text_hash: "" } : {
      status: "failed", fingerprint: "", response_json: null,
    });
    expect(db().prepare("SELECT COUNT(*) AS n FROM suggestions WHERE learner_id = ?").get(learner.id)).toEqual({ n: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
