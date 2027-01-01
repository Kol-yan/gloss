import { describe, expect, it, vi } from "vitest";
import { createApi } from "../extension/lib/api.mjs";
import { createRouter } from "../extension/lib/router.mjs";
import { readSettings } from "../extension/lib/settings.mjs";

const HASH = "a".repeat(64);
const ORIGIN = "http://localhost:3000";
const PAGE_URL = "https://mail.example/editor";
const extensionId = "gloss-extension";

type ApiContext = {
  origin?: string;
  learnerId?: string;
  validateBeforeRequest?: (target: { origin: string }) => Promise<true | { ok: false; error: string }>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeSender(overrides: Record<string, unknown> = {}) {
  return {
    id: extensionId,
    frameId: 0,
    documentId: "document-1",
    url: PAGE_URL,
    tab: { id: 1, url: PAGE_URL },
    ...overrides,
  };
}

function setup() {
  let settings = readSettings({ appOrigin: ORIGIN, checksEnabled: true });
  let origin: string = ORIGIN;
  let learnerId = "learner-a";
  let signedOut = false;
  let tokenIndex = 0;
  let checkIndex = 0;
  const api = {
    me: vi.fn(async (context: ApiContext = {}) => {
      const targetOrigin = context.origin ?? origin;
      const validation = await context.validateBeforeRequest?.({ origin: targetOrigin });
      if (validation !== undefined && validation !== true) return { ok: false, error: validation.error };
      if (signedOut) return { ok: false, error: "signed_out" };
      return { ok: true, origin: targetOrigin, learnerId, name: "Ana" };
    }),
    check: vi.fn(async (_text: string, context: ApiContext) => {
      const validation = await context.validateBeforeRequest?.({ origin: context.origin! });
      if (validation !== undefined && validation !== true) return { ok: false, error: validation.error };
      checkIndex += 1;
      return {
        ok: true,
        textHash: HASH,
        suggestions: [
          { id: `s${checkIndex}-1` },
          { id: `s${checkIndex}-2` },
        ],
      };
    }),
    listWords: vi.fn(async (context: ApiContext) => {
      const validation = await context.validateBeforeRequest?.({ origin: context.origin! });
      if (validation !== undefined && validation !== true) return { ok: false, error: validation.error };
      return { ok: true, words: [{ text: "word", meaning: "" }] };
    }),
    decide: vi.fn(async (_id: string, _decision: string, _textHash: string, context: ApiContext) => {
      const validation = await context.validateBeforeRequest?.({ origin: context.origin! });
      if (validation !== undefined && validation !== true) return { ok: false, error: validation.error };
      return { ok: true };
    }),
    saveWord: vi.fn(async () => ({ ok: true, created: true, word: { text: "word", meaning: "" } })),
  };
  const router = createRouter({
    api,
    extensionId,
    getSettings: async () => settings,
    randomToken: () => `context-${++tokenIndex}`,
  });
  return {
    api,
    router,
    setLearner: (value: string) => { learnerId = value; },
    setSignedOut: (value: boolean) => { signedOut = value; },
    setOrigin: (value: string) => {
      origin = value;
      settings = readSettings({ ...settings, appOrigin: value });
    },
    setSettings: (value: ReturnType<typeof readSettings>) => { settings = value; origin = value.appOrigin!; },
    currentSettings: () => settings,
  };
}

describe("extension session and context safety", () => {
  it.each([
    ["globally disabled", readSettings({ appOrigin: ORIGIN, checksEnabled: false }), makeSender()],
    ["disabled for this site", readSettings({ appOrigin: ORIGIN, checksEnabled: true, checksOffSites: ["mail.example"] }), makeSender()],
    ["the gloss app origin", readSettings({ appOrigin: "https://mail.example", checksEnabled: true }), makeSender()],
  ])("does not start identity or check requests when checks are %s", async (_label, value, sender) => {
    const { router, api, setSettings } = setup();
    setSettings(value);
    await expect(router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "A synthetic sentence.", fieldId: "field-1" }, sender))
      .resolves.toMatchObject({ ok: false, error: "not_allowed" });
    expect(api.me).not.toHaveBeenCalled();
    expect(api.check).not.toHaveBeenCalled();
  });

  it("does not dispatch a check if the site is disabled while identity is waiting", async () => {
    const { router, api, setSettings, currentSettings } = setup();
    const permission = deferred<void>();
    let meDispatches = 0;
    api.me.mockImplementationOnce(async (context: ApiContext = {}) => {
      await permission.promise;
      const targetOrigin = context.origin ?? ORIGIN;
      const validation = await context.validateBeforeRequest?.({ origin: targetOrigin });
      if (validation !== undefined && validation !== true) return { ok: false, error: validation.error };
      meDispatches += 1;
      return { ok: true, origin: targetOrigin, learnerId: "learner-a", name: "Ana" };
    });

    const pending = router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "A synthetic sentence.", fieldId: "field-1" }, makeSender());
    await vi.waitFor(() => expect(api.me).toHaveBeenCalledOnce());
    setSettings(readSettings({ ...currentSettings(), checksEnabled: false }));
    permission.resolve();

    await expect(pending).resolves.toMatchObject({ ok: false, error: "not_allowed" });
    expect(meDispatches).toBe(0);
    expect(api.check).not.toHaveBeenCalled();
  });

  it("pins a pending check to its original server and never redirects identity to a new origin", async () => {
    const { router, api, setOrigin } = setup();
    const permission = deferred<void>();
    api.check.mockImplementationOnce(async (_text: string, context: ApiContext) => {
      await permission.promise;
      const validation = await context.validateBeforeRequest?.({ origin: context.origin! });
      if (validation !== undefined && validation !== true) return { ok: false, error: validation.error };
      return { ok: true, textHash: HASH, suggestions: [{ id: "should-not-dispatch" }] };
    });

    const pending = router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "A synthetic sentence.", fieldId: "field-1" }, makeSender());
    await vi.waitFor(() => expect(api.check).toHaveBeenCalledOnce());
    setOrigin("http://localhost:4000");
    permission.resolve();

    await expect(pending).resolves.toMatchObject({ ok: false });
    expect(api.check.mock.calls[0]?.[1]).toMatchObject({ origin: ORIGIN, learnerId: "learner-a" });
    expect(api.check).toHaveBeenCalledOnce();
    expect(api.decide).not.toHaveBeenCalled();
  });

  it("blocks proofread after reset and site-off while origin permission is pending", async () => {
    let settings = readSettings({ appOrigin: ORIGIN, checksEnabled: true });
    const permission = deferred<void>();
    let waitForPinnedPermission = true;
    const urls: string[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      return new Response(JSON.stringify({
        learner: { id: "learner-a", displayName: "Ana" }, accessMode: "hosted", aiEnabled: true,
        quotas: { proofread: { used: 0, limit: 20 } },
        textHash: HASH, suggestions: [],
      }), { status: 200 });
    });
    const api = createApi({
      fetch,
      resolveOrigin: async (expectedOrigin?: string) => {
        if (expectedOrigin && waitForPinnedPermission) {
          waitForPinnedPermission = false;
          await permission.promise;
        }
        if (!settings.appOrigin || (expectedOrigin && expectedOrigin !== settings.appOrigin)) return { error: "settings" };
        return { origin: settings.appOrigin };
      },
      randomId: () => "request-1",
    });
    const router = createRouter({ api, extensionId, getSettings: async () => settings, randomToken: () => "context-1" });
    const pending = router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "A synthetic sentence.", fieldId: "field-1" }, makeSender());
    await vi.waitFor(() => expect(waitForPinnedPermission).toBe(false));
    settings = readSettings({ ...settings, checksEnabled: false });
    router.reset();
    permission.resolve();

    await expect(pending).resolves.toMatchObject({ ok: false, error: "stale" });
    expect(urls).toEqual([]);
  });

  it("does not cache a late response from an origin changed without reset", async () => {
    let settings = readSettings({ appOrigin: ORIGIN, checksEnabled: true });
    let learnerId = "learner-a";
    const oldResponse = deferred<Response>();
    const urls: string[] = [];
    let proofreadCount = 0;
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/api/proofread")) {
        proofreadCount += 1;
        if (proofreadCount === 1) return oldResponse.promise;
        return new Response(JSON.stringify({
          textHash: HASH,
          suggestions: [{ id: "learner-b-suggestion", category: "error", start: 0, end: 4, original: "Same", replacement: "This", reason: "A test correction." }],
        }), { status: 200 });
      }
      const id = url.startsWith("http://localhost:4000") ? "learner-b" : learnerId;
      return new Response(JSON.stringify({ learner: { id, displayName: "Ana" }, accessMode: "hosted", aiEnabled: true }), { status: 200 });
    });
    const api = createApi({
      fetch,
      resolveOrigin: async (expectedOrigin?: string) => {
        const target = settings.appOrigin;
        if (!target || (expectedOrigin && expectedOrigin !== target)) return { error: "settings" };
        return { origin: target };
      },
      randomId: () => "request-1",
    });
    const router = createRouter({
      api, extensionId, getSettings: async () => settings,
      randomToken: (() => { let index = 0; return () => `context-${++index}`; })(),
    });
    const first = router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, makeSender());
    await vi.waitFor(() => expect(proofreadCount).toBe(1));
    settings = readSettings({ appOrigin: "http://localhost:4000", checksEnabled: true });
    learnerId = "learner-b";
    oldResponse.resolve(new Response(JSON.stringify({
      textHash: HASH,
      suggestions: [{ id: "old-origin-suggestion", category: "error", start: 0, end: 4, original: "Same", replacement: "This", reason: "A test correction." }],
    }), { status: 200 }));
    await expect(first).resolves.toMatchObject({ ok: false });

    const second = await router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-b", origin: "http://localhost:4000" }, text: "Same text.", fieldId: "field-1" }, makeSender());
    expect(second).toMatchObject({ ok: true, suggestions: [{ id: "learner-b-suggestion" }] });
    expect(urls.filter((url) => url.endsWith("/api/proofread"))).toEqual([
      `${ORIGIN}/api/proofread`, "http://localhost:4000/api/proofread",
    ]);
  });

  it("invalidates all pending words and checks on reset without an old finally clearing new work", async () => {
    const { router, api } = setup();
    const checkGates: Array<ReturnType<typeof deferred<{ ok: true; textHash: string; suggestions: { id: string }[] }>>> = [];
    const wordGates: Array<ReturnType<typeof deferred<{ ok: true; words: { text: string; meaning: string }[] }>>> = [];
    api.check.mockImplementation(async (_text: string, context: ApiContext) => {
      const validation = await context.validateBeforeRequest?.({ origin: context.origin! });
      if (validation !== undefined && validation !== true) return { ok: false, error: validation.error };
      const gate = deferred<{ ok: true; textHash: string; suggestions: { id: string }[] }>();
      checkGates.push(gate);
      return gate.promise;
    });
    api.listWords.mockImplementation(async (context: ApiContext) => {
      const validation = await context.validateBeforeRequest?.({ origin: context.origin! });
      if (validation !== undefined && validation !== true) return { ok: false, error: validation.error };
      const gate = deferred<{ ok: true; words: { text: string; meaning: string }[] }>();
      wordGates.push(gate);
      return gate.promise;
    });

    const firstCheck = router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, makeSender());
    await vi.waitFor(() => expect(checkGates).toHaveLength(1));
    router.reset();
    const secondCheck = router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, makeSender());
    await vi.waitFor(() => expect(checkGates).toHaveLength(2));
    checkGates[0]!.resolve({ ok: true, textHash: HASH, suggestions: [{ id: "old" }] });
    await expect(firstCheck).resolves.toMatchObject({ ok: false, error: "stale" });
    const thirdCheck = router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, makeSender());
    await vi.waitFor(() => expect(api.check).toHaveBeenCalledTimes(2));
    checkGates[1]!.resolve({ ok: true, textHash: HASH, suggestions: [{ id: "new" }] });
    const [second, third] = await Promise.all([secondCheck, thirdCheck]);
    expect(second).toMatchObject({ ok: true, suggestions: [{ id: "new" }], contextToken: expect.any(String) });
    expect(third).toEqual(second);

    const firstWords = router.handle({ type: "words" }, makeSender());
    await vi.waitFor(() => expect(wordGates).toHaveLength(1));
    router.reset();
    const secondWords = router.handle({ type: "words" }, makeSender());
    await vi.waitFor(() => expect(wordGates).toHaveLength(2));
    wordGates[0]!.resolve({ ok: true, words: [{ text: "old", meaning: "" }] });
    await expect(firstWords).resolves.toMatchObject({ ok: false, error: "stale" });
    const thirdWords = router.handle({ type: "words" }, makeSender());
    await vi.waitFor(() => expect(api.listWords).toHaveBeenCalledTimes(2));
    wordGates[1]!.resolve({ ok: true, words: [{ text: "new", meaning: "" }] });
    const [secondList, thirdList] = await Promise.all([secondWords, thirdWords]);
    expect(secondList).toEqual({
      ok: true,
      identity: { learnerId: "learner-a", origin: "http://localhost:3000" },
      words: [{ text: "new", meaning: "" }],
    });
    expect(thirdList).toEqual(secondList);
  });

  it("shares identical text across fields with per-field tokens and rejects decisions from another document or learner", async () => {
    const { router, api, setLearner } = setup();
    const first = await router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-a" }, makeSender());
    const second = await router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-b" }, makeSender());
    expect(api.check).toHaveBeenCalledTimes(1);
    expect(first.contextToken).not.toBe(second.contextToken);

    const staleDecision = {
      type: "decide", id: first.suggestions[0]!.id, decision: "accepted", textHash: HASH,
      fieldId: "field-a", contextToken: first.contextToken,
    };
    await expect(router.handle(staleDecision, makeSender({ tab: { id: 2, url: PAGE_URL } }))).resolves.toMatchObject({ ok: false });
    expect(api.decide).not.toHaveBeenCalled();

    setLearner("learner-b");
    await expect(router.handle({ type: "status" }, makeSender())).resolves.toMatchObject({ ok: true, learnerId: "learner-b" });
    const third = await router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-b", origin: ORIGIN }, text: "Same text.", fieldId: "field-a" }, makeSender());
    expect(api.check).toHaveBeenCalledTimes(2);
    await expect(router.handle(staleDecision, makeSender())).resolves.toMatchObject({ ok: false });
    expect(api.decide).not.toHaveBeenCalled();
    expect(third.contextToken).not.toBe(first.contextToken);
  });

  it("clears learner A after sign-out and lets learner B use fresh words and checks", async () => {
    const { router, api, setLearner, setSignedOut } = setup();
    const sender = makeSender();
    const checkA = await router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, sender);
    expect(await router.handle({ type: "words" }, sender)).toMatchObject({ ok: true });
    expect(api.listWords).toHaveBeenCalledOnce();

    setSignedOut(true);
    await expect(router.handle({ type: "words" }, sender)).resolves.toMatchObject({ ok: false, error: "signed_out" });
    expect(await router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, sender)).toMatchObject({ ok: false, error: "signed_out" });
    expect(api.check).toHaveBeenCalledOnce();

    setSignedOut(false);
    setLearner("learner-b");
    const checkB = await router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-b", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, sender);
    expect(checkB.ok).toBe(true);
    expect(checkB.suggestions[0]).toMatchObject({ id: "s2-1" });
    expect(checkB.contextToken).not.toBe(checkA.contextToken);
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(await router.handle({ type: "words" }, sender)).toMatchObject({ ok: true });
    expect(api.listWords).toHaveBeenCalledTimes(2);

    await expect(router.handle({
      type: "decide", id: checkA.suggestions[0]!.id, decision: "accepted", textHash: HASH,
      fieldId: "field-1", contextToken: checkA.contextToken,
    }, sender)).resolves.toMatchObject({ ok: false });
    expect(api.decide).not.toHaveBeenCalled();
  });

  it("keeps delayed decisions while cached and sends each suggestion at most once per handle", async () => {
    const { router, api } = setup();
    const sender = makeSender();
    const checked = await router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, sender);
    const decision = (id: string, value: string) => ({
      type: "decide", id, decision: value, textHash: HASH,
      fieldId: "field-1", contextToken: checked.contextToken,
    });

    const firstId = checked.suggestions[0]!.id;
    const secondId = checked.suggestions[1]!.id;
    await expect(router.handle(decision(firstId, "accepted"), sender)).resolves.toEqual({ ok: true });
    await expect(router.handle(decision(firstId, "accepted"), sender)).resolves.toEqual({ ok: true });
    await expect(router.handle(decision(firstId, "rejected"), sender)).resolves.toMatchObject({ ok: false, error: "invalid" });
    await expect(router.handle(decision(secondId, "rejected"), sender)).resolves.toEqual({ ok: true });
    expect(api.decide).toHaveBeenCalledTimes(2);
  });

  it("allows subframe checks under the top tab site policy and ignores supplied page hosts", async () => {
    const { router, api } = setup();
    const subframe = makeSender({ frameId: 1, url: "https://frame.example/editor" });
    await expect(router.handle({ type: "analyze", expectedIdentity: { learnerId: "learner-a", origin: ORIGIN }, text: "Same text.", fieldId: "field-1" }, subframe))
      .resolves.toMatchObject({ ok: true });
    await expect(router.handle({ type: "page", host: "news.example", origin: "https://news.example" }, makeSender()))
      .resolves.toMatchObject({ ok: true, checks: { on: true, offHere: false } });
    expect(api.check).toHaveBeenCalledOnce();
  });

});
