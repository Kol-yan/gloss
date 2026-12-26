import { beforeEach, describe, expect, it, vi } from "vitest";
import { hashText } from "@/lib/text";
import { GET, PUT } from "@/app/api/ai-settings/check-languages/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { detect } from "@/server/detect/service";
import { learning } from "@/server/learning/service";
import { proofread } from "@/server/proofread/service";
import { readCheckLanguages, saveCheckLanguages } from "@/server/proofread/check-languages";
import { checkMemoryState, recordAppliedFix } from "@/server/sentence-cache/proofread-memory";
import { checkLanguagesFromRevision } from "@/shared/writing/check-languages";
import { AFTER, BEFORE, PYTHON_SCRIPT } from "../fixtures/checked-text/script";
import { db, fetchMock, installApp, login, proofreadReply, requestId, sentMessages } from "./helpers/app";

let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "glossy_session_3000" && sessionCookie ? { name, value: sessionCookie } : undefined,
  }),
  headers: async () => new Headers({ host: "localhost:3000" }),
}));
installApp();
beforeEach(() => { sessionCookie = undefined; });

const EN = "She go home yesterday.";
const RU = "\u041f\u0440\u0438\u0432\u0435\u0442, \u043a\u0430\u043a \u0442\u0432\u043e\u0438 \u0434\u0435\u043b\u0430?";
const fix = (index = 0) => ({ sentence_index: index, corrected: "She went home yesterday.", changes: [] });

