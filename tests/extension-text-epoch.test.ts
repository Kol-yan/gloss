import { describe, expect, it, vi } from "vitest";
import { createApi, errorFromResponse } from "../extension/lib/api.mjs";
import { createRouter } from "../extension/lib/router.mjs";
import { readSettings } from "../extension/lib/settings.mjs";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const HASH = "a".repeat(64);
const suggestion = (over: Record<string, unknown> = {}) => ({
  id: "s1", source: "ai", category: "error", start: 0, end: 3, original: "Thsi", replacement: "This",
  reason: "Spelling.", meaningChange: false, meaning: null, ...over,
});

const me = {
  id: "gloss-extension", frameId: 0, documentId: "document-1",
  url: "https://mail.example/editor", tab: { id: 1, url: "https://mail.example/editor" },
};
const settings = readSettings({ appOrigin: "http://localhost:3000" });

function setup(apiMe: unknown = { ok: true, learnerId: "l1", origin: settings.appOrigin }) {
  const api = {
    check: vi.fn(async (text: string, request?: { knownEpoch?: number }) => ({
      ok: true, textHash: HASH, suggestions: [suggestion({ original: text.slice(0, 3), end: 3 })],
      requestEpoch: request?.knownEpoch,
    })),
    learning: vi.fn(async () => ({ ok: true, textHash: HASH, suggestions: [] })),
    detect: vi.fn(async (sentences: { hash: string }[]) => ({
      ok: true,
      sentences: sentences.map(({ hash }) => ({ hash, needs_correction: 0.5, needs_clarity: 0, needs_word_choice: 0 })),
      quota: null,
    })),
    writingEvidence: vi.fn(async () => ({ ok: true, expressionIds: [] })),
    wordsOfTheDay: vi.fn(async () => ({ ok: true, day: "2026-11-17", words: [], ownWords: [] })),
    recordOwnUse: vi.fn(async () => ({ ok: true, day: "2026-11-17", recorded: [], words: [] })),
    listWords: vi.fn(async () => ({ ok: true, words: [] })),
    saveWord: vi.fn(async () => ({ ok: true })),
    decide: vi.fn(async () => ({ ok: true })),
    forgetTexts: vi.fn(async () => ({ ok: true, operationId: 3, epoch: 2, status: "done" as const })),
    forgetTextsStatus: vi.fn(async (id: number) => ({ ok: true, operationId: id, epoch: 2, status: "done" as const })),
    me: vi.fn(async () => apiMe),
  };
  const router = createRouter({
    api, extensionId: me.id, getSettings: async () => settings,
    now: () => Date.UTC(2026, 10, 4, 12, 0, 0), randomToken: () => `context-${Math.random()}`,
    epochStorage: { get: async () => ({}), set: async () => undefined },  });
  return { api, router };
}

const identity = { learnerId: "l1", origin: settings.appOrigin };
const intent = (epoch = 0) => ({ kind: "human-edit", epoch });

