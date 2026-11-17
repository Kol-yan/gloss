import assert from "node:assert/strict";
import { chooseDailyWords, utcDay, type DailyHistoryEntry } from "@/server/learning/priority/daily";
import type { StoredWord } from "@/server/learning/priority/types";
import { DAY_MS } from "@/server/learning/priority/settings";

function word(id: string, source: StoredWord["source"], band: StoredWord["band"]): StoredWord {
  return {
    expressionId: id,
    learnerId: "simulation-learner",
    text: id,
    normalized: id,
    source,
    savedByUser: source === "saved",
    savedFamiliarity: source === "saved" ? "known_unused" : undefined,
    status: "ready",
    band,
    rung: 2,
    productiveAnswers: 0,
    realUseCount: 0,
    realUseDocuments: 0,
    realUseDays: 0,
    realUseLastAt: null,
    wordCheckAnswer: source === "word_check" ? "know_unused" : null,
    consecutiveErrors: 0,
    answers: 1,
    correctAnswers: 1,
    deepKnown: 0,
    bland: 0,
    lastPracticedAt: null,
    nextAt: null,
    introducedOn: null,
    createdAt: "2026-10-01T00:00:00.000Z",
  };
}

const words = [
  ...["save-core-a", "save-core-b", "save-core-c", "save-core-d"].map((id) => word(id, "saved", "core")),
  ...["save-common-a", "save-common-b", "save-common-c", "save-common-d"].map((id) => word(id, "saved", "common")),
  ...["check-core-a", "check-common-a", "check-common-b"].map((id, index) =>
    word(id, "word_check", index === 0 ? "core" : "common")),
  ...["starter-core-a", "starter-common-a", "starter-common-b", "starter-uncommon-a", "starter-uncommon-b", "starter-rare-a"].map((id, index) =>
    word(id, "starter", ["core", "common", "common", "uncommon", "uncommon", "rare"][index] as StoredWord["band"])),
];
const history: DailyHistoryEntry[] = [];
const lastUsedDay = new Map<string, string>();
const start = new Date("2026-11-17T00:00:00.000Z");
const lists: Array<{ day: string; ids: string[] }> = [];

for (let offset = 0; offset < 14; offset += 1) {
  const date = new Date(start.getTime() + offset * DAY_MS);
  const day = utcDay(date);
  const yesterday = utcDay(new Date(date.getTime() - DAY_MS));
  const usedYesterday = [...lastUsedDay].filter(([, usedDay]) => usedDay === yesterday).map(([id]) => id).sort();
  const picks = chooseDailyWords({ words, lastUsedDay, history, today: day, size: 3 });
  const ids = picks.map((pick) => pick.word.expressionId);
  assert.equal(ids.length, 3, `the simulation pool should fill the list on ${day}`);
  assert.deepEqual(ids.filter((id) => usedYesterday.includes(id)), [], `a word used yesterday appeared on ${day}`);

  for (const candidate of words) {
    const lastTwoDays = new Set([utcDay(new Date(date.getTime() - 2 * DAY_MS)), yesterday]);
    const listedBothDays = lastTwoDays.size === new Set(history
      .filter((entry) => entry.wordId === candidate.expressionId && lastTwoDays.has(entry.day))
      .map((entry) => entry.day)).size;
    const usedAfterThoseDays = lastUsedDay.get(candidate.normalized) === yesterday;
    if (listedBothDays && !usedAfterThoseDays) {
      assert.equal(ids.includes(candidate.expressionId), false,
        `${candidate.expressionId} stayed on the list for a third day without use`);
    }
  }

  lists.push({ day, ids });
  console.log(`${day} | used yesterday: ${usedYesterday.join(", ") || "none"} | ${ids.join(" · ")}`);
  for (const pick of picks) history.push({ day, wordId: pick.word.expressionId });

  // Use the first selected word once on this synthetic day. The remaining
  // words exercise the two-day rotation rule.
  lastUsedDay.set(picks[0].word.normalized, day);
}

const firstList = lists[0].ids;
assert.deepEqual(firstList.slice(0, 3), ["save-core-a", "save-core-b", "save-core-c"]);
assert.equal(lists.length, 14);
console.log("14-day result: PASS — saved words lead, yesterday’s use is absent, and unused words leave after day two.");
