// "Keep keys and card numbers out of AI", from the routes to the provider. The
// provider is a stub. Every way learner text can reach a model is tried with an
// invented key and a card number, and then nothing may be left of them in the
// requests, the database or the log.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as appliedRoute } from "@/app/api/check-memory/applied/route";
import { GET as stateRoute } from "@/app/api/check-memory/state/route";
import { POST as detectRoute } from "@/app/api/detect/route";
import { POST as captureRoute } from "@/app/api/expressions/capture/route";
import { POST as learningRoute } from "@/app/api/learning/route";
import { POST as mistakesRoute } from "@/app/api/mistakes/route";
import { POST as answersRoute } from "@/app/api/practice/sessions/[sessionId]/answers/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { POST as dictateRoute } from "@/app/api/speech/dictate/route";
import { POST as transcribeRoute } from "@/app/api/speech/transcribe/route";
import { GET as readSwitch, PUT as saveSwitch } from "@/app/api/ai-settings/private-text/route";
import { installAfterResponseForTests, type AfterResponseTask } from "@/server/after-response";
import { reserve } from "@/server/budget";
import { chatWithRoute } from "@/server/budget/model-call";
import { getConfig } from "@/server/config";
import { HeldBackError } from "@/server/errors";
import { fillSavedWordMeaning } from "@/server/learning/word-meaning";
import { providerAccessForLearner, resolveTextRoute } from "@/server/models/access";
import { HELD_BACK_MESSAGE, keepsSecretsFromRevision } from "@/shared/writing/secrets";
import { hashText } from "@/shared/writing/text";
import { chatReply, db, fetchMock, installApp, login, makeWav, postJson, requestId, seedExpression, seedTask } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);
installApp();

const TAIL = "Zq7".repeat(16);
const KEY = ["sk", "proj", TAIL].join("-");
const CARD = ["4111", "1111", "1111", "1111"].join(" ");
const PEM_BODY = "Qm9".repeat(20);
const PEM = ["-----BEGIN ", "PRIVATE ", "KEY-----\n", PEM_BODY, "\n", PEM_BODY, "\n-----END ", "PRIVATE ", "KEY-----"].join("");
const KEY_LINE = `My key is ${KEY} for now.`;
const CARD_LINE = `Pay with ${CARD} for the room.`;
const FIRST = "She go home.";
const LAST = "He like green tea.";
const TEXT = [FIRST, KEY_LINE, CARD_LINE, LAST].join(" ");
const TRACES = [TAIL, CARD, CARD.replaceAll(" ", ""), PEM_BODY];

const tasks: AfterResponseTask[] = [];
const logged: string[] = [];
let learnerId: string;

const turn = (keepSecrets: boolean) => saveSwitch(new Request("http://localhost/api/ai-settings/private-text", {
  method: "PUT", body: JSON.stringify({ keepSecrets }),
}));

// Answers any text request the way its schema asks for.
function answer(body: { messages: { content: string }[]; response_format?: { json_schema?: { name?: string } } }): Response {
  const asked = body.messages.map(({ content }) => content).join("\n");
  switch (body.response_format?.json_schema?.name) {
    case "expression_opportunities": return chatReply({ proposals: [] });
    case "dictation_cleanup": return chatReply({ text: "" });
    case "saved_word_meaning": return chatReply({ meaning: "a careful look" });
    default: {
      if (/needs_correction/.test(JSON.stringify(body))) {
        return chatReply({ sentences: [0, 1].map((sentence_index) => ({
          sentence_index, needs_correction: 0.9, needs_clarity: 0, needs_word_choice: 0,
        })) });
      }
      const fixes = [[FIRST, "She goes home."], [LAST, "He likes green tea."]].filter(([wrong]) => asked.includes(wrong!));
      return chatReply({ corrections: fixes.map(([, corrected], sentence_index) => ({ sentence_index, corrected, changes: [] })), rewrites: [], improvements: [] });
    }
  }
}

function everythingStored(): string {
  const tables = db().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return tables.map(({ name }) => JSON.stringify(db().prepare(`SELECT * FROM "${name}"`).all(),
    (_key, value: unknown) => value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : typeof value === "bigint" ? String(value) : value)).join("\n");
}

const requests = () => fetchMock.mock.calls.map((call) => String(call[1]?.body ?? ""));

function expectNoTrace(): void {
  const places = { requests: requests().join("\n"), database: everythingStored(), log: logged.join("\n") };
  for (const [place, content] of Object.entries(places)) {
    for (const trace of TRACES) expect(content.includes(trace), place).toBe(false);
  }
}