describe("extension text epoch gates", () => {
  it("maps texts_forgotten and surfaces its epoch, 501 stays unavailable", async () => {
    expect(errorFromResponse(409, { error: { code: "texts_forgotten", message: "Gone.", textEpoch: 4 } }))
      .toBe("texts_forgotten");
    expect(errorFromResponse(501, { error: { code: "internal", message: "No." } })).toBe("unavailable");
    const fetch = vi.fn(async () => json({ error: { code: "texts_forgotten", message: "Gone.", textEpoch: 4 } }, 409));
    const api = createApi({ fetch, resolveOrigin: async () => ({ origin: settings.appOrigin }), randomId: () => "r" });
    expect(await api.check("Secret text here.")).toEqual({ ok: false, error: "texts_forgotten", textEpoch: 4 });
    expect(JSON.stringify(await api.check("Secret text here."))).not.toContain("Secret text");
  });

  it("holds cloud text without a current intent once the server has an epoch", async () => {
    const { router, api } = setup({ ok: true, learnerId: "l1", origin: settings.appOrigin, textEpoch: 3 });
    const message = { type: "analyze", expectedIdentity: identity, fieldId: "field-1", text: "Thsi is it." };
    // Without intent the scope may be stale: nothing is sent.
    expect(await router.handle(message, me)).toMatchObject({ ok: false, error: "texts_forgotten", textEpoch: 3 });
    expect(api.check).not.toHaveBeenCalled();
    // A panel read needs no intent and grants none: today-words still works.
    expect((await router.handle({ type: "today-words", fieldId: "field-1", expectedIdentity: identity }, me)).ok).toBe(true);
    expect(api.check).not.toHaveBeenCalled();
    // A stale intent is refused the same way.
    expect(await router.handle({ ...message, intent: intent(0) }, me))
      .toMatchObject({ ok: false, error: "texts_forgotten", textEpoch: 3 });
    expect(api.check).not.toHaveBeenCalled();
    // Fresh trusted typing under the current epoch is sent with that epoch.
    const sent = await router.handle({ ...message, intent: intent(3) }, me);
    expect(sent.ok).toBe(true);
    expect(api.check).toHaveBeenCalledOnce();
    expect(api.check.mock.calls[0][1]).toMatchObject({ knownEpoch: 3 });
  });

  it("stays compatible while the server reports no epoch", async () => {
    const { router, api } = setup();
    const message = { type: "analyze", expectedIdentity: identity, fieldId: "field-1", text: "Thsi is it." };
    expect((await router.handle(message, me)).ok).toBe(true);
    expect((await router.handle({ ...message, intent: intent(0) }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledOnce();
  });

  it("drops cached answers on a 409 and rereads the epoch", async () => {
    const { router, api } = setup();
    const message = {
      type: "analyze", expectedIdentity: identity, fieldId: "field-1", text: "Thsi is it.", intent: intent(0),
    };
    expect((await router.handle(message, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(1);
    // Same text hits the cache: no new request.
    expect((await router.handle(message, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(1);
    // The server forgot the texts mid-flight.
    api.check.mockResolvedValueOnce({ ok: false, error: "texts_forgotten", textEpoch: 2 } as never);
    const forgotten = await router.handle({ ...message, text: "Other words here." }, me);
    expect(forgotten).toMatchObject({ ok: false, error: "texts_forgotten", textEpoch: 2 });
    expect(forgotten.notice).toBeTruthy();
    // Old intent is stale now; the same text is sent again once re-authorized.
    expect(await router.handle(message, me)).toMatchObject({ ok: false, error: "texts_forgotten", textEpoch: 2 });
    expect((await router.handle({ ...message, intent: intent(2) }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(3);
  });

  it("sends an explicit fresh re-check past the cache", async () => {
    const { router, api } = setup();
    const base = { type: "analyze", expectedIdentity: identity, fieldId: "field-1", text: "Thsi is it." };
    expect((await router.handle({ ...base, intent: intent(0) }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(1);
    // The same deliberate check hits the cache.
    expect((await router.handle({ ...base, intent: { kind: "explicit", epoch: 0 } }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(1);
    // Marked fresh it goes out again, carrying fresh:true.
    expect((await router.handle({ ...base, intent: { kind: "explicit", epoch: 0 }, fresh: true }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("forgets texts through the router and adopts the new epoch", async () => {    const { router, api } = setup();
    const result = await router.handle({ type: "forget-texts", expectedIdentity: identity }, me);
    expect(result).toMatchObject({ ok: true, operationId: 3, epoch: 2, status: "done" });
    expect(api.forgetTexts).toHaveBeenCalledOnce();
    expect(await router.handle({ type: "forget-texts-status", operationId: 3, expectedIdentity: identity }, me))
      .toMatchObject({ ok: true, operationId: 3, status: "done" });
  });

  it("requires intent for detect, learning and evidence alike", async () => {
    const { router, api } = setup({ ok: true, learnerId: "l1", origin: settings.appOrigin, textEpoch: 3 });
    const bare = { fieldId: "field-1", expectedIdentity: identity };
    expect(await router.handle({ ...bare, type: "detect", sentences: [{ hash: HASH, text: "A sentence." }] }, me))
      .toMatchObject({ ok: false, error: "texts_forgotten" });
    expect(await router.handle({ ...bare, type: "learning", text: "A sentence." }, me))
      .toMatchObject({ ok: false, error: "texts_forgotten" });
    expect(await router.handle({
      ...bare, type: "writing-evidence", documentId: "11111111-1111-4111-8111-111111111111",
      text: "A sentence.", assistedRanges: [],
    }, me)).toMatchObject({ ok: false, error: "texts_forgotten" });
    expect(api.detect).not.toHaveBeenCalled();
    expect((await router.handle({
      ...bare, type: "detect", intent: intent(3), sentences: [{ hash: HASH, text: "A sentence." }],
    }, me)).ok).toBe(true);
  });
});
