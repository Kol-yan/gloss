// Clearer versions of whole sentences: what may be shown, that it takes one
// request, and what happens to answers stored before there were any.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { splitSentences } from "@/lib/text";
import { POST as proofreadRoute } from "@/app/api/proofread/route";
import { POST as dismissedRoute } from "@/app/api/check-memory/dismissed/route";
import { closeDb } from "@/server/db";
import { resolveProofread } from "@/server/proofread/edits";
import { keepsMeaning, usableRewrite } from "@/server/proofread/rewrites";
import { ProofreadResponse } from "@/shared/contracts";
import { chatReply, fetchMock, installApp, login, proofreadReply, requestId, sentMessages, session } from "./helpers/app";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

// Lets a test store answers as the build before rewrites did.
const build = vi.hoisted(() => ({ previous: false }));
vi.mock("@/server/proofread/sentence-results", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/proofread/sentence-results")>();
  return {
    ...original,
    proofreadContexts: (...args: Parameters<typeof original.proofreadContexts>) => {
      const contexts = original.proofreadContexts(...args);
      return build.previous ? { ...contexts, ...contexts.previous!, previous: undefined } : contexts;
    },
  };
});
installApp();

const HEAVY = "Due to the fact that the parts were late, the installation has not been started yet.";
const CLEAR = "Because the parts were late, the installation has not started yet.";
const REASON = "\"Due to the fact that\" is a long way to say \"because\".";
const rewrite = (sentence_index: number, rewritten = CLEAR) => ({ sentence_index, rewritten, reason: REASON });
const answer = (rewrites: unknown[], corrections: unknown[] = []) => chatReply({ corrections, rewrites, improvements: [] });

async function check(body: Record<string, unknown>) {
  const response = await proofreadRoute(new Request("http://localhost/api/proofread", {
    method: "POST", headers: { "x-gloss-client": "extension" },
    body: JSON.stringify({ requestId: requestId(), knownEpoch: 0, ...body }),
  }));
  expect(response.status).toBe(200);
  return ProofreadResponse.parse(await response.json());
}
const lookUp = (sentences: string[]) => check({ sentences, memoryOnly: true });