async function upload(route: (request: Request) => Promise<Response>, attemptId?: string) {
  const form = new FormData();
  if (attemptId) form.append("attemptId", attemptId);
  form.append("audio", new Blob([makeWav({ seconds: 2 }) as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "a.wav");
  const encoded = new Response(form);
  const body = new Uint8Array(await encoded.arrayBuffer());
  return route(new Request("http://localhost/api/speech", { method: "POST", body, headers: {
    "content-type": encoded.headers.get("content-type") ?? "", "content-length": String(body.byteLength),
  } }));
}

beforeEach(() => {
  learnerId = login().learner.id;
  tasks.length = 0;
  logged.length = 0;
  installAfterResponseForTests((task) => tasks.push(task));
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); });
  }
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => String(url).includes("/asr/")
    ? Response.json({ transcript: `the card is ${CARD} thanks`, audioDurationMs: 2000 })
    : answer(JSON.parse(String(init.body))));
});
afterEach(() => {
  installAfterResponseForTests();
  vi.restoreAllMocks();
});

describe("writing checks", () => {
  it.each([
    ["a whole text", { text: TEXT }],
    ["single sentences", { text: TEXT, sentences: [FIRST, KEY_LINE, CARD_LINE, LAST] }],
    ["a key block between two sentences", { text: `${FIRST}\n${PEM}\n${LAST}` }],
  ])("send the sentences around and keep their fixes: %s", async (_name, input) => {
    const id = requestId();
    const response = await postJson(proofreadRoute, { requestId: id, ...input });
    expect(response.status).toBe(200);
    const reply = await response.json();
    expect(reply.heldBack).toBe(true);
    expect(reply.suggestions.map((fix: { original: string }) => fix.original)).toEqual(["go", "like"]);
    for (const fix of reply.suggestions) expect(input.text.slice(fix.start, fix.end)).toBe(fix.original);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requests()[0]).toContain(FIRST);
    expect(requests()[0]).toContain(LAST);
    // The same request again is answered from the store, with the same note.
    const replay = await (await postJson(proofreadRoute, { requestId: id, ...input })).json();
    expect(replay.heldBack).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoTrace();
  });

  it("ask nobody when every sentence has a finding, and fail nothing", async () => {
    const response = await postJson(proofreadRoute, { requestId: requestId(), text: `${KEY_LINE} ${CARD_LINE}` });
    expect(await response.json()).toMatchObject({ heldBack: true, suggestions: [] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db().prepare("SELECT count(*) AS n FROM usage_reservations WHERE learner_id = ?").get(learnerId)).toEqual({ n: 0 });
    expectNoTrace();
  });

  it("answer a memory lookup without storing the sentence or calling it unknown", async () => {
    const response = await postJson(proofreadRoute, { requestId: requestId(), text: `${FIRST} ${KEY_LINE}`,
      sentences: [FIRST, KEY_LINE], memoryOnly: true });
    expect(await response.json()).toMatchObject({ unknown: [0], heldBack: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoTrace();
  });

  it("say nothing about text without a finding", async () => {
    const reply = await (await postJson(proofreadRoute, { requestId: requestId(), text: `${FIRST} ${LAST}` })).json();
    expect(reply).not.toHaveProperty("heldBack");
  });

  it("flag only the other sentences", async () => {
    const texts = [FIRST, KEY_LINE, LAST];
    const sentences = await Promise.all(texts.map(async (text) => ({ hash: await hashText(text), text })));
    const reply = await (await postJson(detectRoute, { requestId: requestId(), sentences })).json();
    expect(reply.sentences.map((item: { needs_correction: number }) => item.needs_correction)).toEqual([0.9, 0, 0.9]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoTrace();
  });

  it("look for a use of a saved word in the rest of the text", async () => {
    seedExpression(learnerId, { text: "take care of" });
    const response = await postJson(learningRoute, { requestId: requestId(), text: `${TEXT}\n${PEM}` });
    expect(response.status).toBe(200);
    expect(requests()[0]).toContain(FIRST);
    expectNoTrace();
  });

  it("do not keep an applied fix of such a sentence", async () => {
    const start = KEY_LINE.indexOf("is");
    const response = await appliedRoute(new Request("http://localhost/api", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ knownEpoch: 0, before: KEY_LINE, edits: [{ start, end: start + 2, replacement: "was" }] }) }));
    expect(await response.json()).toEqual({ derived: false });
    expectNoTrace();
  });
});

