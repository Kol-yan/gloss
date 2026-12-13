import { describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./helpers/app")).nextHeadersMock);

import { GET as edgeRoute } from "@/app/api/words/edge/route";
import { POST as ownUseRoute } from "@/app/api/words/today/route";
import { edgeWords } from "@/server/learning/edge-words";
import { readWordsForDailyChoice } from "@/server/learning/priority/engine";
import { immediate } from "@/server/db";
import { EdgeWordsResponse, MAX_EDGE_WORDS } from "@/shared/contracts";
import { db, installApp, login, seedExpression } from "./helpers/app";

installApp();

function savedWords(learnerId: string, texts: string[]): string[] {
  const ids = texts.map((text) => {
    const saved = seedExpression(learnerId, { text });
    db().prepare("UPDATE expressions SET familiarity = 'known_unused' WHERE id = ?").run(saved.expressionId);
    return saved.expressionId;
  });
  immediate((tx) => readWordsForDailyChoice(tx, learnerId, new Date()), db());
  db().prepare("UPDATE word_progress SET status = 'ready' WHERE learner_id = ? AND source = 'saved'").run(learnerId);
  return ids;
}

describe("edge words for the line under the writing field", () => {
  it("needs a learner", async () => {
    expect((await edgeRoute()).status).toBe(401);
  });

  it("offers at most three words a day, each with progress and a reason", async () => {
    const { learner } = login("pilot");
    savedWords(learner.id, ["reluctant", "meticulous", "bottleneck", "thrive", "candid"]);
    const response = await edgeRoute();
    const result = EdgeWordsResponse.parse(await response.json());
    expect(MAX_EDGE_WORDS).toBe(3);
    expect(result.words).toHaveLength(3);
    for (const word of result.words) {
      expect(word.reason.length).toBeGreaterThan(0);
      expect(word.acceptedUses).toBe(0);
      expect(word.requiredUses).toBe(2);
    }
  });

  it("keeps the same words for the whole day, however often it is asked", () => {
    const { learner } = login("pilot");
    savedWords(learner.id, ["reluctant", "meticulous", "bottleneck", "thrive", "candid"]);
    const now = new Date();
    const first = edgeWords(learner, { now }).words.map((word) => word.id);
    const later = edgeWords(learner, { now: new Date(now.getTime() + 60_000) }).words.map((word) => word.id);
    expect(later).toEqual(first);
  });

  it("marks a word used today and counts own use toward active", async () => {
    const { learner } = login("pilot");
    const ids = savedWords(learner.id, ["reluctant", "meticulous", "bottleneck"]);
    // The first request of the day stores the list; own use after that keeps the word on it.
    expect(edgeWords(learner, {}).words).toHaveLength(3);
    await ownUseRoute(new Request("http://localhost/api/words/today", {
      method: "POST",
      body: JSON.stringify({ documentId: crypto.randomUUID(), wordIds: [ids[0]] }),
    }));
    const result = edgeWords(learner, {});
    const used = result.words.find((word) => word.id === ids[0]);
    expect(used).toMatchObject({ usedToday: true, acceptedUses: 1 });
    expect(result.words.filter((word) => word.usedToday)).toHaveLength(1);
  });

  it("shows no line when there is no word to try", () => {
    const { learner } = login("pilot");
    expect(edgeWords(learner, {}).words).toEqual([]);
  });

  it("never mixes in another learner's words", () => {
    const first = login("pilot");
    savedWords(first.learner.id, ["reluctant", "meticulous", "bottleneck"]);
    const second = login("judge");
    expect(edgeWords(second.learner, {}).words).toEqual([]);
  });
});
