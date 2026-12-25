import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as readList, POST as changeList } from "@/app/api/ai-settings/dictionary/route";
import { GET as readLook, POST as changeLook } from "@/app/api/ai-settings/appearance/route";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { isAllowedSender } from "@/server/auth/origin";
import { changeDictionary, readDictionary } from "@/server/proofread/dictionary";
import { MAX_DICTIONARY_WORDS } from "@/shared/writing/dictionary";
import { fetchMock, installApp, login, proofreadReply, requestId, session } from "./helpers/app";

installApp();

const embedded = () => {
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_MODE", "true");
  vi.stubEnv("GLOSSY_PUBLIC_URL", "http://127.0.0.1:43180");
  vi.stubEnv("GLOSSY_EMBEDDED_LOCAL_SECRET", "test-only-launch-secret");
};
beforeEach(() => { delete (globalThis as { __glossAppearance?: string }).__glossAppearance; });
afterEach(() => { vi.unstubAllEnvs(); });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`http://localhost:3000${path}`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
const DICTIONARY = "/api/ai-settings/dictionary";
const LOOK = "/api/ai-settings/appearance";

describe("the dictionary in the engine of the Mac app", () => {
  it("adds, reads and removes words, each word once", async () => {
    const { learner } = login();
    embedded();
    await changeList(post(DICTIONARY, { add: ["Vercel", "Figma", "vercel"] }));
    expect(await (await readList()).json()).toEqual({ id: learner.id, words: ["Figma", "Vercel"] });
    const removed = await changeList(post(DICTIONARY, { remove: ["VERCEL"] }));
    expect((await removed.json()).words).toEqual(["Figma"]);
    expect((await changeList(post(DICTIONARY, { add: ["two words"] }))).status).toBe(400);
  });

  it("exists only there: any other server takes no words", async () => {
    login();
    expect((await readList()).status).toBe(404);
    expect((await changeList(post(DICTIONARY, { add: ["Vercel"] }))).status).toBe(404);
    session.cookie = undefined;
    embedded();
    expect((await readList()).status).toBe(401);
  });

  it("never cuts a list: over the limit nothing is saved", () => {
    const { learner } = login();
    const word = (index: number) => `w${[...String(index)].map((digit) => "abcdefghij"[Number(digit)]).join("")}`;
    changeDictionary(learner.id, { add: Array.from({ length: MAX_DICTIONARY_WORDS }, (_, index) => word(index)) });
    expect(() => changeDictionary(learner.id, { add: ["Vercel"] })).toThrow();
    expect(readDictionary(learner.id)).toHaveLength(MAX_DICTIONARY_WORDS);
    expect(readDictionary(learner.id)).not.toContain("Vercel");
  });

  it("lets the extension change the dictionary and nothing else here", () => {
    const from = (path: string) => isAllowedSender(post(path, {}, { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" }));
    expect(from(DICTIONARY)).toBe(true);
    expect(from(LOOK)).toBe(false);
  });

  it("takes the words out of the answer about selected text", async () => {
    const { learner } = login();
    embedded();
    const text = "She go to Vercel.";
    fetchMock.mockImplementation(async () => proofreadReply([{ sentence_index: 0, corrected: "She goes to Versel.", changes: [] }]));
    const ask = async () => (await (await proofreadRoute(post("/api/proofread", { requestId: requestId(), text }, { "x-gloss-client": "desktop/0.1.0 (macos)" }))).json())
      .suggestions.map((item: { replacement: string }) => item.replacement).join(" ");
    expect(await ask()).toContain("Versel");
    changeDictionary(learner.id, { add: ["Vercel"] });
    const after = await ask();
    expect(after).toContain("goes");
    expect(after).not.toContain("Versel");
  });
});

describe("the look chosen in the Mac app", () => {
  it("is kept by its engine only and follows the last choice", async () => {
    login();
    expect((await readLook()).status).toBe(404);
    embedded();
    expect(await (await readLook()).json()).toEqual({ appearance: "system" });
    await changeLook(post(LOOK, { appearance: "dark" }));
    expect(await (await readLook()).json()).toEqual({ appearance: "dark" });
    expect((await changeLook(post(LOOK, { appearance: "sepia" }))).status).toBe(400);
    expect(await (await readLook()).json()).toEqual({ appearance: "dark" });
  });
});