describe("other ways to a model", () => {
  it("insert dictated words as spoken and skip the clean-up", async () => {
    const reply = await (await upload(dictateRoute)).json();
    expect(reply).toMatchObject({ text: `the card is ${CARD} thanks`, cleaned: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain("/asr/");
    expect(everythingStored()).not.toContain(CARD);
    expect(logged.join("\n")).not.toContain(CARD);
  });

  it("do not store a transcript of a voice task", async () => {
    const { expressionId } = seedExpression(learnerId);
    const { attemptId } = seedTask(learnerId, expressionId, { kind: "voice" });
    const reply = await (await upload(transcribeRoute, attemptId)).json();
    expect(reply.text).toContain(CARD);
    expect(everythingStored()).not.toContain(CARD);
  });

  it("save a word without the sentence, and refuse a key as a word", async () => {
    const saved = await postJson(captureRoute, { text: "scrutiny", sentence: KEY_LINE });
    expect(saved.status).toBe(200);
    while (tasks.length) await tasks.shift()!();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requests()[0]).toContain("scrutiny");
    const refused = await postJson(captureRoute, { text: KEY });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.message).toBe(HELD_BACK_MESSAGE);
    expectNoTrace();
  });

  it("explain a word saved before the switch without its old sentence", async () => {
    const { expressionId } = seedExpression(learnerId, { text: "scrutiny", meaning: "" });
    db().prepare("UPDATE expressions SET source_sentence = ? WHERE id = ?").run(CARD_LINE, expressionId);
    await fillSavedWordMeaning(learnerId, expressionId);
    expect(requests()).toHaveLength(1);
    expect(requests()[0]).not.toContain(CARD);
    expect(db().prepare("SELECT meaning FROM expressions WHERE id = ?").get(expressionId)).toEqual({ meaning: "a careful look" });
    db().prepare("UPDATE expressions SET source_sentence = NULL WHERE id = ?").run(expressionId);
  });

  it("refuse a practice answer before it is stored", async () => {
    const response = await answersRoute(new Request("http://localhost/api", { method: "POST",
      body: JSON.stringify({ exerciseId: crypto.randomUUID(), answer: CARD_LINE, usedHint: false }) }), { params: Promise.resolve({ sessionId: crypto.randomUUID() }) });
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toBe(HELD_BACK_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
    expectNoTrace();
  });

  it("keep no example of a corrected mistake", async () => {
    const response = await postJson(mistakesRoute, { suggestionId: "m1", original: "go", replacement: "goes",
      context: `She go to pay ${CARD}.`, spanStart: 4, reason: "Verb form." });
    expect(await response.json()).toEqual({ repeated: null });
    expectNoTrace();
  });
});

describe("the last gate before a request", () => {
  async function chat(content: string) {
    const access = providerAccessForLearner({ id: learnerId } as Parameters<typeof providerAccessForLearner>[0], {});
    const config = getConfig();
    const route = resolveTextRoute(access, config, "fast", db());
    const reservation = reserve({ learnerId, kind: "detect", role: "detect", requestId: requestId(), units: 1, maxCostMicros: 10_000 },
      { db: db(), config });
    return { reservation, call: chatWithRoute({ model: route.model, messages: [{ role: "user", content }],
      jsonSchema: { name: "reply", schema: { type: "object" } }, maxTokens: 2048, temperature: 0 }, route, config,
    { reservation, db: db(), now: new Date() }) };
  }

  it.each([
    ["plain text", KEY_LINE], ["text inside JSON", JSON.stringify({ text: `Note:\n${KEY}\nend` })],
    ["a card inside JSON", JSON.stringify([`a\n${CARD}\n`])], ["a key block inside JSON", JSON.stringify({ text: PEM })],
  ])("stops %s that a service forgot to hold back", async (_name, content) => {
    const { reservation, call } = await chat(content);
    await expect(call).rejects.toBeInstanceOf(HeldBackError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db().prepare("SELECT count(*) AS n FROM budget_dispatches WHERE reservation_id = ?").get(reservation.id)).toEqual({ n: 0 });
    expectNoTrace();
  });
});

describe("the switch", () => {
  it("is on until the person turns it off, and tells every client through the revision", async () => {
    const revision = async () => (await (await stateRoute()).json()).settingsRevision as string;
    expect(await (await readSwitch()).json()).toEqual({ keepSecrets: true });
    const before = await revision();
    expect(keepsSecretsFromRevision(before)).toBe(true);
    expect(await (await turn(false)).json()).toEqual({ keepSecrets: false });
    expect(keepsSecretsFromRevision(await revision())).toBe(false);
    await turn(true);
    expect(await revision()).toBe(before);
    expect((await saveSwitch(new Request("http://localhost/api", { method: "PUT", body: "{}" }))).status).toBe(400);
  });

  it("sends the text as before while it is off", async () => {
    await turn(false);
    const reply = await (await postJson(proofreadRoute, { requestId: requestId(), text: TEXT })).json();
    expect(reply).not.toHaveProperty("heldBack");
    expect(requests()[0]).toContain(KEY);
    expect(requests()[0]).toContain(CARD);
  });
});
