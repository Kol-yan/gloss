import type { Sentence } from "@/lib/text";
import type { DatabaseSync } from "node:sqlite";
import { sentenceContexts } from "../sentence-cache/context";
import { buildProofreadMessages, PREVIOUS_PROOFREAD_PROMPT_VERSION, PROOFREAD_PROMPT_VERSION } from "./prompt";
import { resolveProofread, type ProofreadMode } from "./edits";
import { parseProofreadOutput, PREVIOUS_PROOFREAD_JSON_SCHEMA, PROOFREAD_JSON_SCHEMA, type ProofreadOutput } from "./schema";
import { newId } from "../ids";
import { canApply } from "../../shared/writing/text";

/** The memory of checked sentences for one learner, route and prompt, with the
 * memory of the prompt before it. */
export function proofreadContexts(
  db: DatabaseSync, learnerId: string, byok: boolean,
  route: { provider: string; model: string; baseUrl?: string }, mode: ProofreadMode,
) {
  return sentenceContexts(db, learnerId, "proofread", byok, { provider: route.provider, model: route.model, mode },
    ["proofread", PROOFREAD_PROMPT_VERSION, PROOFREAD_JSON_SCHEMA, route.baseUrl],
    ["proofread", PREVIOUS_PROOFREAD_PROMPT_VERSION, PREVIOUS_PROOFREAD_JSON_SCHEMA, route.baseUrl]);
}

// Model positions are request-relative. Stored answers belong to one sentence
// and get new positions and suggestion IDs when used in another document.
export function readProofreadMisses(content: string, count: number): ProofreadOutput[] | null {
  const output = parseProofreadOutput(content);
  if (!output) return null;
  const answers: ProofreadOutput[] = Array.from({ length: count }, () => ({ corrections: [], rewrites: [], improvements: [] }));
  for (const correction of output.corrections) {
    answers[correction.sentence_index]?.corrections.push({ ...correction, sentence_index: 0 });
  }
  for (const rewrite of output.rewrites ?? []) {
    answers[rewrite.sentence_index]?.rewrites?.push({ ...rewrite, sentence_index: 0 });
  }
  for (const improvement of output.improvements) {
    answers[improvement.sentence_index]?.improvements.push({ ...improvement, sentence_index: 0 });
  }
  return answers;
}

export function missMessages(misses: readonly string[], mode: ProofreadMode) {
  return buildProofreadMessages(misses.map((text, index) => ({ index, text, start: 0, end: text.length })), mode);
}

export function resolveSentenceAnswers(sentences: Sentence[], answers: readonly ProofreadOutput[], mode: ProofreadMode) {
  const resolved = resolveProofread(sentences, {
    corrections: answers.flatMap(({ corrections }, sentence_index) => corrections.map((correction) => ({ ...correction, sentence_index }))),
    rewrites: answers.flatMap(({ rewrites }, sentence_index) => (rewrites ?? []).map((rewrite) => ({ ...rewrite, sentence_index }))),
    improvements: answers.flatMap(({ improvements }, sentence_index) => improvements.map((improvement) => ({ ...improvement, sentence_index }))),
  }, mode);
  const rebased = answers.flatMap((answer, index) => {
    const sentence = sentences[index];
    return (answer.rebased ?? []).filter((fix) => canApply(sentence.text, fix)).map((fix) => ({
      ...fix, id: newId(), start: sentence.start + fix.start, end: sentence.start + fix.end,
    }));
  });
  return [...resolved, ...rebased].sort((a, b) => a.start - b.start);
}
