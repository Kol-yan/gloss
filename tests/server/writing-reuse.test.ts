import { describe, expect, it, vi } from "vitest";
import { hashText } from "@/lib/text";
import { detect } from "@/server/detect/service";
import { closeDb } from "@/server/db";
import { decideSuggestion } from "@/server/proofread/decisions";
import { proofread } from "@/server/proofread/service";
import { forgetTexts } from "@/server/privacy/text-storage";
import { SentenceDetector } from "@/shared/writing/sentence-detect";
import { chatReply, db, fetchMock, installApp, login, proofreadReply, requestId, sentMessages } from "./helpers/app";

installApp();

const past = "She go home yesterday.";
const clean = "We keep the door open.";
const another = "Things usually work out.";
const fix = { sentence_index: 0, corrected: "She went home yesterday.", changes: [] };

describe("persistent writing reuse", () => {
  it("sends only misses, relocates corrections, and creates independent decision IDs on full hits", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValueOnce(proofreadReply([fix])).mockResolvedValueOnce(proofreadReply([]));
    const firstId = requestId();
    const first = await proofread(learner, { requestId: firstId, text: past }, { client: "desktop" });
    const movedText = `${clean} ${past}`;
    const second = await proofread(learner, { requestId: requestId(), text: movedText }, { client: "extension" });
    expect(sentMessages(1)[1].content).toContain(`[0] ${clean}`);
    expect(sentMessages(1)[1].content).not.toContain(past);
    expect(second.suggestions[0].start).toBe(first.suggestions[0].start + clean.length + 1);
    expect(second.suggestions[0].id).not.toBe(first.suggestions[0].id);
    expect(decideSuggestion(learner, first.suggestions[0].id, "accepted").status).toBe("accepted");
    expect(decideSuggestion(learner, second.suggestions[0].id, "rejected").status).toBe("rejected");

    closeDb();
    const hitId = requestId();
    const hit = await proofread(learner, { requestId: hitId, text: movedText }, { client: "web" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(hit.suggestions[0].id).not.toBe(second.suggestions[0].id);
    expect(hit.quota.used).toBe(second.quota.used);
    expect(db().prepare("SELECT 1 FROM usage_reservations WHERE request_id = ?").get(hitId)).toBeUndefined();
    expect(db().prepare("SELECT cached_sentences, sent_sentences FROM check_runs WHERE request_id = ?").get(hitId))
      .toEqual({ cached_sentences: 2, sent_sentences: 0 });
  });

  it("joins overlapping requests and refreshes a result only on a fresh check", async () => {
    const { learner } = login();
    const pending = Promise.withResolvers<Response>();
    const admitted = Promise.withResolvers<void>();
    fetchMock.mockImplementationOnce(() => {
      admitted.resolve();
      return pending.promise;
    });
    const first = proofread(learner, { requestId: requestId(), text: past });
    await admitted.promise;
    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const second = proofread(learner, { requestId: requestId(), text: `${clean} ${past}` });
    await viWaitForCalls(2);
    expect(sentMessages(1)[1].content).toContain(clean);
    expect(sentMessages(1)[1].content).not.toContain(past);
    pending.resolve(proofreadReply([fix]));
    const [a, b] = await Promise.all([first, second]);
    expect(a.suggestions).toHaveLength(1);
    expect(b.suggestions).toHaveLength(1);
    expect(a.suggestions[0].id).not.toBe(b.suggestions[0].id);

    fetchMock.mockResolvedValueOnce(proofreadReply([]));
    const forced = await proofread(learner, { requestId: requestId(), text: past, fresh: true });
    expect(forced.suggestions).toEqual([]);
    const cached = await proofread(learner, { requestId: requestId(), text: past });
    expect(cached.suggestions).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("isolates settings, learner, and a new epoch after forgetting", async () => {
    const { learner } = login();
    const { learner: other } = login();
    fetchMock.mockImplementation(() => Promise.resolve(proofreadReply([fix])));
    await proofread(learner, { requestId: requestId(), text: past });
    await proofread(learner, { requestId: requestId(), text: past }, { mode: "verify" });
    await proofread(other, { requestId: requestId(), text: past });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const erased = forgetTexts(learner.id);
    expect(erased.status).toBe("done");
    expect(db().prepare("SELECT 1 FROM sentence_results WHERE learner_id = ?").get(learner.id)).toBeUndefined();
    expect(db().prepare("SELECT 1 FROM sentence_results WHERE learner_id = ?").get(other.id)).toBeDefined();
    await proofread(learner, { requestId: requestId(), text: past, knownEpoch: erased.epoch });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("batches equal hashes by their local ranges through the real detector service", async () => {
    const { learner } = login();
    const field = `${past} ${past}`;
    const ranges = [{ start: past.length + 1, end: past.length + 4 }];
    const api = async (sentences: Parameters<typeof detect>[1]["sentences"]) => {
      const answer = await detect(learner, { requestId: requestId(), sentences });
      return { ok: true as const, results: answer.sentences.map((item) => ({
        hash: item.hash,
        scores: { correction: item.needs_correction, clarity: item.needs_clarity, word_choice: item.needs_word_choice },
      })) };
    };
    fetchMock.mockResolvedValueOnce(chatReply({ sentences: [scores(1)] }))
      .mockResolvedValueOnce(chatReply({ sentences: [scores(0)] }));
    const detector = new SentenceDetector({ detect: api });
    const input = () => ({ text: field, localRanges: ranges, holdRanges: [] });
    detector.flush(input);
    await viWaitForCalls(2);
    await vi.waitFor(() => expect(detector.getStatus()).toBe("idle"));
    expect(detector.flagsFor(field, [], ranges).map((flag) => flag.start)).toEqual([0]);
    detector.flush(input);
    await vi.waitFor(() => expect(detector.getStatus()).toBe("idle"));
    const hash = await hashText(past);
    const warm = await api([{ hash, text: past, localRanges: [{ start: 0, end: 2 }, { start: 1, end: 3 }] }]);
    expect(warm.results[0].scores.correction).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    detector.stop();
  });

  it("replays focus, edit, page change and restart with at least thirty percent fewer provider requests", async () => {
    const { learner: baseline } = login();
    const { learner: candidate } = login();
    const sequence = [
      { client: "desktop", text: past },
      { client: "desktop", text: clean },
      { client: "desktop", text: past },
      { client: "extension", text: past },
      { client: "desktop", text: another },
      { client: "desktop", text: clean, restart: true },
      { client: "extension", text: another },
      { client: "web", text: `${another} ${past}` },
    ] as const;
    fetchMock.mockImplementation(() => Promise.resolve(proofreadReply([])));
    const replay = async (learner: typeof baseline, fresh: boolean) => {
      const before = fetchMock.mock.calls.length;
      for (const event of sequence) {
        if ("restart" in event) closeDb();
        await proofread(learner, { requestId: requestId(), text: event.text, fresh }, { client: event.client });
      }
      return fetchMock.mock.calls.length - before;
    };
    const before = await replay(baseline, true);
    const after = await replay(candidate, false);
    expect({ before, after }).toEqual({ before: 8, after: 3 });
    expect((before - after) / before).toBeGreaterThanOrEqual(0.30);
  });
});

function scores(correction: number) {
  return { sentence_index: 0, needs_correction: correction, needs_clarity: 0, needs_word_choice: 0 };
}

function viWaitForCalls(count: number) {
  return vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(count));
}