describe("languages on the server", () => {
  it("never sends a sentence in another language to the model, whatever the client asks", async () => {
    const { learner } = login();
    const only = await proofread(learner, { requestId: requestId(), text: RU, sentences: [RU], fresh: true });
    expect(only.suggestions).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(proofreadReply([fix()]));
    const mixed = await proofread(learner, { requestId: requestId(), text: `${RU} ${EN}` });
    expect(sentMessages(0)[1].content).not.toContain(RU);
    expect(mixed.suggestions[0]).toMatchObject({ original: "go", start: RU.length + 1 + 4 });
    expect(db().prepare("SELECT sum(sent_sentences) AS sent FROM check_runs").get()).toEqual({ sent: 1 });
  });

  it("answers a memory lookup and the detector without a model call", async () => {
    const { learner } = login();
    const lookup = await proofread(learner, { requestId: requestId(), text: RU, sentences: [RU], memoryOnly: true });
    expect(lookup.unknown).toEqual([]);
    const answer = await detect(learner, { requestId: requestId(), sentences: [{ hash: await hashText(RU), text: RU }] });
    expect(answer.sentences[0]).toMatchObject({ needs_correction: 0, needs_clarity: 0, needs_word_choice: 0 });
    expect((await learning(learner, { requestId: requestId(), text: RU })).suggestions).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks only about the added language and keeps what is known", async () => {
    const { learner } = login();
    fetchMock.mockImplementation(async () => proofreadReply([]));
    await proofread(learner, { requestId: requestId(), text: `${EN} ${RU}` });
    const before = checkMemoryState(learner).settingsRevision;
    expect(saveCheckLanguages(learner.id, ["ru"])).toEqual(["en", "ru"]);
    const after = checkMemoryState(learner).settingsRevision;
    expect(after).not.toBe(before);
    expect(checkLanguagesFromRevision(after)).toEqual(["en", "ru"]);
    await proofread(learner, { requestId: requestId(), text: `${EN} ${RU}` });
    expect(sentMessages(1)[1].content).toContain(RU);
    expect(sentMessages(1)[1].content).not.toContain(EN);
    saveCheckLanguages(learner.id, []);
    expect(checkMemoryState(learner).settingsRevision).toBe(before);
  });

  it("keeps the setting per learner behind the route", async () => {
    const mine = login();
    const other = login();
    const put = (body: unknown, type = "application/json") => PUT(new Request("http://localhost:3000/api/ai-settings/check-languages", {
      method: "PUT", headers: { "content-type": type }, body: JSON.stringify(body),
    }));
    expect((await GET()).status).toBe(401);
    sessionCookie = mine.sessionToken;
    expect(await (await GET()).json()).toMatchObject({ languages: ["en"] });
    expect(await (await put({ languages: ["es", "de"] })).json()).toMatchObject({ languages: ["en", "de", "es"] });
    expect((await put({ languages: ["xx"] })).status).toBe(400);
    expect((await put({ languages: ["fr"] }, "text/plain")).status).toBe(400);
    expect(readCheckLanguages(mine.learner.id)).toEqual(["en", "de", "es"]);
    expect(readCheckLanguages(other.learner.id)).toEqual(["en"]);
    const response = await proofreadRoute(new Request("http://localhost:3000/api/proofread", {
      method: "POST", headers: { "x-gloss-client": "desktop" }, body: JSON.stringify({ requestId: requestId(), text: RU }),
    }));
    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("code on the server", () => {
  const LINES = PYTHON_SCRIPT.split("\n").map((line) => line.trim());
  it("never sends a script to the model, also when an older client asks", async () => {
    const { learner } = login();
    expect((await proofread(learner, { requestId: requestId(), text: PYTHON_SCRIPT })).suggestions).toEqual([]);
    for (let at = 0; at < LINES.length; at += 8) {
      const sentences = LINES.slice(at, at + 8);
      await proofread(learner, { requestId: requestId(), text: sentences.join(" "), sentences });
      await detect(learner, { requestId: requestId(), sentences: await Promise.all(sentences.map(async (text) => ({ text, hash: await hashText(text) }))) });
    }
    expect((await learning(learner, { requestId: requestId(), text: PYTHON_SCRIPT })).suggestions).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends only the words around a script, and fixes keep their place", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValueOnce(proofreadReply([{ sentence_index: 1, corrected: "It works slow on big files, can you help?", changes: [] }]));
    const text = `${BEFORE}\n${PYTHON_SCRIPT}\n${AFTER}`;
    const reply = await proofread(learner, { requestId: requestId(), text });
    const sent = String(sentMessages(0)[1].content);
    expect(sent).toContain(BEFORE);
    expect(sent).toContain(AFTER);
    expect(sent).not.toContain("glob");
    expect(reply.suggestions[0]).toMatchObject({ original: "work", replacement: "works", start: text.indexOf(AFTER) + 3 });
  });

  it("drops an AI fix that changes inline code", async () => {
    const { learner } = login();
    const text = "We calls it every day, see `get_user()`.";
    fetchMock.mockResolvedValueOnce(proofreadReply([{ sentence_index: 0, corrected: "We call it every day, see `getUser()`.", changes: [] }]));
    const reply = await proofread(learner, { requestId: requestId(), text, sentences: [text] });
    expect(reply.suggestions.map(({ original }) => original)).toEqual(["calls"]);
  });
});

describe("the same sentence with other spaces", () => {
  const NBSP_TEXT = EN.replace("go home", "go\u00a0home");
  it("is one memory entry, and fixes hold the text of the request", async () => {
    const { learner } = login();
    fetchMock.mockResolvedValueOnce(proofreadReply([fix()]));
    await proofread(learner, { requestId: requestId(), text: NBSP_TEXT });
    expect(sentMessages(0)[1].content).toContain(EN);
    const again = await proofread(learner, { requestId: requestId(), text: EN });
    const back = await proofread(learner, { requestId: requestId(), text: NBSP_TEXT });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (const [reply, text] of [[again, EN], [back, NBSP_TEXT]] as const) {
      for (const item of reply.suggestions) expect(text.slice(item.start, item.end)).toBe(item.original);
      expect(reply.suggestions).toHaveLength(1);
    }
    expect(recordAppliedFix(learner, { knownEpoch: 0, before: NBSP_TEXT, edits: [{ start: 4, end: 6, replacement: "went" }] })).toBe(true);
    await proofread(learner, { requestId: requestId(), text: "She went home yesterday." });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