describe("a clearer version of a sentence", () => {
  it("covers the whole sentence and says why, and a clear sentence gets none", () => {
    const text = `Thanks for the call. ${HEAVY}`;
    expect(resolveProofread(splitSentences(text), { corrections: [], rewrites: [rewrite(1)], improvements: [] })).toEqual([
      expect.objectContaining({
        source: "ai", category: "style", start: 21, end: text.length, original: HEAVY, replacement: CLEAR, reason: REASON, meaningChange: false,
      }),
    ]);
  });

  it("comes beside the corrections of its sentence and drops other wording there", () => {
    const wrong = HEAVY.replace("were late", "was late");
    const suggestions = resolveProofread(splitSentences(wrong), {
      corrections: [{ sentence_index: 0, corrected: HEAVY, changes: [] }],
      rewrites: [rewrite(0), rewrite(0, "Another version of the installation that has not started.")],
      improvements: [{ sentence_index: 0, original: "installation", replacement: "setup", category: "expression", reason: "", meaning: "", ipa: "" }],
    });
    expect(suggestions.map(({ category, original, replacement }) => [category, original, replacement])).toEqual([
      ["style", wrong, CLEAR], ["error", "was", "were"],
    ]);
  });

  it("is not offered in a verification or for another language", () => {
    const output = { corrections: [], rewrites: [rewrite(0)], improvements: [] };
    expect(resolveProofread(splitSentences(HEAVY), output, "verify")).toEqual([]);
    const german = "Aufgrund der Tatsache, dass die Teile nicht angekommen sind, haben wir noch nicht mit der Arbeit begonnen.";
    expect(resolveProofread(splitSentences(german), {
      ...output, rewrites: [rewrite(0, "Weil die Teile nicht angekommen sind, haben wir noch nicht begonnen.")],
    })).toEqual([]);
  });

  it.each([
    ["a number", "The delivery of the 15 boxes will be made on Monday.", "The 50 boxes will be delivered on Monday."],
    ["a number that disappears", "We made a purchase of 15 boxes in the month of May.", "We bought boxes in May."],
    ["a name", "The decision about this was made by Maria last week.", "Marta decided this last week."],
    ["a name that is new", "The decision about this was made by the manager last week.", "Our manager Tom decided this last week."],
    ["a negation", "It is not the case that we are in agreement with the plan.", "We agree with the plan."],
    ["a new negation", "We are in a position to make the delivery this week.", "We cannot deliver this week."],
    ["must to should", "It is a must for you to do the submission of the form.", "You should submit the form."],
    ["should to must", "You should do the submission of the form in advance.", "You must submit the form in advance."],
    ["doubt", "It is probably the case that they are going to be late.", "They are going to be late."],
    ["politeness", "Please be so kind as to do the sending of the file.", "Send the file."],
    ["people", "It is planned that they will do the review of the text.", "We plan to review the text."],
    ["a condition", "In case there is a problem with it, we will do a restart.", "There is a problem, so we will restart it."],
    ["the time", "The report has to be completed until tomorrow in the morning.", "The report has to be completed in the morning."],
    ["a question", "Is it possible for us to have a meeting on this subject?", "We can meet about this subject."],
    ["a link", "The document can be found by you at https://example.com/a now.", "You can find the document at https://example.com/b now."],
    ["a quotation", "The message that is shown on the screen says \"Access denied\" now.", "The screen now says \"Access refused\"."],
  ])("is refused when it changes %s", (_what, before, after) => {
    expect(keepsMeaning(before, after)).toBe(false);
    expect(usableRewrite(before, after)).toBeNull();
  });

  it("is refused when only a word or two differ or when it grows", () => {
    expect(usableRewrite("The room was small but very clean.", "The room was tiny but very clean.")).toBeNull();
    expect(usableRewrite("We finished it on time.", "We finished it on time because everyone on the team worked hard and well.")).toBeNull();
  });

  it("lets good rewrites of the bench sentences through", () => {
    const items = readFileSync("eval/bench/data/rewrite.jsonl", "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { id: string; text: string; reference?: string }).filter((item) => item.reference);
    const refused = items.filter((item) => usableRewrite(item.text, item.reference!) === null).map((item) => item.id);
    expect(items.length).toBeGreaterThanOrEqual(30);
    expect(refused).toEqual(["unnatural-04"]);
  });
});

describe("rewrites and the memory of checked sentences", () => {
  const signIn = () => { session.cookie = login().sessionToken; };

  it("come with the corrections in one request, and unchanged text is not sent again", async () => {
    signIn();
    const wrong = "She go home yesterday.";
    fetchMock.mockResolvedValueOnce(answer([rewrite(1)], [{ sentence_index: 0, corrected: "She went home yesterday.", changes: [] }]))
      .mockResolvedValueOnce(answer([]));
    const first = await check({ text: `${wrong} ${HEAVY}` });
    expect(first.suggestions.map((fix) => fix.category)).toEqual(["error", "style"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const again = await check({ text: `Thanks for the call. ${HEAVY}` });
    expect(again.suggestions.map((fix) => fix.replacement)).toEqual([CLEAR]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentMessages(1)[1].content).not.toContain(HEAVY);
  });

  it("stay away after a dismissal, also in other words and after a restart", async () => {
    signIn();
    fetchMock.mockResolvedValueOnce(answer([rewrite(0)]))
      .mockResolvedValueOnce(answer([rewrite(0, "The parts were late, so the installation has not started yet.")]));
    const [shown] = (await check({ text: HEAVY })).suggestions;
    const dismissal = await dismissedRoute(new Request("http://localhost/api/check-memory/dismissed", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ decisionKey: shown.decisionKey, knownEpoch: 0 }),
    }));
    expect(dismissal.status).toBe(200);
    closeDb();
    expect((await lookUp([HEAVY])).suggestions).toEqual([]);
    expect((await check({ text: HEAVY, fresh: true })).suggestions).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("read answers of the build before, name them, and replace each one once", async () => {
    signIn();
    const wrong = "She go home yesterday.";
    build.previous = true;
    try {
      fetchMock.mockResolvedValueOnce(proofreadReply([{ sentence_index: 1, corrected: "She went home yesterday.", changes: [] }]));
      await check({ text: `${HEAVY} ${wrong}` });
    } finally {
      build.previous = false;
    }

    const old = await lookUp([HEAVY, wrong, "A new sentence is here."]);
    expect(old.suggestions.map((fix) => fix.replacement)).toEqual(["went"]);
    expect([old.unknown, old.outdated]).toEqual([[2], [0, 1]]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(answer([rewrite(0)]));
    expect((await check({ text: HEAVY })).suggestions.map((fix) => fix.replacement)).toEqual([CLEAR]);
    const now = await lookUp([HEAVY, wrong]);
    expect(now.outdated).toEqual([1]);
    expect((await check({ text: HEAVY })).suggestions).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
