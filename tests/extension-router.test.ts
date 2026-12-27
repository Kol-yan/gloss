import { readDictionaryWords, writeDictionaryWordOperation } from "../extension/lib/dictionary.mjs";
import { describe, expect, it, vi } from "vitest";
import { createApi, errorFromResponse, readSuggestions, readWords } from "../extension/lib/api.mjs";
import { createRouter, MAX_CHECKS_PER_MINUTE, saveToast, selectionToast } from "../extension/lib/router.mjs";
import {
  DEFAULT_SETTINGS,
  MAX_OFF_SITES,
  normalizeSite,
  pageChecks,
  readSettings,
  withSiteChecks,
  writeSettingsOperation,
} from "../extension/lib/settings.mjs";
import { accountLines, checksLine, highlightLine } from "../extension/lib/status.mjs";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const apiError = (code: string, status: number) => json({ error: { code, message: "Server text never shown." } }, status);
const HASH = "a".repeat(64);
const suggestion = (over: Record<string, unknown> = {}) => ({
  id: "s1", source: "ai", category: "error", start: 0, end: 3, original: "Thsi", replacement: "This",
  reason: "Spelling.", meaningChange: false, meaning: null, ...over,
});

describe("extension API client", () => {
  function setup(answer: Response | Error, origin: { origin?: string; error?: string } = { origin: "http://localhost:3000" }) {
    const fetch = vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return answer.clone();
    });
    const api = createApi({ fetch, resolveOrigin: async () => origin, randomId: () => "11111111-1111-4111-8111-111111111111" });
    return { api, fetch };
  }

  it("maps server errors to what the learner can do about them", () => {
    expect(errorFromResponse(401, { error: { code: "unauthorized" } })).toBe("signed_out");
    expect(errorFromResponse(429, { error: { code: "quota_exceeded" } })).toBe("quota");
    expect(errorFromResponse(429, { error: { code: "rate_limited" } })).toBe("rate_limited");
    expect(errorFromResponse(503, { error: { code: "budget_exhausted" } })).toBe("paused");
    expect(errorFromResponse(503, { error: { code: "ai_disabled" } })).toBe("paused");
    expect(errorFromResponse(503, { error: { code: "provider_key_missing" } })).toBe("provider_key_missing");
    expect(errorFromResponse(503, { error: { code: "model_not_selected" } })).toBe("model_not_selected");
    expect(errorFromResponse(401, { error: { code: "provider_key_rejected" } })).toBe("provider_key_rejected");
    expect(errorFromResponse(400, { error: { code: "invalid_request" } })).toBe("invalid");
    expect(errorFromResponse(401, null)).toBe("signed_out");
    expect(errorFromResponse(404, "<html>")).toBe("unavailable");
  });

  it("preserves only the setup error code and never the server or provider message", async () => {
    const cases = ["provider_key_missing", "model_not_selected", "provider_key_rejected"];
    for (const code of cases) {
      const { api } = setup(apiError(code, code === "provider_key_rejected" ? 401 : 503));
      const result = await api.check("A sentence to check.");
      expect(result).toEqual({ ok: false, error: code });
      expect(JSON.stringify(result)).not.toContain("Server text never shown.");
    }
  });

  it("keeps only a short provider name with a rejected key, never any other text", async () => {
    const named = setup(json({ error: { code: "provider_key_rejected", message: "Server text never shown.", provider: "Groq" } }, 503));
    expect(await named.api.check("A sentence to check.")).toEqual({ ok: false, error: "provider_key_rejected", provider: "Groq" });
    const long = setup(json({ error: { code: "provider_key_rejected", message: "x", provider: "p".repeat(41) } }, 503));
    expect(await long.api.check("A sentence to check.")).toEqual({ ok: false, error: "provider_key_rejected" });
    const other = setup(json({ error: { code: "provider_key_missing", message: "x", provider: "Groq" } }, 503));
    expect(await other.api.check("A sentence to check.")).toEqual({ ok: false, error: "provider_key_missing" });
  });

  it("keeps validated pause details from a task rate limit", async () => {
    const retryAt = Date.UTC(2026, 10, 4, 12, 1);
    const { api } = setup(json({ error: {
      code: "rate_limited", message: "Please wait.", retryAt, task: "writing", fallbackConfigured: false,
    } }, 429));
    expect(await api.check("A sentence to check.")).toEqual({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    });
    expect(errorFromResponse(429, { error: { code: "rate_limited", task: "bogus", retryAt: "soon" } })).toBe("rate_limited");
  });

  it("checks text with a fresh request id and keeps only suggestions that fit the text", async () => {
    const text = "Thsi is fine.";
    const { api, fetch } = setup(json({
      checkRunId: "r1", textHash: HASH, quota: { used: 1, limit: 20 },
      suggestions: [
        suggestion({ end: 4 }),
        suggestion({ id: "s2", start: 5, end: 7, original: "nope" }),
        suggestion({ id: "s3", start: 9, end: 99, original: "x" }),
        suggestion({ id: "s4", category: "unknown" }),
        { id: "s5" },
      ],
    }));
    const result = await api.check(text);
    expect(result).toEqual({ ok: true, textHash: HASH, suggestions: [expect.objectContaining({ id: "s1", start: 0, end: 4 })] });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:3000/api/proofread");
    expect(JSON.parse(String(init.body))).toEqual({ requestId: "11111111-1111-4111-8111-111111111111", text });
  });

  it("sends the session cookie and no page details", async () => {
    const { api, fetch } = setup(json({ expression: { text: "word", meaning: "" }, created: true }));
    await api.saveWord("word");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:3000/api/expressions/capture");
    expect(init).toMatchObject({
      method: "POST", credentials: "include", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
    });
    expect(JSON.parse(String(init.body))).toEqual({ text: "word" });
    await api.saveWord("word", "a meaning");
    expect(JSON.parse(String((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({ text: "word", meaning: "a meaning" });
  });

  it("sends only a complete bounded source sentence with the captured word", async () => {
    const { api, fetch } = setup(json({ expression: { text: "word", meaning: "a meaning" }, created: true }));
    await api.saveWord("word", "a meaning", undefined, "A complete source sentence.");
    expect(JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({
      text: "word", meaning: "a meaning", sentence: "A complete source sentence.",
    });

    await api.saveWord("word", undefined, undefined, "s".repeat(201));
    expect(JSON.parse(String((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].body))).toEqual({ text: "word" });
  });

  it("sends the learner fence only on learner-bound calls", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({
        learner: { id: "learner-a", displayName: "Ana" }, accessMode: "hosted", aiEnabled: true,
        quotas: { proofread: { used: 0, limit: 20 } },
      }))
      .mockResolvedValueOnce(json({ server: "1.0.0", api: 1, minClient: { desktop: "0.1.0", extension: "0.1.0" } }))
      .mockResolvedValueOnce(json({ textHash: HASH, suggestions: [] }));
    const api = createApi({
      fetch,
      resolveOrigin: async () => ({ origin: "http://localhost:3000" }),
      randomId: () => "request-1",
    });

    await api.me({ learnerId: "stale-learner" });
    await api.check("Some text here.", { learnerId: "learner-a" });

    const meInit = fetch.mock.calls[0][1] as RequestInit;
    const checkInit = fetch.mock.calls[2][1] as RequestInit;
    expect(new Headers(meInit.headers).has("X-Gloss-Learner")).toBe(false);
    expect(new Headers(checkInit.headers).get("X-Gloss-Learner")).toBe("learner-a");
    expect(JSON.parse(String(checkInit.body))).toEqual({ requestId: "request-1", text: "Some text here." });
  });

  it("keeps detect and learning bodies to their allowlisted fields", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({
        requestId: "request-1",
        sentences: [{ hash: HASH, needs_correction: 0.8, needs_clarity: 0.1, needs_word_choice: 0.2 }],
        quota: { used: 1, limit: 20 },
      }))
      .mockResolvedValueOnce(json({
        suggestions: [suggestion({
          category: "expression", start: 2, end: 6, original: "good", replacement: "great",
          source: "ai", origin: "learning", ipa: "/ɡʊd/",
        })],
        quota: { used: 2, limit: 20 },
      }));
    const api = createApi({
      fetch,
      resolveOrigin: async () => ({ origin: "http://localhost:3000" }),
      randomId: () => "request-1",
    });
    const context = { learnerId: "learner-a" };
    const sentences = [{ hash: HASH, text: "A good day.", localRanges: [{ start: 2, end: 6, extra: "drop" }], vocabulary: ["private"] }];
    await api.detect(sentences, context);
    const text = "A good day.";
    const learning = await api.learning(text, context);

    expect(JSON.parse(String((fetch.mock.calls[0][1] as RequestInit).body))).toEqual({
      requestId: "request-1", sentences: [{ hash: HASH, text, localRanges: [{ start: 2, end: 6 }] }],
    });
    expect(new Headers((fetch.mock.calls[0][1] as RequestInit).headers).get("X-Gloss-Learner")).toBe("learner-a");
    expect(JSON.parse(String((fetch.mock.calls[1][1] as RequestInit).body))).toEqual({ requestId: "request-1", text });
    expect(JSON.parse(String((fetch.mock.calls[1][1] as RequestInit).body))).not.toHaveProperty("textHash");
    expect(new Headers((fetch.mock.calls[1][1] as RequestInit).headers).get("X-Gloss-Learner")).toBe("learner-a");
    expect(learning).toMatchObject({ ok: true, textHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    if (!("suggestions" in learning)) throw new Error("Learning response was unavailable");
    expect(learning.suggestions[0]).toMatchObject({ source: "ai", origin: "learning", ipa: "/ɡʊd/" });
  });

  it("keeps writing evidence body to document text and assisted ranges", async () => {
    const { api, fetch } = setup(json({ expressionIds: ["expression-1"] }));
    await api.writingEvidence("11111111-1111-4111-8111-111111111111", "Cafe\u0301\r\ntext.", [{ start: 0, end: 5, extra: "drop" }], { learnerId: "learner-a" });
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    const [url, init] = calls[0];
    expect(url).toBe("http://localhost:3000/api/expressions/writing");
    expect(JSON.parse(String(init.body))).toEqual({
      documentId: "11111111-1111-4111-8111-111111111111",
      text: "Café\ntext.",
      assistedRanges: [{ start: 0, end: 5 }],
    });
    expect(new Headers(init.headers).get("X-Gloss-Learner")).toBe("learner-a");
  });

  it("makes no request without a server address or permission", async () => {
    for (const error of ["settings", "not_allowed"]) {
      const { api, fetch } = setup(json({}), { error });
      expect(await api.listWords()).toEqual({ ok: false, error });
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("pins a bound origin and rechecks the router before dispatch", async () => {
    let currentOrigin = "http://localhost:3000";
    let canDispatch = true;
    const fetch = vi.fn(async () => json({ textHash: HASH, suggestions: [] }));
    const api = createApi({
      fetch,
      resolveOrigin: async (expectedOrigin?: string) => expectedOrigin && expectedOrigin !== currentOrigin
        ? { error: "settings" }
        : { origin: currentOrigin },
      randomId: () => "request-1",
    });

    const context = {
      origin: "http://localhost:3000",
      learnerId: "l1",
      validateBeforeRequest: async () => {
        queueMicrotask(() => { canDispatch = false; });
        return true as const;
      },
      canDispatch: () => canDispatch,
    };
    expect(await api.check("Some text here.", context)).toEqual({ ok: false, error: "stale" });
    expect(fetch).not.toHaveBeenCalled();

    canDispatch = true;
    currentOrigin = "http://localhost:4000";
    expect(await api.check("Some text here.", context)).toEqual({ ok: false, error: "settings" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports an unreachable or foreign server without details", async () => {
    expect(await setup(new TypeError("Failed to fetch")).api.me()).toEqual({ ok: false, error: "unreachable" });
    expect(await setup(new Response("<html>", { status: 200 })).api.me()).toEqual({ ok: false, error: "unavailable" });
    expect(await setup(apiError("quota_exceeded", 429)).api.check("Some text here.")).toEqual({ ok: false, error: "quota" });
  });

  it("reads the learner's status, words and decisions", async () => {
    const me = await setup(json({
      learner: { id: "l1", displayName: "Ana" }, accessMode: "hosted", aiEnabled: true,
      quotas: { proofread: { used: 3, limit: 20 } },
    })).api.me();
    expect(me).toEqual({
      ok: true, learnerId: "l1", origin: "http://localhost:3000", aiEnabled: true,
      byok: false, checks: { used: 3, limit: 20 },
    });

    expect(readWords({ expressions: [
      { expression: { text: "ubiquitous", meaning: "everywhere" } },
      { expression: { text: "  " } },
      { expression: { text: "no meaning" } },
      null,
    ] })).toEqual([
      { text: "ubiquitous", meaning: "everywhere", ipa: null },
      { text: "no meaning", meaning: "", ipa: null },
    ]);
    expect(readWords(null)).toEqual([]);

    const { api, fetch } = setup(json({ id: "s/1", status: "accepted" }));
    expect(await api.decide("s/1", "accepted", HASH)).toEqual({ ok: true });
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe("http://localhost:3000/api/suggestions/s%2F1");
  });

  it("drops suggestions whose text does not match", () => {
    expect(readSuggestions("abc", [suggestion({ start: 0, end: 3, original: "abc", source: "ai", origin: "learning", ipa: "/æbˈsiː/" })]))
      .toEqual([expect.objectContaining({ source: "ai", origin: "learning", ipa: "/æbˈsiː/" })]);
    expect(readSuggestions("abc", [suggestion({ start: 0, end: 3, original: "abd" })])).toEqual([]);
    expect(readSuggestions("abc", [suggestion({ start: 2, end: 1, original: "" })])).toEqual([]);
    expect(readSuggestions("abc", "nope")).toEqual([]);
  });

  it("reads older engine answers without ids, categories, reasons or a text hash", async () => {
    // The real Mac engine returns bare hunks: several chunks per sentence,
    // no ids, no categories, no reasons. They must still become one sentence
    // suggestion downstream instead of vanishing and leaving the local guess.
    const text = "She go to work.";
    const bare = [
      { start: 4, end: 6, original: "go", replacement: "went" },
    ];
    expect(readSuggestions(text, bare)).toEqual([
      expect.objectContaining({
        id: "ai-4-6-0",
        source: "ai",
        category: "error",
        start: 4,
        end: 6,
        original: "go",
        replacement: "went",
        reason: "",
      }),
    ]);
    const { api } = setup(json({ suggestions: bare }));
    const checked = await api.check(text, { learnerId: "learner-a" });
    if (!checked.ok || !("textHash" in checked)) throw new Error("Bare check answer was unavailable");
    expect(checked.textHash).toMatch(/^[a-f0-9]{64}$/);
    expect(checked.suggestions).toHaveLength(1);
  });

  it("loads today’s words and reports own use with only a document ID and word IDs", async () => {
    const words = [{ id: "word-1", text: "bottleneck", reason: "You saved it; you know it but have not used it yourself yet.", usedToday: false }];
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ day: "2026-11-17", words, ownWords: [{ id: "word-1", text: "bottleneck" }] }))
      .mockResolvedValueOnce(json({ day: "2026-11-17", recorded: ["word-1"], words: [{ ...words[0], usedToday: true }] }));
    const api = createApi({
      fetch,
      resolveOrigin: async () => ({ origin: "http://localhost:3000" }),
      randomId: () => "request-1",
    });
    const context = { learnerId: "learner-a" };

    await expect(api.wordsOfTheDay(context)).resolves.toEqual({
      ok: true, day: "2026-11-17", words, ownWords: [{ id: "word-1", text: "bottleneck" }],
    });
    await expect(api.recordOwnUse("11111111-1111-4111-8111-111111111111", ["word-1"], context)).resolves.toEqual({
      ok: true, day: "2026-11-17", recorded: ["word-1"], words: [{ ...words[0], usedToday: true }],
    });
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe("http://localhost:3000/api/words/today");
    expect(calls[0][1].method).toBe("GET");
    expect(calls[1][0]).toBe("http://localhost:3000/api/words/today");
    expect(JSON.parse(String(calls[1][1].body))).toEqual({
      documentId: "11111111-1111-4111-8111-111111111111", wordIds: ["word-1"],
    });
    expect(JSON.stringify(calls[1][1].body)).not.toContain("bottleneck");
    expect(new Headers(calls[1][1].headers).get("X-Gloss-Learner")).toBe("learner-a");
  });
});

describe("extension message router", () => {
  const me = {
    id: "gloss-extension", frameId: 0, documentId: "document-1",
    url: "https://mail.example/editor", tab: { id: 1, url: "https://mail.example/editor" },
  };
  const settings = readSettings({ appOrigin: "http://localhost:3000", checksOffSites: ["news.example"] });

  function setup() {
    let clock = Date.UTC(2026, 10, 4, 12, 0, 0);
    let currentSettings = settings;
    let learnerId = "l1";
    let origin = settings.appOrigin;
    const api = {
      check: vi.fn<(text: string, context: unknown, sentences?: string[], options?: { memoryOnly?: boolean }) => Promise<{
        ok: boolean; textHash?: string; suggestions?: ReturnType<typeof suggestion>[]; unknown?: number[]; settingsRevision?: string;
      }>>(async (text) => ({ ok: true, textHash: HASH, suggestions: [suggestion({ original: text.slice(0, 3), end: 3 })] })),
      learning: vi.fn(async (text: string) => ({ ok: true, textHash: HASH, suggestions: [suggestion({ origin: "learning", original: text.slice(0, 3), end: 3 })] })),
      detect: vi.fn(async (sentences: { hash: string }[]) => ({ ok: true, sentences: sentences.map(({ hash }) => ({ hash, needs_correction: 0.5, needs_clarity: 0, needs_word_choice: 0 })), quota: null })),
      writingEvidence: vi.fn(async () => ({ ok: true, expressionIds: ["expression-1"] })),
      wordsOfTheDay: vi.fn(async () => ({
        ok: true,
        day: "2026-11-17",
        words: [{ id: "word-1", text: "bottleneck", reason: "A reason.", usedToday: false }],
        ownWords: [{ id: "word-1", text: "bottleneck" }],
      })),
      recordOwnUse: vi.fn(async (_documentId: string, wordIds: string[]) => ({
        ok: true, day: "2026-11-17", recorded: wordIds,
        words: [{ id: "word-1", text: "bottleneck", reason: "A reason.", usedToday: true }],
      })),
      listWords: vi.fn(async () => ({ ok: true, words: [{ text: "word", meaning: "", ipa: null }] })),
      saveWord: vi.fn(async (text: string) => ({ ok: true, created: true, word: { text, meaning: "" } })),
      decide: vi.fn<(id: string, decision: string, textHash: string, context: unknown) => Promise<{
        ok: boolean; error?: string;
      }>>(async () => ({ ok: true })),
      me: vi.fn(async (context?: { origin?: string }) => ({ ok: true, learnerId, origin: context?.origin ?? origin })),
    };
    const pauses: number[] = [];
    const router = createRouter({
      api, extensionId: me.id, getSettings: async () => currentSettings,
      now: () => clock, randomToken: () => `context-${Math.random()}`,
      epochStorage: { get: async () => ({}), set: async () => undefined },
      onPauseUntil: (until: number) => { pauses.push(until); },
    });
    return {
      api, router, pauses,
      advance: (ms: number) => { clock += ms; },
      setLearner: (id: string) => { learnerId = id; },
      setOrigin: (value: string) => { origin = value; currentSettings = readSettings({ ...currentSettings, appOrigin: value }); },
      setSettings: (value: ReturnType<typeof readSettings>) => { currentSettings = value; origin = value.appOrigin; },
    };
  }

  function setupRealApi(cookieLearner = "learner-a") {
    let currentCookieLearner = cookieLearner;
    let requestId = 0;
    const requests: { path: string; body: unknown; headers: Headers }[] = [];
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      requests.push({ path: url.pathname, body, headers: new Headers(init?.headers) });
      switch (url.pathname) {
        case "/api/me":
          return json({
            learner: { id: currentCookieLearner, displayName: currentCookieLearner },
            accessMode: "hosted", aiEnabled: true,
            quotas: { proofread: { used: 1, limit: 20 } },
          });
        case "/api/expressions":
          return json({ expressions: [{ expression: { text: currentCookieLearner === "learner-a" ? "alpha" : "beta", meaning: "" } }] });
        case "/api/proofread":
          return json({ textHash: HASH, suggestions: [],
            ...(body.memoryOnly ? {
              unknown: body.sentences.map((_sentence: string, index: number) => index).slice(1), outdated: [0],
            } : {}) });
        case "/api/detect":
          return json({
            sentences: (body as { sentences: { hash: string }[] }).sentences.map(({ hash }) => ({
              hash, needs_correction: 0, needs_clarity: 0, needs_word_choice: 0,
            })),
          });
        case "/api/learning":
          return json({ suggestions: [] });
        case "/api/expressions/writing":
          return json({ expressionIds: [] });
        default:
          return json({});
      }
    });
    const api = createApi({
      fetch,
      resolveOrigin: async (expectedOrigin?: string) => expectedOrigin && expectedOrigin !== settings.appOrigin
        ? { error: "settings" }
        : { origin: settings.appOrigin },
      randomId: () => `request-${++requestId}`,
    });
    const router = createRouter({
      api, extensionId: me.id, getSettings: async () => settings,
      randomToken: (() => { let token = 0; return () => `context-${++token}`; })(),
      epochStorage: { get: async () => ({}), set: async () => undefined },
    });
    return {
      router, requests,
      setCookieLearner: (id: string) => { currentCookieLearner = id; },
    };
  }

  it("answers only this extension and well-formed messages", async () => {
    const { router, api } = setup();
    expect(await router.handle({ type: "words" }, { id: "other" })).toEqual({ ok: false, error: "invalid" });
    expect(await router.handle({ type: "words" }, undefined)).toEqual({ ok: false, error: "invalid" });
    for (const message of [
      null, {}, { type: "nope" }, { type: "check" }, { type: "check", fieldId: "field-1", text: "Thsi is it." }, { type: "analyze", intent: { kind: "human-edit", epoch: 0 }, text: "" }, { type: "analyze", intent: { kind: "human-edit", epoch: 0 }, text: "a".repeat(6001) },
      { type: "decide", id: "s1", decision: "stale", textHash: HASH }, { type: "decide", id: "s1", decision: "accepted", textHash: "x" },
      { type: "save", text: "a".repeat(81) }, { type: "save", text: "word", meaning: "" },
    ]) {
      expect(await router.handle(message, me), JSON.stringify(message)).toEqual({ ok: false, error: "invalid" });
    }
    expect(api.check).not.toHaveBeenCalled();
    expect(api.saveWord).not.toHaveBeenCalled();
  });

  it("sends one fenced memory-only request for twelve sentences after the model window is full", async () => {
    const { router, requests } = setupRealApi();
    const scope = {
      type: "check",
      expectedIdentity: { learnerId: "learner-a", origin: settings.appOrigin },
      fieldId: "field-1",
      intent: { kind: "automatic", epoch: 0 },
    };
    for (let index = 0; index < MAX_CHECKS_PER_MINUTE; index += 1) {
      expect(await router.handle({ ...scope, text: `Sentence number ${index}.` }, me)).toMatchObject({ ok: true });
    }
    const sentences = Array.from({ length: 12 }, (_, index) => `This sentence is number ${index}.`);
    const lookup = { ...scope, memoryOnly: true, sentences };
    const unknown = sentences.map((_sentence, index) => index);
    // The second lookup comes from the extension's own memory and says the same.
    const known = { ok: true, unknown: unknown.slice(1), outdated: [0] };
    expect(await router.handle(lookup, me)).toMatchObject(known);
    expect(await router.handle(lookup, me)).toMatchObject(known);
    expect(await router.handle({ ...scope, text: sentences[0], sentences: [sentences[0]] }, me))
      .toMatchObject({ ok: false, error: "busy" });
    const checks = requests.filter(({ path }) => path === "/api/proofread");
    expect(checks).toHaveLength(MAX_CHECKS_PER_MINUTE + 1);
    expect(checks.at(-1)?.body).toEqual({
      requestId: expect.any(String), memoryOnly: true, sentences, knownEpoch: 0,
    });
    expect(checks.at(-1)?.headers.get("X-Gloss-Learner")).toBe("learner-a");
  });

  it("does not confirm a learner meaning the server did not save", async () => {
    const { router, api } = setup();
    api.saveWord.mockResolvedValue({
      ok: true,
      created: false,
      word: { text: "serendipity", meaning: "A happy chance discovery." },
    });

    const result = await router.handle({
      type: "save",
      text: "serendipity",
      meaning: "Meeting someone by luck.",
    }, me);

    expect(api.saveWord).toHaveBeenCalledWith("serendipity", "Meeting someone by luck.");
    expect(result).toMatchObject({ ok: false, error: "unavailable", toast: null });
  });

  it("confirms a learner meaning when the server returns the saved text", async () => {
    const { router, api } = setup();
    api.saveWord.mockResolvedValue({
      ok: true,
      created: false,
      word: { text: "serendipity", meaning: "Meeting someone by luck." },
    });

    const result = await router.handle({
      type: "save",
      text: "serendipity",
      meaning: "Meeting someone by luck.",
    }, me);

    expect(result).toMatchObject({ ok: true, toast: null });
  });

  it("checks each text once and reuses the answer", async () => {
    const { router, api } = setup();
    const [first, second] = await Promise.all([
      router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Thsi is it." }, me),
      router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Thsi is it." }, me),
    ]);
    expect(first).toEqual(second);
    expect(await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Thsi is it." }, me)).toEqual(first);
    expect(api.check).toHaveBeenCalledOnce();
  });

  it("accepts analyze as a proofread alias and isolates learning cache entries", async () => {
    const { router, api } = setup();
    const text = "Thsi is it.";
    const expectedIdentity = { learnerId: "l1", origin: settings.appOrigin };
    const analyzed = await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", text, expectedIdentity }, me);
    expect(analyzed).toMatchObject({ ok: true, identity: expectedIdentity });
    expect((await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text }, me)).ok).toBe(true);
    expect((await router.handle({ type: "learning", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", text, expectedIdentity }, me)).ok).toBe(true);
    expect((await router.handle({ type: "learning", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", text, expectedIdentity }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledOnce();
    expect(api.learning).toHaveBeenCalledOnce();
  });

  it("establishes the active learner during status before fenced words refresh", async () => {
    const { router, api } = setup();
    api.me = vi.fn(async (context?: { origin?: string; canDispatch?: () => boolean }) => {
      if (context?.canDispatch && !context.canDispatch()) return { ok: false, error: "unavailable" };
      return { ok: true, learnerId: "l1", origin: context?.origin ?? settings.appOrigin };
    }) as unknown as typeof api.me;

    const status = await router.handle({ type: "status" }, me);
    expect(status).toMatchObject({ ok: true, learnerId: "l1", origin: settings.appOrigin });
    const expectedIdentity = { learnerId: "l1", origin: settings.appOrigin };
    const words = await router.handle({ type: "words", force: true, expectedIdentity }, me);
    expect(words).toMatchObject({ ok: true, identity: expectedIdentity });
    expect(api.listWords).toHaveBeenCalledOnce();
  });

  it("bootstraps fenced words from a cold worker through the real API client", async () => {
    const { router, requests } = setupRealApi();
    const expectedIdentity = { learnerId: "learner-a", origin: settings.appOrigin };

    const words = await router.handle({ type: "words", force: true, expectedIdentity }, me);

    expect(words).toMatchObject({
      ok: true, identity: expectedIdentity,
      words: [{ text: "alpha", meaning: "" }],
    });
    expect(requests.map(({ path }) => path)).toEqual([
      "/api/me", "/api/meta", "/api/expressions", "/api/me",
    ]);
    expect(requests.find(({ path }) => path === "/api/expressions")?.headers.get("X-Gloss-Learner"))
      .toBe("learner-a");
  });

  it("observes account switches and rejects learner A's cached words and text under learner B", async () => {
    const { router, requests, setCookieLearner } = setupRealApi();
    const identityA = { learnerId: "learner-a", origin: settings.appOrigin };
    const identityB = { learnerId: "learner-b", origin: settings.appOrigin };

    const statusA = await router.handle({ type: "status" }, me);
    expect(statusA).toMatchObject({ ok: true, ...identityA, aiEnabled: true });
    const wordsA = await router.handle({ type: "words", force: true, expectedIdentity: identityA }, me);
    expect(wordsA).toMatchObject({ ok: true, identity: identityA, words: [{ text: "alpha" }] });

    setCookieLearner("learner-b");
    const statusB = await router.handle({ type: "status" }, me);
    expect(statusB).toMatchObject({ ok: true, ...identityB, aiEnabled: true });
    const wordsB = await router.handle({ type: "words", force: true, expectedIdentity: identityB }, me);
    expect(wordsB).toMatchObject({ ok: true, identity: identityB, words: [{ text: "beta" }] });

    const staleWords = await router.handle({ type: "words", force: true, expectedIdentity: identityA }, me);
    expect(staleWords).toMatchObject({ ok: false });
    expect(staleWords).not.toHaveProperty("words");
    const staleAnalysis = await router.handle({
      type: "analyze", fieldId: "field-1", text: "Learner A private text.", expectedIdentity: identityA,
    }, me);
    const staleDetection = await router.handle({
      type: "detect", fieldId: "field-1", sentences: [{ hash: HASH, text: "Learner A private text." }], expectedIdentity: identityA,
    }, me);
    const staleEvidence = await router.handle({
      type: "writing-evidence", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", documentId: "11111111-1111-4111-8111-111111111111",
      text: "Learner A private text.", assistedRanges: [], expectedIdentity: identityA,
    }, me);
    expect(staleAnalysis).toMatchObject({ ok: false });
    expect(staleDetection).toMatchObject({ ok: false });
    expect(staleEvidence).toMatchObject({ ok: false });
    expect(requests.filter(({ path }) => [
      "/api/proofread", "/api/learning", "/api/detect", "/api/expressions/writing",
    ].includes(path))).toEqual([]);
    expect(requests.filter(({ path }) => path === "/api/expressions")).toHaveLength(2);
  });

  it("does not dispatch learner A's queued text after /me observes learner B", async () => {
    const { router, api, setLearner } = setup();
    setLearner("learner-b");
    const expectedIdentity = { learnerId: "l1", origin: settings.appOrigin };
    const messages = [
      { type: "words", expectedIdentity },
      { type: "analyze", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", text: "Private learner A text.", expectedIdentity },
      { type: "learning", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", text: "Private learner A text.", expectedIdentity },
      { type: "detect", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", sentences: [{ hash: HASH, text: "Private learner A text." }], expectedIdentity },
      {
        type: "writing-evidence", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", documentId: "11111111-1111-4111-8111-111111111111",
        text: "Private learner A text.", assistedRanges: [], expectedIdentity,
      },
    ];
    for (const message of messages) {
      expect(await router.handle(message, me)).toMatchObject({ ok: false, error: "signed_out" });
    }
    expect(api.check).not.toHaveBeenCalled();
    expect(api.learning).not.toHaveBeenCalled();
    expect(api.detect).not.toHaveBeenCalled();
    expect(api.writingEvidence).not.toHaveBeenCalled();
    expect(api.listWords).not.toHaveBeenCalled();
  });

  it("guards detect and writing evidence by page and authenticated identity", async () => {
    const { router, api } = setup();
    const hash = HASH;
    const detected = await router.handle({
      type: "detect", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1",
      sentences: [{ hash, text: "A sentence.", localRanges: [{ start: 0, end: 1 }], pageUrl: "https://private.example/" }],
      expectedIdentity: { learnerId: "l1", origin: settings.appOrigin },
    }, me);
    expect(detected).toMatchObject({ ok: true, fieldId: "field-1", identity: { learnerId: "l1", origin: settings.appOrigin }, sentences: [{ hash }] });
    expect(api.detect).toHaveBeenCalledOnce();

    const documentId = "11111111-1111-4111-8111-111111111111";
    expect(await router.handle({
      type: "writing-evidence", intent: { kind: "human-edit", epoch: 0 }, fieldId: "field-1", documentId, text: "A saved expression.", assistedRanges: [],
      expectedIdentity: { learnerId: "l1", origin: settings.appOrigin },
    }, me)).toMatchObject({ ok: true, expressionIds: ["expression-1"] });
    expect(api.writingEvidence).toHaveBeenCalledOnce();
    expect(api.me).toHaveBeenCalled();
  });

  it("authorizes local checks from page policy without refreshing identity or using the API", async () => {
    const { router, api, setSettings } = setup();
    expect(await router.authorizeLocal(me)).toMatchObject({ ok: true });
    expect(api.me).not.toHaveBeenCalled();
    setSettings(readSettings({ ...settings, checksEnabled: false }));
    expect(await router.authorizeLocal(me)).toEqual({ ok: false, error: "not_allowed" });
    expect(api.me).not.toHaveBeenCalled();
  });

  it(`caps automatic checks at ${MAX_CHECKS_PER_MINUTE} a minute`, async () => {
    const { router, api, advance } = setup();
    for (let i = 0; i < MAX_CHECKS_PER_MINUTE; i += 1) {
      expect((await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: `Text number ${i}.` }, me)).ok).toBe(true);
    }
    expect(await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "One more text." }, me)).toEqual({ ok: false, error: "busy", notice: null });
    advance(60_000);
    expect((await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "One more text." }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(MAX_CHECKS_PER_MINUTE + 1);
  });

  it("pauses after quota and session errors and tells the learner once", async () => {
    const { router, api, advance } = setup();
    api.check.mockResolvedValueOnce({ ok: false, error: "quota" } as never);
    const first = await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "First text here." }, me);
    expect(first).toEqual({ ok: false, error: "quota", notice: "Today's writing checks are used up. They start again at midnight UTC." });
    expect(await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Second text here." }, me)).toEqual({ ok: false, error: "quota", notice: null });
    advance(11 * 3600_000);
    expect((await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Second text here." }, me)).ok).toBe(false);
    advance(3600_000);
    expect((await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Second text here." }, me)).ok).toBe(true);

    api.check.mockResolvedValueOnce({ ok: false, error: "signed_out" } as never);
    expect((await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Third text here." }, me)).notice).toBe("Open gloss in this browser to start.");
    advance(61_000);
    api.check.mockResolvedValueOnce({ ok: false, error: "signed_out" } as never);
    // Once the pause is over the check is tried again, but the same problem is not announced twice.
    expect((await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Third text here." }, me)).notice).toBeNull();
    expect(api.check).toHaveBeenCalledTimes(4);
  });

  it("retains the provider deadline and fallback state while the extension pause is active", async () => {
    const { router, api } = setup();
    const retryAt = Date.UTC(2026, 10, 4, 12, 2);
    api.check.mockResolvedValueOnce({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } as never);
    const request = { type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "A sentence." };
    expect(await router.handle(request, me)).toMatchObject({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    });
    expect(await router.handle({ ...request, text: "Another sentence." }, me)).toMatchObject({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    });
    expect(api.check).toHaveBeenCalledOnce();
  });

  it("asks the server again within a minute when no fallback is set, not after its whole window", async () => {
    const { router, api, advance } = setup();
    const retryAt = Date.UTC(2026, 10, 4, 12, 0, 0) + 4 * 3_600_000;
    api.check.mockResolvedValueOnce({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } as never);
    const request = { type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "A sentence." };
    expect(await router.handle(request, me)).toMatchObject({ ok: false, error: "rate_limited" });
    expect(await router.handle({ ...request, text: "Another sentence." }, me)).toMatchObject({ ok: false, error: "rate_limited" });
    expect(api.check).toHaveBeenCalledOnce();
    advance(61_000);
    expect((await router.handle({ ...request, text: "A third sentence." }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("reports the shortened pause end so the background can arm a wake-up alarm", async () => {
    const { router, api, pauses } = setup();
    const retryAt = Date.UTC(2026, 10, 4, 12, 0, 0) + 4 * 3_600_000;
    api.check.mockResolvedValueOnce({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } as never);
    const request = { type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "A sentence." };
    await router.handle(request, me);
    // Not the server's four-hour deadline: the wake-up must fire at the
    // one-minute recheck the extension actually plans.
    expect(pauses).toEqual([Date.UTC(2026, 10, 4, 12, 1, 0)]);
  });

  it("asks the server again within three minutes when both models refused for hours", async () => {
    const { router, api, advance } = setup();
    const retryAt = Date.UTC(2026, 10, 4, 12, 0, 0) + 5 * 3_600_000;
    api.check.mockResolvedValueOnce({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: true,
    } as never);
    const request = { type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "A sentence." };
    expect(await router.handle(request, me)).toMatchObject({ ok: false, error: "rate_limited", fallbackConfigured: true });
    advance(2 * 60_000);
    expect(await router.handle({ ...request, text: "Another sentence." }, me)).toMatchObject({ ok: false, error: "rate_limited" });
    expect(api.check).toHaveBeenCalledOnce();
    advance(61_000);
    expect((await router.handle({ ...request, text: "A third sentence." }, me)).ok).toBe(true);
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("never holds a pause past the server's own deadline", async () => {
    const { router, api, advance } = setup();
    const retryAt = Date.UTC(2026, 10, 4, 12, 0, 0) + 20_000;
    api.check.mockResolvedValueOnce({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: true,
    } as never);
    const request = { type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "A sentence." };
    await router.handle(request, me);
    advance(21_000);
    expect((await router.handle({ ...request, text: "Another sentence." }, me)).ok).toBe(true);
  });

  it("retains task pause details from automatic sentence detection", async () => {
    const { router, api } = setup();
    const retryAt = Date.UTC(2026, 10, 4, 12, 2);
    api.detect.mockResolvedValueOnce({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    } as never);
    const request = {
      type: "detect", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1",
      sentences: [{ hash: HASH, text: "A sentence.", localRanges: [] }],
    };
    expect(await router.handle(request, me)).toMatchObject({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    });
    expect(await router.handle({ ...request, fieldId: "field-2" }, me)).toMatchObject({
      ok: false, error: "rate_limited", retryAt, task: "writing", fallbackConfigured: false,
    });
    expect(api.detect).toHaveBeenCalledOnce();
  });

  it("starts over when settings change", async () => {
    const { router, api } = setup();
    api.check.mockResolvedValueOnce({ ok: false, error: "not_allowed" } as never);
    await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Some text here." }, me);
    router.reset();
    expect((await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Some text here." }, me)).ok).toBe(true);
  });

  it("caches the word list until a word is saved", async () => {
    const { router, api, advance } = setup();
    const first = await router.handle({ type: "words" }, me);
    const second = await router.handle({ type: "words" }, me);
    expect(first).toMatchObject({ identity: { learnerId: "l1", origin: settings.appOrigin } });
    expect(second).toMatchObject({ identity: { learnerId: "l1", origin: settings.appOrigin } });
    expect(api.listWords).toHaveBeenCalledOnce();
    expect(await router.handle({ type: "save", text: "new word" }, me)).toMatchObject({ ok: true, toast: { tone: "success" } });
    await router.handle({ type: "words" }, me);
    expect(api.listWords).toHaveBeenCalledTimes(2);
    advance(3 * 60_000);
    await router.handle({ type: "words" }, me);
    expect(api.listWords).toHaveBeenCalledTimes(3);
    await router.handle({ type: "words", force: true }, me);
    expect(api.listWords).toHaveBeenCalledTimes(4);
  });

  it("loads today’s list only on an authorized page and reports ID-only own use", async () => {
    const { router, api } = setup();
    const expectedIdentity = { learnerId: "l1", origin: settings.appOrigin };
    const today = await router.handle({ type: "today-words", fieldId: "field-1", expectedIdentity }, me);
    expect(today).toMatchObject({
      ok: true, fieldId: "field-1", identity: expectedIdentity,
      day: "2026-11-17", words: [{ id: "word-1", usedToday: false }], ownWords: [{ id: "word-1" }],
    });
    expect(api.wordsOfTheDay).toHaveBeenCalledOnce();
    const documentId = "11111111-1111-4111-8111-111111111111";
    const used = await router.handle({
      type: "own-use", fieldId: "field-1", documentId, wordIds: ["word-1"], expectedIdentity,
    }, me);
    expect(used).toMatchObject({ ok: true, recorded: ["word-1"], words: [{ id: "word-1", usedToday: true }] });
    expect(api.recordOwnUse).toHaveBeenCalledWith(documentId, ["word-1"], expect.objectContaining({
      learnerId: "l1", origin: settings.appOrigin,
    }));
    expect(await router.handle({
      type: "own-use", fieldId: "field-1", documentId, wordIds: ["word-1"], text: "field text", expectedIdentity,
    }, me)).toEqual({ ok: false, error: "invalid" });
    expect(api.recordOwnUse).toHaveBeenCalledOnce();
    const disallowed = { ...me, url: "https://news.example/editor", tab: { ...me.tab, url: "https://news.example/editor" } };
    expect(await router.handle({ type: "today-words", fieldId: "field-1", expectedIdentity }, disallowed))
      .toMatchObject({ ok: false, error: "not_allowed" });
  });

  it("records decisions and derives page settings from the sender", async () => {
    const { router, api } = setup();
    const check = await router.handle({ type: "analyze", intent: { kind: "human-edit", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId: "field-1", text: "Thsi is it." }, me);
    expect(check).toMatchObject({ ok: true, contextToken: expect.any(String) });
    const decision = {
      type: "decide", id: "s1", decision: "rejected", textHash: HASH,
      fieldId: "field-1", contextToken: check.contextToken,
    };
    expect(await router.handle(decision, me)).toEqual({ ok: true });
    expect(api.decide).toHaveBeenCalledWith("s1", "rejected", HASH, expect.objectContaining({ origin: "http://localhost:3000", learnerId: "l1" }));
    expect(await router.handle({ type: "page", host: "mail.example", origin: "https://mail.example" }, {
      ...me, url: "https://news.example/article", tab: { id: 2, url: "https://news.example/article" }, documentId: "news-doc",
    })).toEqual({
      ok: true, checks: { on: false, offHere: true, pausedHere: false, pausedUntil: null, globalOff: false, isApp: false },
    });
    expect((await router.handle({ type: "page", host: "news.example", origin: "https://news.example" }, {
      ...me, url: "http://localhost:3000/editor", tab: { id: 3, url: "http://localhost:3000/editor" }, documentId: "app-doc",
    })).checks).toMatchObject({ on: false, isApp: true });
    expect((await router.handle({ type: "page", host: "news.example", origin: "https://news.example" }, me)).checks).toMatchObject({ on: true });
  });
  const page2 = { ...me, documentId: "document-2", url: "https://mail.example/other", tab: { id: 2, url: "https://mail.example/other" } };
  const analyze = (fieldId: string, text: string, extra: Record<string, unknown> = {}) => ({
    type: "analyze", intent: { kind: "human-edit", epoch: 0 },
    expectedIdentity: { learnerId: "l1", origin: settings.appOrigin }, fieldId, text, ...extra,
  });
  const decideMsg = (token: string, fieldId: string, decision = "accepted") => ({
    type: "decide", id: "s1", decision, textHash: HASH, fieldId, contextToken: token,
  });

  it("T23: reuses one paid answer across fields and pages with a distinct token per binding", async () => {
    const { router, api, advance } = setup();
    const text = "Thsi is it.";
    const a = await router.handle(analyze("field-a", text), me) as { contextToken: string; suggestions: { id: string }[] };
    const b = await router.handle(analyze("field-b", text), me) as { contextToken: string };
    const c = await router.handle(analyze("field-c", text), page2) as { contextToken: string };
    expect(api.check).toHaveBeenCalledOnce();
    expect(new Set([a.contextToken, b.contextToken, c.contextToken]).size).toBe(3);
    expect(b).toMatchObject({ ok: true, suggestions: [{ id: "s1" }] });
    // Same binding keeps its token; the answer has no time limit.
    advance(31 * 24 * 60 * 60_000);
    expect((await router.handle(analyze("field-a", text), me) as { contextToken: string }).contextToken).toBe(a.contextToken);
    expect(api.check).toHaveBeenCalledOnce();
  });

  it("T23: coalesces identical concurrent paid checks across fields, minting each its own token", async () => {
    const { router, api } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    api.check.mockImplementation(async (text: string) => { await gate; return { ok: true, textHash: HASH, suggestions: [suggestion({ original: text.slice(0, 3), end: 3 })] }; });
    const first = router.handle(analyze("field-a", "Thsi is it."), me);
    await vi.waitFor(() => expect(api.check).toHaveBeenCalledOnce());
    const second = router.handle(analyze("field-b", "Thsi is it."), page2);
    release();
    const [a, b] = await Promise.all([first, second]) as { contextToken: string }[];
    expect(api.check).toHaveBeenCalledOnce();
    expect(a.contextToken).not.toBe(b.contextToken);
  });

  it("keeps text-only checks distinct from sentence batches with a similar payload", async () => {
    const { router, api } = setup();
    const sentence = "Thsi is it.";
    const raw = await router.handle(analyze("field-a", JSON.stringify([sentence])), me);
    const batch = await router.handle(analyze("field-b", sentence, { sentences: [sentence] }), page2);
    expect(raw).toMatchObject({ ok: true });
    expect(batch).toMatchObject({ ok: true });
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("T27/T28: rejects tokens from another field or page, allows a different decision from a distinct binding, keeps same-field conflict invalid", async () => {
    const { router, api } = setup();
    const text = "Thsi is it.";
    const a = await router.handle(analyze("field-a", text), me) as { contextToken: string };
    const b = await router.handle(analyze("field-b", text), me) as { contextToken: string };
    const c = await router.handle(analyze("field-c", text), page2) as { contextToken: string };
    expect(await router.handle(decideMsg(a.contextToken, "field-b"), me)).toEqual({ ok: false, error: "invalid" });
    expect(await router.handle(decideMsg(c.contextToken, "field-c"), me)).toEqual({ ok: false, error: "invalid" });
    expect(await router.handle(decideMsg(a.contextToken, "field-a"), me)).toEqual({ ok: true });
    // Same field, different action: still invalid.
    expect(await router.handle(decideMsg(a.contextToken, "field-a", "rejected"), me)).toEqual({ ok: false, error: "invalid" });
    // Distinct trusted binding, different action on the reused id: the
    // local action stands and the server keeps its first record, so the
    // router does not call decide again (api.decide reports a 409 conflict
    // only as "unavailable" and cannot be told apart from a real failure).
    expect(await router.handle(decideMsg(b.contextToken, "field-b", "rejected"), me)).toEqual({ ok: true });
    expect(api.decide).toHaveBeenCalledOnce();
  });

  it("serializes concurrent decisions per suggestion: the second field acknowledges the confirmed first record without a conflicting POST, and an unrelated failure is not masked", async () => {
    const { router, api } = setup();
    const text = "Thsi is it.";
    const a = await router.handle(analyze("field-a", text), me) as { contextToken: string };
    const b = await router.handle(analyze("field-b", text), me) as { contextToken: string };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    api.decide.mockImplementation(async () => { await gate; return { ok: true }; });
    const first = router.handle(decideMsg(a.contextToken, "field-a"), me);
    const second = router.handle(decideMsg(b.contextToken, "field-b", "rejected"), me);
    await vi.waitFor(() => expect(api.decide).toHaveBeenCalledOnce());
    release();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: true });
    expect(api.decide).toHaveBeenCalledOnce();

    const retry = setup();
    const ra = await retry.router.handle(analyze("field-a", text), me) as { contextToken: string };
    const rb = await retry.router.handle(analyze("field-b", text), me) as { contextToken: string };
    retry.api.decide
      .mockResolvedValueOnce({ ok: false, error: "unavailable" })
      .mockResolvedValueOnce({ ok: true });
    expect(await retry.router.handle(decideMsg(ra.contextToken, "field-a"), me)).toMatchObject({ ok: false, error: "unavailable" });
    expect(await retry.router.handle(decideMsg(rb.contextToken, "field-b", "rejected"), me)).toEqual({ ok: true });
    expect(retry.api.decide).toHaveBeenCalledTimes(2);
  });

  it("T28: a dismissal from another field rides the separate dismissed POST path once", async () => {
    const { router, api } = setup();
    const dismissed = vi.fn(async () => ({ ok: true }));
    (api as unknown as Record<string, unknown>).checkMemoryDismissed = dismissed;
    const recorded = new Map<string, string>();
    api.decide.mockImplementation(async (id, decision) => {
      if (recorded.has(id)) return { ok: false, error: "unavailable" };
      recorded.set(id, decision);
      return { ok: true };
    });
    api.check.mockImplementation(async (text: string) => ({
      ok: true, textHash: HASH,
      suggestions: [suggestion({ original: text.slice(0, 3), end: 3, decisionKey: "dk-1" })],
    }));
    const text = "Thsi is it.";
    const a = await router.handle(analyze("field-a", text), me) as { contextToken: string };
    const b = await router.handle(analyze("field-b", text), me) as { contextToken: string };
    expect(await router.handle(decideMsg(a.contextToken, "field-a"), me)).toEqual({ ok: true });
    expect(await router.handle(decideMsg(b.contextToken, "field-b", "rejected"), me)).toEqual({ ok: true });
    expect(await router.handle({
      type: "check-memory.dismiss", decisionKey: "dk-1", knownEpoch: 0,
      expectedIdentity: { learnerId: "l1", origin: settings.appOrigin },
    }, me)).toEqual(expect.objectContaining({ ok: true }));
    expect(dismissed).toHaveBeenCalledOnce();
    expect(api.decide).toHaveBeenCalledOnce();
    expect(recorded.get("s1")).toBe("accepted");
    expect(api.check).toHaveBeenCalledOnce();
    // The dismissed fix is gone from the reused answer everywhere.
    expect(await router.handle(analyze("field-b", text), me)).toMatchObject({ ok: true, suggestions: [] });
    expect(b.contextToken).toBeTruthy();
  });

  it("mixed modes: a partial memory-only answer never serves a paid check, a paid complete answer serves memory-only", async () => {
    const { router, api } = setup();
    const sentences = ["Thsi is it.", "She go home."];
    const text = sentences.join(" ");
    api.check.mockImplementation(async (t: string, _ctx: unknown, _s: unknown, opts?: { memoryOnly?: boolean }) => opts?.memoryOnly
      ? { ok: true, textHash: HASH, unknown: [1], suggestions: [suggestion({ original: t.slice(0, 3), end: 3 })] }
      : { ok: true, textHash: HASH, suggestions: [suggestion({ original: t.slice(0, 3), end: 3 })] });
    const lookup = { type: "check", memoryOnly: true, sentences, text, intent: { kind: "automatic", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin } };
    expect(await router.handle({ ...lookup, fieldId: "field-a" }, me)).toMatchObject({ ok: true, unknown: [1] });
    // The partial memory entry does not poison the paid check.
    expect(await router.handle(analyze("field-a", text, { sentences }), me)).toMatchObject({ ok: true });
    expect(api.check).toHaveBeenCalledTimes(2);
    // The paid complete answer now serves memory-only lookups in any field.
    expect(await router.handle({ ...lookup, fieldId: "field-b" }, page2)).toMatchObject({ ok: true, unknown: [] });
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("answers a cache-only lookup from its own memory and never asks the server", async () => {
    const { router, api } = setup();
    const sentences = ["Thsi is it."];
    const paid = { ...analyze("field-a", sentences[0]), type: "check", sentences };
    const held = { ...paid, fieldId: "field-b", memoryOnly: true, cacheOnly: true };
    expect(await router.handle(held, me)).toEqual({ ok: false, error: "not_cached" });
    expect(api.check).not.toHaveBeenCalled();
    expect(await router.handle(paid, me)).toMatchObject({ ok: true });
    expect(await router.handle(held, page2)).toMatchObject({ ok: true, unknown: [], suggestions: [{ id: "s1" }] });
    expect(api.check).toHaveBeenCalledTimes(1);
    for (const wrong of [{ ...held, memoryOnly: false }, { ...paid, cacheOnly: true }, { ...held, cacheOnly: "yes" }]) {
      expect(await router.handle(wrong, me)).toEqual({ ok: false, error: "invalid" });
    }
    expect(api.check).toHaveBeenCalledTimes(1);
  });

  it("rechecks a partial batch from a new field and preserves the first field's bound actions", async () => {
    const { router, api } = setup();
    api.check.mockResolvedValueOnce({ ok: true, textHash: HASH, unknown: [1], suggestions: [suggestion()] });
    api.check.mockResolvedValueOnce({ ok: true, textHash: HASH, unknown: [], suggestions: [suggestion({ id: "s2" })] });
    const sentences = ["Thsi is it.", "Another sentence here."];
    const lookup = { ...analyze("field-a", sentences.join(" ")), type: "check", sentences, memoryOnly: true };
    const partial = await router.handle(lookup, me) as { contextToken: string };
    expect(partial).toMatchObject({ ok: true, unknown: [1] });
    const complete = await router.handle({ ...lookup, fieldId: "field-b" }, page2);
    expect(complete).toMatchObject({ ok: true, unknown: [], suggestions: [{ id: "s2" }] });
    expect(await router.handle(decideMsg(partial.contextToken, "field-a"), me)).toEqual({ ok: true });
    expect(api.decide).toHaveBeenCalledWith("s1", "accepted", HASH, expect.any(Object));
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(api.check.mock.calls.every((call) => call[3]?.memoryOnly === true)).toBe(true);
  });

  it("mixed modes: a full memory-only hit serves a paid check with no model call", async () => {
    const { router, api } = setup();
    const sentences = ["Thsi is it."];
    api.check.mockImplementation(async (t: string, _c: unknown, _s: unknown, opts?: { memoryOnly?: boolean }) => ({
      ok: true, textHash: HASH, ...(opts?.memoryOnly ? { unknown: [] as number[] } : {}),
      suggestions: [suggestion({ original: t.slice(0, 3), end: 3 })],
    }));
    await router.handle({ type: "check", memoryOnly: true, sentences, text: sentences[0], fieldId: "field-a", intent: { kind: "automatic", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin } }, me);
    expect(await router.handle(analyze("field-b", sentences[0]!, { sentences }), me)).toMatchObject({ ok: true });
    expect(api.check).toHaveBeenCalledOnce();
  });

  it("mixed modes: paid and memory-only in-flight requests stay distinct", async () => {
    const { router, api } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    api.check.mockImplementation(async (t: string, _c: unknown, _s: unknown, opts?: { memoryOnly?: boolean }) => {
      await gate;
      return opts?.memoryOnly
        ? { ok: true, textHash: HASH, unknown: [0, 1], suggestions: [] }
        : { ok: true, textHash: HASH, suggestions: [suggestion({ original: t.slice(0, 3), end: 3 })] };
    });
    const sentences = ["Thsi is it.", "She go home."];
    const memory = router.handle({ type: "check", memoryOnly: true, sentences, text: sentences.join(" "), fieldId: "field-a", intent: { kind: "automatic", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin } }, me);
    await vi.waitFor(() => expect(api.check).toHaveBeenCalledOnce());
    const paid = router.handle(analyze("field-b", sentences.join(" "), { sentences }), me);
    await vi.waitFor(() => expect(api.check).toHaveBeenCalledTimes(2));
    release();
    expect(await paid).toMatchObject({ ok: true });
    // Both lanes paid their own HTTP call; whichever lands second may be
    // served the other's complete entry.
    expect(await memory).toMatchObject({ ok: true });
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("race: a late memory-only reply never replaces a complete paid answer that landed first", async () => {
    const { router, api } = setup();
    const sentences = ["Thsi is it.", "She go home."];
    const text = sentences.join(" ");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    api.check.mockImplementation(async (t: string, _c: unknown, _s: unknown, opts?: { memoryOnly?: boolean }) => {
      if (opts?.memoryOnly) {
        await gate;
        return { ok: true, textHash: HASH, unknown: [0, 1], suggestions: [] };
      }
      return { ok: true, textHash: HASH, suggestions: [suggestion({ original: t.slice(0, 3), end: 3 })] };
    });
    const lookup = (fieldId: string) => ({
      type: "check", memoryOnly: true, sentences, text, fieldId,
      intent: { kind: "automatic", epoch: 0 }, expectedIdentity: { learnerId: "l1", origin: settings.appOrigin },
    });
    const memory = router.handle(lookup("field-a"), me);
    await vi.waitFor(() => expect(api.check).toHaveBeenCalledOnce());
    expect(await router.handle(analyze("field-b", text, { sentences }), me)).toMatchObject({ ok: true, suggestions: [{ id: "s1" }] });
    release();
    expect(await memory).toMatchObject({ ok: true, unknown: [] });
    // The complete paid answer survived: no downgrade to the partial entry.
    expect(await router.handle(lookup("field-c"), page2)).toMatchObject({ ok: true, unknown: [], suggestions: [{ id: "s1" }] });
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("race: a versioned result disagreeing with the latest /api/me settingsRevision is discarded", async () => {
    const { router, api } = setup();
    let meRevision: string | undefined;
    let resultRevision = "rev-1";
    api.me.mockImplementation(async (context?: { origin?: string }) => ({
      ok: true, learnerId: "l1", origin: context?.origin ?? settings.appOrigin,
      ...(meRevision ? { settingsRevision: meRevision } : {}),
    }));
    api.check.mockImplementation(async (text: string) => {
      meRevision = "rev-2";
      return { ok: true, textHash: HASH, settingsRevision: resultRevision, suggestions: [suggestion({ original: text.slice(0, 3), end: 3 })] };
    });
    const text = "Thsi is it.";
    expect(await router.handle(analyze("field-a", text), me)).toMatchObject({ ok: false, error: "stale" });
    resultRevision = "rev-2";
    expect(await router.handle(analyze("field-a", text), me)).toMatchObject({ ok: true });
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it("T35: a new settingsRevision from /api/me drops the answer cache and old tokens", async () => {
    const { router, api } = setup();
    let revision = "rev-1";
    api.me.mockImplementation(async (context?: { origin?: string }) => ({
      ok: true, learnerId: "l1", origin: context?.origin ?? settings.appOrigin, settingsRevision: revision,
    }));
    const text = "Thsi is it.";
    const before = await router.handle(analyze("field-a", text), me) as { contextToken: string };
    revision = "rev-2";
    const after = await router.handle(analyze("field-a", text), me) as { contextToken: string };
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(after.contextToken).not.toBe(before.contextToken);
    expect(await router.handle(decideMsg(before.contextToken, "field-a"), me)).toEqual({ ok: false, error: "invalid" });
  });

  it("T36: an epoch increase from /api/me drops answers and tokens, and intent is checked before any hit", async () => {
    const { router, api } = setup();
    let epoch = 0;
    api.me.mockImplementation(async (context?: { origin?: string }) => ({
      ok: true, learnerId: "l1", origin: context?.origin ?? settings.appOrigin, textEpoch: epoch,
    }));
    const text = "Thsi is it.";
    const before = await router.handle(analyze("field-a", text), me) as { contextToken: string };
    epoch = 1;
    const staleIntent = { ...analyze("field-a", text), intent: { kind: "human-edit", epoch: 0 } };
    expect(await router.handle(staleIntent, me)).toMatchObject({ ok: false, error: "texts_forgotten" });
    const after = await router.handle({ ...analyze("field-a", text), intent: { kind: "human-edit", epoch: 1 } }, me) as { contextToken: string };
    expect(api.check).toHaveBeenCalledTimes(2);
    expect(await router.handle(decideMsg(before.contextToken, "field-a"), me)).toEqual({ ok: false, error: "invalid" });
    expect(after.contextToken).not.toBe(before.contextToken);
  });

  it("bounds the shared answer cache to 200 LRU entries and context tokens to 400", async () => {
    const { router, api, advance } = setup();
    const firstText = "First sentence here.";
    await router.handle(analyze("field-a", firstText), me);
    for (let i = 0; i < 200; i += 1) {
      advance(61_000);
      await router.handle(analyze("field-a", `Sentence ${i} to check.`), me);
    }
    advance(61_000);
    await router.handle(analyze("field-a", firstText), me);
    expect(api.check).toHaveBeenCalledTimes(202);

    const first = await router.handle(analyze("token-field-0", "Thsi is it."), me) as { contextToken: string };
    let lastToken = "";
    for (let i = 1; i <= 401; i += 1) {
      const got = await router.handle(analyze(`token-field-${i}`, "Thsi is it."), me) as { contextToken: string };
      lastToken = got.contextToken;
    }
    expect(await router.handle(decideMsg(first.contextToken, "token-field-0"), me)).toEqual({ ok: false, error: "invalid" });
    expect(await router.handle(decideMsg(lastToken, "token-field-401"), me)).toEqual({ ok: true });
  });

});

describe("extension toasts and status lines", () => {
  it("words toasts in plain language", () => {
    expect(saveToast({ ok: true, created: true, word: { text: "word", meaning: "" } }, "word")).toEqual({
      tone: "success", text: "Added “word” to My words.", word: "word", canAddMeaning: true,
    });
    expect(saveToast({ ok: true, created: false, word: { text: "Word", meaning: "m" } }, "word")).toEqual({
      tone: "info", text: "“Word” is already in My words.", word: "Word", canAddMeaning: false,
    });
    expect(saveToast({ ok: false, error: "unreachable" }, "word").text).toContain("Could not reach");
    expect(saveToast({ ok: false, error: "whatever" }, "word")).toEqual({ tone: "error", text: "Could not save the word. Please try again." });
    expect(selectionToast("empty").text).toBe("Select a word or a short phrase to add.");
  });

  it("describes the account, highlighting and checks", () => {
    expect(accountLines({ ok: true, name: "Ana", aiEnabled: true, byok: false, checks: { used: 25, limit: 20 } }).text)
      .toBe("Connected to gloss · 0 of 20 checks left today");
    const websiteKey = accountLines({
      ok: true, name: "", aiEnabled: true, byok: true, origin: "https://gloss.example", checks: null,
    });
    expect(websiteKey.text).toBe("Connected to gloss");
    expect(websiteKey.note).toBe("");
    expect(`${websiteKey.text} ${websiteKey.note}`).not.toMatch(/website|hosted access|cannot access/i);
    // Own-key mode never shows a daily hosted-checks counter, even with numbers present.
    const ownKeyWithChecks = accountLines({ ok: true, name: "", aiEnabled: true, byok: true, checks: { used: 3, limit: 20 } });
    expect(ownKeyWithChecks.text).toBe("Connected to gloss");
    expect(ownKeyWithChecks.text).not.toMatch(/checks left today/);
    // Signed out is never a dead end: one button opens the site, which starts
    // a workspace, and no line ever asks for an invite.
    const signedOut = accountLines({ ok: false, error: "signed_out" });
    expect(signedOut).toMatchObject({ openApp: true });
    expect(signedOut.text).not.toMatch(/invite|not signed in/i);
    expect(accountLines({ ok: false, error: "strange" }).text).toContain("not available");
    expect(highlightLine({ on: true, matches: 1, words: 3 })).toBe("1 word from My words is marked on this page.");
    expect(highlightLine({ on: true, matches: 4, words: 3 })).toBe("4 words from My words are marked on this page.");
    expect(highlightLine({ on: true, matches: 0, words: 0 })).toContain("My words is empty");
    expect(highlightLine({ on: false, error: "unsupported" })).toContain("cannot highlight");
    expect(checksLine({ on: false, offHere: false, globalOff: true, isApp: false })).toContain("off in this browser");
    expect(checksLine(null)).toBe("");
    expect(checksLine({ on: false, offHere: false, pausedHere: true, globalOff: false, isApp: false }))
      .toBe("Writing checks are paused on this site in both the extension and the Mac app. They resume automatically.");
    expect(checksLine({ on: false, offHere: true, pausedHere: false, globalOff: true, isApp: false }))
      .toBe("Writing checks are off in this browser.");
    expect(checksLine({ on: false, offHere: true, globalOff: false, isApp: false }, "Monaco"))
      .toBe("Writing checks are off on this site in both the extension and the Mac app.");
    expect(checksLine({ on: false, offHere: false, globalOff: true, isApp: false }, "CodeMirror"))
      .toBe("Writing checks are off in this browser.");
    for (const editor of ["Ace", "Monaco", "CodeMirror"]) {
      expect(checksLine({ on: true, offHere: false, globalOff: false, isApp: false }, editor))
        .toBe("This kind of editor is not supported yet");
    }
  });
});

describe("extension settings", () => {
  it("adds, removes and preserves the device-local spelling dictionary", async () => {
    let stored: Record<string, unknown> = { ...DEFAULT_SETTINGS, checksOffSites: [], dictionaryWords: [] };
    const storage = {
      async get(defaults: Record<string, unknown>) { return { ...defaults, ...stored }; },
      async set(next: Record<string, unknown>) { stored = { ...stored, ...next }; },
    };

    await expect(writeDictionaryWordOperation("Somthing", "add", storage))
      .resolves.toMatchObject({ ok: true, words: ["Somthing"] });
    await writeSettingsOperation({ checksEnabled: false }, storage);
    expect(stored.dictionaryWords).toEqual(["Somthing"]);
    expect(await readDictionaryWords(storage)).toEqual(["Somthing"]);
    await expect(writeDictionaryWordOperation("somthing", "remove", storage))
      .resolves.toMatchObject({ ok: true, words: [] });
    expect(await readDictionaryWords(storage)).toEqual([]);
  });

  it("fails closed on a stored address that is not valid", () => {
    expect(readSettings(undefined)).toEqual({ appOrigin: DEFAULT_SETTINGS.appOrigin, checksEnabled: true, checksOffSites: [], checksPausedSites: {} });
    expect(readSettings({ appOrigin: "http://remote.example" }).appOrigin).toBeNull();
    expect(readSettings({ checksEnabled: "false" }).checksEnabled).toBe(true);
    expect(readSettings({ checksEnabled: false }).checksEnabled).toBe(false);
    expect(readSettings({ checksOffSites: ["A.example.", "a.example", 4, "bad host", "[::1]"] }).checksOffSites)
      .toEqual(["a.example", "[::1]"]);
  });

  it("turns checks off and on per host name", () => {
    const settings = readSettings({});
    const off = withSiteChecks(settings, "Mail.Example", true);
    expect(off).toEqual({ ok: true, checksOffSites: ["mail.example"] });
    expect(withSiteChecks({ ...settings, checksOffSites: off.checksOffSites }, "mail.example", false))
      .toEqual({ ok: true, checksOffSites: [] });
    expect(withSiteChecks(settings, "not a host", true)).toEqual({ ok: false, error: "invalid" });
    expect(normalizeSite("xn--bcher-kva.example")).toBe("xn--bcher-kva.example");
    expect(normalizeSite("")).toBeNull();
  });

  it("reports a full site exception list instead of silently dropping a new host", () => {
    const sites = Array.from({ length: MAX_OFF_SITES }, (_, index) => `a${String(index).padStart(3, "0")}.invalid`);
    const settings = readSettings({ checksOffSites: sites });

    expect(withSiteChecks(settings, "z.invalid", true)).toEqual({ ok: false, error: "limit" });
    expect(withSiteChecks(settings, sites[0], false)).toEqual({
      ok: true,
      checksOffSites: sites.slice(1),
    });
  });

  it("serializes settings patches and keeps concurrent changes", async () => {
    let stored = { ...DEFAULT_SETTINGS, checksOffSites: [] };
    const storage = {
      async get() { return { ...stored, checksOffSites: [...stored.checksOffSites] }; },
      async set(next: typeof stored) {
        await Promise.resolve();
        stored = { ...next, checksOffSites: [...next.checksOffSites] };
      },
    };

    const [globalSetting, siteSetting] = await Promise.all([
      writeSettingsOperation({ checksEnabled: false }, storage),
      writeSettingsOperation({ checksOffSite: { host: "mail.example", off: true } }, storage),
    ]);

    expect(globalSetting).toMatchObject({ ok: true });
    expect(siteSetting).toMatchObject({
      ok: true,
      settings: { checksEnabled: false, checksOffSites: ["mail.example"] },
    });
    expect(stored).toMatchObject({ checksEnabled: false, checksOffSites: ["mail.example"] });
  });

  it("rejects an over-limit settings patch without writing it", async () => {
    const sites = Array.from({ length: MAX_OFF_SITES }, (_, index) => `a${String(index).padStart(3, "0")}.invalid`);
    let stored = readSettings({ checksOffSites: sites });
    let writes = 0;
    const storage = {
      async get() { return { ...stored, checksOffSites: [...stored.checksOffSites] }; },
      async set(next: ReturnType<typeof readSettings>) { writes++; stored = next; },
    };

    await expect(writeSettingsOperation({ checksOffSite: { host: "z.invalid", off: true } }, storage))
      .resolves.toEqual({ ok: false, error: "limit" });
    expect(writes).toBe(0);
    expect(stored.checksOffSites).toEqual(sites);
  });

  it("rejects stale client-computed site lists and allows an explicit clear", async () => {
    let stored = readSettings({ checksOffSites: ["mail.example", "docs.example"] });
    let writes = 0;
    const storage = {
      async get() { return { ...stored, checksOffSites: [...stored.checksOffSites] }; },
      async set(next: ReturnType<typeof readSettings>) { writes++; stored = next; },
    };

    await expect(writeSettingsOperation({ checksOffSites: ["news.example"] }, storage))
      .resolves.toEqual({ ok: false, error: "invalid" });
    expect(stored.checksOffSites).toEqual(["mail.example", "docs.example"]);
    expect(writes).toBe(0);

    await expect(writeSettingsOperation({ checksOffSites: [] }, storage))
      .resolves.toMatchObject({ ok: true, settings: { checksOffSites: [] } });
    expect(stored.checksOffSites).toEqual([]);
    expect(writes).toBe(1);
  });

  it("preserves concurrent distinct site changes and serializes a removal with an addition", async () => {
    let stored = readSettings({ checksOffSites: ["mail.example"] });
    const storage = {
      async get() { return { ...stored, checksOffSites: [...stored.checksOffSites] }; },
      async set(next: ReturnType<typeof readSettings>) {
        await Promise.resolve();
        stored = next;
      },
    };

    await Promise.all([
      writeSettingsOperation({ checksOffSite: { host: "docs.example", off: true } }, storage),
      writeSettingsOperation({ checksOffSite: { host: "news.example", off: true } }, storage),
    ]);
    expect(stored.checksOffSites).toEqual(["docs.example", "mail.example", "news.example"]);

    await Promise.all([
      writeSettingsOperation({ checksOffSite: { host: "mail.example", off: false } }, storage),
      writeSettingsOperation({ checksOffSite: { host: "mail.example", off: true } }, storage),
    ]);
    expect(stored.checksOffSites).toEqual(["docs.example", "mail.example", "news.example"]);
  });

  it("keeps checks off on the gloss server's own pages and when switched off", () => {
    const settings = readSettings({ appOrigin: "https://gloss.example" });
    expect(pageChecks(settings, { host: "gloss.example", origin: "https://gloss.example" }).on).toBe(false);
    expect(pageChecks(settings, { host: "docs.example", origin: "https://docs.example" }).on).toBe(true);
    expect(pageChecks({ ...settings, checksEnabled: false }, { host: "docs.example", origin: "https://docs.example" }))
      .toEqual({ on: false, offHere: false, pausedHere: false, pausedUntil: null, globalOff: true, isApp: false });
    expect(pageChecks(settings, { host: "", origin: "null" }).on).toBe(false);
  });
});
