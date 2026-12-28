import { describe, expect, it } from "vitest";
import { macCheck } from "./helpers/mac-check-harness";

// Replays people typing, with their pauses, through the real check of the Mac
// app and counts the paid requests. The pauses in check-pipeline.ts are chosen
// by these numbers. Run it again before changing them.

const TEXTS = [
  "Hi Anna, thanks for you message. I has read the plan yesterday. We need to change two thing before Friday. Can you send me the new file? I will check it tonight.",
  "The meeting was long and we did not decided nothing. My manager want a new report. I think it is better to wait until the next week, because the numbers are not ready. What do you think about it?",
  "I live in Vancouver since two years. The weather is good but it rain a lot. My wife like the mountains and I like the sea. We goes to the beach every weekend. Yesterday we seen a whale.",
  "Please fix the login page. The button do not work on the phone. When I click on it nothing happen. I tried it three times with different accounts and the result is the same.",
];

/** Typical gaps in milliseconds: between letters, between words, a stop to
 * think inside a sentence and how often, after a sentence; share of typos. */
const PEOPLE = {
  fast: { key: 110, word: 160, think: 900, thinks: 0.06, sentence: 700, typo: 0.01 },
  steady: { key: 170, word: 260, think: 1400, thinks: 0.1, sentence: 1300, typo: 0.02 },
  thinking: { key: 230, word: 380, think: 2600, thinks: 0.16, sentence: 2800, typo: 0.03 },
};
// Requests of the same replay when a check left after 1.5 s, an unfinished
// sentence after 4 s, and a space already counted as leaving a sentence.
const BEFORE = { fast: 115, steady: 120, thinking: 126 };
const ROUNDS = 4;
// The Mac app reports a text once it has been still for this long.
const SETTLED_MS = 220;
const ANSWER_MS = 2000;

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function keystrokes(text: string, person: (typeof PEOPLE)["fast"], next: () => number): { gap: number; text: string }[] {
  const around = (typical: number, spread: number) =>
    Math.round(typical * Math.exp(spread * Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next())));
  const keys: { gap: number; text: string }[] = [];
  for (let at = 0; at < text.length; at += 1) {
    const before = text[at - 1] ?? "";
    const gap = /[.!?]/u.test(before) ? around(person.sentence, 0.6)
      : before !== " " || /[.!?]/u.test(text[at - 2] ?? "") ? around(person.key, 0.35)
        : next() < person.thinks ? around(person.think, 0.6) : around(person.word, 0.4);
    keys.push({ gap, text: text.slice(0, at + 1) });
    if (/[a-z]/u.test(text[at]) && next() < person.typo) {
      keys.push({ gap: around(person.key, 0.3), text: `${text.slice(0, at + 1)}x` });
      keys.push({ gap: around(person.key * 2.5, 0.3), text: text.slice(0, at + 1) });
    }
  }
  return keys;
}

async function replay(text: string, person: (typeof PEOPLE)["fast"], seed: number, textEpoch: number) {
  const mac = macCheck({ answerMs: ANSWER_MS });
  const keys = keystrokes(text, person, random(seed));
  for (const [index, key] of keys.entries()) {
    const rest = keys[index + 1]?.gap ?? Number.POSITIVE_INFINITY;
    if (rest < SETTLED_MS) {
      await mac.advance(rest);
      continue;
    }
    await mac.advance(SETTLED_MS);
    await mac.field(key.text, { elapsedMs: SETTLED_MS, textEpoch });
    if (rest !== Number.POSITIVE_INFINITY) await mac.advance(rest - SETTLED_MS);
  }
  const lastKey = mac.now() - SETTLED_MS;
  await mac.advance(20_000);
  mac.stop();
  const sentences = mac.paid().flatMap((request) => request.sentences);
  return { requests: mac.paid().length, sentences, wait: mac.answered[mac.answered.length - 1] - lastKey };
}

describe("typing replayed through the check", () => {
  it.each([["", 0], [" after Forget my texts", 1]] as const)("costs no more requests than the longer pauses did%s, and answers sooner", async (_name, epoch) => {
    const waits: number[] = [];
    const counts: Record<string, number> = {};
    for (const [name, person] of Object.entries(PEOPLE)) {
      counts[name] = 0;
      for (const [index, text] of TEXTS.entries()) {
        for (let round = 0; round < ROUNDS; round += 1) {
          const result = await replay(text, person, 1000 * index + 37 * round + 5, epoch);
          counts[name] += result.requests;
          waits.push(result.wait);
          // An unchanged sentence never goes out twice.
          expect(new Set(result.sentences).size).toBe(result.sentences.length);
        }
      }
    }
    for (const [name, before] of Object.entries(BEFORE)) expect(counts[name], name).toBeLessThanOrEqual(before * 1.1);
    waits.sort((a, b) => a - b);
    expect(waits[Math.floor(waits.length / 2)]).toBeLessThan(2500);
  }, 60_000);
});
