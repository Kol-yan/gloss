import type { Sentence } from "@/lib/text";
import type { DatabaseSync } from "node:sqlite";
import { sentenceContexts } from "../sentence-cache/context";
import { buildProofreadMessages, type PromptWord, PREVIOUS_PROOFREAD_PROMPT_VERSION, PROOFREAD_PROMPT_VERSION } from "./prompt";
import { resolveProofread, type ProofreadMode } from "./edits";
import { parseProofreadOutput, PREVIOUS_PROOFREAD_JSON_SCHEMA, PROOFREAD_JSON_SCHEMA, type ProofreadOutput } from "./schema";
import type { MyWord } from "../learning/my-words";
import { newId } from "../ids";
import { canApply } from "../../shared/writing/text";
import { LOCAL_CORRECTION_REASON } from "@/shared/suggestions/local-details";
import { LOCAL_PROVIDER } from "../models/local-model";
import { BUILTIN_PROVIDER } from "../models/builtin/catalog";
import { LOCAL_PROOFREAD_INSTRUCTION } from "../models/local-proofread-request";

/** The memory of checked sentences for one learner, route and prompt, with the
 * memory of the prompt before it. */
export function proofreadContexts(
  db: DatabaseSync, learnerId: string, byok: boolean,
  route: { provider: string; model: string; baseUrl?: string }, mode: ProofreadMode,
) {
  if (route.provider === LOCAL_PROVIDER || route.provider === BUILTIN_PROVIDER) {
    return sentenceContexts(db, learnerId, "proofread", byok, { provider: route.provider, model: route.model, mode },
      ["local-proofread", 1, LOCAL_PROOFREAD_INSTRUCTION, route.baseUrl]);
  }
  return sentenceContexts(db, learnerId, "proofread", byok, { provider: route.provider, model: route.model, mode },
    ["proofread", PROOFREAD_PROMPT_VERSION, PROOFREAD_JSON_SCHEMA, route.baseUrl],
    ["proofread", PREVIOUS_PROOFREAD_PROMPT_VERSION, PREVIOUS_PROOFREAD_JSON_SCHEMA, route.baseUrl]);
}

// Model positions are request-relative. Stored answers belong to one sentence
// and get new positions and suggestion IDs when used in another document.
// `withWords` says that the learner has words to learn, so these answers cover them.
export function readProofreadMisses(content: string, count: number, withWords = false): ProofreadOutput[] | null {
  const output = parseProofreadOutput(content);
  if (!output) return null;
  const answers: ProofreadOutput[] = Array.from({ length: count }, () => ({
    corrections: [], rewrites: [], improvements: [], ...(withWords ? { words: [] } : {}),
  }));
  for (const correction of output.corrections) {
    answers[correction.sentence_index]?.corrections.push({ ...correction, sentence_index: 0 });
  }
  for (const rewrite of output.rewrites ?? []) {
    answers[rewrite.sentence_index]?.rewrites?.push({ ...rewrite, sentence_index: 0 });
  }
  for (const improvement of output.improvements) {
    answers[improvement.sentence_index]?.improvements.push({ ...improvement, sentence_index: 0 });
  }
  for (const offer of output.words ?? []) {
    answers[offer.sentence_index]?.words?.push({ ...offer, sentence_index: 0 });
  }
  return answers;
}

export function missMessages(misses: readonly string[], mode: ProofreadMode, words: readonly PromptWord[] = []) {
  return buildProofreadMessages(misses.map((text, index) => ({ index, text, start: 0, end: text.length })), mode, words);
}

export function resolveSentenceAnswers(sentences: Sentence[], answers: readonly ProofreadOutput[], mode: ProofreadMode,
  words: readonly MyWord[] = []) {
  const resolved = resolveProofread(sentences, {
    corrections: answers.flatMap(({ corrections }, sentence_index) => corrections.map((correction) => ({ ...correction, sentence_index }))),
    rewrites: answers.flatMap(({ rewrites }, sentence_index) => (rewrites ?? []).map((rewrite) => ({ ...rewrite, sentence_index }))),
    improvements: answers.flatMap(({ improvements }, sentence_index) => improvements.map((improvement) => ({ ...improvement, sentence_index }))),
    words: answers.flatMap((answer, sentence_index) => (answer.words ?? []).map((offer) => ({ ...offer, sentence_index }))),
  }, mode, words);
  for (const fix of resolved) {
    if (fix.category === "error" && sentences.some((sentence, index) =>
      answers[index]?.localShort && fix.start >= sentence.start && fix.end <= sentence.end)) {
      fix.reason = LOCAL_CORRECTION_REASON;
    }
  }
  const rebased = answers.flatMap((answer, index) => {
    const sentence = sentences[index];
    return (answer.rebased ?? []).filter((fix) => canApply(sentence.text, fix)
      && (fix.origin !== "learning" || words.some((word) => word.normalized === fix.word?.text))).map((fix) => ({
      ...fix, id: newId(), start: sentence.start + fix.start, end: sentence.start + fix.end,
    }));
  });
  return [...resolved, ...rebased].sort((a, b) => a.start - b.start);
}
